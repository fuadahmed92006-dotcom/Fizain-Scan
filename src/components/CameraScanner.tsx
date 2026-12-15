import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Camera, Crop, Eye, EyeOff, RefreshCw, Upload, X } from 'lucide-react';
import type { LiveVisionResponse, PassportBgColor, WorkspaceMode } from '../types';
import {
  detectQuadFromImageUrl,
  fileToDataUrl,
  loadImageElement,
  refineQuadOnImageUrl,
} from '../lib/imageProcessor';
import { CornerAdjustModal } from './CornerAdjustModal';
import { getDriveAccessToken } from '../lib/firebase';
import {
  computeSharpnessScore,
  detectDocumentQuad,
  evaluatePerspectiveMeshLines,
  evaluatePerspectiveQuad,
  orderQuadPoints,
  quadArea,
  type Point2D,
  type QuadPoints,
} from '../lib/perspectiveScanner';

export interface LiveCaptureMeta {
  liveText?: string;
  detectedName?: string;
  objectType?: string;
  orientationDegrees?: 0 | 90 | 180 | 270;
}

interface CameraScannerProps {
  mode: WorkspaceMode;
  label: string;
  onCapture: (dataUrl: string, detectedQuad: QuadPoints | null, liveMeta?: LiveCaptureMeta) => void;
  onCancel?: () => void;
  getAuthToken?: () => Promise<string | null>;
  disabled?: boolean;
  passportBg?: PassportBgColor;
  passportPrompt?: string;
}

interface ImageCaptureLike {
  takePhoto: (photoSettings?: { imageWidth?: number; imageHeight?: number }) => Promise<Blob>;
  getPhotoCapabilities?: () => Promise<{ imageWidth?: { max?: number }; imageHeight?: { max?: number } }>;
}

interface AiLiveStatus {
  isDocument: boolean;
  angleOk: boolean;
  placementOk: boolean;
  meshVerified: boolean;
  textAnchoredA4: boolean;
  poseReady: boolean;
  hasAvoidedPlastic: boolean;
  guidance: string;
  at: number;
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
  const targetQuadRef = useRef<QuadPoints | null>(null);
  const prevProbeLumaRef = useRef<Uint8Array | null>(null);
  const outlierTicksRef = useRef(0);
  const clearTicksRef = useRef(0);
  const quadFirstSeenAtRef = useRef<number | null>(null);
  const missedFramesRef = useRef(0);
  const capturedLockRef = useRef(false);
  const aiCornersRef = useRef<{ quad: QuadPoints; at: number } | null>(null);
  const aiStatusRef = useRef<AiLiveStatus | null>(null);
  const liveMetaRef = useRef<LiveCaptureMeta>({});
  const geminiStateRef = useRef<'off' | 'scanning' | 'active' | 'unavailable'>(
    getAuthToken ? 'scanning' : 'off'
  );

  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [autoCapture, setAutoCapture] = useState(true);
  const [showLiveText, setShowLiveText] = useState(true);
  const [liveQuad, setLiveQuad] = useState<QuadPoints | null>(null);
  const [alignState, setAlignState] = useState<'searching' | 'aligning' | 'blurry' | 'locked'>('searching');
  const [subtitleText, setSubtitleText] = useState<string>(
    mode === 'nid' ? 'Place NID flat inside camera view' : 'Place document flat inside camera view'
  );
  const [visibleObjects, setVisibleObjects] = useState<string[]>([]);
  const [avoidObjects, setAvoidObjects] = useState<string[]>([]);
  const [targetSummary, setTargetSummary] = useState<string>('');
  const [showMesh, setShowMesh] = useState(true);
  const [meshStatusText, setMeshStatusText] = useState<string>('');
  const [liveSeenText, setLiveSeenText] = useState<string>('');
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 1000, h: 1000 });
  const [videoDims, setVideoDims] = useState<{ w: number; h: number } | null>(null);
  const [manualPending, setManualPending] = useState<{
    url: string;
    quad: QuadPoints;
    meta: LiveCaptureMeta;
  } | null>(null);
  const [isLandscapeViewport, setIsLandscapeViewport] = useState<boolean>(
    () => window.innerWidth >= window.innerHeight
  );
  const [physicalHorizontal, setPhysicalHorizontal] = useState<boolean>(false);
  const [hardwareMinZoom, setHardwareMinZoom] = useState<number>(1);
  const [wideZoomActive, setWideZoomActive] = useState<boolean>(false);
  const [geminiState, setGeminiState] = useState<'off' | 'scanning' | 'active' | 'unavailable'>(
    getAuthToken ? 'scanning' : 'off'
  );

  const isHorizontalReady = isLandscapeViewport || physicalHorizontal;
  const isHorizontalReadyRef = useRef<boolean>(isHorizontalReady);
  useEffect(() => {
    isHorizontalReadyRef.current = isHorizontalReady;
  }, [isHorizontalReady]);

  const lastLandscapeRef = useRef<boolean>(window.innerWidth >= window.innerHeight);
  const startCameraRef = useRef<((requestedFacing: 'environment' | 'user') => Promise<void>) | null>(null);

  useEffect(() => {
    geminiStateRef.current = geminiState;
  }, [geminiState]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 10 && rect.height > 10) {
        setViewportSize({ w: Math.round(rect.width), h: Math.round(rect.height) });
      }
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let orientTimer: number | null = null;
    const updateViewportOrient = () => {
      const nextLandscape = window.innerWidth >= window.innerHeight;
      setIsLandscapeViewport(nextLandscape);
      const v = videoRef.current;
      if (nextLandscape !== lastLandscapeRef.current) {
        lastLandscapeRef.current = nextLandscape;
        if (orientTimer) window.clearTimeout(orientTimer);
        orientTimer = window.setTimeout(() => {
          const streamLandscape =
            v && v.videoWidth && v.videoHeight ? v.videoWidth >= v.videoHeight : nextLandscape;
          if (streamRef.current && streamLandscape !== nextLandscape) {
            void startCameraRef.current?.(facingMode);
          }
        }, 220);
      }
    };
    const handleDeviceOrientation = (ev: DeviceOrientationEvent) => {
      if (typeof ev.gamma === 'number' && typeof ev.beta === 'number') {
        const isPhysSideways =
          Math.abs(ev.gamma) >= 24 && Math.abs(ev.gamma) > Math.abs(ev.beta) * 1.05;
        setPhysicalHorizontal(isPhysSideways);
      }
    };
    const handleDeviceMotion = (ev: DeviceMotionEvent) => {
      const g = ev.accelerationIncludingGravity;
      if (g && typeof g.x === 'number' && typeof g.y === 'number') {
        const ax = Math.abs(g.x);
        const ay = Math.abs(g.y);
        if (ax > 1.2 && ax > ay * 1.15) {
          setPhysicalHorizontal(true);
        } else if (ay > 1.6 && ay > ax * 1.2) {
          setPhysicalHorizontal(false);
        }
      }
    };
    window.addEventListener('resize', updateViewportOrient);
    window.addEventListener('orientationchange', updateViewportOrient);
    screen.orientation?.addEventListener?.('change', updateViewportOrient);

    const orientationApi = screen.orientation as unknown as {
      lock?: (orientation: string) => Promise<void>;
      unlock?: () => void;
    };
    // Request horizontal landscape camera view across both document and NID scans
    void orientationApi?.lock?.('landscape')?.catch?.(() => {});
    if (mode === 'nid') {
      window.addEventListener('deviceorientation', handleDeviceOrientation);
      window.addEventListener('devicemotion', handleDeviceMotion);
    }
    return () => {
      if (orientTimer) window.clearTimeout(orientTimer);
      window.removeEventListener('resize', updateViewportOrient);
      window.removeEventListener('orientationchange', updateViewportOrient);
      screen.orientation?.removeEventListener?.('change', updateViewportOrient);
      window.removeEventListener('deviceorientation', handleDeviceOrientation);
      window.removeEventListener('devicemotion', handleDeviceMotion);
      try {
        orientationApi?.unlock?.();
      } catch {
        // Ignore unlock failures on browsers that don't support locking
      }
    };
  }, [facingMode, mode]);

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
      clearTicksRef.current = 0;
      quadFirstSeenAtRef.current = null;
      missedFramesRef.current = 0;
      outlierTicksRef.current = 0;
      smoothQuadRef.current = null;
      targetQuadRef.current = null;
      prevProbeLumaRef.current = null;
      aiCornersRef.current = null;
      aiStatusRef.current = null;
      liveMetaRef.current = {};
      setLiveQuad(null);
      setAlignState('searching');
      setSubtitleText(
        mode === 'nid' ? 'Place NID flat inside camera view' : 'Place document flat inside camera view'
      );
      setVisibleObjects([]);
      setAvoidObjects([]);
      setTargetSummary('');
      setMeshStatusText('');
      setLiveSeenText('');
      setManualPending(null);
      setVideoDims(null);
      const initialAiState = getAuthToken ? 'scanning' : 'off';
      geminiStateRef.current = initialAiState;
      setGeminiState(initialAiState);
      setStarting(true);
      setCameraError(null);

      try {
        // Request native horizontal 4:3 sensor stream at normal 1x optical FOV (avoids 16:9 EIS zoom crop)
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: requestedFacing },
            width: { ideal: 1920 },
            height: { ideal: 1440 },
            aspectRatio: {
              ideal: 4 / 3,
            },
          },
          audio: false,
        });

        const videoTrack = stream.getVideoTracks()[0];
        if (videoTrack && typeof videoTrack.getCapabilities === 'function') {
          try {
            const caps = videoTrack.getCapabilities() as MediaTrackCapabilities & {
              focusMode?: string[];
              zoom?: { min?: number; max?: number; step?: number };
            };
            const advanced: Array<Record<string, unknown>> = [];
            if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
              advanced.push({ focusMode: 'continuous' });
            }
            if (caps.zoom && typeof caps.zoom.min === 'number') {
              setHardwareMinZoom(caps.zoom.min);
              const normalZoom = Math.max(caps.zoom.min, Math.min(caps.zoom.max ?? 1, 1));
              advanced.push({ zoom: normalZoom });
              setWideZoomActive(false);
            } else {
              setHardwareMinZoom(1);
              setWideZoomActive(false);
            }
            if (advanced.length > 0) {
              await videoTrack.applyConstraints({
                advanced,
              } as MediaTrackConstraints & { advanced: Array<Record<string, unknown>> });
            }
          } catch {
            // Device kept default capabilities
          }
        }

        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
          if (videoRef.current.videoWidth && videoRef.current.videoHeight) {
            setVideoDims({
              w: videoRef.current.videoWidth,
              h: videoRef.current.videoHeight,
            });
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
    [getAuthToken, mode, stopStream]
  );

  useEffect(() => {
    startCameraRef.current = startCamera;
  }, [startCamera]);

  useEffect(() => {
    void startCamera(facingMode);
    return () => {
      stopStream();
    };
  }, [facingMode, startCamera, stopStream]);

  const videoDisplayLayout = useMemo(() => {
    const cw = Math.max(100, viewportSize.w);
    const ch = Math.max(100, viewportSize.h);
    if (!videoDims || !videoDims.w || !videoDims.h) {
      return { w: cw, h: ch, isCover: true };
    }
    const isPortraitViewport = ch >= cw;
    const sameOrientation = (videoDims.h >= videoDims.w) === isPortraitViewport;
    if (sameOrientation) {
      const coverScale = Math.max(cw / videoDims.w, ch / videoDims.h);
      const containScale = Math.min(cw / videoDims.w, ch / videoDims.h);
      const cropZoomRatio = coverScale / Math.max(1e-4, containScale);
      // Fill viewfinder edge-to-edge cleanly without excessive digital zoom
      if (cropZoomRatio <= 1.55) {
        return { w: cw, h: ch, isCover: true };
      }
    }
    const containScale = Math.min(cw / videoDims.w, ch / videoDims.h);
    return {
      w: Math.max(100, Math.round(videoDims.w * containScale)),
      h: Math.max(100, Math.round(videoDims.h * containScale)),
      isCover: false,
    };
  }, [videoDims, viewportSize]);

  const handleToggleWideZoom = useCallback(async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || hardwareMinZoom >= 0.85) return;
    const nextWide = !wideZoomActive;
    const targetZoom = nextWide ? hardwareMinZoom : 1;
    try {
      await track.applyConstraints({
        advanced: [{ zoom: targetZoom }],
      } as MediaTrackConstraints & { advanced: Array<Record<string, unknown>> });
      setWideZoomActive(nextWide);
    } catch {
      // Hardware ignored zoom constraint
    }
  }, [hardwareMinZoom, wideZoomActive]);

  // Extract exact visible sensor sub-region so live corner probes & overlays align 1:1 with full-screen display
  const getVisibleSourceRegion = useCallback(
    (srcW: number, srcH: number) => {
      if (!videoDisplayLayout.isCover) {
        return { sx: 0, sy: 0, sw: srcW, sh: srcH, cw: srcW, ch: srcH };
      }
      const cw = Math.max(100, viewportSize.w);
      const ch = Math.max(100, viewportSize.h);
      const coverScale = Math.max(cw / srcW, ch / srcH);
      const sw = Math.min(srcW, Math.max(64, Math.round(cw / coverScale)));
      const sh = Math.min(srcH, Math.max(64, Math.round(ch / coverScale)));
      const sx = Math.max(0, Math.round((srcW - sw) / 2));
      const sy = Math.max(0, Math.round((srcH - sh) / 2));
      return { sx, sy, sw, sh, cw: sw, ch: sh };
    },
    [videoDisplayLayout.isCover, viewportSize.h, viewportSize.w]
  );

  const mapViewportQuadToSensorQuad = useCallback(
    (vpQuad: QuadPoints, sensorW: number, sensorH: number): QuadPoints => {
      const { sx, sy, sw, sh } = getVisibleSourceRegion(sensorW, sensorH);
      return vpQuad.map((p) => ({
        x: Math.max(0.005, Math.min(0.995, (sx + p.x * sw) / sensorW)),
        y: Math.max(0.005, Math.min(0.995, (sy + p.y * sh) / sensorH)),
      })) as QuadPoints;
    },
    [getVisibleSourceRegion]
  );

  const captureHighResPhoto = useCallback(
    async (detectedViewportQuad: QuadPoints | null, openManualEditor = false) => {
      if (capturedLockRef.current || disabled) return;
      const video = videoRef.current;
      if (!video || !cameraActive) return;
      capturedLockRef.current = true;
      setCapturing(true);

      try {
        const vW = video.videoWidth || 1080;
        const vH = video.videoHeight || 1920;
        const videoIsLandscape = vW >= vH;
        let capturedUrl: string | null = null;
        let photoW = vW;
        let photoH = vH;

        const streamIsHighRes = Math.max(vW, vH) >= 1200;

        const ImageCaptureCtor = (window as unknown as { ImageCapture?: new (t: MediaStreamTrack) => ImageCaptureLike })
          .ImageCapture;
        const track = streamRef.current?.getVideoTracks()[0];

        if (!streamIsHighRes && track && ImageCaptureCtor) {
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
            const blob = await Promise.race<Blob | null>([
              ic.takePhoto(photoSettings),
              new Promise<null>((r) => window.setTimeout(() => r(null), 900)),
            ]);
            if (blob) {
              const url = await blobToDataUrl(blob);
              const decoded = await loadImageElement(url);
              const dw = decoded.naturalWidth || photoW;
              const dh = decoded.naturalHeight || photoH;
              if ((dw >= dh) === videoIsLandscape) {
                photoW = dw;
                photoH = dh;
                capturedUrl = url;
              }
            }
          } catch {
            capturedUrl = null;
          }
        }

        if (!capturedUrl) {
          const canvas = document.createElement('canvas');
          canvas.width = vW;
          canvas.height = vH;
          const ctx = canvas.getContext('2d');
          if (!ctx) return;
          ctx.drawImage(video, 0, 0, vW, vH);
          capturedUrl = canvas.toDataURL('image/jpeg', 0.96);
          photoW = vW;
          photoH = vH;
        }

        let sensorQuad = detectedViewportQuad
          ? mapViewportQuadToSensorQuad(detectedViewportQuad, photoW, photoH)
          : null;

        const scanTypeMode = mode === 'nid' ? 'nid' : 'document';
        if (sensorQuad && !openManualEditor) {
          // Re-snap live corners pixel-accurately onto the frozen high-res photo's inner paper/card edge
          sensorQuad = await refineQuadOnImageUrl(capturedUrl, sensorQuad, scanTypeMode);
        }

        const meta = { ...liveMetaRef.current };

        // Strictly require 4 corners before leaving camera: if manual requested or 4 corners not locked yet,
        // open the draggable 4-corner perspective selector on the full frame
        if (openManualEditor || !sensorQuad) {
          const fallbackQuad: QuadPoints = sensorQuad ??
            (await detectQuadFromImageUrl(capturedUrl, scanTypeMode)) ?? [
              { x: 0.1, y: 0.1 },
              { x: 0.9, y: 0.1 },
              { x: 0.9, y: 0.9 },
              { x: 0.1, y: 0.9 },
            ];
          setManualPending({ url: capturedUrl, quad: fallbackQuad, meta });
          capturedLockRef.current = false;
          return;
        }

        stopStream();
        onCapture(capturedUrl, sensorQuad, meta);
      } finally {
        setCapturing(false);
      }
    },
    [cameraActive, disabled, mapViewportQuadToSensorQuad, mode, onCapture, stopStream]
  );

  // 1) 60fps corner interpolation for clean, jitter-free perspective brackets
  useEffect(() => {
    if (!cameraActive || disabled) return;
    let rafId = 0;

    const tickSmooth = () => {
      const target = targetQuadRef.current;
      if (target) {
        const cur = smoothQuadRef.current;
        if (!cur) {
          smoothQuadRef.current = target;
          setLiveQuad(target);
        } else {
          const dist = maxCornerMove(cur, target);
          if (dist > 0.0008) {
            const alpha = dist < 0.015 ? 0.22 : dist < 0.05 ? 0.45 : 0.78;
            const next = lerpQuad(cur, target, alpha);
            smoothQuadRef.current = next;
            setLiveQuad(next);
          }
        }
      } else if (smoothQuadRef.current) {
        smoothQuadRef.current = null;
        setLiveQuad(null);
      }
      rafId = window.requestAnimationFrame(tickSmooth);
    };

    rafId = window.requestAnimationFrame(tickSmooth);
    return () => window.cancelAnimationFrame(rafId);
  }, [cameraActive, disabled]);

  // 2) Ultra-fast 25ms perspective + sharpness + 1-second auto-capture loop
  useEffect(() => {
    if (!cameraActive || disabled) return;

    const probeCanvas = document.createElement('canvas');
    const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
    if (!probeCtx) return;

    const scanMode = mode === 'nid' ? 'nid' : 'document';

    const timer = window.setInterval(() => {
      if (capturedLockRef.current) return;
      const video = videoRef.current;
      if (!video || !video.videoWidth || !video.videoHeight) return;

      const { sx, sy, sw, sh, cw, ch } = getVisibleSourceRegion(video.videoWidth, video.videoHeight);
      const maxProbe = 320;
      const pw = cw >= ch ? maxProbe : Math.max(160, Math.round((cw / ch) * maxProbe));
      const ph = ch >= cw ? maxProbe : Math.max(160, Math.round((ch / cw) * maxProbe));
      if (probeCanvas.width !== pw || probeCanvas.height !== ph) {
        probeCanvas.width = pw;
        probeCanvas.height = ph;
        prevProbeLumaRef.current = null;
      }

      probeCtx.drawImage(video, sx, sy, sw, sh, 0, 0, pw, ph);
      const rgba = probeCtx.getImageData(0, 0, pw, ph).data;

      // Measure frame-to-frame motion solely to catch hand panning smear
      const lumaGrid = new Uint8Array(Math.ceil((pw * ph) / 4));
      let li = 0;
      let motionSum = 0;
      const prevLuma = prevProbeLumaRef.current;
      for (let i = 0; i < pw * ph; i += 4) {
        const p = i * 4;
        const l = (0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]) | 0;
        lumaGrid[li] = l;
        if (prevLuma && li < prevLuma.length) {
          motionSum += Math.abs(l - prevLuma[li]);
        }
        li++;
      }
      const motionMad = prevLuma && li > 0 ? motionSum / li : 0;
      prevProbeLumaRef.current = lumaGrid;

      const now = Date.now();
      const freshAiStatus =
        aiStatusRef.current && now - aiStatusRef.current.at < 2000 ? aiStatusRef.current : null;

      // Strict AI gate: if Gemini confirms NO valid document/NID is visible, reject false desk quads immediately
      if (freshAiStatus && !freshAiStatus.isDocument) {
        targetQuadRef.current = null;
        clearTicksRef.current = 0;
        quadFirstSeenAtRef.current = null;
        setAlignState('searching');
        setSubtitleText(
          freshAiStatus.guidance ||
            (scanMode === 'nid' ? 'Show NID card inside view' : 'Place document inside view')
        );
        return;
      }

      const localQuad = detectDocumentQuad(rgba, pw, ph, scanMode);
      const freshAi =
        aiCornersRef.current && now - aiCornersRef.current.at < 1400
          ? aiCornersRef.current.quad
          : null;

      let detected: QuadPoints | null = null;
      if (localQuad && freshAi) {
        const diverge = maxCornerMove(localQuad, freshAi);
        // If local CV drifts onto outer plastic sleeves/politin or keyboards, trust Gemini 100% with zero pull outward
        detected = diverge > 0.04 ? freshAi : lerpQuad(localQuad, freshAi, 0.72);
      } else if (freshAi) {
        detected = freshAi;
      } else if (
        localQuad &&
        freshAiStatus?.hasAvoidedPlastic &&
        aiCornersRef.current &&
        quadArea(localQuad) > quadArea(aiCornersRef.current.quad) * 1.18
      ) {
        // Prevent transient oversized local plastic/table quads when AI just flagged plastic in the scene
        detected = aiCornersRef.current.quad;
      } else {
        detected = localQuad;
      }

      if (!getAuthToken || geminiStateRef.current === 'unavailable' || geminiStateRef.current === 'off') {
        setVisibleObjects(detected ? [scanMode === 'nid' ? 'ID Card (White Text Area)' : 'Paper Document'] : ['Desk Surface']);
        setAvoidObjects([]);
        setTargetSummary(detected ? (scanMode === 'nid' ? 'White ID Card' : 'White Printed Sheet') : '');
      }

      if (detected) {
        const prevTarget = targetQuadRef.current;
        if (prevTarget && maxCornerMove(prevTarget, detected) > 0.34 && outlierTicksRef.current < 1) {
          outlierTicksRef.current += 1;
          return;
        }
        outlierTicksRef.current = 0;
        missedFramesRef.current = 0;
        targetQuadRef.current = detected;
        if (!quadFirstSeenAtRef.current) {
          quadFirstSeenAtRef.current = now;
        }

        const persp = evaluatePerspectiveQuad(detected, scanMode);
        const sharpness = computeSharpnessScore(rgba, pw, ph, detected);
        const isFrameClear = sharpness >= 13.5 && motionMad < 34;

        const aiAngleBad = freshAiStatus ? !freshAiStatus.angleOk : false;
        const aiPlaceBad = freshAiStatus ? !freshAiStatus.placementOk : false;

        if (!persp.ok) {
          clearTicksRef.current = 0;
          setAlignState('aligning');
          setSubtitleText(persp.subtitle);
          return;
        }

        if (aiAngleBad || aiPlaceBad) {
          clearTicksRef.current = 0;
          setAlignState('aligning');
          setSubtitleText(
            freshAiStatus?.guidance ||
              (aiAngleBad ? 'Hold phone flat above document' : 'Center full document inside frame')
          );
          return;
        }

        if (!isFrameClear) {
          clearTicksRef.current = 0;
          setAlignState('blurry');
          setSubtitleText(motionMad >= 34 ? 'Hold steady — reduce motion' : 'Focusing sharp text...');
          return;
        }

        clearTicksRef.current += 1;
        const usingStrictAi = Boolean(getAuthToken) && geminiStateRef.current !== 'unavailable';
        const aiConfirmed = Boolean(freshAiStatus?.isDocument);
        const aiMeshVerified = freshAiStatus ? freshAiStatus.meshVerified : true;
        const lockedElapsed = now - quadFirstSeenAtRef.current;

        if (freshAiStatus?.textAnchoredA4) {
          setMeshStatusText('Text-anchored A4 mesh aligned');
        } else if (aiConfirmed && aiMeshVerified) {
          setMeshStatusText('White-paper mesh verified');
        } else {
          setMeshStatusText('Aligning 4x4 perspective mesh...');
        }

        // Immediately capture as soon as mesh self-verifies on valid white document/card & frame is sharp
        const readyToSnap = usingStrictAi
          ? (aiConfirmed && aiMeshVerified && clearTicksRef.current >= 1 && lockedElapsed >= 70) ||
            (!freshAiStatus?.hasAvoidedPlastic &&
              Boolean(localQuad) &&
              lockedElapsed >= 280 &&
              clearTicksRef.current >= 2 &&
              sharpness >= 15.0)
          : Boolean(localQuad) && clearTicksRef.current >= 1 && lockedElapsed >= 90 && sharpness >= 14.5;

        if (autoCapture) {
          if (readyToSnap && detected) {
            setAlignState('locked');
            setSubtitleText('Mesh verified · Capturing full A4 white page');
            void captureHighResPhoto(targetQuadRef.current ?? smoothQuadRef.current ?? detected, false);
          } else {
            setAlignState('aligning');
            setSubtitleText(freshAiStatus?.guidance || 'Verifying white paper mesh...');
          }
        } else {
          setAlignState('locked');
          setSubtitleText('Mesh verified · Ready to capture');
        }
      } else {
        missedFramesRef.current += 1;
        if (missedFramesRef.current > 3) {
          targetQuadRef.current = null;
          clearTicksRef.current = 0;
          quadFirstSeenAtRef.current = null;
          setAlignState('searching');
          setMeshStatusText('');
          setSubtitleText(
            freshAiStatus?.guidance ||
              (scanMode === 'nid' ? 'Place NID flat inside camera view' : 'Place white document flat inside camera view')
          );
        }
      }
    }, 25);

    return () => window.clearInterval(timer);
  }, [autoCapture, cameraActive, captureHighResPhoto, disabled, getAuthToken, getVisibleSourceRegion, mode]);

  // 3) Fast strict AI object & edge detector loop
  useEffect(() => {
    if (!cameraActive || disabled || !getAuthToken) {
      const next = getAuthToken ? 'scanning' : 'off';
      geminiStateRef.current = next;
      setGeminiState(next);
      return;
    }
    let cancelled = false;

    const visionCanvas = document.createElement('canvas');
    const vCtx = visionCanvas.getContext('2d');
    if (!vCtx) return;

    let lastDriveOcrAt = 0;

    const runSequentialVision = async () => {
      while (!cancelled && !capturedLockRef.current) {
        const video = videoRef.current;
        if (!video || !video.videoWidth || !video.videoHeight) {
          await new Promise((r) => window.setTimeout(r, 40));
          continue;
        }

        const token = await getAuthToken().catch(() => null);
        if (!token || cancelled) {
          geminiStateRef.current = 'off';
          setGeminiState('off');
          break;
        }

        try {
          const { sx, sy, sw, sh, cw, ch } = getVisibleSourceRegion(video.videoWidth, video.videoHeight);
          const maxVis = 640;
          const vwOut = cw >= ch ? maxVis : Math.max(320, Math.round((cw / ch) * maxVis));
          const vhOut = ch >= cw ? maxVis : Math.max(320, Math.round((ch / cw) * maxVis));
          if (visionCanvas.width !== vwOut || visionCanvas.height !== vhOut) {
            visionCanvas.width = vwOut;
            visionCanvas.height = vhOut;
          }

          vCtx.drawImage(video, sx, sy, sw, sh, 0, 0, vwOut, vhOut);
          const frameDataUrl = visionCanvas.toDataURL('image/jpeg', 0.78);

          const controller = new AbortController();
          const timeout = window.setTimeout(() => controller.abort(), 3200);
          const driveToken = mode !== 'passport' ? getDriveAccessToken() : null;
          const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          };
          if (driveToken && Date.now() - lastDriveOcrAt >= 3200) {
            headers['X-Drive-Access-Token'] = driveToken;
            lastDriveOcrAt = Date.now();
          }

          const res = await fetch('/api/scan/live-vision', {
            method: 'POST',
            signal: controller.signal,
            headers,
            body: JSON.stringify({
              imageBase64: frameDataUrl,
              mimeType: 'image/jpeg',
              mode,
            }),
          });
          window.clearTimeout(timeout);

          const cType = res.headers.get('content-type') || '';
          if (!cancelled && res.ok && cType.includes('application/json')) {
            geminiStateRef.current = 'active';
            setGeminiState('active');
            const data = (await res.json()) as LiveVisionResponse;

            const isDoc = Boolean(data.isDocument);
            const angleOk = data.angleOk !== undefined ? Boolean(data.angleOk) : isDoc;
            const placementOk = data.placementOk !== undefined ? Boolean(data.placementOk) : isDoc;
            const meshVerified = data.meshVerified !== undefined ? Boolean(data.meshVerified) : isDoc && angleOk && placementOk;
            const textAnchoredA4 = Boolean(data.textAnchoredA4);
            const poseReady = data.poseReady !== undefined ? Boolean(data.poseReady) : isDoc && angleOk && placementOk && meshVerified;

            const objs = Array.isArray(data.visibleObjects)
              ? data.visibleObjects.map((s) => s.trim()).filter(Boolean)
              : [];
            const avoids = Array.isArray(data.avoidObjects)
              ? data.avoidObjects.map((s) => s.trim()).filter(Boolean)
              : [];
            const hasAvoidedPlastic = avoids.some((item) =>
              /(plastic|poly|politin|laminat|sleeve|pouch|wrapper|cover|glare)/i.test(item)
            );

            aiStatusRef.current = {
              isDocument: isDoc,
              angleOk,
              placementOk,
              meshVerified,
              textAnchoredA4,
              poseReady,
              hasAvoidedPlastic,
              guidance: (data.guidance || '').trim(),
              at: Date.now(),
            };

            if (objs.length > 0) {
              setVisibleObjects(objs);
            } else if (data.objectType?.trim()) {
              setVisibleObjects([data.objectType.trim()]);
            }
            setAvoidObjects(avoids);
            setTargetSummary(data.targetSummary?.trim() || '');
            if (isDoc && meshVerified) {
              setMeshStatusText(textAnchoredA4 ? 'Text-anchored A4 mesh aligned' : 'White-paper mesh verified');
            } else if (!isDoc) {
              setMeshStatusText('');
            }

            if (data.objectType) {
              liveMetaRef.current.objectType = data.objectType;
            }
            const orientDeg = data.orientationDegrees;
            if (orientDeg === 0 || orientDeg === 90 || orientDeg === 180 || orientDeg === 270) {
              liveMetaRef.current.orientationDegrees = orientDeg;
            }
            const trimmedLiveText = data.liveText?.trim() || '';
            if (trimmedLiveText) {
              setLiveSeenText(trimmedLiveText);
              liveMetaRef.current.liveText = trimmedLiveText;
            } else if (!isDoc) {
              setLiveSeenText('');
            }
            if (data.detectedName?.trim()) {
              liveMetaRef.current.detectedName = data.detectedName.trim();
            }

            if (isDoc && Array.isArray(data.corners) && data.corners.length === 4) {
              const quad = orderQuadPoints(
                data.corners.map((pt) => ({
                  x: Math.max(0.01, Math.min(0.99, pt.x / 1000)),
                  y: Math.max(0.01, Math.min(0.99, pt.y / 1000)),
                }))
              );
              if (quadArea(quad) >= 0.04) {
                aiCornersRef.current = { quad, at: Date.now() };
              }
            } else {
              aiCornersRef.current = null;
            }
          } else if (!cancelled && (res.status === 404 || res.status === 503)) {
            geminiStateRef.current = 'unavailable';
            setGeminiState('unavailable');
            break;
          }
        } catch {
          // Transient timeout/network error; keep looping fast
        }

        if (!cancelled) {
          await new Promise((r) => window.setTimeout(r, 40));
        }
      }
    };

    void runSequentialVision();

    return () => {
      cancelled = true;
    };
  }, [cameraActive, disabled, getAuthToken, getVisibleSourceRegion, mode]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await fileToDataUrl(file);
      const detected = await detectQuadFromImageUrl(dataUrl, mode === 'nid' ? 'nid' : 'document');
      const fallbackQuad: QuadPoints = detected ?? [
        { x: 0.08, y: 0.08 },
        { x: 0.92, y: 0.08 },
        { x: 0.92, y: 0.92 },
        { x: 0.08, y: 0.92 },
      ];
      setManualPending({ url: dataUrl, quad: fallbackQuad, meta: { ...liveMetaRef.current } });
    } catch {
      setCameraError('Could not read that image file. Please try JPEG, PNG, or WebP.');
    } finally {
      e.target.value = '';
    }
  };

  // Build crisp pixel-space polygon + projective 4x4 perspective mesh + corner handles inside videoDisplayLayout
  const overlayGeometry = useMemo(() => {
    if (!liveQuad) return null;
    const { w, h } = videoDisplayLayout;
    const pts = liveQuad.map((p) => ({ x: p.x * w, y: p.y * h }));
    const polyPoints = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    const meshLines = evaluatePerspectiveMeshLines(liveQuad, w, h, 4);
    const bracketPaths = pts.map((curr, i) => {
      const prev = pts[(i + 3) % 4];
      const next = pts[(i + 1) % 4];
      const v1x = prev.x - curr.x;
      const v1y = prev.y - curr.y;
      const v2x = next.x - curr.x;
      const v2y = next.y - curr.y;
      const len1 = Math.max(1, Math.hypot(v1x, v1y));
      const len2 = Math.max(1, Math.hypot(v2x, v2y));
      const arm1 = Math.min(26, len1 * 0.25);
      const arm2 = Math.min(26, len2 * 0.25);
      const p1x = curr.x + (v1x / len1) * arm1;
      const p1y = curr.y + (v1y / len1) * arm1;
      const p2x = curr.x + (v2x / len2) * arm2;
      const p2y = curr.y + (v2y / len2) * arm2;
      return `M ${p1x.toFixed(1)} ${p1y.toFixed(1)} L ${curr.x.toFixed(1)} ${curr.y.toFixed(1)} L ${p2x.toFixed(1)} ${p2y.toFixed(1)}`;
    });
    return { w, h, pts, meshLines, polyPoints, bracketPaths };
  }, [liveQuad, videoDisplayLayout]);

  const strokeColor =
    alignState === 'locked' ? '#10b981' : alignState === 'blurry' ? '#f59e0b' : '#38bdf8';

  if (manualPending) {
    return (
      <CornerAdjustModal
        rawImageUrl={manualPending.url}
        initialQuad={manualPending.quad}
        applyLabel="Use These 4 Corners"
        onApply={(chosenQuad) => {
          const { url, meta } = manualPending;
          setManualPending(null);
          stopStream();
          onCapture(url, chosenQuad, meta);
        }}
        onClose={() => {
          setManualPending(null);
          capturedLockRef.current = false;
        }}
      />
    );
  }

  const isWideViewfinder = videoDisplayLayout.w >= videoDisplayLayout.h;

  const targetGuideEl =
    cameraActive && !liveQuad ? (
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4 sm:p-6">
        {mode === 'nid' ? (
          isLandscapeViewport || isWideViewfinder ? (
            <div className="h-[78%] max-w-[78%] aspect-[1.586/1] border-2 border-dashed border-sky-300/80 rounded-xl flex items-center justify-center bg-sky-500/5">
              <span className="px-3 py-1 rounded-md bg-black/55 text-xs font-medium text-sky-100">
                Align NID Card Here
              </span>
            </div>
          ) : (
            <div
              className={`${
                physicalHorizontal
                  ? 'h-[62%] max-w-[82%] aspect-[1/1.586]'
                  : 'w-[84%] max-w-[440px] aspect-[1.586/1]'
              } border-2 border-dashed border-sky-300/80 rounded-xl flex items-center justify-center bg-sky-500/5 transition-all duration-200`}
            >
              <span
                className={`px-3 py-1 rounded-md bg-black/55 text-xs font-medium text-sky-100 whitespace-nowrap ${
                  physicalHorizontal ? '-rotate-90' : ''
                }`}
              >
                {physicalHorizontal ? 'NID Area (Horizontal)' : 'NID Area · Rotate Phone Sideways'}
              </span>
            </div>
          )
        ) : isWideViewfinder ? (
          <div className="h-[82%] max-w-[82%] aspect-[297/210] border border-dashed border-white/55 rounded-md flex items-end justify-center pb-2">
            <span className="px-2.5 py-0.5 rounded bg-black/50 text-[11px] text-slate-200">
              Document Paper Area
            </span>
          </div>
        ) : (
          <div className="h-[88%] max-w-[92%] aspect-[210/297] border border-dashed border-white/55 rounded-md" />
        )}
      </div>
    ) : null;

  const viewfinderEl = (
    <div
      ref={containerRef}
      className="relative flex-1 min-w-0 min-h-0 h-full w-full overflow-hidden flex items-center justify-center bg-black"
    >
      <div
        className="relative flex items-center justify-center overflow-hidden"
        style={{ width: `${videoDisplayLayout.w}px`, height: `${videoDisplayLayout.h}px` }}
      >
        <video
          ref={videoRef}
          playsInline
          muted
          onLoadedMetadata={() => {
            const v = videoRef.current;
            if (v && v.videoWidth && v.videoHeight) {
              setVideoDims({ w: v.videoWidth, h: v.videoHeight });
            }
          }}
          onResize={() => {
            const v = videoRef.current;
            if (v && v.videoWidth && v.videoHeight) {
              setVideoDims({ w: v.videoWidth, h: v.videoHeight });
            }
          }}
          className={`w-full h-full ${videoDisplayLayout.isCover ? 'object-cover' : 'object-contain'} ${
            cameraActive ? 'opacity-100' : 'opacity-0'
          }`}
        />

        {/* Live Perspective Warp Mesh + Corner Nodes */}
        {cameraActive && overlayGeometry && (
          <svg
            viewBox={`0 0 ${overlayGeometry.w} ${overlayGeometry.h}`}
            className="pointer-events-none absolute inset-0 w-full h-full"
          >
            <polygon
              points={overlayGeometry.polyPoints}
              fill={showMesh ? strokeColor : 'none'}
              fillOpacity={showMesh ? (alignState === 'locked' ? 0.14 : 0.08) : 0}
              stroke={strokeColor}
              strokeOpacity="0.65"
              strokeWidth="1.8"
            />
            {showMesh &&
              overlayGeometry.meshLines.map((ln, idx) => (
                <line
                  key={`mesh-${idx}`}
                  x1={ln.x1.toFixed(1)}
                  y1={ln.y1.toFixed(1)}
                  x2={ln.x2.toFixed(1)}
                  y2={ln.y2.toFixed(1)}
                  stroke={strokeColor}
                  strokeOpacity="0.48"
                  strokeWidth="1.2"
                  strokeDasharray="5 4"
                />
              ))}
            {overlayGeometry.bracketPaths.map((d, idx) => (
              <path
                key={idx}
                d={d}
                fill="none"
                stroke={strokeColor}
                strokeWidth="3.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
            {showMesh &&
              overlayGeometry.pts.map((pt, idx) => (
                <circle
                  key={`node-${idx}`}
                  cx={pt.x.toFixed(1)}
                  cy={pt.y.toFixed(1)}
                  r="4.5"
                  fill={strokeColor}
                  stroke="#ffffff"
                  strokeWidth="1.5"
                />
              ))}
          </svg>
        )}

        {targetGuideEl}
      </div>

      {/* Horizontal-mode compact Scene Intelligence HUD at top-left of viewfinder */}
      {isLandscapeViewport && cameraActive && (
        <div className="pointer-events-none absolute left-3 top-2.5 z-20 rounded-md bg-black/70 backdrop-blur-sm border border-white/15 px-2.5 py-1.5 text-white max-w-[56%] space-y-0.5">
          <p className="text-xs font-semibold truncate">{targetSummary || label}</p>
          <p className="text-[11px] text-sky-200 truncate">
            {visibleObjects.length > 0 ? `Seeing: ${visibleObjects.join(', ')}` : 'Detecting white text area...'}
          </p>
          {meshStatusText && (
            <p className="text-[11px] text-emerald-300 truncate">{meshStatusText}</p>
          )}
          {avoidObjects.length > 0 && (
            <p className="text-[11px] text-amber-300 truncate">
              Avoiding: {avoidObjects.join(', ')}
            </p>
          )}
        </div>
      )}

      {/* Live Detected Text Drawer (Any Language) */}
      {cameraActive && showLiveText && liveSeenText && (
        <div
          className={`pointer-events-none absolute z-20 rounded-lg bg-black/75 backdrop-blur-sm border border-white/15 px-3 py-2 text-white ${
            isLandscapeViewport
              ? 'right-3 top-2.5 max-w-[40%]'
              : 'left-3 right-3 top-3 max-w-lg mx-auto'
          }`}
        >
          <p
            dir="auto"
            className="text-xs text-slate-100 leading-relaxed max-h-24 overflow-y-auto whitespace-pre-wrap"
          >
            {liveSeenText}
          </p>
        </div>
      )}

      {/* Live Scene Objects, Avoidances & Perspective Subtitle Stack */}
      {cameraActive && (
        <div className="pointer-events-none absolute inset-x-3 bottom-2.5 z-20 flex flex-col items-center gap-1.5">
          {!isLandscapeViewport && (visibleObjects.length > 0 || avoidObjects.length > 0) && (
            <div className="max-w-md w-full rounded-md bg-black/75 backdrop-blur-sm border border-white/15 px-2.5 py-1.5 text-left space-y-0.5">
              {visibleObjects.length > 0 && (
                <p className="text-[11px] text-sky-200 leading-snug truncate">
                  <span className="font-semibold text-white">Seeing:</span> {visibleObjects.join(', ')}
                </p>
              )}
              {avoidObjects.length > 0 && (
                <p className="text-[11px] text-amber-300 leading-snug truncate">
                  <span className="font-semibold">Avoiding:</span> {avoidObjects.join(', ')}
                </p>
              )}
            </div>
          )}

          <p
            className={`px-3 py-1 rounded-md text-xs font-medium text-center shadow-sm backdrop-blur-sm transition-colors ${
              alignState === 'locked'
                ? 'bg-emerald-950/85 text-emerald-200 border border-emerald-500/45'
                : alignState === 'blurry'
                  ? 'bg-amber-950/85 text-amber-200 border border-amber-500/45'
                  : 'bg-black/75 text-slate-100 border border-white/20'
            }`}
          >
            {capturing ? 'Capturing...' : subtitleText}
          </p>
        </div>
      )}

      {!cameraActive && (
        <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center gap-3 z-10">
          <div className="w-14 h-14 rounded-2xl bg-slate-800 text-slate-200 flex items-center justify-center">
            <Camera className="w-7 h-7" />
          </div>
          <p className="text-sm font-medium text-slate-100 max-w-sm">
            {starting ? 'Starting camera...' : cameraError || 'Camera paused.'}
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
  );

  return (
    <div
      className={`fixed inset-0 h-[100dvh] w-full z-50 bg-slate-950 flex overflow-hidden select-none ${
        isLandscapeViewport ? 'flex-row' : 'flex-col'
      }`}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        onChange={handleFileChange}
        className="hidden"
      />

      {isLandscapeViewport ? (
        <>
          {/* Horizontal Mode: Slim Left Controls Rail (maximizes camera height & eliminates vertical cropping) */}
          <div className="shrink-0 z-20 w-16 sm:w-[72px] h-full bg-slate-950 border-r border-white/10 py-3 pl-[max(0.375rem,env(safe-area-inset-left))] pr-1.5 flex flex-col items-center justify-between gap-2">
            <div className="flex flex-col items-center gap-2 w-full">
              {onCancel && (
                <button
                  type="button"
                  onClick={() => {
                    stopStream();
                    onCancel();
                  }}
                  aria-label="Back to previous screen"
                  title="Back"
                  className="min-h-[40px] w-full px-1.5 py-1.5 text-[11px] font-medium rounded-lg border border-white/20 bg-white/10 text-white hover:bg-white/20 transition-colors inline-flex flex-col items-center justify-center gap-0.5 cursor-pointer"
                >
                  <ArrowLeft className="w-4 h-4" />
                  <span>Back</span>
                </button>
              )}

              {hardwareMinZoom < 0.85 && (
                <button
                  type="button"
                  onClick={() => void handleToggleWideZoom()}
                  title="Switch camera zoom"
                  className={`min-h-[38px] w-full px-1.5 py-1 text-[11px] font-medium rounded-lg border transition-colors cursor-pointer ${
                    wideZoomActive
                      ? 'border-sky-400/70 bg-sky-500/25 text-sky-100'
                      : 'border-white/20 bg-white/10 text-white hover:bg-white/20'
                  }`}
                >
                  {wideZoomActive ? `${hardwareMinZoom.toFixed(1)}x` : '1x'}
                </button>
              )}
            </div>

            <div className="flex flex-col items-center gap-2 w-full">
              <button
                type="button"
                onClick={() => setAutoCapture((prev) => !prev)}
                title="Toggle auto capture"
                className={`min-h-[38px] w-full px-1 py-1 text-[11px] font-medium rounded-lg border transition-colors cursor-pointer ${
                  autoCapture
                    ? 'border-emerald-400/70 bg-emerald-500/25 text-emerald-100'
                    : 'border-white/20 bg-white/10 text-slate-200'
                }`}
              >
                {autoCapture ? 'Auto' : 'Man'}
              </button>

              <button
                type="button"
                onClick={() => setShowLiveText((prev) => !prev)}
                title={showLiveText ? 'Hide live text' : 'Show live text'}
                className="min-h-[38px] w-full px-1 py-1 text-[11px] font-medium rounded-lg border border-white/20 bg-white/10 text-white hover:bg-white/20 transition-colors inline-flex flex-col items-center justify-center gap-0.5 cursor-pointer"
              >
                {showLiveText ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
                <span>Text</span>
              </button>

              <button
                type="button"
                onClick={() => setShowMesh((prev) => !prev)}
                title="Toggle live perspective mesh"
                className={`min-h-[38px] w-full px-1 py-1 text-[11px] font-medium rounded-lg border transition-colors cursor-pointer ${
                  showMesh
                    ? 'border-sky-400/70 bg-sky-500/20 text-sky-100'
                    : 'border-white/20 bg-white/10 text-slate-300'
                }`}
              >
                Mesh
              </button>

              <button
                type="button"
                onClick={() => setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'))}
                aria-label="Flip camera"
                title="Flip camera"
                className="min-h-[38px] w-full px-1 py-1 text-[11px] font-medium rounded-lg border border-white/20 bg-white/10 text-white hover:bg-white/20 transition-colors inline-flex flex-col items-center justify-center gap-0.5 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Flip</span>
              </button>
            </div>
          </div>

          {viewfinderEl}

          {/* Horizontal Mode: Pro Right Shutter Dock */}
          <div className="shrink-0 z-20 w-24 sm:w-28 h-full bg-slate-950 border-l border-white/10 py-3 pl-2 pr-[max(0.5rem,env(safe-area-inset-right))] flex flex-col items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={disabled || capturing}
              className="min-h-[42px] w-full px-2 py-1.5 text-xs font-medium rounded-xl border border-white/20 bg-white/10 text-white hover:bg-white/20 transition-colors inline-flex flex-col items-center justify-center gap-0.5 cursor-pointer disabled:opacity-50"
            >
              <Upload className="w-4 h-4" />
              <span>Upload</span>
            </button>

            <button
              type="button"
              onClick={() => void captureHighResPhoto(liveQuad, !liveQuad)}
              disabled={!cameraActive || disabled || capturing}
              aria-label="Capture document"
              className="w-16 h-16 sm:w-[70px] sm:h-[70px] rounded-full bg-blue-600 text-white hover:bg-blue-700 transition-colors flex flex-col items-center justify-center gap-0.5 ring-4 ring-white/25 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shadow-lg"
            >
              <Camera className="w-6 h-6" />
              <span className="text-[10px] font-semibold">
                {capturing ? '...' : 'Scan'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => void captureHighResPhoto(liveQuad, true)}
              disabled={!cameraActive || disabled || capturing}
              className="min-h-[42px] w-full px-2 py-1.5 text-xs font-medium rounded-xl border border-white/20 bg-white/10 text-white hover:bg-white/20 transition-colors inline-flex flex-col items-center justify-center gap-0.5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Crop className="w-4 h-4" />
              <span>Manual</span>
            </button>
          </div>
        </>
      ) : (
        <>
          {/* Portrait Viewport Fallback: Top Bar + Normal-Zoom Viewfinder + Bottom Dock */}
          <div className="shrink-0 z-20 flex items-center justify-between gap-2 px-3 sm:px-4 pt-[max(0.625rem,env(safe-area-inset-top))] pb-3 bg-slate-950 border-b border-white/10">
            <div className="flex items-center gap-2.5 min-w-0">
              {onCancel && (
                <button
                  type="button"
                  onClick={() => {
                    stopStream();
                    onCancel();
                  }}
                  aria-label="Back to previous screen"
                  className="min-h-[38px] px-2.5 py-1.5 text-xs font-medium rounded-lg border border-white/20 bg-white/10 text-white hover:bg-white/20 transition-colors inline-flex items-center gap-1 shrink-0 cursor-pointer"
                >
                  <ArrowLeft className="w-4 h-4" />
                  <span>Back</span>
                </button>
              )}
              <div className="min-w-0">
                <p className="text-sm font-semibold text-white truncate">{label}</p>
                <p className="text-xs text-slate-300 truncate">
                  {targetSummary || (visibleObjects.length > 0 ? visibleObjects.join(', ') : 'Looking for white text area...')}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {hardwareMinZoom < 0.85 && (
                <button
                  type="button"
                  onClick={() => void handleToggleWideZoom()}
                  title="Switch camera zoom"
                  className={`min-h-[38px] px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap cursor-pointer ${
                    wideZoomActive
                      ? 'border-sky-400/70 bg-sky-500/25 text-sky-100'
                      : 'border-white/20 bg-white/10 text-white hover:bg-white/20'
                  }`}
                >
                  {wideZoomActive ? `${hardwareMinZoom.toFixed(1)}x` : '1x'}
                </button>
              )}

              <button
                type="button"
                onClick={() => setShowLiveText((prev) => !prev)}
                title={showLiveText ? 'Hide live text' : 'Show live text'}
                className="min-h-[38px] px-2.5 py-1.5 text-xs font-medium rounded-lg border border-white/20 bg-white/10 text-white hover:bg-white/20 transition-colors inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
              >
                {showLiveText ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
                <span className="hidden sm:inline">Text</span>
              </button>

              <button
                type="button"
                onClick={() => setShowMesh((prev) => !prev)}
                title="Toggle live perspective mesh"
                className={`min-h-[38px] px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap cursor-pointer ${
                  showMesh
                    ? 'border-sky-400/70 bg-sky-500/20 text-sky-100'
                    : 'border-white/20 bg-white/10 text-slate-300'
                }`}
              >
                Mesh
              </button>

              <button
                type="button"
                onClick={() => setAutoCapture((prev) => !prev)}
                className={`min-h-[38px] px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap cursor-pointer ${
                  autoCapture
                    ? 'border-emerald-400/70 bg-emerald-500/25 text-emerald-100'
                    : 'border-white/20 bg-white/10 text-slate-200'
                }`}
              >
                Auto {autoCapture ? 'On' : 'Off'}
              </button>

              <button
                type="button"
                onClick={() => setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'))}
                aria-label="Flip camera"
                className="min-h-[38px] px-2.5 py-1.5 text-xs font-medium rounded-lg border border-white/20 bg-white/10 text-white hover:bg-white/20 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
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
                  className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center rounded-lg border border-white/20 bg-white/10 text-white hover:bg-white/20 transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>

          {viewfinderEl}

          <div className="shrink-0 z-20 px-3 sm:px-4 pt-3 pb-[max(1.25rem,env(safe-area-inset-bottom))] bg-slate-950 border-t border-white/10 flex flex-col gap-2">
            <p className="text-[11px] text-slate-400 text-center">
              {mode === 'nid'
                ? 'Fit full card inside guide · Hold phone steady above'
                : 'Rotate phone sideways for full horizontal view · Fit all 4 corners'}
            </p>
            <div className="flex items-center justify-between gap-2 sm:gap-4">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={disabled || capturing}
                className="min-h-[46px] px-3 sm:px-4 py-2 text-xs sm:text-sm font-medium rounded-xl border border-white/20 bg-white/10 text-white hover:bg-white/20 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                <Upload className="w-4 h-4" />
                <span>Upload</span>
              </button>

              <button
                type="button"
                onClick={() => void captureHighResPhoto(liveQuad, true)}
                disabled={!cameraActive || disabled || capturing}
                className="min-h-[46px] px-3 sm:px-4 py-2 text-xs sm:text-sm font-medium rounded-xl border border-white/20 bg-white/10 text-white hover:bg-white/20 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Crop className="w-4 h-4" />
                <span>Manual Corners</span>
              </button>

              <button
                type="button"
                onClick={() => void captureHighResPhoto(liveQuad, !liveQuad)}
                disabled={!cameraActive || disabled || capturing}
                className="min-h-[46px] px-4 sm:px-6 py-2 text-xs sm:text-sm font-semibold rounded-xl bg-blue-600 text-white hover:bg-blue-700 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shadow-md"
              >
                <Camera className="w-4 h-4" />
                <span>
                  {capturing
                    ? 'Capturing...'
                    : liveQuad
                      ? 'Capture'
                      : 'Capture & Set Corners'}
                </span>
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
