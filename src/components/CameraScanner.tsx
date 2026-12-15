import { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, RefreshCw, Upload, X } from 'lucide-react';
import type { ScanType } from '../types';
import { fileToDataUrl } from '../lib/imageProcessor';

interface CameraScannerProps {
  mode: ScanType;
  label: string;
  onCapture: (dataUrl: string, fromGuideCrop: boolean) => void;
  onCancel?: () => void;
  disabled?: boolean;
}

export function CameraScanner({ mode, label, onCapture, onCancel, disabled }: CameraScannerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const guideRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const prevFrameRef = useRef<Uint8Array | null>(null);
  const stableTicksRef = useRef(0);
  const capturedLockRef = useRef(false);

  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [autoCapture, setAutoCapture] = useState(true);
  const [alignState, setAlignState] = useState<'searching' | 'aligning' | 'locked'>('searching');

  const stopStream = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    setCameraActive(false);
  }, []);

  const startCamera = useCallback(
    async (requestedFacing: 'environment' | 'user') => {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setCameraError('Live camera is unavailable in this browser. Upload a photo instead.');
        return;
      }
      stopStream();
      capturedLockRef.current = false;
      stableTicksRef.current = 0;
      prevFrameRef.current = null;
      setAlignState('searching');
      setStarting(true);
      setCameraError(null);
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: requestedFacing },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
          audio: false,
        });
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }
        setCameraActive(true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.toLowerCase().includes('denied') || msg.toLowerCase().includes('permission')) {
          setCameraError('Camera permission was blocked. Allow camera access or upload an image file below.');
        } else {
          setCameraError('No active camera detected. You can upload an image or photo directly below.');
        }
        setCameraActive(false);
      } finally {
        setStarting(false);
      }
    },
    [stopStream]
  );

  useEffect(() => {
    void startCamera(facingMode);
    return () => {
      stopStream();
    };
  }, [facingMode, startCamera, stopStream]);

  /**
   * Computes exact source crop coordinates inside the <video> matching the guide box
   * under CSS object-cover, so the scan is tightly cropped with zero desk clutter.
   */
  const getGuideCropRect = useCallback(() => {
    const video = videoRef.current;
    const container = containerRef.current;
    const guide = guideRef.current;
    if (!video || !container || !guide || !video.videoWidth || !video.videoHeight) {
      return null;
    }

    const vW = video.videoWidth;
    const vH = video.videoHeight;
    const cRect = container.getBoundingClientRect();
    const gRect = guide.getBoundingClientRect();

    const scale = Math.max(cRect.width / vW, cRect.height / vH);
    const renderedW = vW * scale;
    const renderedH = vH * scale;
    const offsetX = (renderedW - cRect.width) / 2;
    const offsetY = (renderedH - cRect.height) / 2;

    const gx = gRect.left - cRect.left + offsetX;
    const gy = gRect.top - cRect.top + offsetY;

    const sx = Math.max(0, Math.round(gx / scale));
    const sy = Math.max(0, Math.round(gy / scale));
    const sw = Math.min(vW - sx, Math.round(gRect.width / scale));
    const sh = Math.min(vH - sy, Math.round(gRect.height / scale));

    return { sx, sy, sw, sh };
  }, []);

  const captureCurrentFrame = useCallback(() => {
    if (capturedLockRef.current || disabled) return;
    const video = videoRef.current;
    if (!video || !cameraActive) return;
    capturedLockRef.current = true;

    const crop = getGuideCropRect();
    const canvas = document.createElement('canvas');

    if (crop && crop.sw > 120 && crop.sh > 120) {
      canvas.width = crop.sw;
      canvas.height = crop.sh;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, crop.sw, crop.sh);
    } else {
      const w = video.videoWidth || 1280;
      const h = video.videoHeight || 720;
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, w, h);
    }

    const dataUrl = canvas.toDataURL('image/jpeg', 0.94);
    stopStream();
    onCapture(dataUrl, Boolean(crop));
  }, [cameraActive, disabled, getGuideCropRect, onCapture, stopStream]);

  // Real-time alignment & stability auto-capture loop (~8 fps)
  useEffect(() => {
    if (!cameraActive || !autoCapture || disabled) return;

    const probeCanvas = document.createElement('canvas');
    const pw = 160;
    const ph = 120;
    probeCanvas.width = pw;
    probeCanvas.height = ph;
    const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
    if (!probeCtx) return;

    const timer = window.setInterval(() => {
      if (capturedLockRef.current) return;
      const video = videoRef.current;
      const crop = getGuideCropRect();
      if (!video || !crop || crop.sw < 80 || crop.sh < 80) return;

      probeCtx.drawImage(video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, pw, ph);
      const pixels = probeCtx.getImageData(0, 0, pw, ph).data;

      // 1. Measure sharpness & document detail inside the guide box
      let edgeEnergy = 0;
      let brightSum = 0;
      const lums = new Uint8Array(pw * ph);

      for (let y = 0; y < ph; y++) {
        for (let x = 0; x < pw; x++) {
          const i = (y * pw + x) * 4;
          const lum = Math.round(0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]);
          lums[y * pw + x] = lum;
          brightSum += lum;
          if (x > 0 && y > 0) {
            const dx = Math.abs(lum - lums[y * pw + (x - 1)]);
            const dy = Math.abs(lum - lums[(y - 1) * pw + x]);
            if (dx + dy > 22) edgeEnergy++;
          }
        }
      }

      const avgBright = brightSum / (pw * ph);
      const edgeRatio = edgeEnergy / (pw * ph);

      // 2. Measure frame-to-frame hand stability
      let motion = 999;
      if (prevFrameRef.current) {
        let diffSum = 0;
        for (let k = 0; k < lums.length; k += 2) {
          diffSum += Math.abs(lums[k] - prevFrameRef.current[k]);
        }
        motion = diffSum / (lums.length / 2);
      }
      prevFrameRef.current = lums;

      // Document/ID present = decent lighting + readable text/card detail + steady hand
      const hasDocumentContent = avgBright > 60 && edgeRatio > 0.055;
      const isSteady = motion < 4.5;

      if (hasDocumentContent && isSteady) {
        stableTicksRef.current += 1;
        if (stableTicksRef.current >= 6) {
          setAlignState('locked');
          captureCurrentFrame();
        } else if (stableTicksRef.current >= 2) {
          setAlignState('aligning');
        }
      } else {
        stableTicksRef.current = Math.max(0, stableTicksRef.current - 1);
        setAlignState(hasDocumentContent ? 'aligning' : 'searching');
      }
    }, 140);

    return () => window.clearInterval(timer);
  }, [autoCapture, cameraActive, captureCurrentFrame, disabled, getGuideCropRect]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await fileToDataUrl(file);
      stopStream();
      onCapture(dataUrl, false);
    } catch {
      setCameraError('Could not read that image file. Please try JPEG, PNG, or WebP.');
    } finally {
      e.target.value = '';
    }
  };

  const frameBorderClass =
    alignState === 'locked'
      ? 'border-emerald-400'
      : alignState === 'aligning'
        ? 'border-amber-300'
        : 'border-white/85';

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-slate-200 dark:border-slate-800">
        <div>
          <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">{label}</p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {autoCapture
              ? alignState === 'aligning'
                ? 'Hold steady — auto-capturing...'
                : 'Align inside the frame for automatic instant capture.'
              : 'Align inside the frame and press Capture.'}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setAutoCapture((prev) => !prev)}
            className={`min-h-[38px] px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap cursor-pointer ${
              autoCapture
                ? 'border-emerald-500/40 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300'
                : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
            }`}
          >
            Auto-Capture: {autoCapture ? 'On' : 'Off'}
          </button>

          <button
            type="button"
            onClick={() => setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'))}
            className="min-h-[38px] px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Flip</span>
          </button>

          {onCancel && (
            <button
              type="button"
              onClick={() => {
                stopStream();
                onCancel();
              }}
              aria-label="Close camera"
              className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      <div
        ref={containerRef}
        className="relative bg-slate-950 aspect-[4/3] sm:aspect-[16/10] flex items-center justify-center overflow-hidden"
      >
        <video
          ref={videoRef}
          playsInline
          muted
          className={`w-full h-full object-cover ${cameraActive ? 'opacity-100' : 'opacity-0'}`}
        />

        {cameraActive && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-5">
            <div
              ref={guideRef}
              className={`relative border-2 ${frameBorderClass} transition-colors duration-150 rounded-lg shadow-[0_0_0_9999px_rgba(2,6,23,0.48)] ${
                mode === 'nid' ? 'w-full max-w-[440px] aspect-[1.586/1]' : 'h-full max-h-[92%] aspect-[1/1.414]'
              }`}
            >
              <span className="absolute -top-6 left-1/2 -translate-x-1/2 text-[11px] font-medium text-white bg-slate-900/85 px-2.5 py-0.5 rounded whitespace-nowrap">
                {alignState === 'aligning'
                  ? 'Hold Steady...'
                  : mode === 'nid'
                    ? 'Fit ID Card Inside Frame'
                    : 'Fit Document Page Inside Frame'}
              </span>
            </div>
          </div>
        )}

        {!cameraActive && (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center gap-3">
            <div className="w-12 h-12 rounded-xl bg-slate-800 text-slate-200 flex items-center justify-center">
              <Camera className="w-6 h-6" />
            </div>
            <p className="text-sm font-medium text-slate-100 max-w-sm">
              {starting ? 'Starting live camera...' : cameraError || 'Camera paused.'}
            </p>
            {!starting && (
              <button
                type="button"
                onClick={() => void startCamera(facingMode)}
                className="px-4 py-2 text-xs font-medium rounded-lg bg-slate-800 text-slate-100 hover:bg-slate-700 transition-colors cursor-pointer"
              >
                Retry Camera
              </button>
            )}
          </div>
        )}
      </div>

      <div className="p-4 flex flex-wrap items-center justify-between gap-3 bg-slate-50 dark:bg-slate-900/70 border-t border-slate-200 dark:border-slate-800">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          onChange={handleFileChange}
          className="hidden"
        />

        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={disabled}
          className="min-h-[44px] px-4 py-2.5 text-sm font-medium rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
        >
          <Upload className="w-4 h-4" />
          <span>Upload Photo</span>
        </button>

        <button
          type="button"
          onClick={captureCurrentFrame}
          disabled={!cameraActive || disabled}
          className="min-h-[44px] px-6 py-2.5 text-sm font-semibold rounded-xl bg-blue-600 text-white hover:bg-blue-700 transition-colors inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <Camera className="w-4 h-4" />
          <span>Capture Now</span>
        </button>
      </div>
    </div>
  );
}
