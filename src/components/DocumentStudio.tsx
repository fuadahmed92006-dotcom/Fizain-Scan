import { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  CloudUpload,
  Crop,
  Download,
  FileText,
  Loader2,
  LogIn,
  RotateCcw,
  RotateCw,
  Share2,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import type {
  BoundingBox,
  ColorMode,
  DocumentBlock,
  DocumentExtractResponse,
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
  renderStructuredDocumentImage,
} from '../lib/imageProcessor';
import type { QuadPoints } from '../lib/perspectiveScanner';
import { generateDocumentA4Pdf } from '../lib/pdfGenerator';
import { createScanJob, updateScanJobFields } from '../lib/firebase';
import { extractNameFromText } from '../lib/nameExtractor';

interface DocumentStudioProps {
  user: User | null;
  onRequestLogin: () => Promise<void>;
  colorMode: ColorMode;
  onColorModeChange: (mode: ColorMode) => void;
  editingJob: ScanJob | null;
  onClearEditing: () => void;
  onExitScanner?: () => void;
  onSaved: (jobId: string, pickupCode: string) => void;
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
  { x: 0.04, y: 0.04 },
  { x: 0.96, y: 0.04 },
  { x: 0.96, y: 0.96 },
  { x: 0.04, y: 0.96 },
];

export function DocumentStudio({
  user,
  onRequestLogin,
  colorMode,
  onColorModeChange,
  editingJob,
  onClearEditing,
  onExitScanner,
  onSaved,
}: DocumentStudioProps) {
  const [rawImage, setRawImage] = useState<string | null>(null);
  const [enhancedImage, setEnhancedImage] = useState<string | null>(null);
  const [layoutBlocks, setLayoutBlocks] = useState<DocumentBlock[]>([]);
  const [regeneratedImage, setRegeneratedImage] = useState<string | null>(null);
  const [pageSourceMode, setPageSourceMode] = useState<'regenerated' | 'photo'>('regenerated');
  const [quad, setQuad] = useState<QuadPoints | null>(null);
  const [boundingBox, setBoundingBox] = useState<BoundingBox>({ ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 });
  const [uprightRotation, setUprightRotation] = useState<0 | 90 | 180 | 270>(0);
  const [adjustingCorners, setAdjustingCorners] = useState(false);

  const [title, setTitle] = useState('Scanned Document');
  const [titleEditedManually, setTitleEditedManually] = useState(false);
  const [language, setLanguage] = useState('Auto-detected');
  const [extractedText, setExtractedText] = useState('');
  const [exportMode, setExportMode] = useState<ExportMode>('image');
  const [fontSize, setFontSize] = useState(12);
  const [lineHeight, setLineHeight] = useState(1.5);
  const [textAlign, setTextAlign] = useState<TextAlignMode>('left');
  const [copies, setCopies] = useState(1);

  const [contrast, setContrast] = useState(1.45);
  const [brightness, setBrightness] = useState(14);
  const [previewTab, setPreviewTab] = useState<'scan' | 'text'>('scan');

  const [extractingText, setExtractingText] = useState(false);
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pickupCode, setPickupCode] = useState<string>(() => makePickupCode());
  const [savedId, setSavedId] = useState<string | null>(null);
  const titleEditedRef = useRef(false);
  const savedIdRef = useRef<string | null>(null);

  useEffect(() => {
    titleEditedRef.current = titleEditedManually;
  }, [titleEditedManually]);

  useEffect(() => {
    savedIdRef.current = savedId;
  }, [savedId]);

  useEffect(() => {
    if (editingJob && editingJob.scanType === 'document') {
      setRawImage(editingJob.frontImageData);
      setEnhancedImage(editingJob.frontImageData);
      setLayoutBlocks([]);
      setRegeneratedImage(null);
      setPageSourceMode('photo');
      setQuad(null);
      setBoundingBox({ ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 });
      setUprightRotation(0);
      setTitle(editingJob.title);
      setLanguage(editingJob.language);
      setExtractedText(editingJob.extractedText);
      setExportMode(editingJob.exportMode);
      setFontSize(editingJob.fontSize);
      setLineHeight(editingJob.lineHeight);
      setTextAlign(editingJob.textAlign);
      setCopies(editingJob.copies);
      setPickupCode(editingJob.pickupCode);
      setSavedId(editingJob.id);
      setStatusMessage('Loaded synced document.');
    }
  }, [editingJob]);

  useEffect(() => {
    let cancelled = false;
    async function refreshImage() {
      if (!rawImage) return;
      const next = await processAndEnhanceScan(rawImage, {
        quad,
        boundingBox,
        uprightRotation,
        colorMode,
        scanType: 'document',
        contrast,
        brightness,
      });
      if (!cancelled) {
        setEnhancedImage(next);
      }
    }
    void refreshImage();
    return () => {
      cancelled = true;
    };
  }, [rawImage, quad, boundingBox, uprightRotation, colorMode, contrast, brightness]);

  useEffect(() => {
    if (layoutBlocks.length > 0) {
      const regen = renderStructuredDocumentImage(layoutBlocks, colorMode);
      if (regen) setRegeneratedImage(regen);
    }
  }, [colorMode, layoutBlocks]);

  const getAuthToken = useCallback(async () => {
    if (!user) return null;
    return user.getIdToken();
  }, [user]);

  const handleCaptureDocument = async (
    dataUrl: string,
    detectedQuad: QuadPoints | null,
    liveMeta?: LiveCaptureMeta
  ) => {
    setRawImage(dataUrl);
    setLayoutBlocks([]);
    setRegeneratedImage(null);
    setPageSourceMode('regenerated');
    setUprightRotation(0);
    setErrorMessage(null);
    const fullBox: BoundingBox = { ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 };
    setBoundingBox(fullBox);

    if (liveMeta?.liveText?.trim()) {
      setExtractedText(liveMeta.liveText.trim());
    }
    const immediateName =
      liveMeta?.detectedName?.trim() ||
      (liveMeta?.liveText ? extractNameFromText(liveMeta.liveText) : null);
    if (immediateName && !titleEditedRef.current) {
      setTitle(immediateName);
    }

    try {
      const resolvedQuad = detectedQuad ?? (await detectQuadFromImageUrl(dataUrl));
      setQuad(resolvedQuad);

      const enhanced = await processAndEnhanceScan(dataUrl, {
        quad: resolvedQuad,
        boundingBox: fullBox,
        uprightRotation: 0,
        colorMode,
        scanType: 'document',
        contrast,
        brightness,
      });
      setEnhancedImage(enhanced);
      setStatusMessage(
        resolvedQuad
          ? 'Straightened & paper background cleaned.'
          : 'Document enhanced. Tap Crop Corners if you want to adjust edges.'
      );

      if (user) {
        setExtractingText(true);
        void (async () => {
          try {
            const payloadImage = await compressForCloudSync(enhanced, 1_400_000);
            const controller = new AbortController();
            const timer = window.setTimeout(() => controller.abort(), 9000);
            const token = await user.getIdToken();
            const mimeMatch = payloadImage.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
            const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';

            const res = await fetch('/api/scan/extract-document', {
              method: 'POST',
              signal: controller.signal,
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({ imageBase64: payloadImage, mimeType }),
            });
            window.clearTimeout(timer);

            const contentType = res.headers.get('content-type') || '';
            if (res.ok && contentType.includes('application/json')) {
              const data = (await res.json()) as DocumentExtractResponse;
              if (!resolvedQuad && data.boundingBox) {
                setBoundingBox(data.boundingBox);
              }
              if (
                data.orientationDegrees === 90 ||
                data.orientationDegrees === 180 ||
                data.orientationDegrees === 270
              ) {
                setUprightRotation(data.orientationDegrees);
              }
              setLanguage(data.detectedLanguage || 'Auto-detected');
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
              if (data.extractedText) {
                setExtractedText(data.extractedText);
              }
              const nextBlocks = Array.isArray(data.blocks) ? data.blocks : [];
              if (nextBlocks.length > 0 || data.extractedText?.trim()) {
                setLayoutBlocks(nextBlocks);
                const regen = renderStructuredDocumentImage(nextBlocks, colorMode, data.extractedText);
                if (regen) {
                  setRegeneratedImage(regen);
                  setPageSourceMode('regenerated');
                  setStatusMessage(`Ready · Pure-white A4 page regenerated free (${data.detectedLanguage}).`);
                }
              } else if (data.extractedText) {
                setStatusMessage(`Ready · Text extracted verbatim (${data.detectedLanguage}).`);
              }
            }
          } catch {
            // Keep instant local enhanced image
          } finally {
            setExtractingText(false);
          }
        })();
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to process document.');
    }
  };

  const handleApplyCornerAdjust = async (nextQuad: QuadPoints) => {
    setAdjustingCorners(false);
    setQuad(nextQuad);
    if (!rawImage) return;
    const enhanced = await processAndEnhanceScan(rawImage, {
      quad: nextQuad,
      uprightRotation,
      colorMode,
      scanType: 'document',
      contrast,
      brightness,
    });
    setEnhancedImage(enhanced);
    setStatusMessage('Straightened & cleaned paper background.');
  };

  const activeSheetImage =
    pageSourceMode === 'regenerated' && regeneratedImage ? regeneratedImage : enhancedImage;

  const handleRegeneratePage = () => {
    if (!extractedText.trim() && layoutBlocks.length === 0) return;
    const blocksToUse = extractedText.trim() ? [] : layoutBlocks;
    const regen = renderStructuredDocumentImage(blocksToUse, colorMode, extractedText);
    if (regen) {
      setLayoutBlocks(blocksToUse);
      setRegeneratedImage(regen);
      setPageSourceMode('regenerated');
      setPreviewTab('scan');
      setStatusMessage('Regenerated pure-white A4 page from document text.');
    }
  };

  const handleSaveToCloud = async () => {
    if (!activeSheetImage) return;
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
          language,
          extractedText,
          exportMode,
          fontSize,
          lineHeight,
          textAlign,
        });
        setStatusMessage('Updated synced document on your Google account.');
        onSaved(savedId, pickupCode);
      } else {
        const id = `doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const expiresAtMs = Date.now() + 2 * 60 * 60 * 1000;
        const syncImg = await compressForCloudSync(activeSheetImage);
        await createScanJob({
          id,
          ownerId: user.uid,
          title,
          scanType: 'document',
          colorMode,
          pickupCode,
          copies,
          paperSize: 'A4',
          language,
          extractedText,
          exportMode,
          fontSize,
          lineHeight,
          textAlign,
          frontImageData: syncImg,
          backImageData: '',
          printStatus: 'ready',
          expiresAtMs,
        });
        setSavedId(id);
        setStatusMessage('Saved to your Google account. Synced across devices for 2 hours.');
        onSaved(id, pickupCode);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not save document.');
    } finally {
      setSaving(false);
    }
  };

  const handleDownloadPdf = async () => {
    if (!activeSheetImage) return;
    setExporting(true);
    setErrorMessage(null);
    try {
      const effectiveMode: ExportMode =
        exportMode !== 'image' && !extractedText.trim() ? 'image' : exportMode;
      const pdf = await generateDocumentA4Pdf({
        title,
        imageData: activeSheetImage,
        extractedText,
        exportMode: effectiveMode,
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
      setStatusMessage(`Exported ${pdf.filename} (${pdf.pageCount} A4 ${pdf.pageCount === 1 ? 'page' : 'pages'}).`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to generate A4 PDF.');
    } finally {
      setExporting(false);
    }
  };

  const handleSharePdf = async () => {
    if (!activeSheetImage) return;
    setExporting(true);
    setErrorMessage(null);
    try {
      const effectiveMode: ExportMode =
        exportMode !== 'image' && !extractedText.trim() ? 'image' : exportMode;
      const pdf = await generateDocumentA4Pdf({
        title,
        imageData: activeSheetImage,
        extractedText,
        exportMode: effectiveMode,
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
          text: `Print Reference: ${pickupCode} · ${copies} ${copies === 1 ? 'copy' : 'copies'}`,
          files: [file],
        });
        setStatusMessage('Shared A4 PDF.');
      } else if (navigator.clipboard) {
        await navigator.clipboard.writeText(
          `${title} — A4 PDF · Print Ref: ${pickupCode} · ${copies} ${copies === 1 ? 'copy' : 'copies'}`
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
    setRawImage(null);
    setEnhancedImage(null);
    setLayoutBlocks([]);
    setRegeneratedImage(null);
    setPageSourceMode('regenerated');
    setQuad(null);
    setUprightRotation(0);
    setExtractedText('');
    setTitle('Scanned Document');
    setTitleEditedManually(false);
    setLanguage('Auto-detected');
    setSavedId(null);
    setPickupCode(makePickupCode());
    setStatusMessage(null);
    setErrorMessage(null);
    onClearEditing();
  };

  if (!rawImage) {
    return (
      <CameraScanner
        mode="document"
        label="Scan A4 Document"
        getAuthToken={user ? getAuthToken : undefined}
        onCapture={(url, detectedQuad, liveMeta) => void handleCaptureDocument(url, detectedQuad, liveMeta)}
        onCancel={onExitScanner}
      />
    );
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {adjustingCorners && (
        <CornerAdjustModal
          rawImageUrl={rawImage}
          initialQuad={quad ?? FULL_QUAD}
          onApply={(nextQ) => void handleApplyCornerAdjust(nextQ)}
          onClose={() => setAdjustingCorners(false)}
        />
      )}

      <div className="lg:col-span-6 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              A4 Page Preview
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {colorMode === 'bw' ? 'Black & White' : 'Full Color'} · Pure White Paper
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setAdjustingCorners(true)}
              className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1 cursor-pointer"
            >
              <Crop className="w-3.5 h-3.5" />
              <span>Adjust Corners</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setUprightRotation((prev) => ((prev + 90) % 360) as 0 | 90 | 180 | 270);
                setPageSourceMode('photo');
                setPreviewTab('scan');
              }}
              className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1 cursor-pointer"
            >
              <RotateCw className="w-3.5 h-3.5" />
              <span>Rotate 90°</span>
            </button>

            <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
              {regeneratedImage && (
                <button
                  type="button"
                  onClick={() => {
                    setPageSourceMode('regenerated');
                    setPreviewTab('scan');
                  }}
                  className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap inline-flex items-center gap-1 cursor-pointer ${
                    previewTab === 'scan' && pageSourceMode === 'regenerated'
                      ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  <Sparkles className="w-3 h-3 text-blue-600" />
                  <span>AI Regenerated</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setPageSourceMode('photo');
                  setPreviewTab('scan');
                }}
                className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                  previewTab === 'scan' && (!regeneratedImage || pageSourceMode === 'photo')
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
          </div>
        </div>

        <div className="bg-slate-100 dark:bg-slate-950 rounded-xl p-4 sm:p-5 flex justify-center">
          {previewTab === 'scan' ? (
            <div className="w-full max-w-[380px] aspect-[210/297] bg-white rounded-md shadow-sm border border-slate-200 p-4 flex items-center justify-center overflow-hidden">
              {activeSheetImage ? (
                <img
                  src={activeSheetImage}
                  alt="Enhanced scanned document"
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-contain"
                />
              ) : (
                <FileText className="w-10 h-10 text-slate-300" />
              )}
            </div>
          ) : (
            <div
              dir="auto"
              className="w-full max-w-[380px] aspect-[210/297] bg-white text-slate-900 rounded-md shadow-sm border border-slate-200 p-6 overflow-y-auto whitespace-pre-wrap"
              style={{
                fontSize: `${Math.max(9, Math.round(fontSize * 0.85))}px`,
                lineHeight,
                textAlign,
              }}
            >
              {extractedText || (extractingText ? 'Reading text...' : 'Type or paste text in the editor.')}
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-slate-200 dark:border-slate-800">
          <div className="space-y-1">
            <div className="flex justify-between text-xs text-slate-500 dark:text-slate-400">
              <span className="inline-flex items-center gap-1.5">
                <SlidersHorizontal className="w-3.5 h-3.5" />
                Text Contrast
              </span>
              <span className="font-mono tabular-nums">{Math.round(contrast * 100)}%</span>
            </div>
            <input
              type="range"
              min={0.95}
              max={1.85}
              step={0.05}
              value={contrast}
              onChange={(e) => setContrast(Number(e.target.value))}
              className="w-full accent-blue-600 cursor-pointer"
            />
          </div>

          <div className="space-y-1">
            <div className="flex justify-between text-xs text-slate-500 dark:text-slate-400">
              <span>Paper Brightness</span>
              <span className="font-mono tabular-nums">{brightness > 0 ? `+${brightness}` : brightness}</span>
            </div>
            <input
              type="range"
              min={-20}
              max={45}
              step={2}
              value={brightness}
              onChange={(e) => setBrightness(Number(e.target.value))}
              className="w-full accent-blue-600 cursor-pointer"
            />
          </div>
        </div>
      </div>

      <div className="lg:col-span-6 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Text & Formatting Before Export
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {extractingText ? 'Reading text in background...' : `${language} · Ready to export`}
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
              Extracted Text (Editable · Any Language)
            </label>
            <div className="flex items-center gap-2.5">
              {extractedText.trim().length > 0 && (
                <button
                  type="button"
                  onClick={handleRegeneratePage}
                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/40 transition-colors cursor-pointer"
                >
                  <Sparkles className="w-3 h-3" />
                  <span>Regenerate Page</span>
                </button>
              )}
              <span className="font-mono tabular-nums text-slate-400">
                {extractedText.length.toLocaleString()} chars
              </span>
            </div>
          </div>
          <textarea
            id="doc-text-editor"
            dir="auto"
            rows={8}
            maxLength={25000}
            value={extractedText}
            onChange={(e) => {
              const nextText = e.target.value;
              setExtractedText(nextText);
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
              disabled={!activeSheetImage || exporting}
              onClick={() => void handleDownloadPdf()}
              className="min-h-[44px] px-4 py-2.5 text-sm font-medium rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90 transition-opacity inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Download className="w-4 h-4" />
              <span>Export A4 PDF</span>
            </button>

            <button
              type="button"
              disabled={!activeSheetImage || exporting}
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
