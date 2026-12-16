import { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Check,
  CloudUpload,
  Crop,
  Download,
  HardDrive,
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
import {
  compressForCloudSync,
  detectQuadFromImageUrl,
  loadImageElement,
  processAndEnhanceScan,
} from '../lib/imageProcessor';
import {
  quadPixelSize,
  refineQuadWithBoundingBox,
  type QuadPoints,
} from '../lib/perspectiveScanner';
import { generateNidA4Pdf } from '../lib/pdfGenerator';
import { notifyScanDevices } from '../lib/webPush';
import {
  getDriveAccessToken,
  updateScanJobFields,
  uploadPdfToGoogleDrive,
  upsertProjectJob,
} from '../lib/firebase';
import {
  clearStudioDraft,
  enqueuePendingSync,
  LOCAL_PROJECTS_UID,
  loadStudioDraft,
  removePendingSyncEntry,
  saveStudioDraft,
  TWO_HOURS_MS,
  upsertCachedScanLocally,
} from '../lib/localDraftStore';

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
  const [draftHydrated, setDraftHydrated] = useState(Boolean(editingJob));
  const [title, setTitle] = useState('National ID Card');
  const [titleEditedManually, setTitleEditedManually] = useState(false);
  const [copies, setCopies] = useState(1);
  const [contrast, setContrast] = useState(1.1);
  const [brightness, setBrightness] = useState(0);
  const [pageOrientation, setPageOrientation] = useState<'portrait' | 'landscape'>('portrait');

  const [front, setFront] = useState<CapturedSide | null>(null);
  const [back, setBack] = useState<CapturedSide | null>(null);
  const [activeCapture, setActiveCapture] = useState<'front' | 'back' | null>('front');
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
          setContrast(d.contrast ?? 1.1);
          setBrightness(d.brightness ?? 0);
          setPageOrientation(d.pageOrientation === 'landscape' ? 'landscape' : 'portrait');
          setFront(d.front);
          setBack(d.back);
          setActiveCapture(d.activeCapture);
          setPickupCode(d.pickupCode || makePickupCode());
          setSavedId(d.savedId || null);
          setStatusMessage('Restored your scanned NID (saved for 2 hours).');
        }
      })
      .finally(() => {
        if (!cancelled) setDraftHydrated(true);
      });
    return () => {
      cancelled = true;
    };
  }, [editingJob, ownerUid]);

  // Auto-persist NID draft to IndexedDB (2h TTL)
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

  const frontEnhanceKey = front
    ? `${front.raw.slice(0, 48)}:${front.raw.length}:${front.uprightRotation}:${front.rotation}:${Boolean(front.aiOriented)}:${JSON.stringify(front.quad)}:${JSON.stringify(front.box)}:${Boolean(front.loadedSynced)}`
    : '';
  const backEnhanceKey = back
    ? `${back.raw.slice(0, 48)}:${back.raw.length}:${back.uprightRotation}:${back.rotation}:${Boolean(back.aiOriented)}:${JSON.stringify(back.quad)}:${JSON.stringify(back.box)}:${Boolean(back.loadedSynced)}`
    : '';

  useEffect(() => {
    let cancelled = false;
    async function refreshEnhancements() {
      if (front && !front.loadedSynced) {
        const nextFront = await processAndEnhanceScan(front.raw, {
          quad: front.quad,
          boundingBox: front.box,
          rotationDegrees: front.rotation,
          uprightRotation: front.uprightRotation,
          disableAutoTurn: Boolean(front.aiOriented),
          colorMode,
          scanType: 'nid',
          contrast,
          brightness,
        });
        if (!cancelled) {
          setFront((prev) => (prev && prev.raw === front.raw ? { ...prev, enhanced: nextFront } : prev));
        }
      }
      if (back && !back.loadedSynced) {
        const nextBack = await processAndEnhanceScan(back.raw, {
          quad: back.quad,
          boundingBox: back.box,
          rotationDegrees: back.rotation,
          uprightRotation: back.uprightRotation,
          disableAutoTurn: Boolean(back.aiOriented),
          colorMode,
          scanType: 'nid',
          contrast,
          brightness,
        });
        if (!cancelled) {
          setBack((prev) => (prev && prev.raw === back.raw ? { ...prev, enhanced: nextBack } : prev));
        }
      }
    }
    if (front?.raw || back?.raw) {
      void refreshEnhancements();
    }
    return () => {
      cancelled = true;
    };
  }, [colorMode, contrast, brightness, frontEnhanceKey, backEnhanceKey]);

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
      const hasLiveQuarterOrient =
        rawLiveOrient === 90 || rawLiveOrient === 270;
      const hasLiveAnyOrient =
        rawLiveOrient === 0 ||
        rawLiveOrient === 90 ||
        rawLiveOrient === 180 ||
        rawLiveOrient === 270;
      // When 4 card corners are locked, avoid low-res 180° guesses; wait for full-res analyze-nid!
      const initialOrient: 0 | 90 | 180 | 270 = quad
        ? hasLiveQuarterOrient
          ? rawLiveOrient
          : 0
        : hasLiveAnyOrient
          ? rawLiveOrient
          : 0;
      const initialDisableAutoTurn = Boolean(quad ? hasLiveQuarterOrient : hasLiveAnyOrient);

      const enhanced = await processAndEnhanceScan(rawDataUrl, {
        quad,
        boundingBox: fullBox,
        rotationDegrees: 0,
        uprightRotation: initialOrient,
        disableAutoTurn: initialDisableAutoTurn,
        colorMode,
        scanType: 'nid',
        contrast,
        brightness,
      });

      const sideData: CapturedSide = {
        raw: rawDataUrl,
        enhanced,
        quad,
        box: fullBox,
        rotation: 0,
        uprightRotation: initialOrient,
        aiOriented: initialDisableAutoTurn,
        userRotated: false,
        loadedSynced: false,
      };
      const nextFront = side === 'front' ? sideData : front;
      const nextBack = side === 'back' ? sideData : back;
      const nextActiveCapture = side === 'front' ? (back ? null : 'back') : null;

      if (side === 'front') {
        setFront(sideData);
        setActiveCapture(nextActiveCapture);
        setStatusMessage(back ? 'A4 NID ready.' : 'Front scanned. Align back side.');
      } else {
        setBack(sideData);
        setActiveCapture(null);
        setStatusMessage('Both sides straightened and aligned on A4.');
      }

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
          savedId,
        } satisfies NidDraftPayload,
        draftExpiresAtRef.current,
        ownerUid
      ).then((exp) => {
        draftExpiresAtRef.current = exp;
      });

      if (user) {
        void (async () => {
          try {
            setStatusMessage(
              side === 'front'
                ? 'Front captured · verifying upright orientation...'
                : 'Back captured · verifying upright orientation...'
            );
            const aiColorSource = quad
              ? await processAndEnhanceScan(rawDataUrl, {
                  quad,
                  boundingBox: fullBox,
                  rotationDegrees: 0,
                  uprightRotation: initialOrient,
                  disableAutoTurn: initialDisableAutoTurn,
                  colorMode: 'color',
                  scanType: 'nid',
                  contrast: 1.06,
                  brightness: 4,
                })
              : rawDataUrl;
            const payloadImage = await compressForCloudSync(aiColorSource, 1_200_000);
            const controller = new AbortController();
            const timer = window.setTimeout(() => controller.abort(), 15000);
            const token = await user.getIdToken();
            const mimeMatch = payloadImage.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
            const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';

            const driveToken = getDriveAccessToken();
            const nidHeaders: Record<string, string> = {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            };
            if (driveToken) {
              nidHeaders['X-Drive-Access-Token'] = driveToken;
            }

            const res = await fetch('/api/scan/analyze-nid', {
              method: 'POST',
              signal: controller.signal,
              headers: nidHeaders,
              body: JSON.stringify({
                imageBase64: payloadImage,
                mimeType,
                side,
                alreadyCropped: Boolean(quad),
              }),
            });
            window.clearTimeout(timer);

            const contentType = res.headers.get('content-type') || '';
            if (res.ok && contentType.includes('application/json')) {
              const data = (await res.json()) as NidAnalyzeResponse;

              const detectedName = data.detectedName?.trim();
              if (detectedName) {
                setTitle((prev) => {
                  if (!titleEditedRef.current && (prev === 'National ID Card' || side === 'front')) {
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
              if (quad) {
                const delta = rawOrient === 180 ? 180 : 0;
                finalOrient = (((initialOrient + delta) % 360) as 0 | 90 | 180 | 270);
              } else {
                finalOrient = (rawOrient === 90 || rawOrient === 180 || rawOrient === 270 ? rawOrient : 0) as
                  | 0
                  | 90
                  | 180
                  | 270;
              }

              let finalQuad = quad;
              if (quad && data.boundingBox) {
                const b = data.boundingBox;
                const trimsEdge = b.ymin >= 14 || b.xmin >= 14 || b.ymax <= 986 || b.xmax <= 986;
                const saneSpan = b.xmax - b.xmin >= 740 && b.ymax - b.ymin >= 740;
                if (trimsEdge && saneSpan) {
                  const rawEl = await loadImageElement(rawDataUrl);
                  const srcW = rawEl.naturalWidth || rawEl.width || 1000;
                  const srcH = rawEl.naturalHeight || rawEl.height || 1000;
                  const sz = quadPixelSize(quad, srcW, srcH);
                  const autoTurnedQuarter = !initialDisableAutoTurn && sz.height > sz.width;
                  finalQuad = refineQuadWithBoundingBox(quad, b, initialOrient, autoTurnedQuarter);
                }
              }

              const nextBox = finalQuad ? fullBox : data.boundingBox;
              const nextRot = finalQuad ? 0 : data.rotationDegrees;
              const useDisableAutoTurn = Boolean(initialDisableAutoTurn || !finalQuad || finalOrient !== 0);
              const refined = await processAndEnhanceScan(rawDataUrl, {
                quad: finalQuad,
                boundingBox: nextBox,
                rotationDegrees: nextRot,
                uprightRotation: finalOrient,
                disableAutoTurn: useDisableAutoTurn,
                colorMode,
                scanType: 'nid',
                contrast,
                brightness,
              });

              const applyUpdate = (prev: CapturedSide | null): CapturedSide | null => {
                if (!prev || prev.raw !== rawDataUrl || prev.userRotated) return prev;
                return {
                  ...prev,
                  quad: finalQuad,
                  enhanced: refined,
                  box: nextBox,
                  rotation: nextRot,
                  uprightRotation: finalOrient,
                  aiOriented: useDisableAutoTurn,
                  loadedSynced: false,
                };
              };

              if (side === 'front') setFront(applyUpdate);
              else setBack(applyUpdate);

              setStatusMessage(
                side === 'front'
                  ? 'Front verified upright. Scan back side next.'
                  : 'Front & back verified upright on A4.'
              );
            }
          } catch {
            // Keep instant local crop
          }
        })();
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to process ID scan.');
    }
  };

  const handleApplyCornerAdjust = async (side: 'front' | 'back', quad: QuadPoints) => {
    const target = side === 'front' ? front : back;
    setAdjustingSide(null);
    if (!target) return;
    const enhanced = await processAndEnhanceScan(target.raw, {
      quad,
      uprightRotation: target.uprightRotation,
      disableAutoTurn: Boolean(target.aiOriented),
      colorMode,
      scanType: 'nid',
      contrast,
      brightness,
    });
    const updated: CapturedSide = {
      ...target,
      quad,
      enhanced,
      loadedSynced: false,
    };
    if (side === 'front') setFront(updated);
    else setBack(updated);
    setStatusMessage(`Straightened ${side} side.`);
  };

  const handleRotateSide = (side: 'front' | 'back') => {
    const setter = side === 'front' ? setFront : setBack;
    setter((prev) => {
      if (!prev) return prev;
      const nextRot = ((prev.uprightRotation + 90) % 360) as 0 | 90 | 180 | 270;
      return {
        ...prev,
        uprightRotation: nextRot,
        aiOriented: true,
        userRotated: true,
        loadedSynced: false,
      };
    });
  };

  const handleClearLoadedSyncFlag = () => {
    setFront((prev) => (prev?.loadedSynced ? { ...prev, loadedSynced: false } : prev));
    setBack((prev) => (prev?.loadedSynced ? { ...prev, loadedSynced: false } : prev));
  };

  // Real-time automatic Google account sync whenever NID sides or settings update
  const lastAutoSyncedSigRef = useRef<string>('');
  const lastPushNotifiedKeyRef = useRef<string>('');
  useEffect(() => {
    if (!draftHydrated || !user || (!front && !back)) return;
    if (front?.loadedSynced && (!back || back.loadedSynced)) {
      const loadedSig = `${user.uid}|${editingJob?.id || savedId || ''}|${front.enhanced.length}|${back?.enhanced.length || 0}|${title}|${colorMode}|${copies}`;
      lastAutoSyncedSigRef.current = loadedSig;
      return;
    }

    const sig = `${user.uid}|${savedId || ''}|${front?.enhanced.slice(0, 32) || ''}:${front?.enhanced.length || 0}|${back?.enhanced.slice(0, 32) || ''}:${back?.enhanced.length || 0}|${title}|${colorMode}|${copies}`;
    if (sig === lastAutoSyncedSigRef.current) return;

    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const [syncFront, syncBack] = await Promise.all([
            front ? compressForCloudSync(front.enhanced) : Promise.resolve(''),
            back ? compressForCloudSync(back.enhanced) : Promise.resolve(''),
          ]);
          const id = savedIdRef.current || `nid_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          const expiresAtMs = Date.now() + TWO_HOURS_MS - 10_000;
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
            frontImageData: syncFront || syncBack,
            backImageData: syncFront ? syncBack : '',
            pageCount: 1,
            printStatus: 'ready',
            expiresAtMs,
          };

          lastAutoSyncedSigRef.current = sig;
          if (!savedIdRef.current) {
            savedIdRef.current = id;
            setSavedId(id);
          }

          try {
            await upsertProjectJob(jobPayload);
            await removePendingSyncEntry(user.uid, id);
            const pushKey = `${id}:${Boolean(syncFront)}:${Boolean(syncBack)}:${jobPayload.title}`;
            if (lastPushNotifiedKeyRef.current !== pushKey) {
              lastPushNotifiedKeyRef.current = pushKey;
              void notifyScanDevices(user, {
                title: 'NID Scan Synced',
                body: `${jobPayload.title} (${syncFront && syncBack ? 'Front & Back' : '1 side'} · Ref ${pickupCode})`,
                scanId: id,
                eventType: 'updated',
                pickupCode,
              });
            }
          } catch {
            await upsertCachedScanLocally(user.uid, jobPayload as ScanJob);
            await enqueuePendingSync(user.uid, jobPayload);
          }
        } catch {
          // Will retry on next change
        }
      })();
    }, 950);

    return () => window.clearTimeout(timer);
  }, [draftHydrated, user, front, back, title, colorMode, copies, pickupCode, savedId, editingJob?.id]);

  // Register imperative instant-save handler for Back button & Home logo clicks
  useEffect(() => {
    if (!onRegisterSaveNow) return;
    onRegisterSaveNow(async () => {
      const snap = liveStateRef.current;
      if (!snap.front && !snap.back) return;
      const [syncFront, syncBack] = await Promise.all([
        snap.front ? compressForCloudSync(snap.front.enhanced || snap.front.raw) : Promise.resolve(''),
        snap.back ? compressForCloudSync(snap.back.enhanced || snap.back.raw) : Promise.resolve(''),
      ]);
      if (!syncFront && !syncBack) return;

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
        frontImageData: syncFront || syncBack,
        backImageData: syncFront ? syncBack : '',
        pageCount: 1,
        printStatus: 'ready',
        expiresAtMs: Date.now() + TWO_HOURS_MS - 10_000,
      };

      await upsertCachedScanLocally(targetUid, jobPayload as ScanJob);
      if (snap.user) {
        try {
          await upsertProjectJob(jobPayload);
          await removePendingSyncEntry(snap.user.uid, id);
          void notifyScanDevices(snap.user, {
            title: 'NID Project Ready',
            body: `${jobPayload.title} (Ref ${snap.pickupCode})`,
            scanId: id,
            eventType: 'saved',
            pickupCode: snap.pickupCode,
          });
        } catch {
          await enqueuePendingSync(snap.user.uid, jobPayload);
        }
      } else {
        await enqueuePendingSync(targetUid, jobPayload);
      }
      await clearStudioDraft('nid', snap.ownerUid);
      onOfflineSaved?.(jobPayload as ScanJob);
    });
    return () => onRegisterSaveNow(null);
  }, [onOfflineSaved, onRegisterSaveNow]);

  const handleSaveToCloud = async () => {
    if (!front || !back) return;
    if (!user) {
      await onRequestLogin();
      return;
    }
    setSaving(true);
    setErrorMessage(null);
    try {
      const [syncFront, syncBack] = await Promise.all([
        compressForCloudSync(front.enhanced),
        compressForCloudSync(back.enhanced),
      ]);
      const id = savedId || `nid_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const expiresAtMs = Date.now() + TWO_HOURS_MS - 10_000;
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
        frontImageData: syncFront,
        backImageData: syncBack,
        pageCount: 1,
        printStatus: 'ready',
        expiresAtMs,
      };

      try {
        const isUpdate = Boolean(savedId);
        await upsertProjectJob(jobPayload);
        await upsertCachedScanLocally(user.uid, jobPayload as ScanJob);
        await removePendingSyncEntry(user.uid, id);
        await clearStudioDraft('nid', ownerUid);
        setSavedId(id);
        setStatusMessage(
          isUpdate
            ? 'Updated synced NID project on your Google account.'
            : 'Saved to your Google account. Synced across devices for 2 hours.'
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
        await upsertCachedScanLocally(user.uid, jobPayload as ScanJob);
        await enqueuePendingSync(user.uid, jobPayload);
        await clearStudioDraft('nid', ownerUid);
        setSavedId(id);
        onOfflineSaved?.(jobPayload as ScanJob);
        setStatusMessage('Network unavailable — kept saved locally for 2 hours and will sync when online.');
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

  const handleSavePdfToDrive = async () => {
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
      await uploadPdfToGoogleDrive(pdf.blob, pdf.filename);
      setStatusMessage(`Saved ${pdf.filename} to Google Drive ("Fizain Scan" folder).`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to save NID PDF to Google Drive.');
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
    setPageOrientation('portrait');
    setSavedId(null);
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
                      <img
                        src={front.enhanced}
                        alt="NID Front"
                        referrerPolicy="no-referrer"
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
                      <img
                        src={back.enhanced}
                        alt="NID Back"
                        referrerPolicy="no-referrer"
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
              max={1.7}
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
                ? 'Sign in with Google to Sync (2h)'
                : savedId
                  ? 'Update Synced Sheet (2h TTL)'
                  : 'Save & Sync Across Devices (2h)'}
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

          <button
            type="button"
            disabled={!front || !back || exporting}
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
