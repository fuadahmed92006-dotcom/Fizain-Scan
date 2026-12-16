import { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  CloudUpload,
  Copy,
  Crop,
  Download,
  FilePlus2,
  FileText,
  Loader2,
  LogIn,
  Maximize2,
  RotateCcw,
  RotateCw,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  BoundingBox,
  ColorMode,
  DocumentExtractResponse,
  DocumentKeyDetail,
  ExportMode,
  LiveVisionResponse,
  PdfPaperFormat,
  ScanFilterMode,
  ScanJob,
  TextAlignMode,
} from '../types';
import { CameraScanner, type LiveCaptureMeta } from './CameraScanner';
import { CornerAdjustModal } from './CornerAdjustModal';
import { ScanImage } from './ScanImage';
import {
  compressForCloudSync,
  DEFAULT_DOC_BRIGHTNESS,
  DEFAULT_DOC_CONTRAST,
  detectQuadFromImageUrl,
  processAndEnhanceScan,
  refineQuadOnImageUrl,
  rotateImageDataUrl,
} from '../lib/imageProcessor';
import { orderQuadPoints, quadArea, type QuadPoints } from '../lib/perspectiveScanner';
import { generateDocumentA4Pdf } from '../lib/pdfGenerator';
import { notifyScanDevices } from '../lib/webPush';
import {
  getScanDocumentPages,
  updateScanJobFields,
  upsertProjectJob,
} from '../lib/firebase';
import { extractNameFromText } from '../lib/nameExtractor';
import {
  clearStudioDraft,
  enqueuePendingSync,
  isScanDeleted,
  loadJobPageScales,
  LOCAL_PROJECTS_UID,
  loadStudioDraft,
  ONE_HOUR_MS,
  peekStudioDraftSync,
  removePendingSyncEntry,
  saveJobPageScales,
  saveStudioDraft,
  upsertCachedScanLocally,
} from '../lib/localDraftStore';
import { pushOverlayBackHandler } from '../lib/backNavigation';

interface DocumentStudioProps {
  user: User | null;
  onRequestLogin: () => Promise<void>;
  colorMode: ColorMode;
  onColorModeChange: (mode: ColorMode) => void;
  editingJob: ScanJob | null;
  onClearEditing: () => void;
  onExitScanner?: () => void;
  onSaved: (jobId: string, pickupCode: string) => void;
  onOfflineSaved?: (job: ScanJob) => void;
  onRegisterSaveNow?: (handler: (() => Promise<void>) | null) => void;
}

interface DocumentPageState {
  id: string;
  rawImage: string;
  enhancedImage: string | null;
  quad: QuadPoints | null;
  boundingBox: BoundingBox;
  uprightRotation: 0 | 90 | 180 | 270;
  filterMode?: ScanFilterMode;
  extractedText: string;
  language: string;
  documentType?: string;
  documentSummary?: string;
  keyDetails?: DocumentKeyDetail[];
  contrast: number;
  brightness: number;
  pageScale?: number;
  extracting: boolean;
  loadedSynced?: boolean;
}

type CameraTarget = { kind: 'append' } | { kind: 'retake'; pageId: string };

function makePickupCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'FZ-';
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function makePageId(): string {
  return `pg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

const FULL_QUAD: QuadPoints = [
  { x: 0.04, y: 0.04 },
  { x: 0.96, y: 0.04 },
  { x: 0.96, y: 0.96 },
  { x: 0.04, y: 0.96 },
];

const DEFAULT_EXPORT_MODE: ExportMode = 'image';
const DEFAULT_FONT_SIZE = 12;
const DEFAULT_LINE_HEIGHT = 1.5;
const DEFAULT_TEXT_ALIGN: TextAlignMode = 'left';

interface DocumentDraftPayload {
  pages: DocumentPageState[];
  activePageIndex: number;
  title: string;
  titleEditedManually: boolean;
  colorMode?: ColorMode;
  paperFormat?: PdfPaperFormat;
  exportMode: ExportMode;
  fontSize: number;
  lineHeight: number;
  textAlign: TextAlignMode;
  copies: number;
  pickupCode: string;
  savedId: string | null;
}

export function DocumentStudio({
  user,
  onRequestLogin,
  colorMode,
  onColorModeChange,
  editingJob,
  onClearEditing,
  onExitScanner,
  onSaved,
  onOfflineSaved,
  onRegisterSaveNow,
}: DocumentStudioProps) {
  const [draftHydrated, setDraftHydrated] = useState(
    () =>
      Boolean(editingJob) ||
      peekStudioDraftSync('document', user?.uid ?? LOCAL_PROJECTS_UID).status !== 'unknown'
  );
  const [pages, setPages] = useState<DocumentPageState[]>([]);
  const [activePageIndex, setActivePageIndex] = useState(0);
  const [cameraTarget, setCameraTarget] = useState<CameraTarget | null>(null);
  const [adjustingPageId, setAdjustingPageId] = useState<string | null>(null);

  const [title, setTitle] = useState('Scanned Document');
  const [titleEditedManually, setTitleEditedManually] = useState(false);
  const [copies, setCopies] = useState(1);
  const [paperFormat, setPaperFormat] = useState<PdfPaperFormat>('a4');
  const [exportMode, setExportMode] = useState<ExportMode>(DEFAULT_EXPORT_MODE);
  const [ocrCopied, setOcrCopied] = useState(false);
  const [detailsCopied, setDetailsCopied] = useState(false);

  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pickupCode, setPickupCode] = useState<string>(() => makePickupCode());
  const [savedId, setSavedId] = useState<string | null>(null);

  const ownerUid = user?.uid ?? LOCAL_PROJECTS_UID;
  const titleEditedRef = useRef(false);
  const savedIdRef = useRef<string | null>(null);
  const colorModeRef = useRef<ColorMode>(colorMode);
  const draftExpiresAtRef = useRef<number | undefined>(undefined);
  const lastAutoSyncedSigRef = useRef<string>('');
  const lastCompletedSyncSigRef = useRef<string>('');
  const lastPushNotifiedKeyRef = useRef<string>('');
  const reprocessSeqRef = useRef<Record<string, number>>({});
  const sliderTimerRef = useRef<Record<string, number>>({});
  const liveStateRef = useRef({
    user,
    ownerUid,
    pages,
    title,
    copies,
    pickupCode,
  });

  useEffect(() => {
    liveStateRef.current = {
      user,
      ownerUid,
      pages,
      title,
      copies,
      pickupCode,
    };
  }, [user, ownerUid, pages, title, copies, pickupCode]);

  useEffect(() => {
    titleEditedRef.current = titleEditedManually;
  }, [titleEditedManually]);

  useEffect(() => {
    savedIdRef.current = savedId;
  }, [savedId]);

  useEffect(() => {
    colorModeRef.current = colorMode;
  }, [colorMode]);

  useEffect(() => {
    if (editingJob) {
      setDraftHydrated(true);
      return;
    }
    const peeked = peekStudioDraftSync<DocumentDraftPayload>('document', ownerUid);
    if (peeked.status === 'cleared') {
      setDraftHydrated(true);
      return;
    }
    if (peeked.status === 'memory') {
      const d = peeked.data;
      draftExpiresAtRef.current = peeked.expiresAtMs;
      if (Array.isArray(d.pages) && d.pages.length > 0) {
        setPages(
          d.pages.map((p) => ({
            id: p.id || makePageId(),
            rawImage: p.rawImage,
            enhancedImage: p.enhancedImage ?? null,
            quad: p.quad ?? null,
            boundingBox: p.boundingBox ?? { ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 },
            uprightRotation:
              p.uprightRotation === 90 || p.uprightRotation === 180 || p.uprightRotation === 270
                ? p.uprightRotation
                : 0,
            filterMode: p.filterMode ?? (d.colorMode === 'bw' ? 'bw' : 'clean'),
            extractedText: p.extractedText || '',
            language: p.language || 'Auto-detected',
            documentType: p.documentType,
            documentSummary: p.documentSummary,
            keyDetails: Array.isArray(p.keyDetails) ? p.keyDetails : undefined,
            contrast: typeof p.contrast === 'number' ? p.contrast : DEFAULT_DOC_CONTRAST,
            brightness: typeof p.brightness === 'number' ? p.brightness : DEFAULT_DOC_BRIGHTNESS,
            pageScale: p.pageScale ?? 100,
            extracting: false,
            loadedSynced: Boolean(p.loadedSynced),
          }))
        );
        setActivePageIndex(Math.max(0, Math.min(d.pages.length - 1, d.activePageIndex || 0)));
        setTitle(d.title || 'Scanned Document');
        setTitleEditedManually(Boolean(d.titleEditedManually));
        if (d.paperFormat === 'a4' || d.paperFormat === 'letter') setPaperFormat(d.paperFormat);
        if (d.exportMode) setExportMode(d.exportMode);
        setCopies(d.copies || 1);
        setPickupCode(d.pickupCode || makePickupCode());
        setSavedId(d.savedId || null);
        setStatusMessage(`Restored ${d.pages.length}-page scan (1-hour auto-delete).`);
      }
      setDraftHydrated(true);
      return;
    }

    let cancelled = false;
    void loadStudioDraft<DocumentDraftPayload>('document', ownerUid)
      .then((res) => {
        if (cancelled || !res) return;
        const d = res.data;
        draftExpiresAtRef.current = res.expiresAtMs;
        if (Array.isArray(d.pages) && d.pages.length > 0) {
          setPages(
            d.pages.map((p) => ({
              id: p.id || makePageId(),
              rawImage: p.rawImage,
              enhancedImage: p.enhancedImage ?? null,
              quad: p.quad ?? null,
              boundingBox: p.boundingBox ?? { ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 },
              uprightRotation:
                p.uprightRotation === 90 || p.uprightRotation === 180 || p.uprightRotation === 270
                  ? p.uprightRotation
                  : 0,
              filterMode: p.filterMode ?? (d.colorMode === 'bw' ? 'bw' : 'clean'),
              extractedText: p.extractedText || '',
              language: p.language || 'Auto-detected',
              documentType: p.documentType,
              documentSummary: p.documentSummary,
              keyDetails: Array.isArray(p.keyDetails) ? p.keyDetails : undefined,
              contrast: typeof p.contrast === 'number' ? p.contrast : DEFAULT_DOC_CONTRAST,
              brightness: typeof p.brightness === 'number' ? p.brightness : DEFAULT_DOC_BRIGHTNESS,
              pageScale: p.pageScale ?? 100,
              extracting: false,
              loadedSynced: Boolean(p.loadedSynced),
            }))
          );
          setActivePageIndex(Math.max(0, Math.min(d.pages.length - 1, d.activePageIndex || 0)));
          setTitle(d.title || 'Scanned Document');
          setTitleEditedManually(Boolean(d.titleEditedManually));
          if (d.paperFormat === 'a4' || d.paperFormat === 'letter') setPaperFormat(d.paperFormat);
          if (d.exportMode) setExportMode(d.exportMode);
          setCopies(d.copies || 1);
          setPickupCode(d.pickupCode || makePickupCode());
          setSavedId(d.savedId || null);
          setStatusMessage(`Restored ${d.pages.length}-page scan from Cloudflare R2 (1-hour auto-delete).`);
        }
      })
      .finally(() => {
        if (!cancelled) setDraftHydrated(true);
      });
    return () => {
      cancelled = true;
    };
  }, [editingJob, ownerUid]);

  useEffect(() => {
    if (!draftHydrated || pages.length === 0) return;
    const timer = window.setTimeout(() => {
      const payload: DocumentDraftPayload = {
        pages,
        activePageIndex,
        title,
        titleEditedManually,
        colorMode,
        paperFormat,
        exportMode,
        fontSize: DEFAULT_FONT_SIZE,
        lineHeight: DEFAULT_LINE_HEIGHT,
        textAlign: DEFAULT_TEXT_ALIGN,
        copies,
        pickupCode,
        savedId,
      };
      void saveStudioDraft('document', payload, draftExpiresAtRef.current, ownerUid).then((exp) => {
        draftExpiresAtRef.current = exp;
      });
    }, 50);
    return () => window.clearTimeout(timer);
  }, [
    draftHydrated,
    ownerUid,
    pages,
    activePageIndex,
    title,
    titleEditedManually,
    colorMode,
    paperFormat,
    exportMode,
    copies,
    pickupCode,
    savedId,
  ]);

  const activePage = pages[activePageIndex] ?? pages[0] ?? null;

  useEffect(() => {
    if (activePageIndex >= pages.length && pages.length > 0) {
      setActivePageIndex(pages.length - 1);
    }
  }, [activePageIndex, pages.length]);

  useEffect(() => {
    if (!editingJob || editingJob.scanType !== 'document') {
      return;
    }

    let cancelled = false;
    lastCompletedSyncSigRef.current = '';
    setTitle(editingJob.title);
    setCopies(editingJob.copies);
    setPickupCode(editingJob.pickupCode);
    setSavedId(editingJob.id);
    setCameraTarget(null);
    setActivePageIndex(0);

    const savedScales = loadJobPageScales(editingJob.id);
    const fallbackSinglePage: DocumentPageState = {
      id: makePageId(),
      rawImage: editingJob.frontImageData,
      enhancedImage: editingJob.frontImageData,
      quad: null,
      boundingBox: { ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 },
      uprightRotation: 0,
      extractedText: editingJob.extractedText,
      language: editingJob.language,
      contrast: DEFAULT_DOC_CONTRAST,
      brightness: DEFAULT_DOC_BRIGHTNESS,
      pageScale: savedScales?.[0] ?? 100,
      extracting: false,
      loadedSynced: true,
    };

    const lookupUid = user ? user.uid : LOCAL_PROJECTS_UID;
    if ((editingJob.pageCount ?? 1) > 1) {
      setPages([fallbackSinglePage]);
      setStatusMessage(`Loading ${editingJob.pageCount} pages from project...`);
      void getScanDocumentPages(lookupUid, editingJob.id)
        .then((syncedPages) => {
          if (cancelled) return;
          if (syncedPages.length > 0) {
            setPages(
              syncedPages.map((sp, idx) => ({
                id: sp.id || makePageId(),
                rawImage: sp.imageData,
                enhancedImage: sp.imageData,
                quad: null,
                boundingBox: { ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 },
                uprightRotation: 0,
                extractedText: sp.extractedText,
                language: sp.language || editingJob.language,
                contrast: DEFAULT_DOC_CONTRAST,
                brightness: DEFAULT_DOC_BRIGHTNESS,
                pageScale: savedScales?.[idx] ?? 100,
                extracting: false,
                loadedSynced: true,
              }))
            );
            setStatusMessage(`Loaded ${syncedPages.length} synced pages.`);
          } else {
            setStatusMessage('Loaded synced document.');
          }
        })
        .catch(() => {
          if (!cancelled) setStatusMessage('Loaded synced document.');
        });
    } else {
      setPages([fallbackSinglePage]);
      setStatusMessage('Loaded synced document.');
    }

    return () => {
      cancelled = true;
    };
  }, [editingJob, user]);

  const updatePageById = useCallback((pageId: string, updater: (prev: DocumentPageState) => DocumentPageState) => {
    setPages((prev) => prev.map((p) => (p.id === pageId ? updater(p) : p)));
  }, []);

  useEffect(() => {
    const timers = sliderTimerRef.current;
    return () => {
      for (const id of Object.values(timers)) {
        window.clearTimeout(id);
      }
    };
  }, []);

  // Re-render all pages cleanly whenever global colorMode switches
  const prevColorModeRef = useRef<ColorMode>(colorMode);
  useEffect(() => {
    if (prevColorModeRef.current === colorMode) return;
    prevColorModeRef.current = colorMode;
    const snapshot = liveStateRef.current.pages;
    if (snapshot.length === 0) return;

    let cancelled = false;
    const seqById: Record<string, number> = {};
    for (const p of snapshot) {
      const nextSeq = (reprocessSeqRef.current[p.id] ?? 0) + 1;
      reprocessSeqRef.current[p.id] = nextSeq;
      seqById[p.id] = nextSeq;
    }

    void Promise.all(
      snapshot.map(async (p) => {
        const nextFilter: ScanFilterMode =
          colorMode === 'bw' ? 'bw' : p.filterMode === 'original' ? 'original' : 'clean';
        const nextEnhanced = await processAndEnhanceScan(p.rawImage, {
          quad: p.quad,
          boundingBox: p.boundingBox,
          uprightRotation: p.uprightRotation,
          disableAutoTurn: true,
          colorMode,
          filterMode: nextFilter,
          scanType: 'document',
          contrast: p.contrast,
          brightness: p.brightness,
        });
        if (!cancelled && reprocessSeqRef.current[p.id] === seqById[p.id]) {
          updatePageById(p.id, (curr) => ({
            ...curr,
            filterMode: nextFilter,
            enhancedImage: nextEnhanced,
            loadedSynced: false,
          }));
        }
      })
    );

    return () => {
      cancelled = true;
    };
  }, [colorMode, updatePageById]);

  const reprocessPageImage = useCallback(
    async (page: DocumentPageState) => {
      const seq = (reprocessSeqRef.current[page.id] ?? 0) + 1;
      reprocessSeqRef.current[page.id] = seq;
      const effectiveFilter: ScanFilterMode =
        page.filterMode ?? (colorModeRef.current === 'bw' ? 'bw' : 'clean');
      const effectiveColorMode: ColorMode = effectiveFilter === 'bw' ? 'bw' : 'color';
      const nextEnhanced = await processAndEnhanceScan(page.rawImage, {
        quad: page.quad,
        boundingBox: page.boundingBox,
        uprightRotation: page.uprightRotation,
        disableAutoTurn: true,
        colorMode: effectiveColorMode,
        filterMode: effectiveFilter,
        scanType: 'document',
        contrast: page.contrast,
        brightness: page.brightness,
      });
      if (reprocessSeqRef.current[page.id] !== seq) return;
      updatePageById(page.id, (curr) => ({
        ...curr,
        enhancedImage: nextEnhanced,
        loadedSynced: false,
      }));
    },
    [updatePageById]
  );

  const getAuthToken = useCallback(async () => {
    if (!user) return null;
    return user.getIdToken();
  }, [user]);

  const handleCaptureDocument = async (
    dataUrl: string,
    detectedQuad: QuadPoints | null,
    liveMeta?: LiveCaptureMeta
  ) => {
    const retakeTargetId = cameraTarget?.kind === 'retake' ? cameraTarget.pageId : null;
    const pageId = retakeTargetId ?? makePageId();
    const fullBox: BoundingBox = { ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 };
    const hasLiveOrient =
      liveMeta?.orientationDegrees === 0 ||
      liveMeta?.orientationDegrees === 90 ||
      liveMeta?.orientationDegrees === 180 ||
      liveMeta?.orientationDegrees === 270;
    const initialOrient: 0 | 90 | 180 | 270 = hasLiveOrient ? liveMeta!.orientationDegrees! : 0;

    const immediateText = liveMeta?.liveText?.trim() || '';
    const immediateName =
      liveMeta?.detectedName?.trim() || (immediateText ? extractNameFromText(immediateText) : null);
    if (immediateName && !titleEditedRef.current) {
      setTitle(immediateName);
    }

    const initialFilter: ScanFilterMode = colorModeRef.current === 'bw' ? 'bw' : 'clean';
    const basePage: DocumentPageState = {
      id: pageId,
      rawImage: dataUrl,
      enhancedImage: null,
      quad: detectedQuad,
      boundingBox: fullBox,
      uprightRotation: initialOrient,
      filterMode: initialFilter,
      extractedText: immediateText,
      language: 'Auto-detected',
      contrast: DEFAULT_DOC_CONTRAST,
      brightness: DEFAULT_DOC_BRIGHTNESS,
      pageScale: 100,
      extracting: Boolean(user),
      loadedSynced: false,
    };

    setCameraTarget(null);
    setErrorMessage(null);

    if (retakeTargetId) {
      setPages((prev) => prev.map((p) => (p.id === retakeTargetId ? basePage : p)));
    } else {
      setPages((prev) => {
        const next = [...prev, basePage];
        setActivePageIndex(next.length - 1);
        return next;
      });
    }

    // Save captured raw page immediately so an instant refresh never loses the capture
    const rawSnapshot = retakeTargetId
      ? pages.map((p) => (p.id === retakeTargetId ? basePage : p))
      : [...pages, basePage];
    const idxSnapshot = retakeTargetId ? activePageIndex : Math.max(0, rawSnapshot.length - 1);
    void saveStudioDraft(
      'document',
      {
        pages: rawSnapshot,
        activePageIndex: idxSnapshot,
        title,
        titleEditedManually,
        colorMode: colorModeRef.current,
        paperFormat,
        exportMode,
        fontSize: DEFAULT_FONT_SIZE,
        lineHeight: DEFAULT_LINE_HEIGHT,
        textAlign: DEFAULT_TEXT_ALIGN,
        copies,
        pickupCode,
        savedId,
      } satisfies DocumentDraftPayload,
      draftExpiresAtRef.current,
      ownerUid
    ).then((exp) => {
      draftExpiresAtRef.current = exp;
    });

    if (sliderTimerRef.current[pageId]) {
      window.clearTimeout(sliderTimerRef.current[pageId]);
      delete sliderTimerRef.current[pageId];
    }
    const seq = (reprocessSeqRef.current[pageId] ?? 0) + 1;
    reprocessSeqRef.current[pageId] = seq;

    try {
      // Straighten perspective, remove background, and whiten paper while preserving text & images
      const resolvedQuad = detectedQuad ?? (await detectQuadFromImageUrl(dataUrl, 'document'));
      const enhanced = await processAndEnhanceScan(dataUrl, {
        quad: resolvedQuad,
        boundingBox: fullBox,
        uprightRotation: initialOrient,
        disableAutoTurn: true,
        colorMode: colorModeRef.current,
        filterMode: initialFilter,
        scanType: 'document',
        contrast: DEFAULT_DOC_CONTRAST,
        brightness: DEFAULT_DOC_BRIGHTNESS,
      });

      if (reprocessSeqRef.current[pageId] !== seq) return;

      updatePageById(pageId, (curr) => ({
        ...curr,
        quad: resolvedQuad,
        uprightRotation: initialOrient,
        enhancedImage: enhanced,
        loadedSynced: false,
      }));
      setStatusMessage('Document ready.');

      // Flush crisp single-pass page to draft store immediately
      const nextPagesSnapshot = retakeTargetId
        ? pages.map((p) =>
            p.id === retakeTargetId
              ? { ...basePage, quad: resolvedQuad, enhancedImage: enhanced }
              : p
          )
        : [...pages, { ...basePage, quad: resolvedQuad, enhancedImage: enhanced }];
      void saveStudioDraft(
        'document',
        {
          pages: nextPagesSnapshot,
          activePageIndex: idxSnapshot,
          title,
          titleEditedManually,
          colorMode: colorModeRef.current,
          exportMode: DEFAULT_EXPORT_MODE,
          fontSize: DEFAULT_FONT_SIZE,
          lineHeight: DEFAULT_LINE_HEIGHT,
          textAlign: DEFAULT_TEXT_ALIGN,
          copies,
          pickupCode,
          savedId,
        } satisfies DocumentDraftPayload,
        draftExpiresAtRef.current,
        ownerUid
      ).then((exp) => {
        draftExpiresAtRef.current = exp;
      });

      // Fast background hybrid verification:
      // 1) Verify raw capture outer sheet corners via Gemini + Cloud Vision (preserving colorful edge headers/designs)
      // 2) Run upright orientation check, smart naming & OCR on the unclipped clean scan
      if (user) {
        void (async () => {
          try {
            const token = await user.getIdToken();
            let activeQuad = resolvedQuad;
            let activeEnhanced = enhanced;

            // Step A: Raw-photo corner check via /api/scan/live-vision (especially helpful for uploaded photos or colorful headers)
            try {
              const rawPayload = await compressForCloudSync(dataUrl, 120_000, 768);
              const rawMimeMatch = rawPayload.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
              const rawMime = rawMimeMatch ? rawMimeMatch[1] : 'image/jpeg';
              const vCtrl = new AbortController();
              const vTimer = window.setTimeout(() => vCtrl.abort(), 5500);
              const vRes = await fetch('/api/scan/live-vision', {
                method: 'POST',
                signal: vCtrl.signal,
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${token}`,
                },
                body: JSON.stringify({ imageBase64: rawPayload, mimeType: rawMime, mode: 'document' }),
              });
              window.clearTimeout(vTimer);

              if (vRes.ok) {
                const vData = (await vRes.json()) as LiveVisionResponse;
                if (vData.isDocument && Array.isArray(vData.corners) && vData.corners.length === 4) {
                  const rawPts = vData.corners.map((pt) => ({
                    x: Math.max(0.005, Math.min(0.995, Number(pt?.x ?? 0) / 1000)),
                    y: Math.max(0.005, Math.min(0.995, Number(pt?.y ?? 0) / 1000)),
                  }));
                  const aiOrdered = orderQuadPoints(rawPts);
                  let sign = 0;
                  let convex = true;
                  for (let i = 0; i < 4; i++) {
                    const a = aiOrdered[i];
                    const b = aiOrdered[(i + 1) % 4];
                    const c = aiOrdered[(i + 2) % 4];
                    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
                    if (Math.abs(cross) < 1e-6) {
                      convex = false;
                      break;
                    }
                    const s = cross > 0 ? 1 : -1;
                    if (sign === 0) sign = s;
                    else if (sign !== s) {
                      convex = false;
                      break;
                    }
                  }
                  const aiArea = convex ? quadArea(aiOrdered) : 0;
                  if (convex && aiArea >= 0.06 && aiArea <= 0.97) {
                    const prevArea = activeQuad ? quadArea(activeQuad) : 0;
                    let maxDiff = 1;
                    if (activeQuad) {
                      maxDiff = 0;
                      for (let i = 0; i < 4; i++) {
                        const d = Math.hypot(
                          activeQuad[i].x - aiOrdered[i].x,
                          activeQuad[i].y - aiOrdered[i].y
                        );
                        if (d > maxDiff) maxDiff = d;
                      }
                    }
                    const shouldUpgradeQuad =
                      !activeQuad ||
                      (Boolean(vData.hasColoredEdgeDesign) &&
                        aiArea > prevArea * 1.04 &&
                        aiArea <= Math.max(0.96, prevArea * 1.45)) ||
                      (maxDiff >= 0.045 &&
                        aiArea <= Math.max(0.95, prevArea * 1.38));

                    if (shouldUpgradeQuad && reprocessSeqRef.current[pageId] === seq) {
                      const snappedAi = await refineQuadOnImageUrl(
                        dataUrl,
                        aiOrdered,
                        'document',
                        Boolean(vData.hasColoredEdgeDesign)
                      );
                      const liveSnap = liveStateRef.current.pages.find((p) => p.id === pageId);
                      if (
                        liveSnap &&
                        liveSnap.quad === resolvedQuad &&
                        reprocessSeqRef.current[pageId] === seq
                      ) {
                        const upgraded = await processAndEnhanceScan(dataUrl, {
                          quad: snappedAi,
                          boundingBox: fullBox,
                          uprightRotation: initialOrient,
                          disableAutoTurn: true,
                          colorMode: colorModeRef.current,
                          filterMode: initialFilter,
                          scanType: 'document',
                          contrast: DEFAULT_DOC_CONTRAST,
                          brightness: DEFAULT_DOC_BRIGHTNESS,
                        });
                        if (reprocessSeqRef.current[pageId] === seq) {
                          activeQuad = snappedAi;
                          activeEnhanced = upgraded;
                          updatePageById(pageId, (curr) =>
                            curr.quad === resolvedQuad && reprocessSeqRef.current[pageId] === seq
                              ? {
                                  ...curr,
                                  quad: snappedAi,
                                  enhancedImage: upgraded,
                                  loadedSynced: false,
                                }
                              : curr
                          );
                        }
                      }
                    }
                  }
                }
              }
            } catch {
              // Silent fallback to local corners
            }

            // Step B: Document intelligence, smart title, upright orientation & OCR
            const payloadImage = await compressForCloudSync(activeEnhanced, 240_000, 1024);
            const controller = new AbortController();
            const timer = window.setTimeout(() => controller.abort(), 10000);
            const mimeMatch = payloadImage.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
            const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';

            const res = await fetch('/api/scan/extract-document', {
              method: 'POST',
              signal: controller.signal,
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({ imageBase64: payloadImage, mimeType, metaOnly: true }),
            });
            window.clearTimeout(timer);

            const contentType = res.headers.get('content-type') || '';
            if (res.ok && contentType.includes('application/json')) {
              const data = (await res.json()) as DocumentExtractResponse;
              const deltaOrient: 0 | 90 | 180 | 270 =
                data.orientationDegrees === 90 ||
                data.orientationDegrees === 180 ||
                data.orientationDegrees === 270
                  ? data.orientationDegrees
                  : 0;
              const totalOrient = ((initialOrient + deltaOrient) % 360) as 0 | 90 | 180 | 270;

              const hasNewBox = !activeQuad && Boolean(data.boundingBox);
              const nextBox = hasNewBox && data.boundingBox ? data.boundingBox : fullBox;
              const needsReprocess = deltaOrient !== 0 || hasNewBox;

              let finalEnhanced = activeEnhanced;
              if (needsReprocess && reprocessSeqRef.current[pageId] === seq) {
                if (!hasNewBox && deltaOrient !== 0) {
                  finalEnhanced = await rotateImageDataUrl(activeEnhanced, deltaOrient);
                } else {
                  finalEnhanced = await processAndEnhanceScan(dataUrl, {
                    quad: activeQuad,
                    boundingBox: nextBox,
                    uprightRotation: totalOrient,
                    disableAutoTurn: true,
                    colorMode: colorModeRef.current,
                    filterMode: initialFilter,
                    scanType: 'document',
                    contrast: DEFAULT_DOC_CONTRAST,
                    brightness: DEFAULT_DOC_BRIGHTNESS,
                  });
                }
              }

              const smartTitle =
                data.suggestedTitle?.trim() ||
                data.detectedName?.trim() ||
                extractNameFromText(data.extractedText || '');
              if (smartTitle && !titleEditedRef.current) {
                setTitle(smartTitle);
                if (savedIdRef.current) {
                  void updateScanJobFields(user.uid, savedIdRef.current, { title: smartTitle }).catch(() => {});
                }
              }

              const nextText = data.extractedText || immediateText;

              updatePageById(pageId, (curr) => {
                const canUpdateImage =
                  needsReprocess &&
                  curr.quad === activeQuad &&
                  curr.uprightRotation === initialOrient &&
                  reprocessSeqRef.current[pageId] === seq;
                return {
                  ...curr,
                  ...(canUpdateImage
                    ? {
                        boundingBox: nextBox,
                        uprightRotation: totalOrient,
                        enhancedImage: finalEnhanced,
                        loadedSynced: false,
                      }
                    : {}),
                  language: data.detectedLanguage || curr.language,
                  documentType: data.documentType || curr.documentType,
                  documentSummary: data.documentSummary || curr.documentSummary,
                  keyDetails:
                    Array.isArray(data.keyDetails) && data.keyDetails.length > 0
                      ? data.keyDetails
                      : curr.keyDetails,
                  extractedText: nextText,
                  extracting: false,
                };
              });

              setStatusMessage('Document ready.');
            } else {
              updatePageById(pageId, (curr) => ({ ...curr, extracting: false }));
            }
          } catch {
            updatePageById(pageId, (curr) => ({ ...curr, extracting: false }));
          }
        })();
      }
    } catch (err) {
      updatePageById(pageId, (curr) => ({ ...curr, extracting: false }));
      setErrorMessage(err instanceof Error ? err.message : 'Failed to process document.');
    }
  };

  const handleApplyCornerAdjust = async (pageId: string, nextQuad: QuadPoints) => {
    setAdjustingPageId(null);
    const target = liveStateRef.current.pages.find((p) => p.id === pageId) ?? pages.find((p) => p.id === pageId);
    if (!target) return;
    if (sliderTimerRef.current[pageId]) {
      window.clearTimeout(sliderTimerRef.current[pageId]);
      delete sliderTimerRef.current[pageId];
    }
    const seq = (reprocessSeqRef.current[pageId] ?? 0) + 1;
    reprocessSeqRef.current[pageId] = seq;
    const effectiveFilter: ScanFilterMode =
      target.filterMode ?? (colorModeRef.current === 'bw' ? 'bw' : 'clean');
    const enhanced = await processAndEnhanceScan(target.rawImage, {
      quad: nextQuad,
      uprightRotation: target.uprightRotation,
      disableAutoTurn: true,
      colorMode: effectiveFilter === 'bw' ? 'bw' : 'color',
      filterMode: effectiveFilter,
      scanType: 'document',
      contrast: target.contrast,
      brightness: target.brightness,
    });
    if (reprocessSeqRef.current[pageId] !== seq) return;
    updatePageById(pageId, (curr) => ({
      ...curr,
      quad: nextQuad,
      enhancedImage: enhanced,
      loadedSynced: false,
    }));
    setStatusMessage('Corners updated.');
  };

  const getPageSheetImage = (page: DocumentPageState | null): string | null => {
    return page?.enhancedImage ?? null;
  };

  const activeSheetImage = getPageSheetImage(activePage);
  const activeFilterMode: ScanFilterMode =
    activePage?.filterMode ?? (colorMode === 'bw' ? 'bw' : 'clean');

  const handleFilterModeSelect = async (nextFilter: ScanFilterMode) => {
    if (!activePage) return;
    const mappedColor: ColorMode = nextFilter === 'bw' ? 'bw' : 'color';
    if (mappedColor !== colorMode) {
      prevColorModeRef.current = mappedColor;
      onColorModeChange(mappedColor);
    }
    const updatedPage: DocumentPageState = {
      ...activePage,
      filterMode: nextFilter,
      loadedSynced: false,
    };
    updatePageById(activePage.id, () => updatedPage);
    await reprocessPageImage(updatedPage);
    setStatusMessage(
      nextFilter === 'clean'
        ? 'Applied Clean Document mode.'
        : nextFilter === 'original'
          ? 'Applied Color Original mode.'
          : 'Applied High-Contrast B&W mode.'
    );
  };

  const handleRotateActivePage = async (deltaDeg: 90 | 270 = 90) => {
    if (!activePage) return;
    if (sliderTimerRef.current[activePage.id]) {
      window.clearTimeout(sliderTimerRef.current[activePage.id]);
      delete sliderTimerRef.current[activePage.id];
    }
    const nextRot = ((activePage.uprightRotation + deltaDeg) % 360) as 0 | 90 | 180 | 270;
    const seq = (reprocessSeqRef.current[activePage.id] ?? 0) + 1;
    reprocessSeqRef.current[activePage.id] = seq;
    const currentEnhanced = activePage.enhancedImage;
    if (currentEnhanced) {
      const rotated = await rotateImageDataUrl(currentEnhanced, deltaDeg);
      if (reprocessSeqRef.current[activePage.id] !== seq) return;
      updatePageById(activePage.id, (curr) => ({
        ...curr,
        uprightRotation: nextRot,
        enhancedImage: rotated,
        loadedSynced: false,
      }));
      return;
    }
    const updatedPage: DocumentPageState = {
      ...activePage,
      uprightRotation: nextRot,
      loadedSynced: false,
    };
    updatePageById(activePage.id, () => updatedPage);
    await reprocessPageImage(updatedPage);
  };

  const handleExtractActivePageOcr = async () => {
    if (!activePage || !activeSheetImage) return;
    if (!user) {
      setErrorMessage('Sign in with Google to extract text (OCR) with Gemini.');
      await onRequestLogin();
      return;
    }
    const pageId = activePage.id;
    updatePageById(pageId, (curr) => ({ ...curr, extracting: true }));
    setErrorMessage(null);
    setStatusMessage('Extracting text and checking document title...');
    try {
      const payloadImage = await compressForCloudSync(activeSheetImage, 360_000, 1400);
      const token = await user.getIdToken();
      const mimeMatch = payloadImage.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
      const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';

      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 15000);
      const res = await fetch('/api/scan/extract-document', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ imageBase64: payloadImage, mimeType, metaOnly: false }),
      });
      window.clearTimeout(timer);

      const contentType = res.headers.get('content-type') || '';
      if (!res.ok || !contentType.includes('application/json')) {
        const errBody = contentType.includes('application/json')
          ? ((await res.json()) as { error?: string }).error
          : undefined;
        throw new Error(errBody || 'OCR service returned an unexpected response.');
      }

      const data = (await res.json()) as DocumentExtractResponse;
      const suggested =
        data.suggestedTitle?.trim() ||
        data.detectedName?.trim() ||
        extractNameFromText(data.extractedText || '');
      if (suggested && !titleEditedRef.current) {
        setTitle(suggested);
        if (savedIdRef.current) {
          void updateScanJobFields(user.uid, savedIdRef.current, { title: suggested }).catch(() => {});
        }
      }

      updatePageById(pageId, (curr) => ({
        ...curr,
        extractedText: data.extractedText?.trim() || curr.extractedText,
        language: data.detectedLanguage || curr.language,
        documentType: data.documentType || curr.documentType,
        documentSummary: data.documentSummary || curr.documentSummary,
        keyDetails:
          Array.isArray(data.keyDetails) && data.keyDetails.length > 0
            ? data.keyDetails
            : curr.keyDetails,
        extracting: false,
        loadedSynced: false,
      }));
      setStatusMessage(
        data.extractedText?.trim()
          ? 'Text & document insights extracted cleanly.'
          : 'Document insights updated.'
      );
    } catch (err) {
      updatePageById(pageId, (curr) => ({ ...curr, extracting: false }));
      setErrorMessage(err instanceof Error ? err.message : 'Failed to extract OCR text.');
    }
  };

  const handleCopyActiveOcr = async () => {
    if (!activePage?.extractedText.trim()) return;
    try {
      await navigator.clipboard.writeText(activePage.extractedText);
      setOcrCopied(true);
      window.setTimeout(() => setOcrCopied(false), 1800);
    } catch {
      setErrorMessage('Clipboard access was blocked by the browser.');
    }
  };

  const handleCopyActiveInsights = async () => {
    if (!activePage) return;
    const lines: string[] = [];
    if (activePage.documentType) lines.push(`Type: ${activePage.documentType}`);
    if (activePage.documentSummary) lines.push(`Summary: ${activePage.documentSummary}`);
    if (activePage.keyDetails && activePage.keyDetails.length > 0) {
      for (const item of activePage.keyDetails) {
        lines.push(`${item.label}: ${item.value}`);
      }
    }
    if (lines.length === 0) return;
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setDetailsCopied(true);
      window.setTimeout(() => setDetailsCopied(false), 1800);
    } catch {
      setErrorMessage('Clipboard access was blocked by the browser.');
    }
  };

  const scheduleSliderReprocess = (updatedPage: DocumentPageState) => {
    const pageId = updatedPage.id;
    reprocessSeqRef.current[pageId] = (reprocessSeqRef.current[pageId] ?? 0) + 1;
    if (sliderTimerRef.current[pageId]) {
      window.clearTimeout(sliderTimerRef.current[pageId]);
    }
    sliderTimerRef.current[pageId] = window.setTimeout(() => {
      delete sliderTimerRef.current[pageId];
      const latest = liveStateRef.current.pages.find((p) => p.id === pageId) ?? updatedPage;
      void reprocessPageImage(latest);
    }, 120);
  };

  const handleContrastChange = (nextContrast: number) => {
    if (!activePage) return;
    const updatedPage: DocumentPageState = {
      ...activePage,
      contrast: nextContrast,
      loadedSynced: false,
    };
    updatePageById(activePage.id, () => updatedPage);
    scheduleSliderReprocess(updatedPage);
  };

  const handleBrightnessChange = (nextBrightness: number) => {
    if (!activePage) return;
    const updatedPage: DocumentPageState = {
      ...activePage,
      brightness: nextBrightness,
      loadedSynced: false,
    };
    updatePageById(activePage.id, () => updatedPage);
    scheduleSliderReprocess(updatedPage);
  };

  const handlePageScaleChange = (nextScale: number) => {
    if (!activePage) return;
    const clamped = Math.max(50, Math.min(100, Math.round(nextScale)));
    const nextPages = pages.map((p) =>
      p.id === activePage.id ? { ...p, pageScale: clamped } : p
    );
    updatePageById(activePage.id, (curr) => ({ ...curr, pageScale: clamped }));
    if (savedIdRef.current) {
      saveJobPageScales(savedIdRef.current, nextPages.map((p) => p.pageScale ?? 100));
    }
  };

  const handleMovePage = (direction: -1 | 1) => {
    const nextIdx = activePageIndex + direction;
    if (nextIdx < 0 || nextIdx >= pages.length) return;
    setPages((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(activePageIndex, 1);
      copy.splice(nextIdx, 0, item);
      return copy.map((p) => ({ ...p, loadedSynced: false }));
    });
    setActivePageIndex(nextIdx);
  };

  const handleDeleteActivePage = () => {
    if (!activePage) return;
    if (pages.length <= 1) {
      handleReset();
      return;
    }
    setPages((prev) =>
      prev.filter((p) => p.id !== activePage.id).map((p) => ({ ...p, loadedSynced: false }))
    );
    setActivePageIndex((prev) => Math.max(0, Math.min(prev, pages.length - 2)));
    setStatusMessage('Page removed from document.');
  };

  const getPdfPageInputs = () =>
    pages
      .map((p) => ({
        imageData: getPageSheetImage(p) || '',
        extractedText: p.extractedText,
        pageScale: p.pageScale ?? 100,
      }))
      .filter((p) => Boolean(p.imageData) || Boolean(p.extractedText.trim()));

  const lastAutoSyncedImgSigRef = useRef<string>('');
  const loadedSyncedKeyRef = useRef<string>('');

  // Real-time automatic Google account sync whenever pages or settings update
  useEffect(() => {
    if (!draftHydrated || !user || pages.length === 0) return;
    if (savedIdRef.current && isScanDeleted(user.uid, savedIdRef.current)) return;
    const readyPages = pages.every((p) => Boolean(p.enhancedImage));
    if (!readyPages) return;

    const allLoadedSynced = pages.every((p) => p.loadedSynced);
    const imgSig = pages
      .map((p) => {
        const img = p.enhancedImage || '';
        return `${p.id}:${img.length}:${img.slice(-48)}`;
      })
      .join(',');
    const textSig = pages.map((p) => `${p.extractedText.length}:${p.extractedText.slice(-32)}`).join(',');
    const sig = `${user.uid}|${imgSig}|${textSig}|${title}|${colorMode}|${copies}|${pickupCode}`;

    if (allLoadedSynced) {
      const loadedKey = `${user.uid}|${editingJob?.id || savedIdRef.current || ''}|${imgSig}|${textSig}`;
      if (loadedSyncedKeyRef.current !== loadedKey) {
        loadedSyncedKeyRef.current = loadedKey;
        lastAutoSyncedSigRef.current = sig;
        lastCompletedSyncSigRef.current = sig;
        lastAutoSyncedImgSigRef.current = imgSig;
        return;
      }
    } else {
      loadedSyncedKeyRef.current = '';
    }
    if (sig === lastAutoSyncedSigRef.current) return;

    const imageChanged = imgSig !== lastAutoSyncedImgSigRef.current;
    const debounceMs = imageChanged ? 30 : 250;
    let cancelled = false;

    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const r2Pages = pages.map((p) => ({
            imageData: p.enhancedImage || p.rawImage,
            extractedText: p.extractedText,
            language: p.language,
          }));
          if (cancelled) return;

          const firstPage = r2Pages[0];
          if (!firstPage?.imageData) return;
          const combinedTextSnippet = r2Pages
            .map((p) => p.extractedText.trim())
            .filter(Boolean)
            .join('\n\n---\n\n')
            .slice(0, 25000);
          const id =
            savedIdRef.current || `doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          if (isScanDeleted(user.uid, id)) return;
          const expiresAtMs = Date.now() + ONE_HOUR_MS - 30_000;
          const jobPayload: Omit<ScanJob, 'createdAt' | 'updatedAt'> = {
            id,
            ownerId: user.uid,
            title: title.trim() || 'Scanned Document',
            scanType: 'document',
            colorMode,
            pickupCode,
            copies,
            paperSize: 'A4',
            language: pages[0]?.language || firstPage.language || 'Auto-detected',
            extractedText: r2Pages.length === 1 ? firstPage.extractedText : combinedTextSnippet,
            exportMode: DEFAULT_EXPORT_MODE,
            fontSize: DEFAULT_FONT_SIZE,
            lineHeight: DEFAULT_LINE_HEIGHT,
            textAlign: DEFAULT_TEXT_ALIGN,
            frontImageData: firstPage.imageData,
            backImageData: '',
            pageCount: r2Pages.length,
            printStatus: 'ready',
            expiresAtMs,
          };

          lastAutoSyncedSigRef.current = sig;
          lastAutoSyncedImgSigRef.current = imgSig;
          if (!savedIdRef.current) {
            savedIdRef.current = id;
            setSavedId(id);
          }
          saveJobPageScales(id, pages.map((p) => p.pageScale ?? 100));

          // Optimistically publish into Projects immediately while cloud sync runs
          await upsertCachedScanLocally(user.uid, jobPayload as ScanJob, r2Pages);
          onOfflineSaved?.(jobPayload as ScanJob);

          try {
            await upsertProjectJob(jobPayload, r2Pages);
            lastCompletedSyncSigRef.current = sig;
            await removePendingSyncEntry(user.uid, id);
            onOfflineSaved?.(jobPayload as ScanJob);
            const pushKey = `${id}:${r2Pages.length}:${jobPayload.title}`;
            if (lastPushNotifiedKeyRef.current !== pushKey) {
              lastPushNotifiedKeyRef.current = pushKey;
              void notifyScanDevices(user, {
                title: 'Scan Synced Across Devices',
                body: `${jobPayload.title} (${r2Pages.length} ${r2Pages.length === 1 ? 'page' : 'pages'} · Ref ${pickupCode})`,
                scanId: id,
                eventType: 'updated',
                pickupCode,
              });
            }
          } catch (err) {
            console.warn('Document auto-sync deferred to pending queue:', err);
            const compressedPages = await Promise.all(
              r2Pages.map(async (p) => ({
                ...p,
                imageData: await compressForCloudSync(p.imageData),
              }))
            );
            const fallbackPayload = {
              ...jobPayload,
              frontImageData: compressedPages[0]?.imageData || jobPayload.frontImageData,
            };
            await upsertCachedScanLocally(user.uid, fallbackPayload as ScanJob, compressedPages);
            await enqueuePendingSync(user.uid, fallbackPayload, compressedPages);
            onOfflineSaved?.(fallbackPayload as ScanJob);
          }
        } catch (err) {
          console.warn('Document auto-sync preparation failed:', err);
        }
      })();
    }, debounceMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    draftHydrated,
    user,
    pages,
    title,
    colorMode,
    copies,
    pickupCode,
    editingJob?.id,
    onOfflineSaved,
  ]);

  // Register imperative instant-save handler for Back button & Home logo clicks (never blocks UI)
  useEffect(() => {
    if (!onRegisterSaveNow) return;
    onRegisterSaveNow(async () => {
      const snap = liveStateRef.current;
      if (snap.pages.length === 0) return;
      const rawPages = snap.pages.map((p) => ({
        imageData: p.enhancedImage || p.rawImage,
        extractedText: p.extractedText,
        language: p.language,
      }));
      const firstPage = rawPages[0];
      if (!firstPage?.imageData) return;

      const targetUid = snap.user?.uid ?? LOCAL_PROJECTS_UID;
      const id =
        savedIdRef.current || `doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      savedIdRef.current = id;
      setSavedId(id);

      const combinedTextSnippet = rawPages
        .map((p) => p.extractedText.trim())
        .filter(Boolean)
        .join('\n\n---\n\n')
        .slice(0, 25000);
      const jobPayload: Omit<ScanJob, 'createdAt' | 'updatedAt'> = {
        id,
        ownerId: targetUid,
        title: snap.title.trim() || 'Scanned Document',
        scanType: 'document',
        colorMode: colorModeRef.current,
        pickupCode: snap.pickupCode,
        copies: snap.copies,
        paperSize: 'A4',
        language: snap.pages[0]?.language || firstPage.language || 'Auto-detected',
        extractedText: rawPages.length === 1 ? firstPage.extractedText : combinedTextSnippet,
        exportMode: DEFAULT_EXPORT_MODE,
        fontSize: DEFAULT_FONT_SIZE,
        lineHeight: DEFAULT_LINE_HEIGHT,
        textAlign: DEFAULT_TEXT_ALIGN,
        frontImageData: firstPage.imageData,
        backImageData: '',
        pageCount: rawPages.length,
        printStatus: 'ready',
        expiresAtMs: Date.now() + ONE_HOUR_MS - 30_000,
      };

      saveJobPageScales(id, snap.pages.map((p) => p.pageScale ?? 100));
      await Promise.all([
        upsertCachedScanLocally(targetUid, jobPayload as ScanJob, rawPages),
        enqueuePendingSync(targetUid, jobPayload, rawPages),
        clearStudioDraft('document', snap.ownerUid),
      ]);
      onOfflineSaved?.(jobPayload as ScanJob);

      if (snap.user) {
        const signedUser = snap.user;
        void upsertProjectJob(jobPayload, rawPages)
          .then(() => removePendingSyncEntry(signedUser.uid, id))
          .then(() => {
            onOfflineSaved?.(jobPayload as ScanJob);
            void notifyScanDevices(signedUser, {
              title: 'Document Ready',
              body: `${jobPayload.title} (${rawPages.length} ${rawPages.length === 1 ? 'page' : 'pages'} · Ref ${snap.pickupCode})`,
              scanId: id,
              eventType: 'saved',
              pickupCode: snap.pickupCode,
            });
          })
          .catch(() => {
            // Remains in pending queue for automatic background sync
          });
      }
    });
    return () => onRegisterSaveNow(null);
  }, [onOfflineSaved, onRegisterSaveNow]);

  // Allow hardware/browser Back button to dismiss crop modal or retake/add-page camera first
  useEffect(() => {
    if (adjustingPageId) {
      return pushOverlayBackHandler(() => setAdjustingPageId(null));
    }
    if (cameraTarget !== null && pages.length > 0) {
      return pushOverlayBackHandler(() => setCameraTarget(null));
    }
  }, [adjustingPageId, cameraTarget, pages.length]);

  const handleSaveToCloud = async () => {
    if (pages.length === 0 || !activeSheetImage) return;
    if (!user) {
      await onRequestLogin();
      return;
    }
    setSaving(true);
    setErrorMessage(null);
    try {
      const r2Pages = pages.map((p) => ({
        imageData: getPageSheetImage(p) || p.rawImage,
        extractedText: p.extractedText,
        language: p.language,
      }));

      const firstPage = r2Pages[0];
      const combinedTextSnippet = r2Pages
        .map((p) => p.extractedText.trim())
        .filter(Boolean)
        .join('\n\n---\n\n')
        .slice(0, 25000);
      const id = savedId || `doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const expiresAtMs = Date.now() + ONE_HOUR_MS - 30_000;
      const jobPayload: Omit<ScanJob, 'createdAt' | 'updatedAt'> = {
        id,
        ownerId: user.uid,
        title,
        scanType: 'document',
        colorMode,
        pickupCode,
        copies,
        paperSize: 'A4',
        language: activePage?.language || firstPage.language,
        extractedText: pages.length === 1 ? firstPage.extractedText : combinedTextSnippet,
        exportMode: DEFAULT_EXPORT_MODE,
        fontSize: DEFAULT_FONT_SIZE,
        lineHeight: DEFAULT_LINE_HEIGHT,
        textAlign: DEFAULT_TEXT_ALIGN,
        frontImageData: firstPage.imageData,
        backImageData: '',
        pageCount: r2Pages.length,
        printStatus: 'ready',
        expiresAtMs,
      };

      try {
        const isUpdate = Boolean(savedId);
        const currentImgSig = pages
          .map((p) => {
            const img = p.enhancedImage || '';
            return `${p.id}:${img.length}:${img.slice(-48)}`;
          })
          .join(',');
        const currentTextSig = pages.map((p) => `${p.extractedText.length}:${p.extractedText.slice(-32)}`).join(',');
        const currentSig = `${user.uid}|${currentImgSig}|${currentTextSig}|${title}|${colorMode}|${copies}|${pickupCode}`;
        if (!(isUpdate && lastCompletedSyncSigRef.current === currentSig)) {
          await upsertProjectJob(jobPayload, r2Pages);
          lastCompletedSyncSigRef.current = currentSig;
          lastAutoSyncedSigRef.current = currentSig;
        }
        await upsertCachedScanLocally(user.uid, jobPayload as ScanJob, r2Pages);
        saveJobPageScales(id, pages.map((p) => p.pageScale ?? 100));
        await removePendingSyncEntry(user.uid, id);
        await clearStudioDraft('document', ownerUid);
        setSavedId(id);
        setStatusMessage(
          isUpdate
            ? `Updated synced ${r2Pages.length === 1 ? 'document' : `${r2Pages.length}-page document`} in Firebase & Cloudflare R2.`
            : `Saved ${r2Pages.length === 1 ? 'document' : `${r2Pages.length}-page document`} to Firebase & Cloudflare R2. Auto-deletes after 1 hour.`
        );
        onSaved(id, pickupCode);
        void notifyScanDevices(user, {
          title: isUpdate ? 'Document Updated' : 'New Document Ready',
          body: `${jobPayload.title} (${r2Pages.length} ${r2Pages.length === 1 ? 'page' : 'pages'} · Ref ${pickupCode})`,
          scanId: id,
          eventType: isUpdate ? 'updated' : 'saved',
          pickupCode,
        });
      } catch (err) {
        const compressedPages = await Promise.all(
          r2Pages.map(async (p) => ({
            ...p,
            imageData: await compressForCloudSync(p.imageData),
          }))
        );
        const fallbackPayload = {
          ...jobPayload,
          frontImageData: compressedPages[0]?.imageData || jobPayload.frontImageData,
        };
        await upsertCachedScanLocally(user.uid, fallbackPayload as ScanJob, compressedPages);
        await enqueuePendingSync(user.uid, fallbackPayload, compressedPages);
        await clearStudioDraft('document', ownerUid);
        setSavedId(id);
        onOfflineSaved?.(fallbackPayload as ScanJob);
        setStatusMessage('Network unavailable — queued for Cloudflare R2 & Firebase sync (1-hour limit).');
        if (err instanceof Error && err.message.includes('PERMISSION_DENIED')) {
          setErrorMessage(err.message);
        }
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not save document.');
    } finally {
      setSaving(false);
    }
  };

  const handleDownloadPdf = async () => {
    const pdfInputs = getPdfPageInputs();
    if (pdfInputs.length === 0) return;
    setExporting(true);
    setErrorMessage(null);
    const formatLabel = paperFormat === 'letter' ? 'Letter' : 'A4';
    try {
      const pdf = await generateDocumentA4Pdf({
        title,
        pages: pdfInputs,
        exportMode,
        fontSize: DEFAULT_FONT_SIZE,
        lineHeight: DEFAULT_LINE_HEIGHT,
        textAlign: DEFAULT_TEXT_ALIGN,
        colorMode,
        pickupCode,
        paperFormat,
      });
      const url = URL.createObjectURL(pdf.blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = pdf.filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setStatusMessage(
        `Exported ${pdf.filename} (${pdf.pageCount} ${formatLabel} ${pdf.pageCount === 1 ? 'page' : 'pages'}).`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : `Failed to generate ${formatLabel} PDF.`);
    } finally {
      setExporting(false);
    }
  };

  const handleSharePdf = async () => {
    const pdfInputs = getPdfPageInputs();
    if (pdfInputs.length === 0) return;
    setExporting(true);
    setErrorMessage(null);
    const formatLabel = paperFormat === 'letter' ? 'Letter' : 'A4';
    try {
      const pdf = await generateDocumentA4Pdf({
        title,
        pages: pdfInputs,
        exportMode,
        fontSize: DEFAULT_FONT_SIZE,
        lineHeight: DEFAULT_LINE_HEIGHT,
        textAlign: DEFAULT_TEXT_ALIGN,
        colorMode,
        pickupCode,
        paperFormat,
      });
      const file = new File([pdf.blob], pdf.filename, { type: 'application/pdf' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          title: `${title} (${formatLabel} PDF)`,
          text: `Print Reference: ${pickupCode} · ${copies} ${copies === 1 ? 'copy' : 'copies'} · ${pdf.pageCount} ${pdf.pageCount === 1 ? 'page' : 'pages'}`,
          files: [file],
        });
        setStatusMessage(`Shared ${formatLabel} PDF.`);
      } else if (navigator.clipboard) {
        await navigator.clipboard.writeText(
          `${title} — ${formatLabel} PDF (${pdf.pageCount} pages) · Print Ref: ${pickupCode} · ${copies} ${copies === 1 ? 'copy' : 'copies'}`
        );
        const url = URL.createObjectURL(pdf.blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = pdf.filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(url);
        setStatusMessage('Pickup summary copied & PDF downloaded.');
      }
    } catch {
      setStatusMessage('Share cancelled.');
    } finally {
      setExporting(false);
    }
  };

  const handleReset = () => {
    setPages([]);
    setActivePageIndex(0);
    setCameraTarget(null);
    setTitle('Scanned Document');
    setTitleEditedManually(false);
    setSavedId(null);
    lastAutoSyncedSigRef.current = '';
    lastCompletedSyncSigRef.current = '';
    setPickupCode(makePickupCode());
    setStatusMessage(null);
    setErrorMessage(null);
    draftExpiresAtRef.current = undefined;
    void clearStudioDraft('document', ownerUid);
    onClearEditing();
  };

  if (!draftHydrated) {
    return (
      <div className="min-h-[300px] flex items-center justify-center">
        <Loader2 className="w-5 h-5 animate-spin text-slate-400" />
      </div>
    );
  }

  if (pages.length === 0 || cameraTarget !== null) {
    const retakeIndex =
      cameraTarget?.kind === 'retake' ? pages.findIndex((p) => p.id === cameraTarget.pageId) : -1;
    const scannerLabel =
      pages.length === 0
        ? 'Scan Page 1'
        : cameraTarget?.kind === 'retake' && retakeIndex >= 0
          ? `Retake Page ${retakeIndex + 1}`
          : `Add Page ${pages.length + 1}`;

    return (
      <CameraScanner
        mode="document"
        label={scannerLabel}
        getAuthToken={user ? getAuthToken : undefined}
        onCapture={(url, detectedQuad, liveMeta) => void handleCaptureDocument(url, detectedQuad, liveMeta)}
        onCancel={pages.length > 0 ? () => setCameraTarget(null) : onExitScanner}
      />
    );
  }

  const adjustPage = adjustingPageId ? pages.find((p) => p.id === adjustingPageId) ?? null : null;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {adjustPage && (
        <CornerAdjustModal
          rawImageUrl={adjustPage.rawImage}
          initialQuad={adjustPage.quad ?? FULL_QUAD}
          onApply={(nextQ) => void handleApplyCornerAdjust(adjustPage.id, nextQ)}
          onClose={() => setAdjustingPageId(null)}
        />
      )}

      <div className="lg:col-span-6 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              {paperFormat === 'letter' ? 'Letter' : 'A4'} Page {activePageIndex + 1} of {pages.length}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {activeFilterMode === 'bw'
                ? 'High-Contrast B&W'
                : activeFilterMode === 'original'
                  ? 'Color Original'
                  : 'Clean Document'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={pages.length >= 30}
              onClick={() => setCameraTarget({ kind: 'append' })}
              className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-40"
            >
              <FilePlus2 className="w-3.5 h-3.5" />
              <span>Add Page</span>
            </button>

            {activePage && (
              <>
                <button
                  type="button"
                  onClick={() => setAdjustingPageId(activePage.id)}
                  className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1 cursor-pointer"
                >
                  <Crop className="w-3.5 h-3.5" />
                  <span>Corners</span>
                </button>

                <button
                  type="button"
                  title="Rotate left 90°"
                  aria-label="Rotate left 90 degrees"
                  onClick={() => void handleRotateActivePage(270)}
                  className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Left</span>
                </button>

                <button
                  type="button"
                  title="Rotate right 90°"
                  aria-label="Rotate right 90 degrees"
                  onClick={() => void handleRotateActivePage(90)}
                  className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1 cursor-pointer"
                >
                  <RotateCw className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Right</span>
                </button>

                <button
                  type="button"
                  onClick={() => setCameraTarget({ kind: 'retake', pageId: activePage.id })}
                  className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
                >
                  Retake
                </button>
              </>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* 3 Cleanup Filter Modes */}
          <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg text-xs">
            {(
              [
                { id: 'clean', label: 'Clean Doc' },
                { id: 'original', label: 'Color Original' },
                { id: 'bw', label: 'High-Contrast B&W' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => void handleFilterModeSelect(opt.id)}
                className={`px-2.5 py-1.5 font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                  activeFilterMode === opt.id
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1">
            {pages.length > 1 && (
              <>
                <button
                  type="button"
                  disabled={activePageIndex === 0}
                  onClick={() => handleMovePage(-1)}
                  title="Move page earlier"
                  aria-label="Move page earlier"
                  className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-35 cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  disabled={activePageIndex >= pages.length - 1}
                  onClick={() => handleMovePage(1)}
                  title="Move page later"
                  aria-label="Move page later"
                  className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-35 cursor-pointer"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </>
            )}
            <button
              type="button"
              onClick={handleDeleteActivePage}
              title={pages.length > 1 ? 'Delete this page' : 'Discard page and scan again'}
              aria-label="Delete page"
              className="p-1.5 rounded-lg border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <div className="bg-slate-100 dark:bg-slate-950 rounded-xl p-3 sm:p-4 flex justify-center">
          <div
            className={`w-full max-w-[430px] ${
              paperFormat === 'letter' ? 'aspect-[215.9/279.4]' : 'aspect-[210/297]'
            } bg-white rounded-md shadow-sm border border-slate-200 p-0 flex items-center justify-center overflow-hidden`}
          >
            {activeSheetImage ? (
              <div
                className="flex items-center justify-center transition-all duration-150"
                style={{
                  width: `${activePage?.pageScale ?? 100}%`,
                  height: `${activePage?.pageScale ?? 100}%`,
                }}
              >
                <ScanImage
                  src={activeSheetImage}
                  alt={`Enhanced scanned document page ${activePageIndex + 1}`}
                  className="w-full h-full object-contain"
                />
              </div>
            ) : (
              <FileText className="w-10 h-10 text-slate-300" />
            )}
          </div>
        </div>

        {/* Multi-page Thumbnail Strip */}
        <div className="flex items-center gap-2.5 overflow-x-auto pb-1">
          {pages.map((pg, idx) => {
            const thumbSrc = getPageSheetImage(pg);
            const isSelected = idx === activePageIndex;
            return (
              <button
                key={pg.id}
                type="button"
                onClick={() => setActivePageIndex(idx)}
                className={`relative shrink-0 w-14 aspect-[210/297] rounded-lg border-2 overflow-hidden bg-white transition-all cursor-pointer ${
                  isSelected
                    ? 'border-blue-600 ring-2 ring-blue-600/25'
                    : 'border-slate-200 dark:border-slate-700 hover:border-slate-400'
                }`}
              >
                {thumbSrc ? (
                  <ScanImage
                    src={thumbSrc}
                    alt={`Page ${idx + 1}`}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="w-full h-full flex items-center justify-center bg-slate-100">
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400" />
                  </div>
                )}
                <span
                  className={`absolute bottom-1 right-1 px-1.5 py-0.5 text-[10px] font-mono font-semibold rounded ${
                    isSelected ? 'bg-blue-600 text-white' : 'bg-slate-900/75 text-white'
                  }`}
                >
                  {idx + 1}
                </span>
              </button>
            );
          })}

          {pages.length < 30 && (
            <button
              type="button"
              onClick={() => setCameraTarget({ kind: 'append' })}
              className="shrink-0 w-14 aspect-[210/297] rounded-lg border-2 border-dashed border-slate-300 dark:border-slate-700 hover:border-blue-600 dark:hover:border-blue-500 text-slate-500 dark:text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer"
            >
              <FilePlus2 className="w-4 h-4" />
              <span className="text-[10px] font-semibold">Add</span>
            </button>
          )}
        </div>

        {activePage && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-2 border-t border-slate-200 dark:border-slate-800">
            <div className="space-y-1">
              <div className="flex justify-between text-xs text-slate-500 dark:text-slate-400">
                <span className="inline-flex items-center gap-1.5">
                  <Maximize2 className="w-3.5 h-3.5" />
                  Page Fill
                </span>
                <span className="font-mono tabular-nums">
                  {(activePage.pageScale ?? 100) >= 99 ? 'Full (100%)' : `${activePage.pageScale}%`}
                </span>
              </div>
              <input
                type="range"
                min={50}
                max={100}
                step={2}
                value={activePage.pageScale ?? 100}
                onChange={(e) => handlePageScaleChange(Number(e.target.value))}
                className="w-full accent-blue-600 cursor-pointer"
              />
            </div>

            <div className="space-y-1">
              <div className="flex justify-between text-xs text-slate-500 dark:text-slate-400">
                <span className="inline-flex items-center gap-1.5">
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  Text Contrast
                </span>
                <span className="font-mono tabular-nums">{Math.round(activePage.contrast * 100)}%</span>
              </div>
              <input
                type="range"
                min={0.95}
                max={1.85}
                step={0.05}
                value={activePage.contrast}
                onChange={(e) => handleContrastChange(Number(e.target.value))}
                className="w-full accent-blue-600 cursor-pointer"
              />
            </div>

            <div className="space-y-1">
              <div className="flex justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>Paper Brightness</span>
                <span className="font-mono tabular-nums">
                  {activePage.brightness > 0 ? `+${activePage.brightness}` : activePage.brightness}
                </span>
              </div>
              <input
                type="range"
                min={-20}
                max={44}
                step={2}
                value={activePage.brightness}
                onChange={(e) => handleBrightnessChange(Number(e.target.value))}
                className="w-full accent-blue-600 cursor-pointer"
              />
            </div>
          </div>
        )}
      </div>

      <div className="lg:col-span-6 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Document Details & Export
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {pages.length} {pages.length === 1 ? 'page' : 'pages'} ready · {paperFormat === 'letter' ? 'US Letter' : 'A4'} PDF
            </p>
          </div>

          <button
            type="button"
            onClick={handleReset}
            className="text-xs font-medium text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>New Scan</span>
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
          <div className="sm:col-span-2 space-y-1">
            <label htmlFor="doc-title" className="block text-xs font-medium text-slate-600 dark:text-slate-300">
              Document Title
            </label>
            <input
              id="doc-title"
              type="text"
              maxLength={120}
              value={title}
              onChange={(e) => {
                setTitleEditedManually(true);
                setTitle(e.target.value);
              }}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>

          <div className="space-y-1">
            <span className="block text-xs font-medium text-slate-600 dark:text-slate-300">Paper Size</span>
            <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
              <button
                type="button"
                onClick={() => setPaperFormat('a4')}
                className={`py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                  paperFormat === 'a4'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                A4
              </button>
              <button
                type="button"
                onClick={() => setPaperFormat('letter')}
                className={`py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                  paperFormat === 'letter'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                Letter
              </button>
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="doc-copies" className="block text-xs font-medium text-slate-600 dark:text-slate-300">
              Copies
            </label>
            <input
              id="doc-copies"
              type="number"
              min={1}
              max={50}
              value={copies}
              onChange={(e) => setCopies(Math.max(1, Math.min(50, Number(e.target.value) || 1)))}
              className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>
        </div>

        {/* Human-Like Document Understanding & OCR Section */}
        {activePage && (
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 p-3.5 space-y-3">
            {(activePage.documentType ||
              activePage.documentSummary ||
              (activePage.keyDetails && activePage.keyDetails.length > 0)) && (
              <div className="rounded-lg border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-xs font-semibold text-blue-700 dark:text-blue-300">
                      {activePage.documentType || 'Document'}
                    </span>
                    {activePage.language && activePage.language !== 'Auto-detected' && (
                      <span className="text-[11px] text-slate-400 dark:text-slate-500 truncate">
                        · {activePage.language}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyActiveInsights()}
                    className="px-2 py-1 text-[11px] font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1 cursor-pointer shrink-0"
                  >
                    {detailsCopied ? (
                      <Check className="w-3 h-3 text-emerald-500" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    <span>{detailsCopied ? 'Copied' : 'Copy Info'}</span>
                  </button>
                </div>

                {activePage.documentSummary && (
                  <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                    {activePage.documentSummary}
                  </p>
                )}

                {activePage.keyDetails && activePage.keyDetails.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-1.5 pt-1.5 border-t border-slate-100 dark:border-slate-800">
                    {activePage.keyDetails.map((detail, idx) => (
                      <div key={`${detail.label}_${idx}`} className="min-w-0 text-[11px] leading-snug">
                        <span className="font-medium text-slate-500 dark:text-slate-400">
                          {detail.label}:{' '}
                        </span>
                        <span className="text-slate-900 dark:text-slate-100 break-words">
                          {detail.value}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                  OCR Text & Smart Understanding
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {activePage.extracting
                    ? 'Reading document details...'
                    : activePage.language && activePage.language !== 'Auto-detected'
                      ? `Detected: ${activePage.language}`
                      : 'Extract full text & key fields from this page'}
                </p>
              </div>

              <div className="flex items-center gap-1.5">
                {activePage.extractedText.trim() && (
                  <button
                    type="button"
                    onClick={() => void handleCopyActiveOcr()}
                    className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1 cursor-pointer"
                  >
                    {ocrCopied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{ocrCopied ? 'Copied' : 'Copy'}</span>
                  </button>
                )}

                <button
                  type="button"
                  disabled={!activeSheetImage || activePage.extracting}
                  onClick={() => void handleExtractActivePageOcr()}
                  className="px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/50 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {activePage.extracting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" />
                  )}
                  <span>{activePage.extractedText.trim() ? 'Re-extract OCR' : 'Extract Text (OCR)'}</span>
                </button>
              </div>
            </div>

            {(activePage.extractedText.trim() || exportMode !== 'image') && (
              <div className="space-y-2">
                <textarea
                  rows={4}
                  value={activePage.extractedText}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    updatePageById(activePage.id, (curr) => ({
                      ...curr,
                      extractedText: nextVal,
                      loadedSynced: false,
                    }));
                  }}
                  placeholder="Extracted OCR text will appear here..."
                  className="w-full px-3 py-2 text-xs leading-relaxed rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600 resize-y"
                />

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="text-slate-500 dark:text-slate-400">PDF Includes:</span>
                  <div className="grid grid-cols-3 gap-1 p-0.5 bg-slate-200/70 dark:bg-slate-800 rounded-lg">
                    {(
                      [
                        { id: 'image', label: 'Pages Only' },
                        { id: 'both', label: 'Pages + OCR' },
                        { id: 'text', label: 'OCR Only' },
                      ] as const
                    ).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => setExportMode(m.id)}
                        className={`px-2 py-1 text-[11px] font-medium rounded-md transition-colors cursor-pointer ${
                          exportMode === m.id
                            ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {errorMessage && (
          <p className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-lg px-3 py-2">
            {errorMessage}
          </p>
        )}

        {statusMessage && (
          <p className="text-xs text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 rounded-lg px-3 py-2">
            {statusMessage}
          </p>
        )}

        <div className="space-y-2.5 pt-2">
          <button
            type="button"
            disabled={!activeSheetImage || saving}
            onClick={() => void handleSaveToCloud()}
            className="w-full min-h-[44px] px-4 py-2.5 text-sm font-semibold rounded-xl bg-blue-600 text-white hover:bg-blue-700 transition-colors inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {saving ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : user ? (
              <CloudUpload className="w-4 h-4" />
            ) : (
              <LogIn className="w-4 h-4" />
            )}
            <span>
              {!user
                ? 'Sign in with Google to Sync (1h)'
                : savedId
                  ? 'Update Synced Document (1h TTL)'
                  : 'Save & Sync to R2 (1h)'}
            </span>
          </button>

          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              disabled={pages.length === 0 || exporting}
              onClick={() => void handleDownloadPdf()}
              className="min-h-[44px] px-4 py-2.5 text-sm font-medium rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90 transition-opacity inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Download className="w-4 h-4" />
              <span>
                Export {paperFormat === 'letter' ? 'Letter' : 'A4'} PDF
                {pages.length > 1 ? ` (${pages.length}p)` : ''}
              </span>
            </button>

            <button
              type="button"
              disabled={pages.length === 0 || exporting}
              onClick={() => void handleSharePdf()}
              className="min-h-[44px] px-4 py-2.5 text-sm font-medium rounded-xl border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Share2 className="w-4 h-4" />
              <span>Share PDF</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
