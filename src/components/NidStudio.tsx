import { useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import { Check, CloudUpload, Download, Loader2, LogIn, RotateCcw, Share2, SlidersHorizontal } from 'lucide-react';
import type { BoundingBox, ColorMode, NidAnalyzeResponse, ScanJob } from '../types';
import { CameraScanner } from './CameraScanner';
import { processAndEnhanceScan } from '../lib/imageProcessor';
import { generateNidA4Pdf } from '../lib/pdfGenerator';
import { createScanJob, updateScanJobFields } from '../lib/firebase';

interface NidStudioProps {
  user: User | null;
  onRequestLogin: () => Promise<void>;
  colorMode: ColorMode;
  onColorModeChange: (mode: ColorMode) => void;
  editingJob: ScanJob | null;
  onClearEditing: () => void;
  onSaved: (jobId: string, pickupCode: string) => void;
}

interface CapturedSide {
  raw: string;
  enhanced: string;
  box: BoundingBox;
  rotation: number;
  note: string;
}

function makePickupCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'FZ-';
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

export function NidStudio({
  user,
  onRequestLogin,
  colorMode,
  onColorModeChange,
  editingJob,
  onClearEditing,
  onSaved,
}: NidStudioProps) {
  const [title, setTitle] = useState('National ID Card');
  const [copies, setCopies] = useState(1);
  const [contrast, setContrast] = useState(1.22);
  const [brightness, setBrightness] = useState(10);

  const [front, setFront] = useState<CapturedSide | null>(null);
  const [back, setBack] = useState<CapturedSide | null>(null);
  const [activeCapture, setActiveCapture] = useState<'front' | 'back' | null>('front');
  const [analyzingSide, setAnalyzingSide] = useState<'front' | 'back' | null>(null);
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pickupCode, setPickupCode] = useState<string>(() => makePickupCode());
  const [savedId, setSavedId] = useState<string | null>(null);

  useEffect(() => {
    if (editingJob && editingJob.scanType === 'nid') {
      setTitle(editingJob.title);
      setCopies(editingJob.copies);
      setPickupCode(editingJob.pickupCode);
      setSavedId(editingJob.id);
      setFront({
        raw: editingJob.frontImageData,
        enhanced: editingJob.frontImageData,
        box: { ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 },
        rotation: 0,
        note: 'Loaded from synced queue.',
      });
      setBack({
        raw: editingJob.backImageData,
        enhanced: editingJob.backImageData,
        box: { ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 },
        rotation: 0,
        note: 'Loaded from synced queue.',
      });
      setActiveCapture(null);
      setStatusMessage('Loaded synced NID sheet.');
    }
  }, [editingJob]);

  useEffect(() => {
    let cancelled = false;
    async function refreshEnhancements() {
      if (front) {
        const nextFront = await processAndEnhanceScan(front.raw, {
          boundingBox: front.box,
          rotationDegrees: front.rotation,
          colorMode,
          scanType: 'nid',
          contrast,
          brightness,
        });
        if (!cancelled) {
          setFront((prev) => (prev ? { ...prev, enhanced: nextFront } : prev));
        }
      }
      if (back) {
        const nextBack = await processAndEnhanceScan(back.raw, {
          boundingBox: back.box,
          rotationDegrees: back.rotation,
          colorMode,
          scanType: 'nid',
          contrast,
          brightness,
        });
        if (!cancelled) {
          setBack((prev) => (prev ? { ...prev, enhanced: nextBack } : prev));
        }
      }
    }
    if (front?.raw || back?.raw) {
      void refreshEnhancements();
    }
    return () => {
      cancelled = true;
    };
  }, [colorMode, contrast, brightness, front?.raw, back?.raw]);

  const handleCaptureSide = async (side: 'front' | 'back', rawDataUrl: string) => {
    setAnalyzingSide(side);
    setErrorMessage(null);
    setStatusMessage(`Auto-cropping and aligning ${side} side...`);

    try {
      let box: BoundingBox = { ymin: 80, xmin: 60, ymax: 920, xmax: 940 };
      let rotation = 0;
      let note = 'Standard framing applied.';

      if (user) {
        try {
          const token = await user.getIdToken();
          const mimeMatch = rawDataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
          const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';

          const res = await fetch('/api/scan/analyze-nid', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ imageBase64: rawDataUrl, mimeType, side }),
          });

          const contentType = res.headers.get('content-type') || '';
          if (res.ok && contentType.includes('application/json')) {
            const data = (await res.json()) as NidAnalyzeResponse;
            box = data.boundingBox;
            rotation = data.rotationDegrees;
            note = data.qualityNote;
          }
        } catch {
          // Graceful fallback to standard crop when API is unavailable
        }
      }

      const enhanced = await processAndEnhanceScan(rawDataUrl, {
        boundingBox: box,
        rotationDegrees: rotation,
        colorMode,
        scanType: 'nid',
        contrast,
        brightness,
      });

      const sideData: CapturedSide = { raw: rawDataUrl, enhanced, box, rotation, note };
      if (side === 'front') {
        setFront(sideData);
        setActiveCapture(back ? null : 'back');
        setStatusMessage(`Front side enhanced. ${back ? 'Ready for A4 export.' : 'Now scan the back side.'}`);
      } else {
        setBack(sideData);
        setActiveCapture(null);
        setStatusMessage('Both sides aligned and placed on A4 sheet.');
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to process ID scan.');
    } finally {
      setAnalyzingSide(null);
    }
  };

  const handleSaveToCloud = async () => {
    if (!front || !back) return;
    if (!user) {
      await onRequestLogin();
      return;
    }
    setSaving(true);
    setErrorMessage(null);
    try {
      if (savedId) {
        await updateScanJobFields(user.uid, savedId, {
          title,
          colorMode,
          copies,
        });
        setStatusMessage('Updated synced NID sheet on your Google account.');
        onSaved(savedId, pickupCode);
      } else {
        const id = `nid_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const expiresAtMs = Date.now() + 2 * 60 * 60 * 1000;
        await createScanJob({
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
          printStatus: 'ready',
          expiresAtMs,
        });
        setSavedId(id);
        setStatusMessage('Saved to your Google account. Synced across devices for 2 hours.');
        onSaved(id, pickupCode);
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
    setSavedId(null);
    setPickupCode(makePickupCode());
    setStatusMessage(null);
    setErrorMessage(null);
    onClearEditing();
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {/* Left 7 cols: Capture or A4 Vertical Sheet Preview */}
      <div className="lg:col-span-7 space-y-4">
        {activeCapture ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-medium text-slate-600 dark:text-slate-400">
                <span>Step {activeCapture === 'front' ? '1 of 2' : '2 of 2'}</span>
                <span aria-hidden="true">·</span>
                <span className="text-slate-900 dark:text-slate-100 font-semibold">
                  {activeCapture === 'front' ? 'Front Side of ID' : 'Back Side of ID'}
                </span>
              </div>
              {front && back && (
                <button
                  type="button"
                  onClick={() => setActiveCapture(null)}
                  className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                >
                  Back to A4 Preview
                </button>
              )}
            </div>

            {analyzingSide ? (
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-12 flex flex-col items-center justify-center gap-3 text-center">
                <Loader2 className="w-7 h-7 animate-spin text-blue-600" />
                <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Cropping, aligning, and enhancing {analyzingSide} side...
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Adjusting paper white level and text contrast.
                </p>
              </div>
            ) : (
              <CameraScanner
                mode="nid"
                label={activeCapture === 'front' ? 'Scan Front Side of NID' : 'Scan Back Side of NID'}
                onCapture={(url) => void handleCaptureSide(activeCapture, url)}
                onCancel={front && back ? () => setActiveCapture(null) : undefined}
              />
            )}
          </div>
        ) : (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  A4 Vertical Side-by-Side Preview
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  210 × 297 mm · {colorMode === 'bw' ? 'Black & White' : 'Full Color'} · Ref {pickupCode}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setActiveCapture('front')}
                  className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Retake Front
                </button>
                <button
                  type="button"
                  onClick={() => setActiveCapture('back')}
                  className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Retake Back
                </button>
              </div>
            </div>

            <div className="bg-slate-100 dark:bg-slate-950 rounded-xl p-4 sm:p-6 flex justify-center">
              <div className="w-full max-w-[380px] aspect-[210/297] bg-white rounded-md shadow-sm border border-slate-200 flex flex-col items-center justify-center gap-5 px-8 py-10">
                <div className="w-full space-y-1.5 text-center">
                  <p className="text-[10px] font-mono tracking-wider text-slate-400">FRONT SIDE</p>
                  {front ? (
                    <img
                      src={front.enhanced}
                      alt="Enhanced NID Front"
                      referrerPolicy="no-referrer"
                      className="w-full aspect-[1.586/1] object-contain border border-slate-200 rounded bg-white"
                    />
                  ) : (
                    <div className="w-full aspect-[1.586/1] border border-dashed border-slate-300 rounded flex items-center justify-center text-xs text-slate-400">
                      Front pending
                    </div>
                  )}
                </div>

                <div className="w-full space-y-1.5 text-center">
                  <p className="text-[10px] font-mono tracking-wider text-slate-400">BACK SIDE</p>
                  {back ? (
                    <img
                      src={back.enhanced}
                      alt="Enhanced NID Back"
                      referrerPolicy="no-referrer"
                      className="w-full aspect-[1.586/1] object-contain border border-slate-200 rounded bg-white"
                    />
                  ) : (
                    <div className="w-full aspect-[1.586/1] border border-dashed border-slate-300 rounded flex items-center justify-center text-xs text-slate-400">
                      Back pending
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Right 5 cols: Enhancement & Print Controls */}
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
              {front ? 'Captured & aligned' : 'Tap to scan front'}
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
              {back ? 'Captured & aligned' : 'Tap to scan back'}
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
              onChange={(e) => setTitle(e.target.value)}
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
              onClick={() => onColorModeChange('color')}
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
              onClick={() => onColorModeChange('bw')}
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
              onChange={(e) => setContrast(Number(e.target.value))}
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
              onChange={(e) => setBrightness(Number(e.target.value))}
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
        </div>
      </div>
    </div>
  );
}
