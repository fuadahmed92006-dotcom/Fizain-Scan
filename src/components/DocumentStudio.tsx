import { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  ChevronLeft,
  ChevronRight,
  CloudUpload,
  Crop,
  Download,
  FilePlus2,
  FileText,
  HardDrive,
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
  DocumentBlock,
  DocumentExtractResponse,
  DocumentVerifyResponse,
  ExportMode,
  ScanJob,
  TextAlignMode,
} from '../types';
import { CameraScanner, type LiveCaptureMeta } from './CameraScanner';
import { CornerAdjustModal } from './CornerAdjustModal';
import {
  compressForCloudSync,
  detectQuadFromImageUrl,
  processAndEnhanceScan,
  regenerateDetailedPlainDocument,
  renderStructuredDocumentImage,
  repairDocumentPageFromVerifyBox,
} from '../lib/imageProcessor';
import {
  refineQuadWithBoundingBox,
  type QuadPoints,
} from '../lib/perspectiveScanner';
import { generateDocumentA4Pdf } from '../lib/pdfGenerator';
import { notifyScanDevices } from '../lib/webPush';
import {
  getDriveAccessToken,
  getScanDocumentPages,
  updateScanJobFields,
  uploadPdfToGoogleDrive,
  upsertProjectJob,
} from '../lib/firebase';
import { extractNameFromText } from '../lib/nameExtractor';
import {
  clearStudioDraft,
  enqueuePendingSync,
  loadJobPageScales,
  LOCAL_PROJECTS_UID,
  loadStudioDraft,
  removePendingSyncEntry,
  saveJobPageScales,
  saveStudioDraft,
  TWO_HOURS_MS,
  upsertCachedScanLocally,
} from '../lib/localDraftStore';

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
  layoutBlocks: DocumentBlock[];
  regeneratedImage: string | null;
  pageSourceMode: 'regenerated' | 'photo';
  quad: QuadPoints | null;
  boundingBox: BoundingBox;
  uprightRotation: 0 | 90 | 180 | 270;
  extractedText: string;
  language: string;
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

interface DocumentDraftPayload {
  pages: DocumentPageState[];
  activePageIndex: number;
  title: string;
  titleEditedManually: boolean;
  colorMode?: ColorMode;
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
  const [draftHydrated, setDraftHydrated] = useState(Boolean(editingJob));
  const [pages, setPages] = useState<DocumentPageState[]>([]);
  const [activePageIndex, setActivePageIndex] = useState(0);
  const [cameraTarget, setCameraTarget] = useState<CameraTarget | null>(null);
  const [adjustingPageId, setAdjustingPageId] = useState<string | null>(null);

  const [title, setTitle] = useState('Scanned Document');
  const [titleEditedManually, setTitleEditedManually] = useState(false);
  const [exportMode, setExportMode] = useState<ExportMode>('image');
  const [fontSize, setFontSize] = useState(12);
  const [lineHeight, setLineHeight] = useState(1.5);
  const [textAlign, setTextAlign] = useState<TextAlignMode>('left');
  const [copies, setCopies] = useState(1);

  const [previewTab, setPreviewTab] = useState<'scan' | 'text'>('scan');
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
  const lastPushNotifiedKeyRef = useRef<string>('');
  const liveStateRef = useRef({
    user,
    ownerUid,
    pages,
    title,
    exportMode,
    fontSize,
    lineHeight,
    textAlign,
    copies,
    pickupCode,
  });

  useEffect(() => {
    liveStateRef.current = {
      user,
      ownerUid,
      pages,
      title,
      exportMode,
      fontSize,
      lineHeight,
      textAlign,
      copies,
      pickupCode,
    };
  }, [user, ownerUid, pages, title, exportMode, fontSize, lineHeight, textAlign, copies, pickupCode]);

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
    let cancelled = false;
    void loadStudioDraft<DocumentDraftPayload>('document', ownerUid)
      .then((res) => {
        if (cancelled || !res) return;
        const d = res.data;
        draftExpiresAtRef.current = res.expiresAtMs;
        if (Array.isArray(d.pages) && d.pages.length > 0) {
          setPages(d.pages.map((p) => ({ ...p, pageScale: p.pageScale ?? 100, extracting: false })));
          setActivePageIndex(Math.max(0, Math.min(d.pages.length - 1, d.activePageIndex || 0)));
          setTitle(d.title || 'Scanned Document');
          setTitleEditedManually(Boolean(d.titleEditedManually));
          setExportMode(d.exportMode || 'image');
          setFontSize(d.fontSize || 12);
          setLineHeight(d.lineHeight || 1.5);
          setTextAlign(d.textAlign || 'left');
          setCopies(d.copies || 1);
          setPickupCode(d.pickupCode || makePickupCode());
          setSavedId(d.savedId || null);
          setStatusMessage(`Restored ${d.pages.length}-page scan (saved for 2 hours).`);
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
        exportMode,
        fontSize,
        lineHeight,
        textAlign,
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
    exportMode,
    fontSize,
    lineHeight,
    textAlign,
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
    setTitle(editingJob.title);
    setExportMode(editingJob.exportMode);
    setFontSize(editingJob.fontSize);
    setLineHeight(editingJob.lineHeight);
    setTextAlign(editingJob.textAlign);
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
      layoutBlocks: [],
      regeneratedImage: null,
      pageSourceMode: 'photo',
      quad: null,
      boundingBox: { ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 },
      uprightRotation: 0,
      extractedText: editingJob.extractedText,
      language: editingJob.language,
      contrast: 1.18,
      brightness: 2,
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
                layoutBlocks: [],
                regeneratedImage: null,
                pageSourceMode: 'photo',
                quad: null,
                boundingBox: { ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 },
                uprightRotation: 0,
                extractedText: sp.extractedText,
                language: sp.language || editingJob.language,
                contrast: 1.18,
                brightness: 2,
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

  // Re-render all pages cleanly whenever global colorMode switches
  const prevColorModeRef = useRef<ColorMode>(colorMode);
  useEffect(() => {
    if (prevColorModeRef.current === colorMode) return;
    prevColorModeRef.current = colorMode;
    if (pages.length === 0) return;

    let cancelled = false;
    void (async () => {
      const updated = await Promise.all(
        pages.map(async (p) => {
          const nextEnhanced = await processAndEnhanceScan(p.rawImage, {
            quad: p.quad,
            boundingBox: p.boundingBox,
            uprightRotation: p.uprightRotation,
            disableAutoTurn: true,
            colorMode,
            scanType: 'document',
            contrast: p.contrast,
            brightness: p.brightness,
          });
          const nextWhitePage = await regenerateDetailedPlainDocument(
            nextEnhanced,
            colorMode,
            p.contrast,
            p.brightness
          );
          return {
            ...p,
            enhancedImage: nextEnhanced,
            regeneratedImage: nextWhitePage,
            pageSourceMode: p.pageSourceMode,
            loadedSynced: false,
          };
        })
      );
      if (!cancelled) {
        setPages(updated);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [colorMode, pages]);

  const updatePageById = useCallback((pageId: string, updater: (prev: DocumentPageState) => DocumentPageState) => {
    setPages((prev) => prev.map((p) => (p.id === pageId ? updater(p) : p)));
  }, []);

  const reprocessPageImage = useCallback(
    async (page: DocumentPageState) => {
      const activeMode = colorModeRef.current;
      const nextEnhanced = await processAndEnhanceScan(page.rawImage, {
        quad: page.quad,
        boundingBox: page.boundingBox,
        uprightRotation: page.uprightRotation,
        disableAutoTurn: true,
        colorMode: activeMode,
        scanType: 'document',
        contrast: page.contrast,
        brightness: page.brightness,
      });
      const nextWhitePage = await regenerateDetailedPlainDocument(
        nextEnhanced,
        activeMode,
        page.contrast,
        page.brightness
      );
      updatePageById(page.id, (curr) => ({
        ...curr,
        enhancedImage: nextEnhanced,
        regeneratedImage: nextWhitePage,
        pageSourceMode: curr.pageSourceMode,
        loadedSynced: false,
      }));
    },
    [updatePageById]
  );

  const getAuthToken = useCallback(async () => {
    if (!user) return null;
    return user.getIdToken();
  }, [user]);

  const verifyAndRepairWhitePage = useCallback(
    async (
      pageId: string,
      rawImageUrl: string,
      candidateWhitePage: string,
      quad: QuadPoints | null,
      boundingBox: BoundingBox,
      currentOrient: 0 | 90 | 180 | 270
    ) => {
      if (!user) return;
      try {
        const token = await user.getIdToken();
        const payloadImage = await compressForCloudSync(candidateWhitePage, 950_000);
        const mimeMatch = payloadImage.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
        const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';

        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 7500);
        const driveToken = getDriveAccessToken();
        const vHeaders: Record<string, string> = {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        };
        if (driveToken) {
          vHeaders['X-Drive-Access-Token'] = driveToken;
        }
        const vRes = await fetch('/api/scan/verify-document', {
          method: 'POST',
          signal: controller.signal,
          headers: vHeaders,
          body: JSON.stringify({ imageBase64: payloadImage, mimeType }),
        });
        window.clearTimeout(timer);

        const vType = vRes.headers.get('content-type') || '';
        if (!vRes.ok || !vType.includes('application/json')) return;
        const vData = (await vRes.json()) as DocumentVerifyResponse;

        if (vData.isClear) {
          setStatusMessage(`Verified clear · ${vData.summary || 'White page ready.'}`);
          return;
        }

        const box = vData.cleanContentBox;
        const hasTightTrim =
          box.xmax - box.xmin >= 280 &&
          box.ymax - box.ymin >= 280 &&
          (box.ymin >= 6 || box.xmin >= 6 || box.ymax <= 994 || box.xmax <= 994);
        const fixOrient: 0 | 90 | 180 | 270 =
          vData.orientationDegrees === 90 ||
          vData.orientationDegrees === 180 ||
          vData.orientationDegrees === 270
            ? vData.orientationDegrees
            : 0;

        let workingWhitePage = candidateWhitePage;
        if (vData.fixStrategy === 'reprocess_gentle') {
          const gentleEnhanced = await processAndEnhanceScan(rawImageUrl, {
            quad,
            boundingBox,
            uprightRotation: currentOrient,
            disableAutoTurn: true,
            colorMode: colorModeRef.current,
            scanType: 'document',
            contrast: 1.06,
            brightness: 6,
          });
          workingWhitePage = await regenerateDetailedPlainDocument(
            gentleEnhanced,
            colorModeRef.current,
            1.06,
            6
          );
          updatePageById(pageId, (curr) => ({
            ...curr,
            enhancedImage: gentleEnhanced,
            contrast: 1.06,
            brightness: 6,
          }));
        }

        const effectiveBox = hasTightTrim
          ? box
          : { ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 };

        const repaired = await repairDocumentPageFromVerifyBox(
          workingWhitePage,
          effectiveBox,
          fixOrient,
          colorModeRef.current
        );

        const nextTotalOrient = ((currentOrient + fixOrient) % 360) as 0 | 90 | 180 | 270;
        updatePageById(pageId, (curr) => ({
          ...curr,
          uprightRotation: nextTotalOrient,
          regeneratedImage: repaired,
          loadedSynced: false,
        }));

        if (vData.fixStrategy === 'retake_recommended') {
          setStatusMessage('Cleaned page margins · Photo looks blurry, tap Retake if needed.');
        } else {
          setStatusMessage(`Auto-verified & fixed: ${vData.summary}`);
        }
      } catch {
        // Verification unavailable or timed out cleanly
      }
    },
    [updatePageById, user]
  );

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

    const basePage: DocumentPageState = {
      id: pageId,
      rawImage: dataUrl,
      enhancedImage: null,
      layoutBlocks: [],
      regeneratedImage: null,
      pageSourceMode: 'regenerated',
      quad: detectedQuad,
      boundingBox: fullBox,
      uprightRotation: initialOrient,
      extractedText: immediateText,
      language: 'Auto-detected',
      contrast: 1.18,
      brightness: 2,
      pageScale: 100,
      extracting: Boolean(user),
      loadedSynced: false,
    };

    setCameraTarget(null);
    setErrorMessage(null);
    setPreviewTab('scan');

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
        exportMode,
        fontSize,
        lineHeight,
        textAlign,
        copies,
        pickupCode,
        savedId,
      } satisfies DocumentDraftPayload,
      draftExpiresAtRef.current,
      ownerUid
    ).then((exp) => {
      draftExpiresAtRef.current = exp;
    });

    try {
      // Stage 1: Straighten perspective & crop outer background with crisp edge check
      const resolvedQuad = detectedQuad ?? (await detectQuadFromImageUrl(dataUrl, 'document'));
      const enhanced = await processAndEnhanceScan(dataUrl, {
        quad: resolvedQuad,
        boundingBox: fullBox,
        uprightRotation: initialOrient,
        disableAutoTurn: true,
        colorMode: colorModeRef.current,
        scanType: 'document',
        contrast: 1.18,
        brightness: 2,
      });
      // Stage 2: Extract paper contents cleanly without paper onto pure #ffffff white page
      const whitePage = await regenerateDetailedPlainDocument(
        enhanced,
        colorModeRef.current,
        1.18,
        2
      );

      updatePageById(pageId, (curr) => ({
        ...curr,
        quad: resolvedQuad,
        uprightRotation: initialOrient,
        enhancedImage: enhanced,
        regeneratedImage: whitePage,
        pageSourceMode: 'regenerated',
        loadedSynced: false,
      }));
      setStatusMessage('Document captured, edges cleaned, and contents placed on pure white page.');

      // Flush crisp single-pass page to draft store immediately
      const nextPagesSnapshot = retakeTargetId
        ? pages.map((p) =>
            p.id === retakeTargetId
              ? {
                  ...basePage,
                  quad: resolvedQuad,
                  enhancedImage: enhanced,
                  regeneratedImage: whitePage,
                  pageSourceMode: 'regenerated' as const,
                }
              : p
          )
        : [
            ...pages,
            {
              ...basePage,
              quad: resolvedQuad,
              enhancedImage: enhanced,
              regeneratedImage: whitePage,
              pageSourceMode: 'regenerated' as const,
            },
          ];
      void saveStudioDraft(
        'document',
        {
          pages: nextPagesSnapshot,
          activePageIndex: idxSnapshot,
          title,
          titleEditedManually,
          colorMode: colorModeRef.current,
          exportMode,
          fontSize,
          lineHeight,
          textAlign,
          copies,
          pickupCode,
          savedId,
        } satisfies DocumentDraftPayload,
        draftExpiresAtRef.current,
        ownerUid
      ).then((exp) => {
        draftExpiresAtRef.current = exp;
      });

      // Stage 3: OCR text extraction, strict post-warp edge verification & orientation check
      if (user) {
        void (async () => {
          try {
            const payloadImage = await compressForCloudSync(enhanced, 1_400_000);
            const controller = new AbortController();
            const timer = window.setTimeout(() => controller.abort(), 9000);
            const token = await user.getIdToken();
            const mimeMatch = payloadImage.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
            const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';

            const driveToken = getDriveAccessToken();
            const extractHeaders: Record<string, string> = {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            };
            if (driveToken) {
              extractHeaders['X-Drive-Access-Token'] = driveToken;
            }

            const res = await fetch('/api/scan/extract-document', {
              method: 'POST',
              signal: controller.signal,
              headers: extractHeaders,
              body: JSON.stringify({ imageBase64: payloadImage, mimeType }),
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

              let finalQuad = resolvedQuad;
              let trimmedByAi = false;
              if (resolvedQuad && data.boundingBox) {
                const b = data.boundingBox;
                const trimsEdge = b.ymin >= 4 || b.xmin >= 4 || b.ymax <= 996 || b.xmax <= 996;
                const saneSpan = b.xmax - b.xmin >= 520 && b.ymax - b.ymin >= 520;
                if (trimsEdge && saneSpan) {
                  finalQuad = refineQuadWithBoundingBox(resolvedQuad, b, initialOrient, false);
                  trimmedByAi = true;
                }
              }

              const nextBox = !finalQuad && data.boundingBox ? data.boundingBox : fullBox;

              let finalEnhanced = enhanced;
              let finalWhitePage = whitePage;
              if ((!finalQuad && data.boundingBox) || trimmedByAi || deltaOrient !== 0) {
                finalEnhanced = await processAndEnhanceScan(dataUrl, {
                  quad: finalQuad,
                  boundingBox: nextBox,
                  uprightRotation: totalOrient,
                  disableAutoTurn: true,
                  colorMode: colorModeRef.current,
                  scanType: 'document',
                  contrast: 1.18,
                  brightness: 2,
                });
                finalWhitePage = await regenerateDetailedPlainDocument(
                  finalEnhanced,
                  colorModeRef.current,
                  1.18,
                  2
                );
              }

              const extractedName =
                data.detectedName?.trim() ||
                extractNameFromText(data.extractedText || '') ||
                data.suggestedTitle?.trim();
              if (extractedName && !titleEditedRef.current) {
                setTitle(extractedName);
                if (savedIdRef.current) {
                  void updateScanJobFields(user.uid, savedIdRef.current, { title: extractedName }).catch(() => {});
                }
              }

              const nextBlocks = Array.isArray(data.blocks) ? data.blocks : [];
              const nextText = data.extractedText || immediateText;

              updatePageById(pageId, (curr) => ({
                ...curr,
                quad: finalQuad,
                boundingBox: nextBox,
                uprightRotation: totalOrient,
                enhancedImage: finalEnhanced,
                regeneratedImage: finalWhitePage,
                pageSourceMode: curr.pageSourceMode,
                language: data.detectedLanguage || curr.language,
                extractedText: nextText,
                layoutBlocks: nextBlocks,
                extracting: false,
                loadedSynced: false,
              }));

              setStatusMessage(`Ready · Inspecting & finalizing white page (${data.detectedLanguage})...`);
              await verifyAndRepairWhitePage(
                pageId,
                dataUrl,
                finalWhitePage,
                finalQuad,
                nextBox,
                totalOrient
              );
            } else {
              updatePageById(pageId, (curr) => ({ ...curr, extracting: false }));
              await verifyAndRepairWhitePage(
                pageId,
                dataUrl,
                whitePage,
                resolvedQuad,
                fullBox,
                initialOrient
              );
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
    const target = pages.find((p) => p.id === pageId);
    if (!target) return;
    const enhanced = await processAndEnhanceScan(target.rawImage, {
      quad: nextQuad,
      uprightRotation: target.uprightRotation,
      disableAutoTurn: true,
      colorMode,
      scanType: 'document',
      contrast: target.contrast,
      brightness: target.brightness,
    });
    const whitePage = await regenerateDetailedPlainDocument(
      enhanced,
      colorMode,
      target.contrast,
      target.brightness
    );
    updatePageById(pageId, (curr) => ({
      ...curr,
      quad: nextQuad,
      enhancedImage: enhanced,
      regeneratedImage: whitePage,
      pageSourceMode: 'regenerated',
      loadedSynced: false,
    }));
    setStatusMessage('Perspective corners applied · Verifying clarity...');
    void verifyAndRepairWhitePage(
      pageId,
      target.rawImage,
      whitePage,
      nextQuad,
      target.boundingBox,
      target.uprightRotation
    );
  };

  const getPageSheetImage = (page: DocumentPageState | null): string | null => {
    if (!page) return null;
    return page.pageSourceMode === 'regenerated' && page.regeneratedImage
      ? page.regeneratedImage
      : page.enhancedImage;
  };

  const activeSheetImage = getPageSheetImage(activePage);

  const handleRotateActivePage = async () => {
    if (!activePage) return;
    const nextRot = ((activePage.uprightRotation + 90) % 360) as 0 | 90 | 180 | 270;
    const updatedPage: DocumentPageState = {
      ...activePage,
      uprightRotation: nextRot,
      loadedSynced: false,
    };
    updatePageById(activePage.id, () => updatedPage);
    setPreviewTab('scan');
    await reprocessPageImage(updatedPage);
  };

  const handleContrastChange = (nextContrast: number) => {
    if (!activePage) return;
    const updatedPage: DocumentPageState = {
      ...activePage,
      contrast: nextContrast,
      loadedSynced: false,
    };
    updatePageById(activePage.id, () => updatedPage);
    void reprocessPageImage(updatedPage);
  };

  const handleBrightnessChange = (nextBrightness: number) => {
    if (!activePage) return;
    const updatedPage: DocumentPageState = {
      ...activePage,
      brightness: nextBrightness,
      loadedSynced: false,
    };
    updatePageById(activePage.id, () => updatedPage);
    void reprocessPageImage(updatedPage);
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
    if (pages.length <= 1 || !activePage) return;
    setPages((prev) =>
      prev.filter((p) => p.id !== activePage.id).map((p) => ({ ...p, loadedSynced: false }))
    );
    setActivePageIndex((prev) => Math.max(0, Math.min(prev, pages.length - 2)));
    setStatusMessage('Page removed from document.');
  };

  const handleRegeneratePage = async () => {
    if (!activePage) return;
    const baseClean =
      activePage.enhancedImage ||
      (await processAndEnhanceScan(activePage.rawImage, {
        quad: activePage.quad,
        boundingBox: activePage.boundingBox,
        uprightRotation: activePage.uprightRotation,
        disableAutoTurn: true,
        colorMode,
        scanType: 'document',
        contrast: activePage.contrast,
        brightness: activePage.brightness,
      }));
    const regen =
      activePage.layoutBlocks.length > 0 || activePage.extractedText.trim().length > 0
        ? renderStructuredDocumentImage(
            activePage.layoutBlocks,
            colorMode,
            activePage.extractedText
          )
        : await regenerateDetailedPlainDocument(
            baseClean,
            colorMode,
            activePage.contrast,
            activePage.brightness
          );
    updatePageById(activePage.id, (curr) => ({
      ...curr,
      enhancedImage: baseClean,
      regeneratedImage: regen,
      pageSourceMode: 'regenerated',
      loadedSynced: false,
    }));
    setPreviewTab('scan');
    setStatusMessage(`Generated crisp typeset A4 Page ${activePageIndex + 1}.`);
  };

  const getPdfPageInputs = () =>
    pages
      .map((p) => ({
        imageData: getPageSheetImage(p) || '',
        extractedText: p.extractedText,
        pageScale: p.pageScale ?? 100,
      }))
      .filter((p) => Boolean(p.imageData) || Boolean(p.extractedText.trim()));

  // Real-time automatic Google account sync whenever pages or settings update
  useEffect(() => {
    if (!draftHydrated || !user || pages.length === 0) return;
    const readyPages = pages.every((p) => Boolean(p.regeneratedImage || p.enhancedImage));
    if (!readyPages) return;

    const allLoadedSynced = pages.every((p) => p.loadedSynced);
    const sig = `${user.uid}|${savedId || ''}|${pages
      .map(
        (p) =>
          `${p.id}:${p.enhancedImage?.length || 0}:${p.regeneratedImage?.length || 0}:${p.pageSourceMode}:${p.extractedText.length}`
      )
      .join(',')}|${title}|${colorMode}|${exportMode}|${fontSize}|${lineHeight}|${textAlign}|${copies}`;

    if (allLoadedSynced) {
      lastAutoSyncedSigRef.current = sig;
      return;
    }
    if (sig === lastAutoSyncedSigRef.current) return;

    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const compressedPages = await Promise.all(
            pages.map(async (p) => {
              const img =
                p.pageSourceMode === 'regenerated' && p.regeneratedImage
                  ? p.regeneratedImage
                  : p.enhancedImage || p.rawImage;
              const compressed = await compressForCloudSync(img);
              return {
                imageData: compressed,
                extractedText: p.extractedText,
                language: p.language,
              };
            })
          );

          const firstPage = compressedPages[0];
          if (!firstPage?.imageData) return;
          const combinedTextSnippet = compressedPages
            .map((p) => p.extractedText.trim())
            .filter(Boolean)
            .join('\n\n---\n\n')
            .slice(0, 25000);
          const id =
            savedIdRef.current || `doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          const expiresAtMs = Date.now() + TWO_HOURS_MS - 10_000;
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
            extractedText: compressedPages.length === 1 ? firstPage.extractedText : combinedTextSnippet,
            exportMode,
            fontSize,
            lineHeight,
            textAlign,
            frontImageData: firstPage.imageData,
            backImageData: '',
            pageCount: compressedPages.length,
            printStatus: 'ready',
            expiresAtMs,
          };

          lastAutoSyncedSigRef.current = sig;
          if (!savedIdRef.current) {
            savedIdRef.current = id;
            setSavedId(id);
          }
          saveJobPageScales(id, pages.map((p) => p.pageScale ?? 100));

          try {
            await upsertProjectJob(jobPayload, compressedPages);
            await removePendingSyncEntry(user.uid, id);
            const pushKey = `${id}:${compressedPages.length}:${jobPayload.title}`;
            if (lastPushNotifiedKeyRef.current !== pushKey) {
              lastPushNotifiedKeyRef.current = pushKey;
              void notifyScanDevices(user, {
                title: 'Scan Synced Across Devices',
                body: `${jobPayload.title} (${compressedPages.length} ${compressedPages.length === 1 ? 'page' : 'pages'} · Ref ${pickupCode})`,
                scanId: id,
                eventType: 'updated',
                pickupCode,
              });
            }
          } catch {
            await upsertCachedScanLocally(user.uid, jobPayload as ScanJob, compressedPages);
            await enqueuePendingSync(user.uid, jobPayload, compressedPages);
          }
        } catch {
          // Will retry on next change
        }
      })();
    }, 1000);

    return () => window.clearTimeout(timer);
  }, [
    draftHydrated,
    user,
    pages,
    title,
    colorMode,
    exportMode,
    fontSize,
    lineHeight,
    textAlign,
    copies,
    pickupCode,
    savedId,
  ]);

  // Register imperative instant-save handler for Back button & Home logo clicks
  useEffect(() => {
    if (!onRegisterSaveNow) return;
    onRegisterSaveNow(async () => {
      const snap = liveStateRef.current;
      if (snap.pages.length === 0) return;
      const compressedPages = await Promise.all(
        snap.pages.map(async (p) => {
          const img =
            p.pageSourceMode === 'regenerated' && p.regeneratedImage
              ? p.regeneratedImage
              : p.enhancedImage || p.rawImage;
          const compressed = await compressForCloudSync(img);
          return {
            imageData: compressed,
            extractedText: p.extractedText,
            language: p.language,
          };
        })
      );
      const firstPage = compressedPages[0];
      if (!firstPage?.imageData) return;

      const targetUid = snap.user?.uid ?? LOCAL_PROJECTS_UID;
      const id =
        savedIdRef.current || `doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      savedIdRef.current = id;
      setSavedId(id);

      const combinedTextSnippet = compressedPages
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
        extractedText: compressedPages.length === 1 ? firstPage.extractedText : combinedTextSnippet,
        exportMode: snap.exportMode,
        fontSize: snap.fontSize,
        lineHeight: snap.lineHeight,
        textAlign: snap.textAlign,
        frontImageData: firstPage.imageData,
        backImageData: '',
        pageCount: compressedPages.length,
        printStatus: 'ready',
        expiresAtMs: Date.now() + TWO_HOURS_MS - 10_000,
      };

      await upsertCachedScanLocally(targetUid, jobPayload as ScanJob, compressedPages);
      saveJobPageScales(id, snap.pages.map((p) => p.pageScale ?? 100));
      if (snap.user) {
        try {
          await upsertProjectJob(jobPayload, compressedPages);
          await removePendingSyncEntry(snap.user.uid, id);
          void notifyScanDevices(snap.user, {
            title: 'Document Ready',
            body: `${jobPayload.title} (${compressedPages.length} ${compressedPages.length === 1 ? 'page' : 'pages'} · Ref ${snap.pickupCode})`,
            scanId: id,
            eventType: 'saved',
            pickupCode: snap.pickupCode,
          });
        } catch {
          await enqueuePendingSync(snap.user.uid, jobPayload, compressedPages);
        }
      } else {
        await enqueuePendingSync(targetUid, jobPayload, compressedPages);
      }
      await clearStudioDraft('document', snap.ownerUid);
      onOfflineSaved?.(jobPayload as ScanJob);
    });
    return () => onRegisterSaveNow(null);
  }, [onOfflineSaved, onRegisterSaveNow]);

  const handleSaveToCloud = async () => {
    if (pages.length === 0 || !activeSheetImage) return;
    if (!user) {
      await onRequestLogin();
      return;
    }
    setSaving(true);
    setErrorMessage(null);
    try {
      const compressedPages = await Promise.all(
        pages.map(async (p) => {
          const img = getPageSheetImage(p) || p.rawImage;
          const compressed = await compressForCloudSync(img);
          return {
            imageData: compressed,
            extractedText: p.extractedText,
            language: p.language,
          };
        })
      );

      const firstPage = compressedPages[0];
      const combinedTextSnippet = compressedPages
        .map((p) => p.extractedText.trim())
        .filter(Boolean)
        .join('\n\n---\n\n')
        .slice(0, 25000);
      const id = savedId || `doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const expiresAtMs = Date.now() + TWO_HOURS_MS - 10_000;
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
        exportMode,
        fontSize,
        lineHeight,
        textAlign,
        frontImageData: firstPage.imageData,
        backImageData: '',
        pageCount: compressedPages.length,
        printStatus: 'ready',
        expiresAtMs,
      };

      try {
        const isUpdate = Boolean(savedId);
        await upsertProjectJob(jobPayload, compressedPages);
        await upsertCachedScanLocally(user.uid, jobPayload as ScanJob, compressedPages);
        saveJobPageScales(id, pages.map((p) => p.pageScale ?? 100));
        await removePendingSyncEntry(user.uid, id);
        await clearStudioDraft('document', ownerUid);
        setSavedId(id);
        setStatusMessage(
          isUpdate
            ? `Updated synced ${compressedPages.length === 1 ? 'document' : `${compressedPages.length}-page document`} in Projects.`
            : `Saved ${compressedPages.length === 1 ? 'document' : `${compressedPages.length}-page document`} to Projects. Synced for 2 hours.`
        );
        onSaved(id, pickupCode);
        void notifyScanDevices(user, {
          title: isUpdate ? 'Document Updated' : 'New Document Ready',
          body: `${jobPayload.title} (${compressedPages.length} ${compressedPages.length === 1 ? 'page' : 'pages'} · Ref ${pickupCode})`,
          scanId: id,
          eventType: isUpdate ? 'updated' : 'saved',
          pickupCode,
        });
      } catch (err) {
        await upsertCachedScanLocally(user.uid, jobPayload as ScanJob, compressedPages);
        await enqueuePendingSync(user.uid, jobPayload, compressedPages);
        await clearStudioDraft('document', ownerUid);
        setSavedId(id);
        onOfflineSaved?.(jobPayload as ScanJob);
        setStatusMessage('Network unavailable — kept saved in Projects locally for 2 hours.');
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
    try {
      const pdf = await generateDocumentA4Pdf({
        title,
        pages: pdfInputs,
        exportMode,
        fontSize,
        lineHeight,
        textAlign,
        colorMode,
        pickupCode,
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
        `Exported ${pdf.filename} (${pdf.pageCount} A4 ${pdf.pageCount === 1 ? 'page' : 'pages'}).`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to generate A4 PDF.');
    } finally {
      setExporting(false);
    }
  };

  const handleSavePdfToDrive = async () => {
    const pdfInputs = getPdfPageInputs();
    if (pdfInputs.length === 0) return;
    setExporting(true);
    setErrorMessage(null);
    try {
      const pdf = await generateDocumentA4Pdf({
        title,
        pages: pdfInputs,
        exportMode,
        fontSize,
        lineHeight,
        textAlign,
        colorMode,
        pickupCode,
      });
      await uploadPdfToGoogleDrive(pdf.blob, pdf.filename);
      setStatusMessage(`Saved ${pdf.filename} to Google Drive ("Fizain Scan" folder).`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to save PDF to Google Drive.');
    } finally {
      setExporting(false);
    }
  };

  const handleSharePdf = async () => {
    const pdfInputs = getPdfPageInputs();
    if (pdfInputs.length === 0) return;
    setExporting(true);
    setErrorMessage(null);
    try {
      const pdf = await generateDocumentA4Pdf({
        title,
        pages: pdfInputs,
        exportMode,
        fontSize,
        lineHeight,
        textAlign,
        colorMode,
        pickupCode,
      });
      const file = new File([pdf.blob], pdf.filename, { type: 'application/pdf' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          title: `${title} (A4 PDF)`,
          text: `Print Reference: ${pickupCode} · ${copies} ${copies === 1 ? 'copy' : 'copies'} · ${pdf.pageCount} ${pdf.pageCount === 1 ? 'page' : 'pages'}`,
          files: [file],
        });
        setStatusMessage('Shared A4 PDF.');
      } else if (navigator.clipboard) {
        await navigator.clipboard.writeText(
          `${title} — A4 PDF (${pdf.pageCount} pages) · Print Ref: ${pickupCode} · ${copies} ${copies === 1 ? 'copy' : 'copies'}`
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
              A4 Page {activePageIndex + 1} of {pages.length}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {colorMode === 'bw' ? 'Black & White' : 'Full Color'} · Pure White Paper · Photos &amp; Text Safe
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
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
                  <span>Adjust Corners</span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleRotateActivePage()}
                  className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1 cursor-pointer"
                >
                  <RotateCw className="w-3.5 h-3.5" />
                  <span>Rotate 90°</span>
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
          <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
            {activePage?.regeneratedImage && (
              <button
                type="button"
                onClick={() => {
                  updatePageById(activePage.id, (curr) => ({ ...curr, pageSourceMode: 'regenerated' }));
                  setPreviewTab('scan');
                }}
                className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap inline-flex items-center gap-1 cursor-pointer ${
                  previewTab === 'scan' && activePage.pageSourceMode === 'regenerated'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                <Sparkles className="w-3 h-3 text-blue-600" />
                <span>White Page</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (activePage) {
                  updatePageById(activePage.id, (curr) => ({ ...curr, pageSourceMode: 'photo' }));
                }
                setPreviewTab('scan');
              }}
              className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                previewTab === 'scan' && (!activePage?.regeneratedImage || activePage.pageSourceMode === 'photo')
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              Cleaned Photo
            </button>
            <button
              type="button"
              onClick={() => setPreviewTab('text')}
              className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                previewTab === 'text'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              Typeset Text
            </button>
          </div>

          {pages.length > 1 && (
            <div className="flex items-center gap-1">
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
              <button
                type="button"
                onClick={handleDeleteActivePage}
                title="Remove this page"
                aria-label="Remove this page"
                className="p-1.5 rounded-lg border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>

        <div className="bg-slate-100 dark:bg-slate-950 rounded-xl p-3 sm:p-4 flex justify-center">
          {previewTab === 'scan' ? (
            <div className="w-full max-w-[430px] aspect-[210/297] bg-white rounded-md shadow-sm border border-slate-200 p-0 flex items-center justify-center overflow-hidden">
              {activeSheetImage ? (
                <div
                  className="flex items-center justify-center transition-all duration-150"
                  style={{
                    width: `${activePage?.pageScale ?? 100}%`,
                    height: `${activePage?.pageScale ?? 100}%`,
                  }}
                >
                  <img
                    src={activeSheetImage}
                    alt={`Enhanced scanned document page ${activePageIndex + 1}`}
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-contain"
                  />
                </div>
              ) : (
                <FileText className="w-10 h-10 text-slate-300" />
              )}
            </div>
          ) : (
            <div
              dir="auto"
              className="w-full max-w-[430px] aspect-[210/297] bg-white text-slate-900 rounded-md shadow-sm border border-slate-200 p-6 overflow-y-auto whitespace-pre-wrap"
              style={{
                fontSize: `${Math.max(9, Math.round(fontSize * 0.85))}px`,
                lineHeight,
                textAlign,
              }}
            >
              {activePage?.extractedText ||
                (activePage?.extracting ? 'Reading text...' : 'Type or paste text in the editor.')}
            </div>
          )}
        </div>

        {/* Multi-page Thumbnail Strip (Google Drive Scan style) */}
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
                  <img
                    src={thumbSrc}
                    alt={`Page ${idx + 1}`}
                    referrerPolicy="no-referrer"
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
                  Size on A4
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
                max={45}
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
              Text & Formatting Before Export
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {activePage?.extracting
                ? `Reading Page ${activePageIndex + 1} text...`
                : `${activePage?.language || 'Auto-detected'} · ${pages.length} ${pages.length === 1 ? 'page' : 'pages'} ready`}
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
            <span className="block text-xs font-medium text-slate-600 dark:text-slate-300">Color Type</span>
            <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
              <button
                type="button"
                onClick={() => onColorModeChange('color')}
                className={`py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                  colorMode === 'color'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                Color
              </button>
              <button
                type="button"
                onClick={() => onColorModeChange('bw')}
                className={`py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                  colorMode === 'bw'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                B&W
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

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-300">
            <label htmlFor="doc-text-editor" className="font-medium">
              Page {activePageIndex + 1} Text (Editable · Any Language)
            </label>
            <div className="flex items-center gap-2.5">
              {activePage && (activePage.enhancedImage || activePage.rawImage) && (
                <button
                  type="button"
                  onClick={() => void handleRegeneratePage()}
                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/40 transition-colors cursor-pointer"
                >
                  <Sparkles className="w-3 h-3" />
                  <span>Regenerate Page</span>
                </button>
              )}
              <span className="font-mono tabular-nums text-slate-400">
                {(activePage?.extractedText.length ?? 0).toLocaleString()} chars
              </span>
            </div>
          </div>
          <textarea
            id="doc-text-editor"
            dir="auto"
            rows={8}
            maxLength={25000}
            value={activePage?.extractedText ?? ''}
            onChange={(e) => {
              if (!activePage) return;
              const nextText = e.target.value;
              updatePageById(activePage.id, (curr) => ({ ...curr, extractedText: nextText }));
              if (!titleEditedManually && title === 'Scanned Document') {
                const foundName = extractNameFromText(nextText);
                if (foundName) setTitle(foundName);
              }
            }}
            placeholder="Text appears here verbatim so you can edit text or formatting if exporting a typeset page..."
            className="w-full px-3.5 py-2.5 text-sm rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600 leading-relaxed resize-y"
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
          <div className="space-y-1">
            <span className="block text-xs font-medium text-slate-600 dark:text-slate-300">
              PDF Format
            </span>
            <select
              value={exportMode}
              onChange={(e) => setExportMode(e.target.value as ExportMode)}
              className="w-full px-2.5 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600 cursor-pointer"
            >
              <option value="image">Enhanced Scan (A4)</option>
              <option value="text">Editable Text (A4)</option>
              <option value="both">Scan + Editable Text</option>
            </select>
          </div>

          <div className="space-y-1">
            <span className="block text-xs font-medium text-slate-600 dark:text-slate-300">
              Font Size & Spacing
            </span>
            <div className="flex items-center gap-2">
              <select
                aria-label="Font size"
                value={fontSize}
                onChange={(e) => setFontSize(Number(e.target.value))}
                className="w-1/2 px-2 py-2 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 cursor-pointer"
              >
                {[10, 11, 12, 14, 16, 18].map((sz) => (
                  <option key={sz} value={sz}>
                    {sz}pt
                  </option>
                ))}
              </select>
              <select
                aria-label="Line spacing"
                value={lineHeight}
                onChange={(e) => setLineHeight(Number(e.target.value))}
                className="w-1/2 px-2 py-2 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 cursor-pointer"
              >
                {[1.2, 1.4, 1.5, 1.8, 2.0].map((lh) => (
                  <option key={lh} value={lh}>
                    {lh}x
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-1">
            <span className="block text-xs font-medium text-slate-600 dark:text-slate-300">
              Alignment
            </span>
            <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
              <button
                type="button"
                aria-label="Align left"
                onClick={() => setTextAlign('left')}
                className={`py-1.5 flex items-center justify-center rounded-md transition-colors cursor-pointer ${
                  textAlign === 'left'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                <AlignLeft className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                aria-label="Align center"
                onClick={() => setTextAlign('center')}
                className={`py-1.5 flex items-center justify-center rounded-md transition-colors cursor-pointer ${
                  textAlign === 'center'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                <AlignCenter className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                aria-label="Justify"
                onClick={() => setTextAlign('justify')}
                className={`py-1.5 flex items-center justify-center rounded-md transition-colors cursor-pointer ${
                  textAlign === 'justify'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                <AlignJustify className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>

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
                ? 'Sign in with Google to Sync (2h)'
                : savedId
                  ? 'Update Synced Document (2h TTL)'
                  : 'Save & Sync Across Devices (2h)'}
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
              <span>Export A4 PDF{pages.length > 1 ? ` (${pages.length}p)` : ''}</span>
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

          <button
            type="button"
            disabled={pages.length === 0 || exporting}
            onClick={() => void handleSavePdfToDrive()}
            className="w-full min-h-[44px] px-4 py-2.5 text-sm font-medium rounded-xl border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <HardDrive className="w-4 h-4" />
            <span>Save On Drive</span>
          </button>
        </div>
      </div>
    </div>
  );
}
