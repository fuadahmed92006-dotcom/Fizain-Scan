import { useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  CloudUpload,
  Download,
  FileText,
  Loader2,
  LogIn,
  RotateCcw,
  Share2,
  SlidersHorizontal,
} from 'lucide-react';
import type {
  BoundingBox,
  ColorMode,
  DocumentExtractResponse,
  ExportMode,
  ScanJob,
  TextAlignMode,
} from '../types';
import { CameraScanner } from './CameraScanner';
import { processAndEnhanceScan } from '../lib/imageProcessor';
import { generateDocumentA4Pdf } from '../lib/pdfGenerator';
import { createScanJob, updateScanJobFields } from '../lib/firebase';

interface DocumentStudioProps {
  user: User | null;
  onRequestLogin: () => Promise<void>;
  colorMode: ColorMode;
  onColorModeChange: (mode: ColorMode) => void;
  editingJob: ScanJob | null;
  onClearEditing: () => void;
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

export function DocumentStudio({
  user,
  onRequestLogin,
  colorMode,
  onColorModeChange,
  editingJob,
  onClearEditing,
  onSaved,
}: DocumentStudioProps) {
  const [rawImage, setRawImage] = useState<string | null>(null);
  const [enhancedImage, setEnhancedImage] = useState<string | null>(null);
  const [boundingBox, setBoundingBox] = useState<BoundingBox>({ ymin: 20, xmin: 20, ymax: 980, xmax: 980 });

  const [title, setTitle] = useState('Scanned Document');
  const [language, setLanguage] = useState('Auto-detected');
  const [extractedText, setExtractedText] = useState('');
  const [exportMode, setExportMode] = useState<ExportMode>('both');
  const [fontSize, setFontSize] = useState(12);
  const [lineHeight, setLineHeight] = useState(1.5);
  const [textAlign, setTextAlign] = useState<TextAlignMode>('left');
  const [copies, setCopies] = useState(1);

  const [contrast, setContrast] = useState(1.32);
  const [brightness, setBrightness] = useState(14);
  const [previewTab, setPreviewTab] = useState<'scan' | 'text'>('scan');

  const [analyzing, setAnalyzing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pickupCode, setPickupCode] = useState<string>(() => makePickupCode());
  const [savedId, setSavedId] = useState<string | null>(null);

  useEffect(() => {
    if (editingJob && editingJob.scanType === 'document') {
      setRawImage(editingJob.frontImageData);
      setEnhancedImage(editingJob.frontImageData);
      setBoundingBox({ ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 });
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
      setStatusMessage('Loaded synced document for editing.');
    }
  }, [editingJob]);

  useEffect(() => {
    let cancelled = false;
    async function refreshImage() {
      if (!rawImage) return;
      const next = await processAndEnhanceScan(rawImage, {
        boundingBox,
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
  }, [rawImage, boundingBox, colorMode, contrast, brightness]);

  const handleCaptureDocument = async (dataUrl: string) => {
    setRawImage(dataUrl);
    setAnalyzing(true);
    setErrorMessage(null);
    setStatusMessage('Cleaning paper background and reading exact text...');

    try {
      let nextBox: BoundingBox = { ymin: 20, xmin: 20, ymax: 980, xmax: 980 };

      if (user) {
        try {
          const token = await user.getIdToken();
          const mimeMatch = dataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
          const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';

          const res = await fetch('/api/scan/extract-document', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ imageBase64: dataUrl, mimeType }),
          });

          const contentType = res.headers.get('content-type') || '';
          if (res.ok && contentType.includes('application/json')) {
            const data = (await res.json()) as DocumentExtractResponse;
            nextBox = data.boundingBox;
            setBoundingBox(nextBox);
            setLanguage(data.detectedLanguage || 'Auto-detected');
            setTitle(data.suggestedTitle || 'Scanned Document');
            setExtractedText(data.extractedText || '');
            setStatusMessage(
              `Detected ${data.detectedLanguage}. Review or edit the verbatim text and formatting before exporting.`
            );
          } else {
            const errData = contentType.includes('application/json')
              ? ((await res.json().catch(() => ({}))) as { error?: string })
              : {};
            setStatusMessage(
              errData.error || 'Enhanced scan ready. Type or edit text below if you want a typeset page too.'
            );
          }
        } catch {
          setStatusMessage('Enhanced scan ready. Type or edit text below before exporting.');
        }
      } else {
        setStatusMessage('Enhanced scan ready. Sign in with Google to extract text automatically and sync across devices.');
      }

      const enhanced = await processAndEnhanceScan(dataUrl, {
        boundingBox: nextBox,
        colorMode,
        scanType: 'document',
        contrast,
        brightness,
      });
      setEnhancedImage(enhanced);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to process document.');
    } finally {
      setAnalyzing(false);
    }
  };

  const handleSaveToCloud = async () => {
    if (!enhancedImage) return;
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
          frontImageData: enhancedImage,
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
    if (!enhancedImage) return;
    setExporting(true);
    setErrorMessage(null);
    try {
      const effectiveMode: ExportMode =
        exportMode !== 'image' && !extractedText.trim() ? 'image' : exportMode;
      const pdf = await generateDocumentA4Pdf({
        title,
        imageData: enhancedImage,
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
    if (!enhancedImage) return;
    setExporting(true);
    setErrorMessage(null);
    try {
      const effectiveMode: ExportMode =
        exportMode !== 'image' && !extractedText.trim() ? 'image' : exportMode;
      const pdf = await generateDocumentA4Pdf({
        title,
        imageData: enhancedImage,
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
    setExtractedText('');
    setTitle('Scanned Document');
    setLanguage('Auto-detected');
    setSavedId(null);
    setPickupCode(makePickupCode());
    setStatusMessage(null);
    setErrorMessage(null);
    onClearEditing();
  };

  if (!rawImage) {
    return (
      <div className="max-w-3xl mx-auto">
        <CameraScanner
          mode="document"
          label="Scan Plain Paper or Printed Document"
          onCapture={(url) => void handleCaptureDocument(url)}
        />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      <div className="lg:col-span-6 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              A4 Page Preview
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {language} · {colorMode === 'bw' ? 'Black & White' : 'Full Color'} · Ref {pickupCode}
            </p>
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
            <button
              type="button"
              onClick={() => setPreviewTab('scan')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                previewTab === 'scan'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              Cleaned Scan
            </button>
            <button
              type="button"
              onClick={() => setPreviewTab('text')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                previewTab === 'text'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              Typeset Text
            </button>
          </div>
        </div>

        {analyzing ? (
          <div className="aspect-[210/297] max-h-[540px] mx-auto bg-slate-100 dark:bg-slate-950 rounded-xl flex flex-col items-center justify-center p-8 text-center gap-3">
            <Loader2 className="w-7 h-7 animate-spin text-blue-600" />
            <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Cleaning background & extracting text...
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-xs">
              Preserving original words in any language without changing the text.
            </p>
          </div>
        ) : (
          <div className="bg-slate-100 dark:bg-slate-950 rounded-xl p-4 sm:p-5 flex justify-center">
            {previewTab === 'scan' ? (
              <div className="w-full max-w-[380px] aspect-[210/297] bg-white rounded-md shadow-sm border border-slate-200 p-4 flex items-center justify-center overflow-hidden">
                {enhancedImage ? (
                  <img
                    src={enhancedImage}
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
                {extractedText || 'No text detected yet. Type or paste text in the editor.'}
              </div>
            )}
          </div>
        )}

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
              max={1.8}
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
              Review Text & Formatting Before Export
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Extracted verbatim in {language}. Edit any text or layout below.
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
              onChange={(e) => setTitle(e.target.value)}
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
          <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-300">
            <label htmlFor="doc-text-editor" className="font-medium">
              Extracted Text (Editable · Any Language)
            </label>
            <span className="font-mono tabular-nums text-slate-400">
              {extractedText.length.toLocaleString()} chars
            </span>
          </div>
          <textarea
            id="doc-text-editor"
            dir="auto"
            rows={9}
            maxLength={25000}
            value={extractedText}
            onChange={(e) => setExtractedText(e.target.value)}
            placeholder="Captured text will appear here verbatim so you can verify or adjust anything before generating the final A4 PDF..."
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
              <option value="both">Scan + Editable Text</option>
              <option value="image">Enhanced Scan Only</option>
              <option value="text">Editable Text Only</option>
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
            disabled={!enhancedImage || analyzing || saving}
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
              disabled={!enhancedImage || analyzing || exporting}
              onClick={() => void handleDownloadPdf()}
              className="min-h-[44px] px-4 py-2.5 text-sm font-medium rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90 transition-opacity inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Download className="w-4 h-4" />
              <span>Export A4 PDF</span>
            </button>

            <button
              type="button"
              disabled={!enhancedImage || analyzing || exporting}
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
