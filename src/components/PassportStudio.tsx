import { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Camera,
  CloudUpload,
  Download,
  HardDrive,
  Loader2,
  LogIn,
  Minus,
  Plus,
  RotateCcw,
  Share2,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import type {
  ColorMode,
  PassportAnalyzeResponse,
  PassportBgColor,
  PassportSizeId,
  ScanJob,
} from '../types';
import { CameraScanner } from './CameraScanner';
import { compressForCloudSync } from '../lib/imageProcessor';
import {
  A4_DPI,
  A4_HEIGHT_PX,
  A4_WIDTH_PX,
  buildPassportStudioPrompt,
  computePassportSheetLayout,
  cropQuadToDataUrl,
  getPassportSizePreset,
  PASSPORT_BG_PALETTE,
  PASSPORT_SIZE_PRESETS,
  passportDimensionsToPixels,
  processPassportPortrait,
  renderPassportA4SheetImage,
  resolvePromptPaletteFallback,
} from '../lib/passportProcessor';
import type { QuadPoints } from '../lib/perspectiveScanner';
import { generatePassportA4Pdf } from '../lib/pdfGenerator';
import { createScanJob, updateScanJobFields, uploadPdfToGoogleDrive } from '../lib/firebase';
import {
  clearStudioDraft,
  enqueuePendingSync,
  loadStudioDraft,
  saveStudioDraft,
  TWO_HOURS_MS,
} from '../lib/localDraftStore';

interface PassportStudioProps {
  user: User | null;
  onRequestLogin: () => Promise<void>;
  editingJob: ScanJob | null;
  onClearEditing: () => void;
  onExitScanner?: () => void;
  onSaved: (jobId: string, pickupCode: string) => void;
  onOfflineSaved?: (job: ScanJob) => void;
}

function makePickupCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'FZ-';
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

export function parsePassportMetaFromJob(job: ScanJob): {
  bgColor: PassportBgColor;
  sizeId: PassportSizeId;
  showBorders: boolean;
} {
  const lower = (job.language || '').toLowerCase();
  const bgColor: PassportBgColor = lower.includes('lightgray')
    ? 'lightgray'
    : lower.includes('skyblue')
      ? 'skyblue'
      : lower.includes('white')
        ? 'white'
        : 'blue';
  const sizeId: PassportSizeId = lower.includes('35x45')
    ? '35x45'
    : lower.includes('51x51')
      ? '51x51'
      : '45x55';
  const showBorders = !lower.includes('noborder');
  return { bgColor, sizeId, showBorders };
}

function getPassportAspectClass(sizeId: PassportSizeId): string {
  if (sizeId === '51x51') return 'aspect-square';
  if (sizeId === '35x45') return 'aspect-[413/531]';
  return 'aspect-[531/651]';
}

const COPY_PRESETS = [4, 8, 12, 16, 20];
const SIZE_IDS: PassportSizeId[] = ['45x55', '35x45', '51x51'];
const BG_OPTIONS: PassportBgColor[] = ['skyblue', 'blue', 'white', 'lightgray'];

interface PassportDraftPayload {
  bgColor: PassportBgColor;
  bgPrompt: string;
  bgChosen: boolean;
  sizeId: PassportSizeId;
  showBorders: boolean;
  rawImage: string | null;
  quad: QuadPoints | null;
  analysis: PassportAnalyzeResponse | null;
  singlePhoto: string | null;
  a4SheetImage: string | null;
  title: string;
  copies: number;
  colorMode: ColorMode;
  zoom: number;
  offsetY: number;
  detailStrength: number;
  retouchStrength: number;
  brightnessOffset: number;
  pickupCode: string;
  savedId: string | null;
}

export function PassportStudio({
  user,
  onRequestLogin,
  editingJob,
  onClearEditing,
  onExitScanner,
  onSaved,
  onOfflineSaved,
}: PassportStudioProps) {
  const [draftHydrated, setDraftHydrated] = useState(Boolean(editingJob));
  const [bgColor, setBgColor] = useState<PassportBgColor>('skyblue');
  const [bgPrompt, setBgPrompt] = useState(() => buildPassportStudioPrompt('Sky Blue'));
  const [bgChosen, setBgChosen] = useState(false);
  const [sizeId, setSizeId] = useState<PassportSizeId>('45x55');
  const [showBorders, setShowBorders] = useState(true);

  const [rawImage, setRawImage] = useState<string | null>(null);
  const [quad, setQuad] = useState<QuadPoints | null>(null);
  const [analysis, setAnalysis] = useState<PassportAnalyzeResponse | null>(null);
  const [singlePhoto, setSinglePhoto] = useState<string | null>(null);
  const [a4SheetImage, setA4SheetImage] = useState<string | null>(null);

  const [title, setTitle] = useState('Passport Photo');
  const [copies, setCopies] = useState(8);
  const [colorMode, setColorMode] = useState<ColorMode>('color');
  const [zoom, setZoom] = useState(1.0);
  const [offsetY, setOffsetY] = useState(0);
  const [detailStrength, setDetailStrength] = useState(0.36);
  const [retouchStrength, setRetouchStrength] = useState(0.55);
  const [brightnessOffset, setBrightnessOffset] = useState(0);

  const [previewTab, setPreviewTab] = useState<'a4' | 'single'>('a4');
  const [analyzing, setAnalyzing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pickupCode, setPickupCode] = useState<string>(() => makePickupCode());
  const [savedId, setSavedId] = useState<string | null>(null);
  const isLoadedPhotoRef = useRef(false);
  const draftExpiresAtRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (editingJob) {
      setDraftHydrated(true);
      return;
    }
    let cancelled = false;
    void loadStudioDraft<PassportDraftPayload>('passport')
      .then((res) => {
        if (cancelled || !res) return;
        const d = res.data;
        draftExpiresAtRef.current = res.expiresAtMs;
        if (d.rawImage || d.singlePhoto) {
          isLoadedPhotoRef.current = false;
          setBgColor(d.bgColor || 'skyblue');
          setBgPrompt(d.bgPrompt || '');
          setBgChosen(Boolean(d.bgChosen));
          setSizeId(d.sizeId || '45x55');
          setShowBorders(d.showBorders ?? true);
          setRawImage(d.rawImage);
          setQuad(d.quad);
          setAnalysis(d.analysis);
          setSinglePhoto(d.singlePhoto);
          setA4SheetImage(d.a4SheetImage);
          setTitle(d.title || 'Passport Photo');
          setCopies(d.copies || 8);
          setColorMode(d.colorMode || 'color');
          setZoom(d.zoom ?? 1.0);
          setOffsetY(d.offsetY ?? 0);
          setDetailStrength(d.detailStrength ?? 0.36);
          setRetouchStrength(d.retouchStrength ?? 0.55);
          setBrightnessOffset(d.brightnessOffset ?? 0);
          setPickupCode(d.pickupCode || makePickupCode());
          setSavedId(d.savedId || null);
          setStatusMessage('Restored your passport photo (saved for 2 hours).');
        }
      })
      .finally(() => {
        if (!cancelled) setDraftHydrated(true);
      });
    return () => {
      cancelled = true;
    };
  }, [editingJob]);

  useEffect(() => {
    if (!draftHydrated || (!rawImage && !singlePhoto)) return;
    const timer = window.setTimeout(() => {
      const payload: PassportDraftPayload = {
        bgColor,
        bgPrompt,
        bgChosen,
        sizeId,
        showBorders,
        rawImage,
        quad,
        analysis,
        singlePhoto,
        a4SheetImage,
        title,
        copies,
        colorMode,
        zoom,
        offsetY,
        detailStrength,
        retouchStrength,
        brightnessOffset,
        pickupCode,
        savedId,
      };
      void saveStudioDraft('passport', payload, draftExpiresAtRef.current).then((exp) => {
        draftExpiresAtRef.current = exp;
      });
    }, 220);
    return () => window.clearTimeout(timer);
  }, [
    draftHydrated,
    bgColor,
    bgPrompt,
    bgChosen,
    sizeId,
    showBorders,
    rawImage,
    quad,
    analysis,
    singlePhoto,
    a4SheetImage,
    title,
    copies,
    colorMode,
    zoom,
    offsetY,
    detailStrength,
    retouchStrength,
    brightnessOffset,
    pickupCode,
    savedId,
  ]);

  useEffect(() => {
    if (editingJob && editingJob.language.startsWith('Passport')) {
      isLoadedPhotoRef.current = true;
      const single = editingJob.backImageData || editingJob.frontImageData;
      const meta = parsePassportMetaFromJob(editingJob);
      setBgChosen(true);
      setBgColor(meta.bgColor);
      setSizeId(meta.sizeId);
      setShowBorders(meta.showBorders);
      setRawImage(single);
      setSinglePhoto(single);
      setQuad(null);
      setAnalysis(null);
      setTitle(editingJob.title);
      setCopies(editingJob.copies || 8);
      setColorMode(editingJob.colorMode);
      setPickupCode(editingJob.pickupCode);
      setSavedId(editingJob.id);
      setStatusMessage('Loaded synced passport sheet.');
      void renderPassportA4SheetImage(single, editingJob.copies || 8, {
        sizeId: meta.sizeId,
        showBorders: meta.showBorders,
      }).then(setA4SheetImage);
    }
  }, [editingJob]);

  useEffect(() => {
    let cancelled = false;
    async function rebuild() {
      if (!rawImage) return;
      if (isLoadedPhotoRef.current) {
        const sheet = await renderPassportA4SheetImage(rawImage, copies, { sizeId, showBorders });
        if (!cancelled) setA4SheetImage(sheet);
        return;
      }

      const processed = await processPassportPortrait(rawImage, {
        bgColor,
        bgPrompt,
        sizeId,
        quad,
        analysis,
        zoom,
        offsetY,
        detailStrength,
        retouchStrength,
        brightnessOffset,
        colorMode,
      });
      if (cancelled) return;
      setSinglePhoto(processed);

      const sheet = await renderPassportA4SheetImage(processed, copies, { sizeId, showBorders });
      if (!cancelled) setA4SheetImage(sheet);
    }
    void rebuild();
    return () => {
      cancelled = true;
    };
  }, [
    analysis,
    bgColor,
    bgPrompt,
    brightnessOffset,
    colorMode,
    copies,
    detailStrength,
    offsetY,
    quad,
    rawImage,
    retouchStrength,
    showBorders,
    sizeId,
    zoom,
  ]);

  const getAuthToken = useCallback(async () => {
    if (!user) return null;
    return user.getIdToken();
  }, [user]);

  const runPassportAnalysis = useCallback(
    async (
      srcUrl: string,
      srcQuad: QuadPoints | null,
      promptText: string,
      presetColor: PassportBgColor,
      activeSizeId: PassportSizeId
    ) => {
      if (!user) return;
      setAnalyzing(true);
      try {
        const analysisSource = srcQuad ? await cropQuadToDataUrl(srcUrl, srcQuad, activeSizeId) : srcUrl;
        const payloadImage = await compressForCloudSync(analysisSource, 900_000);
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 15000);
        const token = await user.getIdToken();
        const mimeMatch = payloadImage.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
        const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';

        const res = await fetch('/api/scan/analyze-passport', {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            imageBase64: payloadImage,
            mimeType,
            bgPrompt: promptText,
            bgColor: presetColor,
          }),
        });
        window.clearTimeout(timer);

        const contentType = res.headers.get('content-type') || '';
        if (res.ok && contentType.includes('application/json')) {
          const aiResult = (await res.json()) as PassportAnalyzeResponse;
          setAnalysis(aiResult);
          const bgName =
            aiResult.promptBg?.label || resolvePromptPaletteFallback(promptText, presetColor).label;
          const preset = getPassportSizePreset(activeSizeId);
          setStatusMessage(`Studio portrait ready (${bgName} BG · ${preset.shortLabel}).`);
        }
      } catch {
        // Keep fast local geodesic studio cutout
      } finally {
        setAnalyzing(false);
      }
    },
    [user]
  );

  const handleCapturePassport = async (dataUrl: string, detectedQuad: QuadPoints | null) => {
    isLoadedPhotoRef.current = false;
    setSavedId(null);
    setPickupCode(makePickupCode());
    setRawImage(dataUrl);
    setQuad(detectedQuad);
    setAnalysis(null);
    setErrorMessage(null);
    const activePrompt = bgPrompt.trim() || buildPassportStudioPrompt(PASSPORT_BG_PALETTE[bgColor].label);
    setStatusMessage('Single 4K HD studio portrait created. Top-left A4 sheet updated.');

    try {
      const processed = await processPassportPortrait(dataUrl, {
        bgColor,
        bgPrompt: activePrompt,
        sizeId,
        quad: detectedQuad,
        zoom,
        offsetY,
        detailStrength,
        retouchStrength,
        brightnessOffset,
        colorMode,
      });
      setSinglePhoto(processed);
      const sheet = await renderPassportA4SheetImage(processed, copies, { sizeId, showBorders });
      setA4SheetImage(sheet);

      if (user) {
        void runPassportAnalysis(dataUrl, detectedQuad, activePrompt, bgColor, sizeId);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not process passport photo.');
    }
  };

  const handleSaveToCloud = async () => {
    if (!singlePhoto || !a4SheetImage) return;
    if (!user) {
      await onRequestLogin();
      return;
    }
    setSaving(true);
    setErrorMessage(null);
    try {
      const passportLanguage = `Passport · ${bgColor} · ${sizeId}${showBorders ? '' : ' · noborder'}`;
      const id = savedId || `pass_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const expiresAtMs = Date.now() + TWO_HOURS_MS;
      const syncSheet = await compressForCloudSync(a4SheetImage, 310_000);
      const syncSingle = await compressForCloudSync(singlePhoto, 260_000);

      try {
        if (savedId) {
          await updateScanJobFields(user.uid, savedId, {
            title,
            colorMode,
            copies,
            language: passportLanguage,
            extractedText: '',
            exportMode: 'image',
            fontSize: 12,
            lineHeight: 1.5,
            textAlign: 'left',
            frontImageData: syncSheet,
          });
          setStatusMessage('Updated synced passport sheet on your Google account.');
          onSaved(savedId, pickupCode);
        } else {
          await createScanJob({
            id,
            ownerId: user.uid,
            title,
            scanType: 'document',
            colorMode,
            pickupCode,
            copies,
            paperSize: 'A4',
            language: passportLanguage,
            extractedText: '',
            exportMode: 'image',
            fontSize: 12,
            lineHeight: 1.5,
            textAlign: 'left',
            frontImageData: syncSheet,
            backImageData: syncSingle,
            pageCount: 1,
            printStatus: 'ready',
            expiresAtMs,
          });
          setSavedId(id);
          setStatusMessage('Saved to your Google account. Synced across devices for 2 hours.');
          onSaved(id, pickupCode);
        }
      } catch (err) {
        const offlineJob: Omit<ScanJob, 'createdAt' | 'updatedAt'> = {
          id,
          ownerId: user.uid,
          title,
          scanType: 'document',
          colorMode,
          pickupCode,
          copies,
          paperSize: 'A4',
          language: passportLanguage,
          extractedText: '',
          exportMode: 'image',
          fontSize: 12,
          lineHeight: 1.5,
          textAlign: 'left',
          frontImageData: syncSheet,
          backImageData: syncSingle,
          pageCount: 1,
          printStatus: 'ready',
          expiresAtMs,
        };
        await enqueuePendingSync(user.uid, offlineJob);
        setSavedId(id);
        onOfflineSaved?.(offlineJob as ScanJob);
        setStatusMessage('Network unavailable — kept saved locally for 2 hours and will sync when online.');
        if (err instanceof Error && err.message.includes('PERMISSION_DENIED')) {
          setErrorMessage(err.message);
        }
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not save passport sheet.');
    } finally {
      setSaving(false);
    }
  };

  const handleDownloadPdf = async () => {
    if (!singlePhoto) return;
    setExporting(true);
    setErrorMessage(null);
    try {
      const pdf = await generatePassportA4Pdf({
        title,
        passportImageData: singlePhoto,
        copies,
        sizeId,
        showBorders,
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
        `Exported ${pdf.filename} (${copies} ${copies === 1 ? 'copy' : 'copies'} · ${pdf.pageCount} A4 ${pdf.pageCount === 1 ? 'page' : 'pages'}).`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to generate A4 Passport PDF.');
    } finally {
      setExporting(false);
    }
  };

  const handleSavePdfToDrive = async () => {
    if (!singlePhoto) return;
    setExporting(true);
    setErrorMessage(null);
    try {
      const pdf = await generatePassportA4Pdf({
        title,
        passportImageData: singlePhoto,
        copies,
        sizeId,
        showBorders,
      });
      await uploadPdfToGoogleDrive(pdf.blob, pdf.filename);
      setStatusMessage(`Saved ${pdf.filename} to Google Drive ("Fizain Scan" folder).`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to save Passport PDF to Google Drive.');
    } finally {
      setExporting(false);
    }
  };

  const handleSharePdf = async () => {
    if (!singlePhoto) return;
    setExporting(true);
    setErrorMessage(null);
    try {
      const pdf = await generatePassportA4Pdf({
        title,
        passportImageData: singlePhoto,
        copies,
        sizeId,
        showBorders,
      });
      const preset = getPassportSizePreset(sizeId);
      const file = new File([pdf.blob], pdf.filename, { type: 'application/pdf' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          title: `${title} (${copies} Passport Copies · A4)`,
          text: `${preset.shortLabel} · ${PASSPORT_BG_PALETTE[bgColor].label} BG · ${copies} copies`,
          files: [file],
        });
        setStatusMessage('Shared A4 Passport PDF.');
      } else {
        const url = URL.createObjectURL(pdf.blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = pdf.filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(url);
        setStatusMessage(`Downloaded ${pdf.filename}.`);
      }
    } catch {
      setStatusMessage('Share cancelled.');
    } finally {
      setExporting(false);
    }
  };

  const handleRetake = () => {
    isLoadedPhotoRef.current = false;
    setRawImage(null);
    setSinglePhoto(null);
    setA4SheetImage(null);
    setQuad(null);
    setAnalysis(null);
    setSavedId(null);
    setStatusMessage(null);
    setErrorMessage(null);
    draftExpiresAtRef.current = undefined;
    void clearStudioDraft('passport');
    onClearEditing();
  };

  if (!draftHydrated) {
    return (
      <div className="min-h-[300px] flex items-center justify-center">
        <Loader2 className="w-5 h-5 animate-spin text-slate-400" />
      </div>
    );
  }

  const activePreset = getPassportSizePreset(sizeId);
  const { widthPx: photoPxW, heightPx: photoPxH } = passportDimensionsToPixels(activePreset, A4_DPI);
  const sheetLayout = computePassportSheetLayout(sizeId, copies);

  // Step 1: Choose Background Color & Passport Size
  if (!bgChosen && !rawImage) {
    return (
      <section className="max-w-2xl mx-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-5">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-slate-900 dark:text-slate-100">
              Choose Studio Background &amp; Size
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Generates one clean {activePreset.shortLabel} portrait ({photoPxW} × {photoPxH} px @ {A4_DPI} DPI), then aligns copies top-left on A4
            </p>
          </div>
          {onExitScanner && (
            <button
              type="button"
              onClick={onExitScanner}
              className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer whitespace-nowrap shrink-0"
            >
              Back
            </button>
          )}
        </div>

        <div className="space-y-2">
          <span className="block text-xs font-medium text-slate-600 dark:text-slate-300">
            Passport Size Preset
          </span>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {SIZE_IDS.map((id) => {
              const p = PASSPORT_SIZE_PRESETS[id];
              const dims = passportDimensionsToPixels(p, A4_DPI);
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setSizeId(id)}
                  className={`p-3 rounded-xl border text-left transition-colors cursor-pointer ${
                    sizeId === id
                      ? 'border-blue-600 bg-blue-50/70 dark:bg-blue-950/40'
                      : 'border-slate-200 dark:border-slate-700 hover:border-blue-500'
                  }`}
                >
                  <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    {p.shortLabel}
                  </p>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
                    {dims.widthPx} × {dims.heightPx} px
                  </p>
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {BG_OPTIONS.map((option) => {
            const meta = PASSPORT_BG_PALETTE[option];
            const isLight = option === 'white' || option === 'lightgray';
            return (
              <button
                key={option}
                type="button"
                onClick={() => {
                  setBgColor(option);
                  setBgPrompt(buildPassportStudioPrompt(meta.label));
                  setBgChosen(true);
                }}
                className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-blue-600 dark:hover:border-blue-500 text-left transition-colors space-y-2.5 cursor-pointer"
              >
                <div
                  className="w-full h-16 rounded-lg border border-slate-200 dark:border-slate-600 flex items-center justify-center"
                  style={{ backgroundColor: meta.hex }}
                >
                  <Camera className={`w-5 h-5 ${isLight ? 'text-slate-500' : 'text-white/90'}`} />
                </div>
                <div>
                  <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    {meta.label}
                  </p>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    4K studio prompt · Free
                  </p>
                </div>
              </button>
            );
          })}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = bgPrompt.trim();
            if (!trimmed) return;
            const formatted = trimmed.toLowerCase().includes('make me appear')
              ? trimmed
              : buildPassportStudioPrompt(trimmed);
            setBgPrompt(formatted);
            setBgChosen(true);
          }}
          className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2"
        >
          <label
            htmlFor="passport-bg-prompt-init"
            className="block text-xs font-medium text-slate-600 dark:text-slate-300"
          >
            Or enter any background color / prompt (Free Gemini Studio)
          </label>
          <div className="flex items-center gap-2">
            <input
              id="passport-bg-prompt-init"
              type="text"
              maxLength={240}
              value={bgPrompt}
              onChange={(e) => setBgPrompt(e.target.value)}
              placeholder="e.g. sky blue, light gray, pure white, emerald..."
              className="flex-1 min-h-[42px] px-3 py-2 text-sm rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
            <button
              type="submit"
              disabled={!bgPrompt.trim()}
              className="min-h-[42px] px-4 py-2 text-xs font-semibold rounded-xl bg-blue-600 text-white hover:bg-blue-700 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-40"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Open Camera</span>
            </button>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Prompt template: “Make me appear in ___ color background removing current full background and making me pose properly and shot in 4K HD in studio lighting removing dark spots and adding more details in the image properly”
          </p>
        </form>
      </section>
    );
  }

  // Step 2: Live Camera Capture
  if (!rawImage) {
    return (
      <CameraScanner
        mode="passport"
        label={`Passport Photo (${activePreset.shortLabel})`}
        passportBg={bgColor}
        passportPrompt={bgPrompt}
        getAuthToken={user ? getAuthToken : undefined}
        onCapture={(url, detectedQuad) => void handleCapturePassport(url, detectedQuad)}
        onCancel={() => setBgChosen(false)}
      />
    );
  }

  // Step 3: Studio Photo Preview + Deterministic Top-Left A4 Sheet + Export
  const bgDisplayLabel =
    analysis?.promptBg?.label || resolvePromptPaletteFallback(bgPrompt, bgColor).label;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      <div className="lg:col-span-6 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              {previewTab === 'single' ? 'Studio Photo Preview' : 'A4 Top-Left Sheet Preview'}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
              {activePreset.shortLabel} ({photoPxW}×{photoPxH} px) · {bgDisplayLabel} ·{' '}
              {previewTab === 'single'
                ? 'Single portrait'
                : `${sheetLayout.placements.length} of ${copies} copies · ${A4_WIDTH_PX}×${A4_HEIGHT_PX} px`}
            </p>
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
            <button
              type="button"
              onClick={() => setPreviewTab('a4')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                previewTab === 'a4'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              A4 Sheet
            </button>
            <button
              type="button"
              onClick={() => setPreviewTab('single')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                previewTab === 'single'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              Studio Photo
            </button>
          </div>
        </div>

        <div className="bg-slate-100 dark:bg-slate-950 rounded-xl p-4 sm:p-5 flex flex-col items-center gap-2">
          {previewTab === 'a4' ? (
            <div className="w-full max-w-[380px] aspect-[210/297] bg-white rounded-md shadow-sm border border-slate-200 overflow-hidden flex items-center justify-center">
              {a4SheetImage ? (
                <img
                  src={a4SheetImage}
                  alt="A4 top-left aligned passport sheet"
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-contain"
                />
              ) : (
                <Loader2 className="w-6 h-6 animate-spin text-slate-400" />
              )}
            </div>
          ) : (
            <div
              className={`w-full max-w-[270px] ${getPassportAspectClass(sizeId)} bg-white rounded-md shadow-sm overflow-hidden flex items-center justify-center ${
                showBorders ? 'border-2 border-slate-900' : 'border border-slate-200 dark:border-slate-700'
              }`}
            >
              {singlePhoto ? (
                <img
                  src={singlePhoto}
                  alt="Single clean studio passport portrait"
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-cover"
                />
              ) : (
                <Loader2 className="w-6 h-6 animate-spin text-slate-400" />
              )}
            </div>
          )}

          {copies > sheetLayout.maxCopiesPerPage && previewTab === 'a4' && (
            <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              Page 1 fits {sheetLayout.maxCopiesPerPage} copies ({sheetLayout.maxCols}×{sheetLayout.maxRows}) · Remaining {copies - sheetLayout.maxCopiesPerPage} flow onto A4 Page 2 in PDF
            </p>
          )}
        </div>

        {!isLoadedPhotoRef.current && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-slate-200 dark:border-slate-800">
            <div className="space-y-1">
              <div className="flex justify-between text-xs text-slate-500 dark:text-slate-400">
                <span className="inline-flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5" />
                  Studio Retouch
                </span>
                <span className="font-mono tabular-nums">{Math.round(retouchStrength * 100)}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={retouchStrength}
                onChange={(e) => setRetouchStrength(Number(e.target.value))}
                className="w-full accent-blue-600 cursor-pointer"
              />
            </div>

            <div className="space-y-1">
              <div className="flex justify-between text-xs text-slate-500 dark:text-slate-400">
                <span className="inline-flex items-center gap-1.5">
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  Eye &amp; Hair Detail
                </span>
                <span className="font-mono tabular-nums">{Math.round(detailStrength * 100)}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={0.65}
                step={0.05}
                value={detailStrength}
                onChange={(e) => setDetailStrength(Number(e.target.value))}
                className="w-full accent-blue-600 cursor-pointer"
              />
            </div>

            <div className="space-y-1">
              <div className="flex justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>Studio Lighting</span>
                <span className="font-mono tabular-nums">
                  {brightnessOffset > 0 ? `+${brightnessOffset}` : brightnessOffset}
                </span>
              </div>
              <input
                type="range"
                min={-20}
                max={30}
                step={2}
                value={brightnessOffset}
                onChange={(e) => setBrightnessOffset(Number(e.target.value))}
                className="w-full accent-blue-600 cursor-pointer"
              />
            </div>

            <div className="space-y-1">
              <div className="flex justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>Zoom</span>
                <span className="font-mono tabular-nums">{zoom.toFixed(2)}×</span>
              </div>
              <input
                type="range"
                min={0.9}
                max={1.45}
                step={0.05}
                value={zoom}
                onChange={(e) => setZoom(Number(e.target.value))}
                className="w-full accent-blue-600 cursor-pointer"
              />
            </div>

            <div className="space-y-1">
              <div className="flex justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>Head Position</span>
                <span className="font-mono tabular-nums">{Math.round(offsetY * 100)}%</span>
              </div>
              <input
                type="range"
                min={-0.16}
                max={0.16}
                step={0.02}
                value={offsetY}
                onChange={(e) => setOffsetY(Number(e.target.value))}
                className="w-full accent-blue-600 cursor-pointer"
              />
            </div>
          </div>
        )}
      </div>

      <div className="lg:col-span-6 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Size, Copies, Background &amp; Export
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {analyzing
                ? 'Segmenting hair, leveling pose & removing dark spots...'
                : `True 300 DPI A4 (${A4_WIDTH_PX}×${A4_HEIGHT_PX} px) · 1px left/top margin · 4 across + 1 space after 4th`}
            </p>
          </div>

          <button
            type="button"
            onClick={handleRetake}
            className="text-xs font-medium text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Retake</span>
          </button>
        </div>

        {/* Size & Cut Border Controls */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
              Passport Size ({A4_DPI} DPI)
            </span>
            <button
              type="button"
              onClick={() => setShowBorders((prev) => !prev)}
              className={`px-2.5 py-1 text-xs font-medium rounded-lg border transition-colors cursor-pointer ${
                showBorders
                  ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                  : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
              }`}
            >
              Borders: {showBorders ? 'On (2px)' : 'Off'}
            </button>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {SIZE_IDS.map((id) => {
              const p = PASSPORT_SIZE_PRESETS[id];
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setSizeId(id)}
                  className={`min-h-[40px] px-2.5 py-1.5 text-xs font-medium rounded-xl border transition-colors cursor-pointer ${
                    sizeId === id
                      ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                      : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  {p.shortLabel}
                </button>
              );
            })}
          </div>
        </div>

        {/* Copy Count Selector */}
        <div className="space-y-2.5">
          <label
            htmlFor="passport-copies-input"
            className="block text-sm font-semibold text-slate-800 dark:text-slate-200"
          >
            How many copies do you want on A4?
          </label>

          <div className="flex flex-wrap items-center gap-2">
            {COPY_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setCopies(preset)}
                className={`min-h-[40px] px-3.5 py-1.5 text-xs font-semibold font-mono tabular-nums rounded-lg border transition-colors cursor-pointer ${
                  copies === preset
                    ? 'border-blue-600 bg-blue-600 text-white'
                    : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:border-blue-500'
                }`}
              >
                {preset}
              </button>
            ))}

            <div className="flex items-center gap-1 ml-auto">
              <button
                type="button"
                aria-label="Decrease copies"
                onClick={() => setCopies((c) => Math.max(1, c - 1))}
                className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <input
                id="passport-copies-input"
                type="number"
                min={1}
                max={sheetLayout.maxCopiesPerPage * 2}
                value={copies}
                onChange={(e) =>
                  setCopies(
                    Math.max(
                      1,
                      Math.min(sheetLayout.maxCopiesPerPage * 2, Math.round(Number(e.target.value) || 1))
                    )
                  )
                }
                className="w-16 min-h-[40px] px-2 text-center text-sm font-mono tabular-nums rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <button
                type="button"
                aria-label="Increase copies"
                onClick={() => setCopies((c) => Math.min(sheetLayout.maxCopiesPerPage * 2, c + 1))}
                className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>

        {/* Background Color Switcher & Custom Studio Prompt */}
        <div className="space-y-2.5">
          <span className="block text-xs font-medium text-slate-600 dark:text-slate-300">
            Studio Color Background &amp; Retouch Prompt (Free)
          </span>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {BG_OPTIONS.map((option) => {
              const meta = PASSPORT_BG_PALETTE[option];
              const presetPrompt = buildPassportStudioPrompt(meta.label);
              const active =
                bgColor === option && (!bgPrompt.trim() || bgPrompt.trim() === presetPrompt);
              return (
                <button
                  key={option}
                  type="button"
                  onClick={() => {
                    setBgColor(option);
                    setBgPrompt(presetPrompt);
                    setAnalysis((prev) => (prev ? { ...prev, promptBg: undefined } : prev));
                    if (rawImage && user) {
                      void runPassportAnalysis(rawImage, quad, presetPrompt, option, sizeId);
                    }
                  }}
                  className={`min-h-[44px] px-2.5 py-2 rounded-xl border text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap cursor-pointer ${
                    active
                      ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                      : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  <span
                    className="w-3.5 h-3.5 rounded-xs border border-slate-300 dark:border-slate-600 shrink-0"
                    style={{ backgroundColor: meta.hex }}
                  />
                  <span>{meta.label}</span>
                </button>
              );
            })}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = bgPrompt.trim();
              if (!trimmed) return;
              const formatted = trimmed.toLowerCase().includes('make me appear')
                ? trimmed
                : buildPassportStudioPrompt(trimmed);
              setBgPrompt(formatted);
              if (rawImage && user) {
                void runPassportAnalysis(rawImage, quad, formatted, bgColor, sizeId);
              }
            }}
            className="flex items-center gap-2"
          >
            <input
              type="text"
              maxLength={240}
              value={bgPrompt}
              onChange={(e) => setBgPrompt(e.target.value)}
              placeholder="Color or full studio prompt (e.g. ivory, soft sky blue, light gray)..."
              className="flex-1 min-h-[38px] px-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
            <button
              type="submit"
              disabled={!bgPrompt.trim() || analyzing}
              className="min-h-[38px] px-3 py-1.5 text-xs font-medium rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/40 inline-flex items-center gap-1 whitespace-nowrap cursor-pointer disabled:opacity-40"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Apply Studio</span>
            </button>
          </form>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-1">
            <label htmlFor="passport-title" className="block text-xs font-medium text-slate-600 dark:text-slate-300">
              Photo Name / Label
            </label>
            <input
              id="passport-title"
              type="text"
              maxLength={120}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>

          <div className="space-y-1">
            <span className="block text-xs font-medium text-slate-600 dark:text-slate-300">
              Print Tone
            </span>
            <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
              <button
                type="button"
                onClick={() => setColorMode('color')}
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
                onClick={() => setColorMode('bw')}
                className={`py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                  colorMode === 'bw'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                B&amp;W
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

        <div className="space-y-2.5 pt-1">
          <button
            type="button"
            disabled={!singlePhoto || !a4SheetImage || saving}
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
                  ? 'Update Synced Passport (2h TTL)'
                  : 'Save & Sync Across Devices (2h)'}
            </span>
          </button>

          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              disabled={!singlePhoto || exporting}
              onClick={() => void handleDownloadPdf()}
              className="min-h-[44px] px-4 py-2.5 text-sm font-medium rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90 transition-opacity inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Download className="w-4 h-4" />
              <span>Export A4 PDF</span>
            </button>

            <button
              type="button"
              disabled={!singlePhoto || exporting}
              onClick={() => void handleSharePdf()}
              className="min-h-[44px] px-4 py-2.5 text-sm font-medium rounded-xl border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Share2 className="w-4 h-4" />
              <span>Share PDF</span>
            </button>
          </div>

          <button
            type="button"
            disabled={!singlePhoto || exporting}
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
