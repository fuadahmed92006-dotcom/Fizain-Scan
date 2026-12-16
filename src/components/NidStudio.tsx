import { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Check,
  CloudUpload,
  Crop,
  Download,
  Loader2,
  LogIn,
  RotateCcw,
  RotateCw,
  Share2,
  SlidersHorizontal,
} from 'lucide-react';
import type { BoundingBox, ColorMode, NidAnalyzeResponse, ScanJob } from '../types';
import { CameraScanner, type LiveCaptureMeta } from './CameraScanner';
import { CornerAdjustModal } from './CornerAdjustModal';
import { ScanImage } from './ScanImage';
import { ScanReviewModal } from './ScanReviewModal';
import {
  compressForCloudSync,
  DEFAULT_NID_BRIGHTNESS,
  DEFAULT_NID_CONTRAST,
  detectNidUprightFlip180,
  detectQuadFromImageUrl,
  loadImageElement,
  processAndEnhanceScan,
  rotateImageDataUrl,
  toGrayscaleDataUrl,
} from '../lib/imageProcessor';
import {
  quadPixelSize,
  refineQuadWithBoundingBox,
  type QuadPoints,
} from '../lib/perspectiveScanner';
import { generateNidA4Pdf } from '../lib/pdfGenerator';
import { notifyScanDevices } from '../lib/webPush';
import {
  updateScanJobFields,
  upsertProjectJob,
} from '../lib/firebase';
import {
  clearStudioDraft,
  enqueuePendingSync,
  isScanDeleted,
  LOCAL_PROJECTS_UID,
  loadStudioDraft,
  ONE_HOUR_MS,
  peekStudioDraftSync,
  removePendingSyncEntry,
  saveStudioDraft,
  upsertCachedScanLocally,
} from '../lib/localDraftStore';
import { pushOverlayBackHandler } from '../lib/backNavigation';

interface NidStudioProps {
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

interface CapturedSide {
  raw: string;
  enhanced: string;
  quad: QuadPoints | null;
  box: BoundingBox;
  rotation: number;
  uprightRotation: 0 | 90 | 180 | 270;
  aiOriented?: boolean;
  userRotated?: boolean;
  loadedSynced?: boolean;
  renderedSig?: string;
}

interface NidDraftPayload {
  title: string;
  titleEditedManually: boolean;
  colorMode?: ColorMode;
  copies: number;
  contrast: number;
  brightness: number;
  pageOrientation: 'portrait' | 'landscape';
  front: CapturedSide | null;
  back: CapturedSide | null;
  activeCapture: 'front' | 'back' | null;
  pickupCode: string;
  savedId: string | null;
}

function makePickupCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'FZ-';
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

const FULL_QUAD: QuadPoints = [
  { x: 0.02, y: 0.02 },
  { x: 0.98, y: 0.02 },
  { x: 0.98, y: 0.98 },
  { x: 0.02, y: 0.98 },
];

function computeSideEnhanceKey(side: CapturedSide | null): string {
  if (!side) return '';
  return `${side.raw.slice(0, 48)}:${side.raw.length}:${side.uprightRotation}:${side.rotation}:${Boolean(side.aiOriented)}:${JSON.stringify(side.quad)}:${JSON.stringify(side.box)}:${Boolean(side.loadedSynced)}`;
}

function computeRenderedSig(
  side: CapturedSide,
  prefs: { colorMode: ColorMode; contrast: number; brightness: number }
): string {
  return `${computeSideEnhanceKey(side)}|${prefs.colorMode}:${prefs.contrast}:${prefs.brightness}`;
}

export function NidStudio({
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
}: NidStudioProps) {
  const [draftHydrated, setDraftHydrated] = useState(
    () =>
      Boolean(editingJob) ||
      peekStudioDraftSync('nid', user?.uid ?? LOCAL_PROJECTS_UID).status !== 'unknown'
  );
  const [title, setTitle] = useState('National ID Card');
  const [titleEditedManually, setTitleEditedManually] = useState(false);
  const [copies, setCopies] = useState(1);
  const [contrast, setContrast] = useState(DEFAULT_NID_CONTRAST);
  const [brightness, setBrightness] = useState(DEFAULT_NID_BRIGHTNESS);
  const [pageOrientation, setPageOrientation] = useState<'portrait' | 'landscape'>('portrait');

  const [front, setFront] = useState<CapturedSide | null>(null);
  const [back, setBack] = useState<CapturedSide | null>(null);
  const [activeCapture, setActiveCapture] = useState<'front' | 'back' | null>('front');
  const [pendingPreview, setPendingPreview] = useState<{
    side: 'front' | 'back';
    data: CapturedSide;
    verifying: boolean;
  } | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [adjustingPending, setAdjustingPending] = useState(false);
  const [adjustingSide, setAdjustingSide] = useState<'front' | 'back' | null>(null);
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pickupCode, setPickupCode] = useState<string>(() => makePickupCode());
  const [savedId, setSavedId] = useState<string | null>(null);

  const titleEditedRef = useRef(false);
  const savedIdRef = useRef<string | null>(null);
  const draftExpiresAtRef = useRef<number | undefined>(undefined);
  const pendingPreviewRef = useRef(pendingPreview);
  pendingPreviewRef.current = pendingPreview;
  const previewOpSeqRef = useRef(0);
  const enhancePrefsRef = useRef({ colorMode, contrast, brightness });
  enhancePrefsRef.current = { colorMode, contrast, brightness };

  useEffect(() => {
    titleEditedRef.current = titleEditedManually;
  }, [titleEditedManually]);

  useEffect(() => {
    savedIdRef.current = savedId;
  }, [savedId]);

  const ownerUid = user?.uid ?? LOCAL_PROJECTS_UID;
  const liveStateRef = useRef({
    user,
    ownerUid,
    front,
    back,
    title,
    colorMode,
    copies,
    pickupCode,
  });

  useEffect(() => {
    liveStateRef.current = {
      user,
      ownerUid,
      front,
      back,
      title,
      colorMode,
      copies,
      pickupCode,
    };
  }, [user, ownerUid, front, back, title, colorMode, copies, pickupCode]);

  // Restore draft across page refreshes (isolated per Google account / guest)
  useEffect(() => {
    if (editingJob) {
      setDraftHydrated(true);
      return;
    }
    const peeked = peekStudioDraftSync<NidDraftPayload>('nid', ownerUid);
    if (peeked.status === 'cleared') {
      setDraftHydrated(true);
      return;
    }
    if (peeked.status === 'memory') {
      const d = peeked.data;
      draftExpiresAtRef.current = peeked.expiresAtMs;
      if (d.front || d.back) {
        setTitle(d.title || 'National ID Card');
        setTitleEditedManually(Boolean(d.titleEditedManually));
        setCopies(d.copies || 1);
        setContrast(d.contrast ?? DEFAULT_NID_CONTRAST);
        setBrightness(d.brightness ?? DEFAULT_NID_BRIGHTNESS);
        setPageOrientation(d.pageOrientation === 'landscape' ? 'landscape' : 'portrait');
        setFront(d.front);
        setBack(d.back);
        setActiveCapture(d.activeCapture);
        setPickupCode(d.pickupCode || makePickupCode());
        setSavedId(d.savedId || null);
        setStatusMessage('Restored your scanned NID (1-hour auto-delete).');
      }
      setDraftHydrated(true);
      return;
    }

    let cancelled = false;
    void loadStudioDraft<NidDraftPayload>('nid', ownerUid)
      .then((res) => {
        if (cancelled || !res) return;
        const d = res.data;
        draftExpiresAtRef.current = res.expiresAtMs;
        if (d.front || d.back) {
          setTitle(d.title || 'National ID Card');
          setTitleEditedManually(Boolean(d.titleEditedManually));
          setCopies(d.copies || 1);
          setContrast(d.contrast ?? DEFAULT_NID_CONTRAST);
          setBrightness(d.brightness ?? DEFAULT_NID_BRIGHTNESS);
          setPageOrientation(d.pageOrientation === 'landscape' ? 'landscape' : 'portrait');
          setFront(d.front);
          setBack(d.back);
          setActiveCapture(d.activeCapture);
          setPickupCode(d.pickupCode || makePickupCode());
          setSavedId(d.savedId || null);
          setStatusMessage('Restored your scanned NID from Cloudflare R2 (1-hour auto-delete).');
        }
      })
      .finally(() => {
        if (!cancelled) setDraftHydrated(true);
      });
    return () => {
      cancelled = true;
    };
  }, [editingJob, ownerUid]);

  // Auto-persist NID draft to Cloudflare R2 (1h TTL)
  useEffect(() => {
    if (!draftHydrated) return;
    if (!front && !back) return;
    const timer = window.setTimeout(() => {
      const payload: NidDraftPayload = {
        title,
        titleEditedManually,
        colorMode,
        copies,
        contrast,
        brightness,
        pageOrientation,
        front,
        back,
        activeCapture,
        pickupCode,
        savedId,
      };
      void saveStudioDraft('nid', payload, draftExpiresAtRef.current, ownerUid).then((exp) => {
        draftExpiresAtRef.current = exp;
      });
    }, 50);
    return () => window.clearTimeout(timer);
  }, [
    draftHydrated,
    ownerUid,
    title,
    titleEditedManually,
    colorMode,
    copies,
    contrast,
    brightness,
    pageOrientation,
    front,
    back,
    activeCapture,
    pickupCode,
    savedId,
  ]);

  useEffect(() => {
    if (editingJob && editingJob.scanType === 'nid') {
      lastCompletedSyncSigRef.current = '';
      setTitle(editingJob.title);
      setCopies(editingJob.copies);
      setPickupCode(editingJob.pickupCode);
      setSavedId(editingJob.id);
      setFront(
        editingJob.frontImageData
          ? {
              raw: editingJob.frontImageData,
              enhanced: editingJob.frontImageData,
              quad: null,
              box: { ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 },
              rotation: 0,
              uprightRotation: 0,
              aiOriented: true,
              loadedSynced: true,
            }
          : null
      );
      setBack(
        editingJob.backImageData
          ? {
              raw: editingJob.backImageData,
              enhanced: editingJob.backImageData,
              quad: null,
              box: { ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 },
              rotation: 0,
              uprightRotation: 0,
              aiOriented: true,
              loadedSynced: true,
            }
          : null
      );
      setActiveCapture(null);
      setDraftHydrated(true);
      setStatusMessage(
        editingJob.backImageData
          ? 'Opened NID project.'
          : 'Opened NID project — tap Scan Back to continue.'
      );
    }
  }, [editingJob]);

  const frontEnhanceKey = computeSideEnhanceKey(front);
  const backEnhanceKey = computeSideEnhanceKey(back);
  const prefSig = `${colorMode}:${contrast}:${brightness}`;
  const prevSlidersRef = useRef({ contrast, brightness });

  useEffect(() => {
    let cancelled = false;
    const targetFrontSig = front ? `${frontEnhanceKey}|${prefSig}` : '';
    const targetBackSig = back ? `${backEnhanceKey}|${prefSig}` : '';
    const needFront = Boolean(front && !front.loadedSynced && front.renderedSig !== targetFrontSig);
    const needBack = Boolean(back && !back.loadedSynced && back.renderedSig !== targetBackSig);
    const slidersChanged =
      prevSlidersRef.current.contrast !== contrast || prevSlidersRef.current.brightness !== brightness;
    prevSlidersRef.current = { contrast, brightness };
    if (!needFront && !needBack) return;

    async function refreshEnhancements() {
      const tasks: Promise<void>[] = [];
      if (needFront && front) {
        tasks.push(
          processAndEnhanceScan(front.raw, {
            quad: front.quad,
            boundingBox: front.box,
            rotationDegrees: front.rotation,
            uprightRotation: front.uprightRotation,
            disableAutoTurn: Boolean(front.aiOriented),
            colorMode,
            scanType: 'nid',
            contrast,
            brightness,
          }).then((nextFront) => {
            if (!cancelled) {
              setFront((prev) =>
                prev && prev.raw === front.raw
                  ? { ...prev, enhanced: nextFront, renderedSig: targetFrontSig }
                  : prev
              );
            }
          })
        );
      }
      if (needBack && back) {
        tasks.push(
          processAndEnhanceScan(back.raw, {
            quad: back.quad,
            boundingBox: back.box,
            rotationDegrees: back.rotation,
            uprightRotation: back.uprightRotation,
            disableAutoTurn: Boolean(back.aiOriented),
            colorMode,
            scanType: 'nid',
            contrast,
            brightness,
          }).then((nextBack) => {
            if (!cancelled) {
              setBack((prev) =>
                prev && prev.raw === back.raw
                  ? { ...prev, enhanced: nextBack, renderedSig: targetBackSig }
                  : prev
              );
            }
          })
        );
      }
      await Promise.all(tasks);
    }

    if (slidersChanged) {
      const timer = window.setTimeout(() => {
        void refreshEnhancements();
      }, 110);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }
    void refreshEnhancements();
    return () => {
      cancelled = true;
    };
  }, [colorMode, contrast, brightness, prefSig, frontEnhanceKey, backEnhanceKey]);

  const getAuthToken = useCallback(async () => {
    if (!user) return null;
    return user.getIdToken();
  }, [user]);

  const handleCaptureSide = async (
    side: 'front' | 'back',
    rawDataUrl: string,
    detectedQuad: QuadPoints | null,
    liveMeta?: LiveCaptureMeta
  ) => {
    setErrorMessage(null);
    const fullBox: BoundingBox = { ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 };

    if (liveMeta?.detectedName?.trim() && !titleEditedRef.current) {
      setTitle(liveMeta.detectedName.trim());
    }

    try {
      const quad = detectedQuad ?? (await detectQuadFromImageUrl(rawDataUrl, 'nid'));
      const rawLiveOrient = liveMeta?.orientationDegrees;
      let effectiveBaseOrient: 0 | 90 | 180 | 270 = 0;

      if (quad) {
        const rawEl = await loadImageElement(rawDataUrl);
        const srcW = rawEl.naturalWidth || rawEl.width || 1000;
        const srcH = rawEl.naturalHeight || rawEl.height || 1000;
        const sz = quadPixelSize(quad, srcW, srcH);
        const isTall = sz.height > sz.width;
        if (isTall) {
          // Validate live quarter turn is aspect-consistent; otherwise use tilt direction or standard 270° (90° CCW) hold
          if (rawLiveOrient === 90 || rawLiveOrient === 270) {
            effectiveBaseOrient = rawLiveOrient;
          } else {
            effectiveBaseOrient = liveMeta?.preferredQuarterTurn ?? 270;
          }
        } else {
          // Wide capture: start upright at 0°; detectNidUprightFlip180 + full-res analyze-nid resolve any 180° flip
          effectiveBaseOrient = 0;
        }
      } else if (
        rawLiveOrient === 0 ||
        rawLiveOrient === 90 ||
        rawLiveOrient === 180 ||
        rawLiveOrient === 270
      ) {
        effectiveBaseOrient = rawLiveOrient;
      }

      const prefs = enhancePrefsRef.current;
      const explicitOrient = Boolean(quad) || effectiveBaseOrient !== 0;

      // Render single color pass (reused for instant flip check, AI payload, Color output, and fast B&W conversion)
      let colorPreview = quad
        ? await processAndEnhanceScan(rawDataUrl, {
            quad,
            boundingBox: fullBox,
            rotationDegrees: 0,
            uprightRotation: effectiveBaseOrient,
            disableAutoTurn: true,
            colorMode: 'color',
            scanType: 'nid',
            contrast: prefs.contrast,
            brightness: prefs.brightness,
          })
        : null;

      if (quad && colorPreview) {
        const flipCheck = await detectNidUprightFlip180(colorPreview, side);
        if (flipCheck.flip180) {
          effectiveBaseOrient = ((effectiveBaseOrient + 180) % 360) as 0 | 90 | 180 | 270;
          colorPreview = await rotateImageDataUrl(colorPreview, 180);
        }
      }

      const enhanced =
        quad && colorPreview
          ? prefs.colorMode === 'color'
            ? colorPreview
            : await toGrayscaleDataUrl(colorPreview)
          : await processAndEnhanceScan(rawDataUrl, {
              quad,
              boundingBox: fullBox,
              rotationDegrees: 0,
              uprightRotation: effectiveBaseOrient,
              disableAutoTurn: explicitOrient,
              colorMode: prefs.colorMode,
              scanType: 'nid',
              contrast: prefs.contrast,
              brightness: prefs.brightness,
            });

      const sideDataBase: CapturedSide = {
        raw: rawDataUrl,
        enhanced,
        quad,
        box: fullBox,
        rotation: 0,
        uprightRotation: effectiveBaseOrient,
        aiOriented: explicitOrient,
        userRotated: false,
        loadedSynced: false,
      };
      const sideData: CapturedSide = {
        ...sideDataBase,
        renderedSig: computeRenderedSig(sideDataBase, prefs),
      };

      setActiveCapture(null);
      setAdjustingPending(false);
      setPreviewBusy(false);
      setPendingPreview({ side, data: sideData, verifying: Boolean(user) });
      setStatusMessage(
        side === 'front' ? 'Review front side before continuing.' : 'Review back side before saving.'
      );

      if (user) {
        const baseOrientForAi = effectiveBaseOrient;
        const baseQuadForAi = quad;
        const aiColorSource = colorPreview ?? rawDataUrl;

        void (async () => {
          try {
            const payloadImage = await compressForCloudSync(aiColorSource, 180_000, 768);
            const controller = new AbortController();
            const timer = window.setTimeout(() => controller.abort(), 25000);
            const token = await user.getIdToken();
            const mimeMatch = payloadImage.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
            const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';

            const res = await fetch('/api/scan/analyze-nid', {
              method: 'POST',
              signal: controller.signal,
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({
                imageBase64: payloadImage,
                mimeType,
                side,
                alreadyCropped: Boolean(baseQuadForAi),
              }),
            });
            window.clearTimeout(timer);

            const contentType = res.headers.get('content-type') || '';
            if (res.ok && contentType.includes('application/json')) {
              const data = (await res.json()) as NidAnalyzeResponse;

              const detectedName = data.detectedName?.trim();
              if (detectedName) {
                const isFrontCard = data.detectedSide ? data.detectedSide === 'front' : side === 'front';
                setTitle((prev) => {
                  if (!titleEditedRef.current && (prev === 'National ID Card' || isFrontCard)) {
                    return detectedName;
                  }
                  return prev;
                });
                if (savedIdRef.current && !titleEditedRef.current) {
                  void updateScanJobFields(user.uid, savedIdRef.current, { title: detectedName }).catch(() => {});
                }
              }

              const rawOrient = data.orientationDegrees ?? 0;
              let finalOrient: 0 | 90 | 180 | 270;
              if (baseQuadForAi) {
                const delta = rawOrient === 180 ? 180 : 0;
                finalOrient = (((baseOrientForAi + delta) % 360) as 0 | 90 | 180 | 270);
              } else {
                finalOrient = (
                  rawOrient === 90 || rawOrient === 180 || rawOrient === 270 ? rawOrient : 0
                ) as 0 | 90 | 180 | 270;
              }

              let finalQuad = baseQuadForAi;
              if (baseQuadForAi && data.boundingBox) {
                const b = data.boundingBox;
                // Only trim when a clear outer desk/sleeve band remains so the thin NID black border is never clipped
                const trimsEdge = b.ymin >= 28 || b.xmin >= 28 || b.ymax <= 972 || b.xmax <= 972;
                const saneSpan = b.xmax - b.xmin >= 820 && b.ymax - b.ymin >= 820;
                if (trimsEdge && saneSpan) {
                  finalQuad = refineQuadWithBoundingBox(baseQuadForAi, b, baseOrientForAi, false);
                }
              }

              const nextBox = finalQuad ? fullBox : data.boundingBox;
              const nextRot = finalQuad ? 0 : data.rotationDegrees;
              const needsRewarp =
                !baseQuadForAi || finalOrient !== baseOrientForAi || finalQuad !== baseQuadForAi;

              const curPrefs = enhancePrefsRef.current;
              let refined: string | null = null;
              if (needsRewarp) {
                const onlyOrientChanged =
                  Boolean(baseQuadForAi) &&
                  finalQuad === baseQuadForAi &&
                  finalOrient !== baseOrientForAi;
                if (onlyOrientChanged) {
                  const delta = (((finalOrient - baseOrientForAi) % 360) + 360) % 360;
                  if (delta === 90 || delta === 180 || delta === 270) {
                    const baseImg =
                      curPrefs.colorMode === prefs.colorMode &&
                      curPrefs.contrast === prefs.contrast &&
                      curPrefs.brightness === prefs.brightness
                        ? enhanced
                        : null;
                    if (baseImg) {
                      refined = await rotateImageDataUrl(baseImg, delta);
                    }
                  }
                }
                if (!refined) {
                  refined = await processAndEnhanceScan(rawDataUrl, {
                    quad: finalQuad,
                    boundingBox: nextBox,
                    rotationDegrees: nextRot,
                    uprightRotation: finalOrient,
                    disableAutoTurn: true,
                    colorMode: curPrefs.colorMode,
                    scanType: 'nid',
                    contrast: curPrefs.contrast,
                    brightness: curPrefs.brightness,
                  });
                }
              }

              const applyUpdate = (prev: CapturedSide | null): CapturedSide | null => {
                if (!prev || prev.raw !== rawDataUrl || prev.userRotated || prev.quad !== baseQuadForAi) {
                  return prev;
                }
                if (!needsRewarp || !refined) return prev;
                const nextBase: CapturedSide = {
                  ...prev,
                  quad: finalQuad,
                  enhanced: refined,
                  box: nextBox,
                  rotation: nextRot,
                  uprightRotation: finalOrient,
                  aiOriented: true,
                  loadedSynced: false,
                };
                return {
                  ...nextBase,
                  renderedSig: computeRenderedSig(nextBase, curPrefs),
                };
              };

              if (pendingPreviewRef.current?.data.raw === rawDataUrl) {
                setPendingPreview((prev) => {
                  if (!prev || prev.data.raw !== rawDataUrl) return prev;
                  const nextData = applyUpdate(prev.data) ?? prev.data;
                  return { ...prev, data: nextData, verifying: false };
                });
              }
              if (side === 'front') setFront(applyUpdate);
              else setBack(applyUpdate);
            }
          } catch {
            // Keep instant local crop and local orientation check
          } finally {
            setPendingPreview((prev) =>
              prev && prev.data.raw === rawDataUrl ? { ...prev, verifying: false } : prev
            );
          }
        })();
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to process ID scan.');
    }
  };

  const handleCommitPreview = (goToBack: boolean) => {
    const cur = pendingPreviewRef.current;
    if (!cur) return;
    const { side, data } = cur;
    const nextFront = side === 'front' ? data : front;
    const nextBack = side === 'back' ? data : back;
    const nextActiveCapture = goToBack ? 'back' : null;

    setPendingPreview(null);
    setAdjustingPending(false);
    setPreviewBusy(false);

    if (side === 'front') {
      setFront(data);
    } else {
      setBack(data);
    }
    setActiveCapture(nextActiveCapture);
    setStatusMessage(
      goToBack
        ? 'Front saved. Align back side.'
        : nextFront && nextBack
          ? 'Both sides straightened and aligned on A4.'
          : side === 'front'
            ? 'Front saved. Tap Scan Back when ready.'
            : 'Back saved. Tap Scan Front when ready.'
    );

    void saveStudioDraft(
      'nid',
      {
        title,
        titleEditedManually,
        colorMode,
        copies,
        contrast,
        brightness,
        pageOrientation,
        front: nextFront,
        back: nextBack,
        activeCapture: nextActiveCapture,
        pickupCode,
        savedId: savedIdRef.current,
      } satisfies NidDraftPayload,
      draftExpiresAtRef.current,
      ownerUid
    ).then((exp) => {
      draftExpiresAtRef.current = exp;
    });
  };

  const handleRotatePreview = async () => {
    const cur = pendingPreviewRef.current;
    if (!cur) return;
    const seq = ++previewOpSeqRef.current;
    const nextRot = ((cur.data.uprightRotation + 90) % 360) as 0 | 90 | 180 | 270;
    const prefs = enhancePrefsRef.current;
    setPreviewBusy(true);
    try {
      const enhanced = cur.data.enhanced
        ? await rotateImageDataUrl(cur.data.enhanced, 90)
        : await processAndEnhanceScan(cur.data.raw, {
            quad: cur.data.quad,
            boundingBox: cur.data.box,
            rotationDegrees: cur.data.rotation,
            uprightRotation: nextRot,
            disableAutoTurn: true,
            colorMode: prefs.colorMode,
            scanType: 'nid',
            contrast: prefs.contrast,
            brightness: prefs.brightness,
          });
      if (seq !== previewOpSeqRef.current) return;
      setPendingPreview((prev) => {
        if (!prev || prev.data.raw !== cur.data.raw) return prev;
        const nextBase: CapturedSide = {
          ...prev.data,
          uprightRotation: nextRot,
          aiOriented: true,
          userRotated: true,
          enhanced,
          loadedSynced: false,
        };
        return {
          ...prev,
          data: { ...nextBase, renderedSig: computeRenderedSig(nextBase, prefs) },
        };
      });
    } finally {
      if (seq === previewOpSeqRef.current) setPreviewBusy(false);
    }
  };

  const handleTogglePreviewColorMode = async () => {
    const cur = pendingPreviewRef.current;
    if (!cur) return;
    const nextMode: ColorMode = enhancePrefsRef.current.colorMode === 'bw' ? 'color' : 'bw';
    onColorModeChange(nextMode);
    const seq = ++previewOpSeqRef.current;
    const prefs = { ...enhancePrefsRef.current, colorMode: nextMode };
    setPreviewBusy(true);
    try {
      const enhanced =
        nextMode === 'bw' && cur.data.enhanced
          ? await toGrayscaleDataUrl(cur.data.enhanced)
          : await processAndEnhanceScan(cur.data.raw, {
              quad: cur.data.quad,
              boundingBox: cur.data.box,
              rotationDegrees: cur.data.rotation,
              uprightRotation: cur.data.uprightRotation,
              disableAutoTurn: Boolean(cur.data.aiOriented),
              colorMode: nextMode,
              scanType: 'nid',
              contrast: prefs.contrast,
              brightness: prefs.brightness,
            });
      if (seq !== previewOpSeqRef.current) return;
      setPendingPreview((prev) => {
        if (!prev || prev.data.raw !== cur.data.raw) return prev;
        const nextBase: CapturedSide = { ...prev.data, enhanced, loadedSynced: false };
        return {
          ...prev,
          data: { ...nextBase, renderedSig: computeRenderedSig(nextBase, prefs) },
        };
      });
    } finally {
      if (seq === previewOpSeqRef.current) setPreviewBusy(false);
    }
  };

  const handleApplyPendingCornerAdjust = async (quad: QuadPoints) => {
    const cur = pendingPreviewRef.current;
    setAdjustingPending(false);
    if (!cur) return;
    const seq = ++previewOpSeqRef.current;
    const prefs = enhancePrefsRef.current;
    setPreviewBusy(true);
    try {
      const enhanced = await processAndEnhanceScan(cur.data.raw, {
        quad,
        uprightRotation: cur.data.uprightRotation,
        disableAutoTurn: Boolean(cur.data.aiOriented),
        colorMode: prefs.colorMode,
        scanType: 'nid',
        contrast: prefs.contrast,
        brightness: prefs.brightness,
      });
      if (seq !== previewOpSeqRef.current) return;
      setPendingPreview((prev) => {
        if (!prev || prev.data.raw !== cur.data.raw) return prev;
        const nextBase: CapturedSide = {
          ...prev.data,
          quad,
          enhanced,
          userRotated: true,
          loadedSynced: false,
        };
        return {
          ...prev,
          data: { ...nextBase, renderedSig: computeRenderedSig(nextBase, prefs) },
        };
      });
    } finally {
      if (seq === previewOpSeqRef.current) setPreviewBusy(false);
    }
  };

  const handleApplyCornerAdjust = async (side: 'front' | 'back', quad: QuadPoints) => {
    const target = side === 'front' ? front : back;
    setAdjustingSide(null);
    if (!target) return;
    const prefs = enhancePrefsRef.current;
    const enhanced = await processAndEnhanceScan(target.raw, {
      quad,
      uprightRotation: target.uprightRotation,
      disableAutoTurn: Boolean(target.aiOriented),
      colorMode: prefs.colorMode,
      scanType: 'nid',
      contrast: prefs.contrast,
      brightness: prefs.brightness,
    });
    const updatedBase: CapturedSide = {
      ...target,
      quad,
      enhanced,
      loadedSynced: false,
    };
    const updated: CapturedSide = {
      ...updatedBase,
      renderedSig: computeRenderedSig(updatedBase, prefs),
    };
    if (side === 'front') setFront(updated);
    else setBack(updated);
    setStatusMessage(`Straightened ${side} side.`);
  };

  const handleRotateSide = async (side: 'front' | 'back') => {
    const target = side === 'front' ? front : back;
    if (!target) return;
    const nextRot = ((target.uprightRotation + 90) % 360) as 0 | 90 | 180 | 270;
    const prefs = enhancePrefsRef.current;
    const setter = side === 'front' ? setFront : setBack;
    if (target.enhanced && !target.loadedSynced) {
      const rotated = await rotateImageDataUrl(target.enhanced, 90);
      setter((prev) => {
        if (!prev || prev.raw !== target.raw) return prev;
        const nextBase: CapturedSide = {
          ...prev,
          uprightRotation: nextRot,
          aiOriented: true,
          userRotated: true,
          enhanced: rotated,
          loadedSynced: false,
        };
        return { ...nextBase, renderedSig: computeRenderedSig(nextBase, prefs) };
      });
      return;
    }
    setter((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        uprightRotation: nextRot,
        aiOriented: true,
        userRotated: true,
        loadedSynced: false,
        renderedSig: undefined,
      };
    });
  };

  const handleClearLoadedSyncFlag = () => {
    setFront((prev) => (prev?.loadedSynced ? { ...prev, loadedSynced: false } : prev));
    setBack((prev) => (prev?.loadedSynced ? { ...prev, loadedSynced: false } : prev));
  };

  // Real-time automatic Google account sync whenever NID sides or settings update
  const lastAutoSyncedSigRef = useRef<string>('');
  const lastCompletedSyncSigRef = useRef<string>('');
  const lastAutoSyncedImgSigRef = useRef<string>('');
  const loadedSyncedKeyRef = useRef<string>('');
  const lastPushNotifiedKeyRef = useRef<string>('');
  useEffect(() => {
    if (!draftHydrated || !user || (!front && !back)) return;
    if (savedIdRef.current && isScanDeleted(user.uid, savedIdRef.current)) return;
    const imgSig = `${front ? `${front.enhanced.length}:${front.enhanced.slice(-48)}` : ''}|${back ? `${back.enhanced.length}:${back.enhanced.slice(-48)}` : ''}`;
    const sig = `${user.uid}|${imgSig}|${title}|${colorMode}|${copies}|${pickupCode}`;

    const allLoadedSynced = Boolean(front?.loadedSynced) && (!back || Boolean(back.loadedSynced));
    if (allLoadedSynced) {
      const loadedKey = `${user.uid}|${editingJob?.id || savedIdRef.current || ''}|${imgSig}`;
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
          const rawFront = front ? front.enhanced : '';
          const rawBack = back ? back.enhanced : '';
          if (cancelled || (!rawFront && !rawBack)) return;

          const id = savedIdRef.current || `nid_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          if (isScanDeleted(user.uid, id)) return;
          const expiresAtMs = Date.now() + ONE_HOUR_MS - 30_000;
          const jobPayload: Omit<ScanJob, 'createdAt' | 'updatedAt'> = {
            id,
            ownerId: user.uid,
            title: title.trim() || 'National ID Card',
            scanType: 'nid',
            colorMode,
            pickupCode,
            copies,
            paperSize: 'A4',
            language: 'ID Card',
            extractedText: '',
            exportMode: 'image',
            fontSize: 12,
            lineHeight: 1.4,
            textAlign: 'left',
            frontImageData: rawFront || rawBack,
            backImageData: rawFront ? rawBack : '',
            pageCount: 1,
            printStatus: 'ready',
            expiresAtMs,
          };

          lastAutoSyncedSigRef.current = sig;
          lastAutoSyncedImgSigRef.current = imgSig;
          if (!savedIdRef.current) {
            savedIdRef.current = id;
            setSavedId(id);
          }

          // Optimistically publish into Projects immediately while cloud sync runs
          await upsertCachedScanLocally(user.uid, jobPayload as ScanJob);
          onOfflineSaved?.(jobPayload as ScanJob);

          try {
            await upsertProjectJob(jobPayload);
            lastCompletedSyncSigRef.current = sig;
            await removePendingSyncEntry(user.uid, id);
            onOfflineSaved?.(jobPayload as ScanJob);
            const pushKey = `${id}:${Boolean(rawFront)}:${Boolean(rawBack)}:${jobPayload.title}`;
            if (lastPushNotifiedKeyRef.current !== pushKey) {
              lastPushNotifiedKeyRef.current = pushKey;
              void notifyScanDevices(user, {
                title: 'NID Scan Synced',
                body: `${jobPayload.title} (${rawFront && rawBack ? 'Front & Back' : '1 side'} · Ref ${pickupCode})`,
                scanId: id,
                eventType: 'updated',
                pickupCode,
              });
            }
          } catch (err) {
            console.warn('NID auto-sync deferred to pending queue:', err);
            const [syncFront, syncBack] = await Promise.all([
              rawFront ? compressForCloudSync(rawFront) : Promise.resolve(''),
              rawBack ? compressForCloudSync(rawBack) : Promise.resolve(''),
            ]);
            const fallbackPayload = {
              ...jobPayload,
              frontImageData: syncFront || syncBack,
              backImageData: syncFront ? syncBack : '',
            };
            await upsertCachedScanLocally(user.uid, fallbackPayload as ScanJob);
            await enqueuePendingSync(user.uid, fallbackPayload);
            onOfflineSaved?.(fallbackPayload as ScanJob);
          }
        } catch (err) {
          console.warn('NID auto-sync preparation failed:', err);
        }
      })();
    }, debounceMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [draftHydrated, user, front, back, title, colorMode, copies, pickupCode, editingJob?.id, onOfflineSaved]);

  // Register imperative instant-save handler for Back button & Home logo clicks (never blocks UI)
  useEffect(() => {
    if (!onRegisterSaveNow) return;
    onRegisterSaveNow(async () => {
      const snap = liveStateRef.current;
      if (!snap.front && !snap.back) return;
      const rawFront = snap.front ? snap.front.enhanced || snap.front.raw : '';
      const rawBack = snap.back ? snap.back.enhanced || snap.back.raw : '';
      if (!rawFront && !rawBack) return;

      const targetUid = snap.user?.uid ?? LOCAL_PROJECTS_UID;
      const id =
        savedIdRef.current || `nid_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      savedIdRef.current = id;
      setSavedId(id);

      const jobPayload: Omit<ScanJob, 'createdAt' | 'updatedAt'> = {
        id,
        ownerId: targetUid,
        title: snap.title.trim() || 'National ID Card',
        scanType: 'nid',
        colorMode: snap.colorMode,
        pickupCode: snap.pickupCode,
        copies: snap.copies,
        paperSize: 'A4',
        language: 'ID Card',
        extractedText: '',
        exportMode: 'image',
        fontSize: 12,
        lineHeight: 1.4,
        textAlign: 'left',
        frontImageData: rawFront || rawBack,
        backImageData: rawFront ? rawBack : '',
        pageCount: 1,
        printStatus: 'ready',
        expiresAtMs: Date.now() + ONE_HOUR_MS - 30_000,
      };

      await Promise.all([
        upsertCachedScanLocally(targetUid, jobPayload as ScanJob),
        enqueuePendingSync(targetUid, jobPayload),
        clearStudioDraft('nid', snap.ownerUid),
      ]);
      onOfflineSaved?.(jobPayload as ScanJob);

      if (snap.user) {
        const signedUser = snap.user;
        void upsertProjectJob(jobPayload)
          .then(() => removePendingSyncEntry(signedUser.uid, id))
          .then(() => {
            onOfflineSaved?.(jobPayload as ScanJob);
            void notifyScanDevices(signedUser, {
              title: 'NID Project Ready',
              body: `${jobPayload.title} (Ref ${snap.pickupCode})`,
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

  // Allow hardware/browser Back button to dismiss open review/crop overlays or secondary camera first
  useEffect(() => {
    if (adjustingPending) {
      return pushOverlayBackHandler(() => setAdjustingPending(false));
    }
    if (pendingPreview) {
      return pushOverlayBackHandler(() => {
        setPendingPreview(null);
        setAdjustingPending(false);
        if (!front && !back) {
          onExitScanner?.();
        }
      });
    }
    if (adjustingSide) {
      return pushOverlayBackHandler(() => setAdjustingSide(null));
    }
    if (activeCapture && (front || back)) {
      return pushOverlayBackHandler(() => setActiveCapture(null));
    }
  }, [adjustingPending, pendingPreview, adjustingSide, activeCapture, front, back, onExitScanner]);

  const handleSaveToCloud = async () => {
    if (!front || !back) return;
    if (!user) {
      await onRequestLogin();
      return;
    }
    setSaving(true);
    setErrorMessage(null);
    try {
      const id = savedId || `nid_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const expiresAtMs = Date.now() + ONE_HOUR_MS - 30_000;
      const jobPayload: Omit<ScanJob, 'createdAt' | 'updatedAt'> = {
        id,
        ownerId: user.uid,
        title,
        scanType: 'nid',
        colorMode,
        pickupCode,
        copies,
        paperSize: 'A4',
        language: 'ID Card',
        extractedText: '',
        exportMode: 'image',
        fontSize: 12,
        lineHeight: 1.4,
        textAlign: 'left',
        frontImageData: front.enhanced,
        backImageData: back.enhanced,
        pageCount: 1,
        printStatus: 'ready',
        expiresAtMs,
      };

      try {
        const isUpdate = Boolean(savedId);
        const currentImgSig = `${front.enhanced.length}:${front.enhanced.slice(-48)}|${back.enhanced.length}:${back.enhanced.slice(-48)}`;
        const currentSig = `${user.uid}|${currentImgSig}|${title}|${colorMode}|${copies}|${pickupCode}`;
        if (!(isUpdate && lastCompletedSyncSigRef.current === currentSig)) {
          await upsertProjectJob(jobPayload);
          lastCompletedSyncSigRef.current = currentSig;
          lastAutoSyncedSigRef.current = currentSig;
        }
        await upsertCachedScanLocally(user.uid, jobPayload as ScanJob);
        await removePendingSyncEntry(user.uid, id);
        await clearStudioDraft('nid', ownerUid);
        setSavedId(id);
        setStatusMessage(
          isUpdate
            ? 'Updated synced NID project in Firebase & Cloudflare R2.'
            : 'Saved to Firebase & Cloudflare R2 · Synced across devices for 1 hour.'
        );
        onSaved(id, pickupCode);
        void notifyScanDevices(user, {
          title: isUpdate ? 'NID Updated' : 'New NID Ready',
          body: `${jobPayload.title} (Front & Back · Ref ${pickupCode})`,
          scanId: id,
          eventType: isUpdate ? 'updated' : 'saved',
          pickupCode,
        });
      } catch (err) {
        const [syncFront, syncBack] = await Promise.all([
          compressForCloudSync(front.enhanced),
          compressForCloudSync(back.enhanced),
        ]);
        const fallbackPayload = {
          ...jobPayload,
          frontImageData: syncFront,
          backImageData: syncBack,
        };
        await upsertCachedScanLocally(user.uid, fallbackPayload as ScanJob);
        await enqueuePendingSync(user.uid, fallbackPayload);
        await clearStudioDraft('nid', ownerUid);
        setSavedId(id);
        onOfflineSaved?.(fallbackPayload as ScanJob);
        setStatusMessage('Network unavailable — queued for Cloudflare R2 & Firebase sync (1-hour limit).');
        if (err instanceof Error && err.message.includes('PERMISSION_DENIED')) {
          setErrorMessage(err.message);
        }
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not save NID scan.');
    } finally {
      setSaving(false);
    }
  };

  const handleDownloadPdf = async () => {
    if (!front || !back) return;
    setExporting(true);
    setErrorMessage(null);
    try {
      const pdf = await generateNidA4Pdf({
        title,
        frontImageData: front.enhanced,
        backImageData: back.enhanced,
        colorMode,
        pickupCode,
        pageOrientation,
      });
      const url = URL.createObjectURL(pdf.blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = pdf.filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setStatusMessage(`Downloaded ${pdf.filename} (A4 PDF).`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'PDF export failed.');
    } finally {
      setExporting(false);
    }
  };

  const handleSharePdf = async () => {
    if (!front || !back) return;
    setExporting(true);
    setErrorMessage(null);
    try {
      const pdf = await generateNidA4Pdf({
        title,
        frontImageData: front.enhanced,
        backImageData: back.enhanced,
        colorMode,
        pickupCode,
        pageOrientation,
      });
      const file = new File([pdf.blob], pdf.filename, { type: 'application/pdf' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          title: `${title} (A4 NID PDF)`,
          text: `Print Reference: ${pickupCode} · ${copies} ${copies === 1 ? 'copy' : 'copies'} (${colorMode === 'bw' ? 'B&W' : 'Color'})`,
          files: [file],
        });
        setStatusMessage('Shared A4 PDF.');
      } else if (navigator.clipboard) {
        await navigator.clipboard.writeText(
          `${title} — A4 NID PDF · Print Ref: ${pickupCode} · ${copies} ${copies === 1 ? 'copy' : 'copies'}`
        );
        const url = URL.createObjectURL(pdf.blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = pdf.filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(url);
        setStatusMessage('Pickup summary copied & PDF downloaded for sharing.');
      }
    } catch {
      setStatusMessage('Share cancelled.');
    } finally {
      setExporting(false);
    }
  };

  const handleReset = () => {
    setFront(null);
    setBack(null);
    setActiveCapture('front');
    setTitle('National ID Card');
    setTitleEditedManually(false);
    setContrast(DEFAULT_NID_CONTRAST);
    setBrightness(DEFAULT_NID_BRIGHTNESS);
    setPageOrientation('portrait');
    setSavedId(null);
    lastAutoSyncedSigRef.current = '';
    lastCompletedSyncSigRef.current = '';
    setPickupCode(makePickupCode());
    setStatusMessage(null);
    setErrorMessage(null);
    draftExpiresAtRef.current = undefined;
    void clearStudioDraft('nid', ownerUid);
    onClearEditing();
  };

  if (!draftHydrated) {
    return (
      <div className="min-h-[300px] flex items-center justify-center">
        <Loader2 className="w-5 h-5 animate-spin text-slate-400" />
      </div>
    );
  }

  const adjustSideObj = adjustingSide === 'front' ? front : adjustingSide === 'back' ? back : null;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {adjustingPending && pendingPreview && (
        <CornerAdjustModal
          rawImageUrl={pendingPreview.data.raw}
          initialQuad={pendingPreview.data.quad ?? FULL_QUAD}
          onApply={(q) => void handleApplyPendingCornerAdjust(q)}
          onClose={() => setAdjustingPending(false)}
        />
      )}

      {pendingPreview && !adjustingPending && (
        <ScanReviewModal
          side={pendingPreview.side}
          hasOtherSide={pendingPreview.side === 'front' ? Boolean(back) : Boolean(front)}
          imageUrl={pendingPreview.data.enhanced}
          colorMode={colorMode}
          verifying={pendingPreview.verifying}
          busy={previewBusy}
          onRetake={() => {
            const retakeSide = pendingPreview.side;
            setPendingPreview(null);
            setAdjustingPending(false);
            setActiveCapture(retakeSide);
          }}
          onCrop={() => setAdjustingPending(true)}
          onRotate={() => void handleRotatePreview()}
          onToggleColorMode={() => void handleTogglePreviewColorMode()}
          onKeepAndNext={() => handleCommitPreview(true)}
          onDone={() => handleCommitPreview(false)}
          onClose={() => {
            setPendingPreview(null);
            setAdjustingPending(false);
            if (!front && !back) {
              onExitScanner?.();
            }
          }}
        />
      )}

      {adjustingSide && adjustSideObj && (
        <CornerAdjustModal
          rawImageUrl={adjustSideObj.raw}
          initialQuad={adjustSideObj.quad ?? FULL_QUAD}
          onApply={(q) => void handleApplyCornerAdjust(adjustingSide, q)}
          onClose={() => setAdjustingSide(null)}
        />
      )}

      <div className="lg:col-span-7 space-y-4">
        {activeCapture ? (
          <div className="space-y-3">
            <CameraScanner
              key={activeCapture}
              mode="nid"
              label={activeCapture === 'front' ? 'Scan Front Side of NID' : 'Scan Back Side of NID'}
              getAuthToken={user ? getAuthToken : undefined}
              onCapture={(url, quad, liveMeta) => void handleCaptureSide(activeCapture, url, quad, liveMeta)}
              onCancel={front || back ? () => setActiveCapture(null) : onExitScanner}
            />
          </div>
        ) : (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  A4 Middle-Aligned Preview
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {pageOrientation === 'portrait' ? 'Portrait A4' : 'Landscape A4'} ·{' '}
                  {colorMode === 'bw' ? 'Black & White' : 'Full Color'} · Large A4 NID layout
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    setPageOrientation((prev) => (prev === 'portrait' ? 'landscape' : 'portrait'))
                  }
                  className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/40 inline-flex items-center gap-1 cursor-pointer"
                >
                  <RotateCw className="w-3.5 h-3.5" />
                  <span>Rotate Page</span>
                </button>
                {front && (
                  <>
                    <button
                      type="button"
                      onClick={() => setAdjustingSide('front')}
                      className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Crop className="w-3.5 h-3.5" />
                      <span>Crop Front</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRotateSide('front')}
                      className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <RotateCw className="w-3.5 h-3.5" />
                      <span>Rotate Front</span>
                    </button>
                  </>
                )}
                {back && (
                  <>
                    <button
                      type="button"
                      onClick={() => setAdjustingSide('back')}
                      className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Crop className="w-3.5 h-3.5" />
                      <span>Crop Back</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRotateSide('back')}
                      className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <RotateCw className="w-3.5 h-3.5" />
                      <span>Rotate Back</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setActiveCapture('front')}
                  className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
                >
                  Retake Front
                </button>
                <button
                  type="button"
                  onClick={() => setActiveCapture('back')}
                  className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
                >
                  Retake Back
                </button>
              </div>
            </div>

            <div className="bg-slate-100 dark:bg-slate-950 rounded-xl p-4 sm:p-6 flex justify-center">
              <div
                className={
                  pageOrientation === 'landscape'
                    ? 'w-full max-w-[540px] aspect-[297/210] bg-white rounded-md shadow-sm border border-slate-200 flex items-center justify-center'
                    : 'w-full max-w-[400px] aspect-[210/297] bg-white rounded-md shadow-sm border border-slate-200 flex items-center justify-center'
                }
              >
                <div
                  className={
                    pageOrientation === 'landscape'
                      ? 'w-[92.3%] h-[39.0%] bg-white flex flex-row items-center justify-between'
                      : 'w-[73.3%] h-[69.4%] bg-white flex flex-col items-center justify-between'
                  }
                >
                  {front ? (
                    <div
                      className={
                        pageOrientation === 'landscape'
                          ? 'h-full aspect-[1.586/1] bg-white flex items-center justify-center overflow-hidden'
                          : 'w-full h-[47.1%] bg-white flex items-center justify-center overflow-hidden'
                      }
                    >
                      <ScanImage
                        src={front.enhanced}
                        alt="NID Front"
                        fallbackKind="nid"
                        className="w-full h-full object-contain bg-white"
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setActiveCapture('front')}
                      className={
                        pageOrientation === 'landscape'
                          ? 'h-full aspect-[1.586/1] border border-dashed border-slate-300 hover:border-blue-500 flex items-center justify-center text-xs text-slate-400 hover:text-blue-600 text-center px-2 cursor-pointer transition-colors'
                          : 'h-[47.1%] aspect-[1.586/1] border border-dashed border-slate-300 hover:border-blue-500 flex items-center justify-center text-xs text-slate-400 hover:text-blue-600 text-center px-2 cursor-pointer transition-colors'
                      }
                    >
                      Tap to Scan Front
                    </button>
                  )}

                  {back ? (
                    <div
                      className={
                        pageOrientation === 'landscape'
                          ? 'h-full aspect-[1.586/1] bg-white flex items-center justify-center overflow-hidden'
                          : 'w-full h-[47.1%] bg-white flex items-center justify-center overflow-hidden'
                      }
                    >
                      <ScanImage
                        src={back.enhanced}
                        alt="NID Back"
                        fallbackKind="nid"
                        className="w-full h-full object-contain bg-white"
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setActiveCapture('back')}
                      className={
                        pageOrientation === 'landscape'
                          ? 'h-full aspect-[1.586/1] border border-dashed border-slate-300 hover:border-blue-500 flex items-center justify-center text-xs text-slate-400 hover:text-blue-600 text-center px-2 cursor-pointer transition-colors'
                          : 'h-[47.1%] aspect-[1.586/1] border border-dashed border-slate-300 hover:border-blue-500 flex items-center justify-center text-xs text-slate-400 hover:text-blue-600 text-center px-2 cursor-pointer transition-colors'
                      }
                    >
                      Tap to Scan Back
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Right 5 cols */}
      <div className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-5">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            NID Sheet Settings
          </h3>
          <button
            type="button"
            onClick={handleReset}
            className="text-xs font-medium text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 inline-flex items-center gap-1 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Start Over</span>
          </button>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => setActiveCapture('front')}
            className={`p-3 rounded-xl border text-left transition-colors cursor-pointer ${
              activeCapture === 'front'
                ? 'border-blue-600 bg-blue-50/60 dark:bg-blue-950/30'
                : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/50'
            }`}
          >
            <div className="flex items-center justify-between text-xs font-medium text-slate-900 dark:text-slate-100">
              <span>1. Front Side</span>
              {front && <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />}
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 truncate">
              {front ? 'Straightened & clean' : 'Tap to scan front'}
            </p>
          </button>

          <button
            type="button"
            onClick={() => setActiveCapture('back')}
            className={`p-3 rounded-xl border text-left transition-colors cursor-pointer ${
              activeCapture === 'back'
                ? 'border-blue-600 bg-blue-50/60 dark:bg-blue-950/30'
                : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/50'
            }`}
          >
            <div className="flex items-center justify-between text-xs font-medium text-slate-900 dark:text-slate-100">
              <span>2. Back Side</span>
              {back && <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />}
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 truncate">
              {back ? 'Straightened & clean' : 'Tap to scan back'}
            </p>
          </button>
        </div>

        <div className="grid grid-cols-3 gap-3">
          <div className="col-span-2 space-y-1.5">
            <label htmlFor="nid-title" className="block text-xs font-medium text-slate-600 dark:text-slate-300">
              Job Title
            </label>
            <input
              id="nid-title"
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

          <div className="space-y-1.5">
            <label htmlFor="nid-copies" className="block text-xs font-medium text-slate-600 dark:text-slate-300">
              Copies
            </label>
            <input
              id="nid-copies"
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
          <span className="block text-xs font-medium text-slate-600 dark:text-slate-300">
            Scan Output Color
          </span>
          <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-xl">
            <button
              type="button"
              onClick={() => {
                handleClearLoadedSyncFlag();
                onColorModeChange('color');
              }}
              className={`min-h-[40px] px-3 py-2 text-xs font-medium rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                colorMode === 'color'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              Color
            </button>
            <button
              type="button"
              onClick={() => {
                handleClearLoadedSyncFlag();
                onColorModeChange('bw');
              }}
              className={`min-h-[40px] px-3 py-2 text-xs font-medium rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                colorMode === 'bw'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              Black & White
            </button>
          </div>
        </div>

        <div className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-200">
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>Photostat Enhancement</span>
          </div>

          <div className="space-y-1">
            <div className="flex justify-between text-xs text-slate-500 dark:text-slate-400">
              <span>Contrast</span>
              <span className="font-mono tabular-nums">{Math.round(contrast * 100)}%</span>
            </div>
            <input
              type="range"
              min={0.9}
              max={1.85}
              step={0.04}
              value={contrast}
              onChange={(e) => {
                handleClearLoadedSyncFlag();
                setContrast(Number(e.target.value));
              }}
              className="w-full accent-blue-600 cursor-pointer"
            />
          </div>

          <div className="space-y-1">
            <div className="flex justify-between text-xs text-slate-500 dark:text-slate-400">
              <span>Brightness</span>
              <span className="font-mono tabular-nums">{brightness > 0 ? `+${brightness}` : brightness}</span>
            </div>
            <input
              type="range"
              min={-25}
              max={40}
              step={2}
              value={brightness}
              onChange={(e) => {
                handleClearLoadedSyncFlag();
                setBrightness(Number(e.target.value));
              }}
              className="w-full accent-blue-600 cursor-pointer"
            />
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
            disabled={!front || !back || saving}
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
                  ? 'Update Synced Sheet (1h TTL)'
                  : 'Save & Sync to R2 (1h)'}
            </span>
          </button>

          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              disabled={!front || !back || exporting}
              onClick={() => void handleDownloadPdf()}
              className="min-h-[44px] px-4 py-2.5 text-sm font-medium rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90 transition-opacity inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Download className="w-4 h-4" />
              <span>Save A4 PDF</span>
            </button>

            <button
              type="button"
              disabled={!front || !back || exporting}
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
