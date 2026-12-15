import { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, Eye, EyeOff, RefreshCw, Sparkles, Upload, X } from 'lucide-react';
import type { LiveVisionResponse, ScanType } from '../types';
import { fileToDataUrl, loadImageElement } from '../lib/imageProcessor';
import { detectDocumentQuad, orderQuadPoints, type Point2D, type QuadPoints } from '../lib/perspectiveScanner';

export interface LiveCaptureMeta {
  liveText?: string;
  detectedName?: string;
  objectType?: string;
}

interface CameraScannerProps {
  mode: ScanType;
  label: string;
  onCapture: (dataUrl: string, detectedQuad: QuadPoints | null, liveMeta?: LiveCaptureMeta) => void;
  onCancel?: () => void;
  getAuthToken?: () => Promise<string | null>;
  disabled?: boolean;
}

interface ImageCaptureLike {
  takePhoto: (photoSettings?: { imageWidth?: number; imageHeight?: number }) => Promise<Blob>;
  getPhotoCapabilities?: () => Promise<{ imageWidth?: { max?: number }; imageHeight?: { max?: number } }>;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Failed to decode photo blob.'));
    };
    reader.onerror = () => reject(new Error('Failed to read captured photo.'));
    reader.readAsDataURL(blob);
  });
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpQuad(prev: QuadPoints, next: QuadPoints, t: number): QuadPoints {
  return [
    { x: lerp(prev[0].x, next[0].x, t), y: lerp(prev[0].y, next[0].y, t) },
    { x: lerp(prev[1].x, next[1].x, t), y: lerp(prev[1].y, next[1].y, t) },
    { x: lerp(prev[2].x, next[2].x, t), y: lerp(prev[2].y, next[2].y, t) },
    { x: lerp(prev[3].x, next[3].x, t), y: lerp(prev[3].y, next[3].y, t) },
  ];
}

function maxCornerMove(a: QuadPoints, b: QuadPoints): number {
  let m = 0;
  for (let i = 0; i < 4; i++) {
    const d = Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y);
    if (d > m) m = d;
  }
  return m;
}

export function CameraScanner({
  mode,
  label,
  onCapture,
  onCancel,
  getAuthToken,
  disabled,
}: CameraScannerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const smoothQuadRef = useRef<QuadPoints | null>(null);
  const lastStableQuadRef = useRef<QuadPoints | null>(null);
  const stableTicksRef = useRef(0);
  const capturedLockRef = useRef(false);
  const aiCornersRef = useRef<{ quad: QuadPoints; at: number } | null>(null);
  const liveMetaRef = useRef<LiveCaptureMeta>({});
  const visionBusyRef = useRef(false);

  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [autoCapture, setAutoCapture] = useState(true);
  const [showLiveText, setShowLiveText] = useState(true);
  const [liveQuad, setLiveQuad] = useState<QuadPoints | null>(null);
  const [alignState, setAlignState] = useState<'searching' | 'aligning' | 'locked'>('searching');
  const [resolutionLabel, setResolutionLabel] = useState<string>('');
  const [recognizedObject, setRecognizedObject] = useState<string>('');
  const [liveSeenText, setLiveSeenText] = useState<string>('');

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
      smoothQuadRef.current = null;
      lastStableQuadRef.current = null;
      aiCornersRef.current = null;
      liveMetaRef.current = {};
      setLiveQuad(null);
      setAlignState('searching');
      setRecognizedObject('');
      setLiveSeenText('');
      setStarting(true);
      setCameraError(null);

      try {
        const isPortraitViewport = window.innerHeight >= window.innerWidth;
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: requestedFacing },
            width: { ideal: isPortraitViewport ? 2160 : 3840 },
            height: { ideal: isPortraitViewport ? 3840 : 2160 },
          },
          audio: false,
        });

        const videoTrack = stream.getVideoTracks()[0];
        if (videoTrack && typeof videoTrack.getCapabilities === 'function') {
          try {
            const caps = videoTrack.getCapabilities() as MediaTrackCapabilities & {
              focusMode?: string[];
            };
            const maxW = caps.width?.max;
            const maxH = caps.height?.max;
            const advanced: Array<Record<string, unknown>> = [];
            if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
              advanced.push({ focusMode: 'continuous' });
            }
            const constraintPatch: MediaTrackConstraints & { advanced?: Array<Record<string, unknown>> } = {};
            if (maxW && maxH) {
              constraintPatch.width = { ideal: Math.min(4096, maxW) };
              constraintPatch.height = { ideal: Math.min(4096, maxH) };
            }
            if (advanced.length > 0) {
              constraintPatch.advanced = advanced;
            }
            if (Object.keys(constraintPatch).length > 0) {
              await videoTrack.applyConstraints(constraintPatch);
            }
          } catch {
            // Keep stream
          }
        }

        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
          const vw = videoRef.current.videoWidth;
          const vh = videoRef.current.videoHeight;
          if (vw && vh) {
            setResolutionLabel(`${vw}×${vh}`);
          }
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
   * Computes exact source crop coordinates matching CSS object-cover.
   */
  const getVisibleSourceRegion = useCallback((srcW: number, srcH: number) => {
    const container = containerRef.current;
    if (!container) return { sx: 0, sy: 0, sw: srcW, sh: srcH };
    const cRect = container.getBoundingClientRect();
    if (cRect.width < 20 || cRect.height < 20) return { sx: 0, sy: 0, sw: srcW, sh: srcH };

    const scale = Math.max(cRect.width / srcW, cRect.height / srcH);
    const renderedW = srcW * scale;
    const renderedH = srcH * scale;
    const offsetX = (renderedW - cRect.width) / 2;
    const offsetY = (renderedH - cRect.height) / 2;

    const sx = Math.max(0, offsetX / scale);
    const sy = Math.max(0, offsetY / scale);
    const sw = Math.min(srcW - sx, cRect.width / scale);
    const sh = Math.min(srcH - sy, cRect.height / scale);
    return { sx, sy, sw, sh };
  }, []);

  /**
   * Maps a normalized quad in visible container coordinates (0..1)
   * back into normalized coordinates (0..1) of the underlying camera sensor frame.
   */
  const mapViewportQuadToSensorQuad = useCallback(
    (vpQuad: QuadPoints, sensorW: number, sensorH: number): QuadPoints => {
      const container = containerRef.current;
      if (!container) return vpQuad;
      const cRect = container.getBoundingClientRect();
      const scale = Math.max(cRect.width / sensorW, cRect.height / sensorH);
      const renderedW = sensorW * scale;
      const renderedH = sensorH * scale;
      const offsetX = (renderedW - cRect.width) / 2;
      const offsetY = (renderedH - cRect.height) / 2;

      const mapPt = (p: Point2D): Point2D => {
        const sx = (p.x * cRect.width + offsetX) / renderedW;
        const sy = (p.y * cRect.height + offsetY) / renderedH;
        return {
          x: Math.max(0, Math.min(1, sx)),
          y: Math.max(0, Math.min(1, sy)),
        };
      };

      return [mapPt(vpQuad[0]), mapPt(vpQuad[1]), mapPt(vpQuad[2]), mapPt(vpQuad[3])];
    },
    []
  );

  const captureHighResPhoto = useCallback(
    async (detectedViewportQuad: QuadPoints | null) => {
      if (capturedLockRef.current || disabled) return;
      const video = videoRef.current;
      if (!video || !cameraActive) return;
      capturedLockRef.current = true;
      setCapturing(true);

      try {
        const track = streamRef.current?.getVideoTracks()[0];
        let capturedUrl: string | null = null;
        let photoW = video.videoWidth || 1080;
        let photoH = video.videoHeight || 1920;

        const ImageCaptureCtor = (window as unknown as { ImageCapture?: new (t: MediaStreamTrack) => ImageCaptureLike })
          .ImageCapture;

        if (track && ImageCaptureCtor) {
          try {
            const ic = new ImageCaptureCtor(track);
            let photoSettings: { imageWidth?: number; imageHeight?: number } | undefined;
            if (typeof ic.getPhotoCapabilities === 'function') {
              const pCaps = await ic.getPhotoCapabilities().catch(() => null);
              if (pCaps?.imageWidth?.max && pCaps?.imageHeight?.max) {
                photoSettings = {
                  imageWidth: Math.min(4096, pCaps.imageWidth.max),
                  imageHeight: Math.min(4096, pCaps.imageHeight.max),
                };
              }
            }
            const blob = await ic.takePhoto(photoSettings);
            const url = await blobToDataUrl(blob);
            const decoded = await loadImageElement(url);
            photoW = decoded.naturalWidth || photoW;
            photoH = decoded.naturalHeight || photoH;
            capturedUrl = url;
          } catch {
            capturedUrl = null;
          }
        }

        if (!capturedUrl) {
          const vW = video.videoWidth || 1080;
          const vH = video.videoHeight || 1920;
          photoW = vW;
          photoH = vH;
          const canvas = document.createElement('canvas');
          canvas.width = vW;
          canvas.height = vH;
          const ctx = canvas.getContext('2d');
          if (!ctx) return;
          ctx.drawImage(video, 0, 0, vW, vH);
          capturedUrl = canvas.toDataURL('image/jpeg', 0.96);
        }

        const sensorQuad = detectedViewportQuad
          ? mapViewportQuadToSensorQuad(detectedViewportQuad, photoW, photoH)
          : null;

        const meta = { ...liveMetaRef.current };
        stopStream();
        onCapture(capturedUrl, sensorQuad, meta);
      } finally {
        setCapturing(false);
      }
    },
    [cameraActive, disabled, mapViewportQuadToSensorQuad, onCapture, stopStream]
  );

  // 1) High-FPS local strict white-color corner detector (~10 fps)
  useEffect(() => {
    if (!cameraActive || disabled) return;

    const probeCanvas = document.createElement('canvas');
    const pw = 200;
    const ph = 266;
    probeCanvas.width = pw;
    probeCanvas.height = ph;
    const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
    if (!probeCtx) return;

    const timer = window.setInterval(() => {
      if (capturedLockRef.current) return;
      const video = videoRef.current;
      if (!video || !video.videoWidth || !video.videoHeight) return;

      const { sx, sy, sw, sh } = getVisibleSourceRegion(video.videoWidth, video.videoHeight);
      probeCtx.drawImage(video, sx, sy, sw, sh, 0, 0, pw, ph);
      const rgba = probeCtx.getImageData(0, 0, pw, ph).data;

      let detected = detectDocumentQuad(rgba, pw, ph);
      // Use fresh AI brain corners (< 2.6s old) only if strict local white-corner didn't lock yet
      if (!detected && aiCornersRef.current && Date.now() - aiCornersRef.current.at < 2600) {
        detected = aiCornersRef.current.quad;
      }

      if (detected) {
        const smoothed = smoothQuadRef.current
          ? lerpQuad(smoothQuadRef.current, detected, 0.42)
          : detected;
        smoothQuadRef.current = smoothed;
        setLiveQuad(smoothed);

        if (autoCapture) {
          const prevStable = lastStableQuadRef.current;
          const move = prevStable ? maxCornerMove(prevStable, smoothed) : 1;
          lastStableQuadRef.current = smoothed;

          if (move < 0.024) {
            stableTicksRef.current += 1;
            if (stableTicksRef.current >= 7) {
              setAlignState('locked');
              void captureHighResPhoto(smoothed);
            } else if (stableTicksRef.current >= 2) {
              setAlignState('aligning');
            }
          } else {
            stableTicksRef.current = 0;
            setAlignState('aligning');
          }
        } else {
          setAlignState('aligning');
        }
      } else {
        smoothQuadRef.current = null;
        lastStableQuadRef.current = null;
        stableTicksRef.current = 0;
        setLiveQuad(null);
        setAlignState('searching');
      }
    }, 95);

    return () => window.clearInterval(timer);
  }, [autoCapture, cameraActive, captureHighResPhoto, disabled, getVisibleSourceRegion]);

  // 2) Live AI Brain loop (~2.2s): recognizes objects, reads visible live texts, and reinforces white corners
  useEffect(() => {
    if (!cameraActive || disabled || !getAuthToken) return;
    let cancelled = false;

    const visionCanvas = document.createElement('canvas');
    const vwOut = 640;
    const vhOut = 852;
    visionCanvas.width = vwOut;
    visionCanvas.height = vhOut;
    const vCtx = visionCanvas.getContext('2d');
    if (!vCtx) return;

    const runLiveBrain = async () => {
      if (cancelled || capturedLockRef.current || visionBusyRef.current) return;
      const video = videoRef.current;
      if (!video || !video.videoWidth || !video.videoHeight) return;

      const token = await getAuthToken().catch(() => null);
      if (!token || cancelled) return;

      visionBusyRef.current = true;
      try {
        const { sx, sy, sw, sh } = getVisibleSourceRegion(video.videoWidth, video.videoHeight);
        vCtx.drawImage(video, sx, sy, sw, sh, 0, 0, vwOut, vhOut);
        const frameDataUrl = visionCanvas.toDataURL('image/jpeg', 0.72);

        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 5000);
        const res = await fetch('/api/scan/live-vision', {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            imageBase64: frameDataUrl,
            mimeType: 'image/jpeg',
            mode,
          }),
        });
        window.clearTimeout(timeout);

        const cType = res.headers.get('content-type') || '';
        if (!cancelled && res.ok && cType.includes('application/json')) {
          const data = (await res.json()) as LiveVisionResponse;
          if (data.objectType) {
            setRecognizedObject(data.objectType);
            liveMetaRef.current.objectType = data.objectType;
          }
          if (data.liveText?.trim()) {
            setLiveSeenText(data.liveText.trim());
            liveMetaRef.current.liveText = data.liveText.trim();
          }
          if (data.detectedName?.trim()) {
            liveMetaRef.current.detectedName = data.detectedName.trim();
          }
          if (Array.isArray(data.corners) && data.corners.length === 4 && data.isDocument) {
            const quad = orderQuadPoints(
              data.corners.map((pt) => ({
                x: Math.max(0.01, Math.min(0.99, pt.x / 1000)),
                y: Math.max(0.01, Math.min(0.99, pt.y / 1000)),
              }))
            );
            aiCornersRef.current = { quad, at: Date.now() };
          }
        }
      } catch {
        // Silent retry on next tick
      } finally {
        visionBusyRef.current = false;
      }
    };

    // Trigger first live brain glance quickly (550ms) then repeat every 2.2s
    const initialTimer = window.setTimeout(() => void runLiveBrain(), 550);
    const interval = window.setInterval(() => void runLiveBrain(), 2200);

    return () => {
      cancelled = true;
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
    };
  }, [cameraActive, disabled, getAuthToken, getVisibleSourceRegion, mode]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await fileToDataUrl(file);
      stopStream();
      onCapture(dataUrl, null);
    } catch {
      setCameraError('Could not read that image file. Please try JPEG, PNG, or WebP.');
    } finally {
      e.target.value = '';
    }
  };

  const polyPoints = liveQuad
    ? liveQuad.map((p) => `${(p.x * 1000).toFixed(1)},${(p.y * 1000).toFixed(1)}`).join(' ')
    : '';

  return (
    <div className="fixed inset-0 z-50 bg-black flex flex-col select-none">
      {/* Top Bar */}
      <div className="relative z-20 flex items-center justify-between gap-3 px-4 py-3 bg-black/80 backdrop-blur-md border-b border-white/10">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <p className="text-sm font-semibold text-white truncate">{label}</p>
            {recognizedObject && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-md bg-blue-600/80 text-white whitespace-nowrap shrink-0">
                <Sparkles className="w-3 h-3" />
                {recognizedObject}
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-300 truncate">
            {capturing
              ? 'Capturing full-resolution frame...'
              : liveQuad
                ? alignState === 'locked'
                  ? 'White corners locked'
                  : 'White corners detected — hold steady...'
                : 'Searching strictly for white paper / card corners...'}
            {resolutionLabel ? ` · ${resolutionLabel}` : ''}
          </p>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setShowLiveText((prev) => !prev)}
            title={showLiveText ? 'Hide live text' : 'Show live text'}
            className="min-h-[40px] px-2.5 py-1.5 text-xs font-medium rounded-lg border border-white/20 bg-white/10 text-white hover:bg-white/20 transition-colors inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
          >
            {showLiveText ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
            <span className="hidden sm:inline">Live Text</span>
          </button>

          <button
            type="button"
            onClick={() => setAutoCapture((prev) => !prev)}
            className={`min-h-[40px] px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap cursor-pointer ${
              autoCapture
                ? 'border-emerald-400/60 bg-emerald-500/20 text-emerald-200'
                : 'border-white/20 bg-white/10 text-slate-200'
            }`}
          >
            Auto: {autoCapture ? 'On' : 'Off'}
          </button>

          <button
            type="button"
            onClick={() => setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'))}
            aria-label="Flip camera"
            className="min-h-[40px] px-2.5 py-1.5 text-xs font-medium rounded-lg border border-white/20 bg-white/10 text-white hover:bg-white/20 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Flip</span>
          </button>

          {onCancel && (
            <button
              type="button"
              onClick={() => {
                stopStream();
                onCancel();
              }}
              aria-label="Close camera"
              className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-lg border border-white/20 bg-white/10 text-white hover:bg-white/20 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Full-Screen Live Camera + Strict White-Corner Perspective Overlay + Live Text */}
      <div
        ref={containerRef}
        className="relative flex-1 w-full overflow-hidden flex items-center justify-center bg-slate-950"
      >
        <video
          ref={videoRef}
          playsInline
          muted
          className={`w-full h-full object-cover ${cameraActive ? 'opacity-100' : 'opacity-0'}`}
        />

        {/* Perspective Polygon Lines + Non-Stretched Corner Circles */}
        {cameraActive && liveQuad && (
          <div className="pointer-events-none absolute inset-0">
            <svg
              viewBox="0 0 1000 1000"
              preserveAspectRatio="none"
              className="w-full h-full"
            >
              <polygon
                points={polyPoints}
                fill={alignState === 'locked' ? 'rgba(16, 185, 129, 0.18)' : 'rgba(59, 130, 246, 0.16)'}
                stroke={alignState === 'locked' ? '#10b981' : '#60a5fa'}
                strokeWidth="3"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            {liveQuad.map((pt, idx) => (
              <div
                key={idx}
                style={{ left: `${pt.x * 100}%`, top: `${pt.y * 100}%` }}
                className={`absolute -translate-x-1/2 -translate-y-1/2 w-4 h-4 rounded-full border-2 border-white shadow-md ${
                  alignState === 'locked' ? 'bg-emerald-500' : 'bg-blue-500'
                }`}
              />
            ))}
          </div>
        )}

        {/* Framing Hint When Searching White Corners */}
        {cameraActive && !liveQuad && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-5">
            <div
              className={`border border-dashed border-white/55 rounded-md flex items-center justify-center ${
                mode === 'nid'
                  ? 'w-[88vw] max-w-[440px] aspect-[1.586/1]'
                  : 'h-[82%] max-w-[92%] aspect-[210/297]'
              }`}
            >
              <span className="text-xs font-medium text-white/90 bg-black/60 px-3 py-1 rounded">
                {mode === 'nid' ? 'Searching white ID corners...' : 'Searching white paper corners...'}
              </span>
            </div>
          </div>
        )}

        {/* Live Text Seen Overlay */}
        {cameraActive && showLiveText && liveSeenText && (
          <div className="absolute left-3 right-3 bottom-3 z-20 max-w-xl mx-auto rounded-xl bg-black/75 backdrop-blur-md border border-white/15 px-3.5 py-2.5 text-white shadow-lg">
            <div className="flex items-center justify-between gap-2 mb-1">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-blue-300 inline-flex items-center gap-1">
                <Sparkles className="w-3 h-3" />
                Live Text Seen
              </span>
              {recognizedObject && (
                <span className="text-[11px] text-slate-300 truncate">{recognizedObject}</span>
              )}
            </div>
            <p
              dir="auto"
              className="text-xs text-slate-100 leading-relaxed max-h-24 overflow-y-auto whitespace-pre-wrap"
            >
              {liveSeenText}
            </p>
          </div>
        )}

        {!cameraActive && (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center gap-3">
            <div className="w-14 h-14 rounded-2xl bg-slate-800 text-slate-200 flex items-center justify-center">
              <Camera className="w-7 h-7" />
            </div>
            <p className="text-sm font-medium text-slate-100 max-w-sm">
              {starting ? 'Starting max-resolution camera...' : cameraError || 'Camera paused.'}
            </p>
            {!starting && (
              <button
                type="button"
                onClick={() => void startCamera(facingMode)}
                className="min-h-[44px] px-5 py-2 text-xs font-medium rounded-xl bg-slate-800 text-slate-100 hover:bg-slate-700 transition-colors cursor-pointer"
              >
                Retry Camera
              </button>
            )}
          </div>
        )}
      </div>

      {/* Bottom Shutter Bar */}
      <div className="relative z-20 px-4 py-4 bg-black/85 backdrop-blur-md border-t border-white/10 flex items-center justify-between gap-4">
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
          disabled={disabled || capturing}
          className="min-h-[48px] px-4 py-2.5 text-sm font-medium rounded-xl border border-white/20 bg-white/10 text-white hover:bg-white/20 transition-colors inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
        >
          <Upload className="w-4 h-4" />
          <span>Upload Photo</span>
        </button>

        <button
          type="button"
          onClick={() => void captureHighResPhoto(liveQuad)}
          disabled={!cameraActive || disabled || capturing}
          className="min-h-[48px] px-6 py-2.5 text-sm font-semibold rounded-xl bg-blue-600 text-white hover:bg-blue-700 transition-colors inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <Camera className="w-4 h-4" />
          <span>{capturing ? 'Capturing...' : 'Capture Scan'}</span>
        </button>
      </div>
    </div>
  );
}
