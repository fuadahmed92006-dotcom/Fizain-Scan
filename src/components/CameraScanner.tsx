import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Camera, Crop, Maximize2, Minimize2, RefreshCw, Upload } from 'lucide-react';
import type { LiveVisionResponse, PassportBgColor, WorkspaceMode } from '../types';
import {
  detectQuadFromImageUrl,
  fileToDataUrl,
  loadImageElement,
  refineQuadOnImageUrl,
} from '../lib/imageProcessor';
import { CornerAdjustModal } from './CornerAdjustModal';
import {
  computeNativeSharpnessScore,
  computeSharpnessScore,
  detectDocumentQuadDetailed,
  evaluatePerspectiveQuad,
  orderQuadPoints,
  quadArea,
  type QuadPoints,
} from '../lib/perspectiveScanner';

export interface LiveCaptureMeta {
  liveText?: string;
  detectedName?: string;
  objectType?: string;
  hasColoredEdgeDesign?: boolean;
  corners?: QuadPoints | null;
  orientationDegrees?: 0 | 90 | 180 | 270;
  orientationAt?: number;
  preferredQuarterTurn?: 90 | 270;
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

const DEFAULT_MANUAL_QUAD: QuadPoints = [
  { x: 0.1, y: 0.1 },
  { x: 0.9, y: 0.1 },
  { x: 0.9, y: 0.9 },
  { x: 0.1, y: 0.9 },
];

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

function parseAiVisionQuad(
  corners: Array<{ x: number; y: number }> | null | undefined
): QuadPoints | null {
  if (!Array.isArray(corners) || corners.length !== 4) return null;
  const normalized = corners.map((pt) => ({
    x: Math.max(0.005, Math.min(0.995, Number(pt?.x ?? 0) / 1000)),
    y: Math.max(0.005, Math.min(0.995, Number(pt?.y ?? 0) / 1000)),
  }));
  const ordered = orderQuadPoints(normalized);
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = ordered[i];
    const b = ordered[(i + 1) % 4];
    const c = ordered[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-6) return null;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (sign !== s) return null;
  }
  const area = quadArea(ordered);
  if (area < 0.05 || area > 0.98) return null;
  return ordered;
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
  const scannerRootRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const liveStageRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const smoothQuadRef = useRef<QuadPoints | null>(null);
  const targetQuadRef = useRef<QuadPoints | null>(null);
  const prevProbeLumaRef = useRef<Uint8Array | null>(null);
  const outlierTicksRef = useRef(0);
  const steadyTicksRef = useRef(0);
  const steadySinceRef = useRef(0);
  const prevLockedQuadRef = useRef<QuadPoints | null>(null);
  const lastVideoTimeRef = useRef(-1);
  const staleTimeTicksRef = useRef(0);
  const peakNativeSharpRef = useRef(0);
  const latestMotionMadRef = useRef(0);
  const missedFramesRef = useRef(0);
  const blurGraceRef = useRef(0);
  const isDetectingRef = useRef(false);
  const lowLightWarnedRef = useRef(false);
  const photoSettingsRef = useRef<{ imageWidth?: number; imageHeight?: number } | undefined | null>(null);
  const capturedLockRef = useRef(false);
  const liveMetaRef = useRef<LiveCaptureMeta>({});
  const aiLiveGuideRef = useRef<{
    isDocument: boolean;
    hasColoredEdgeDesign: boolean;
    hasPlasticSleeve: boolean;
    orientationDegrees: 0 | 90 | 180 | 270;
    objectType: string;
    guidance: string;
    aiQuad: QuadPoints | null;
    ts: number;
  } | null>(null);
  const aiVisionInFlightRef = useRef(false);
  const preferredQuarterTurnRef = useRef<90 | 270 | null>(null);

  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [autoCapture, setAutoCapture] = useState(true);
  const [manualMode, setManualMode] = useState(false);
  const [draggingCornerIdx, setDraggingCornerIdx] = useState<number | null>(null);
  const manualModeRef = useRef(false);
  const draggingCornerIdxRef = useRef<number | null>(null);

  const [liveQuad, setLiveQuad] = useState<QuadPoints | null>(null);
  const [alignState, setAlignState] = useState<'searching' | 'aligning' | 'blurry' | 'locked'>('searching');
  const [subtitleText, setSubtitleText] = useState<string>(
    mode === 'nid' ? 'Place ID card inside view' : 'Searching for document...'
  );
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1080,
    h: typeof window !== 'undefined' ? window.innerHeight : 1920,
  }));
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
  const [isFullscreen, setIsFullscreen] = useState<boolean>(
    () => typeof document !== 'undefined' && Boolean(document.fullscreenElement)
  );

  const isHorizontalReady = isLandscapeViewport || physicalHorizontal;
  const isHorizontalReadyRef = useRef<boolean>(isHorizontalReady);
  useEffect(() => {
    isHorizontalReadyRef.current = isHorizontalReady;
  }, [isHorizontalReady]);

  useEffect(() => {
    manualModeRef.current = manualMode;
  }, [manualMode]);

  useEffect(() => {
    draggingCornerIdxRef.current = draggingCornerIdx;
  }, [draggingCornerIdx]);

  const lastLandscapeRef = useRef<boolean>(window.innerWidth >= window.innerHeight);
  const startCameraRef = useRef<((requestedFacing: 'environment' | 'user') => Promise<void>) | null>(null);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const canFullscreen =
    typeof document !== 'undefined' && Boolean(document.fullscreenEnabled);

  const handleToggleFullscreen = useCallback(async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        const targetEl = scannerRootRef.current ?? document.documentElement;
        await targetEl.requestFullscreen?.();
      }
    } catch {
      // Browser blocked fullscreen transition
    }
  }, []);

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
  }, [manualPending]);

  useEffect(() => {
    const updateViewportOrient = () => {
      const nextLandscape = window.innerWidth >= window.innerHeight;
      setIsLandscapeViewport(nextLandscape);
      if (nextLandscape !== lastLandscapeRef.current) {
        lastLandscapeRef.current = nextLandscape;
      }
    };
    const handleDeviceOrientation = (ev: DeviceOrientationEvent) => {
      if (typeof ev.gamma === 'number' && typeof ev.beta === 'number') {
        const isPhysSideways =
          Math.abs(ev.gamma) >= 24 && Math.abs(ev.gamma) > Math.abs(ev.beta) * 1.05;
        setPhysicalHorizontal(isPhysSideways);
        if (ev.gamma >= 28 && Math.abs(ev.beta) < 55) {
          preferredQuarterTurnRef.current = 90;
        } else if (ev.gamma <= -28 && Math.abs(ev.beta) < 55) {
          preferredQuarterTurnRef.current = 270;
        } else if (Math.abs(ev.gamma) < 16) {
          preferredQuarterTurnRef.current = null;
        }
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

    if (mode === 'nid') {
      window.addEventListener('deviceorientation', handleDeviceOrientation);
      window.addEventListener('devicemotion', handleDeviceMotion);
    }
    return () => {
      window.removeEventListener('resize', updateViewportOrient);
      window.removeEventListener('orientationchange', updateViewportOrient);
      screen.orientation?.removeEventListener?.('change', updateViewportOrient);
      window.removeEventListener('deviceorientation', handleDeviceOrientation);
      window.removeEventListener('devicemotion', handleDeviceMotion);
    };
  }, [mode]);

  const stopStream = useCallback(() => {
    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.srcObject = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    isDetectingRef.current = false;
    setCameraActive(false);
  }, []);

  const startCamera = useCallback(
    async (requestedFacing: 'environment' | 'user') => {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        const msg = 'Live camera is unavailable in this browser. Upload a photo instead.';
        console.warn('[CameraScanner] navigator.mediaDevices.getUserMedia is not available.');
        setCameraError(msg);
        return;
      }
      stopStream();
      capturedLockRef.current = false;
      steadyTicksRef.current = 0;
      steadySinceRef.current = 0;
      prevLockedQuadRef.current = null;
      lastVideoTimeRef.current = -1;
      staleTimeTicksRef.current = 0;
      peakNativeSharpRef.current = 0;
      latestMotionMadRef.current = 0;
      missedFramesRef.current = 0;
      blurGraceRef.current = 0;
      isDetectingRef.current = false;
      lowLightWarnedRef.current = false;
      photoSettingsRef.current = null;
      outlierTicksRef.current = 0;
      smoothQuadRef.current = null;
      targetQuadRef.current = null;
      prevProbeLumaRef.current = null;
      liveMetaRef.current = {};
      aiLiveGuideRef.current = null;
      aiVisionInFlightRef.current = false;
      manualModeRef.current = false;
      setManualMode(false);
      setDraggingCornerIdx(null);
      setLiveQuad(null);
      setAlignState('searching');
      setSubtitleText(
        mode === 'nid' ? 'Place ID card inside view' : 'Searching for document...'
      );
      setManualPending(null);
      setVideoDims(null);
      setStarting(true);
      setCameraError(null);

      try {
        const targetRatio = 9 / 16;
        let stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: requestedFacing },
            width: { ideal: 1080 },
            height: { ideal: 1920 },
            aspectRatio: { ideal: targetRatio },
          },
          audio: false,
        });

        let videoTrack = stream.getVideoTracks()[0];
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();

          const isPortraitViewport = window.innerHeight >= window.innerWidth;
          const initialW = videoRef.current.videoWidth;
          const initialH = videoRef.current.videoHeight;

          // On some Android Chrome devices, passing portrait width<height + aspectRatio 9/16 causes
          // the HAL to return a landscape 16:9 stream; release and retry sensor-native dimensions so Android rotates to 9:16 portrait.
          if (isPortraitViewport && initialW > initialH && initialW > 0 && initialH > 0) {
            const fallbackConstraints: MediaTrackConstraints[] = [
              {
                facingMode: { ideal: requestedFacing },
                width: { ideal: 1920 },
                height: { ideal: 1080 },
              },
              {
                facingMode: { ideal: requestedFacing },
                aspectRatio: { ideal: targetRatio },
              },
            ];
            for (const candidate of fallbackConstraints) {
              for (const t of stream.getTracks()) t.stop();
              try {
                const altStream = await navigator.mediaDevices.getUserMedia({
                  video: candidate,
                  audio: false,
                });
                stream = altStream;
                videoTrack = altStream.getVideoTracks()[0];
                videoRef.current.srcObject = altStream;
                await videoRef.current.play();
                if (videoRef.current.videoHeight > videoRef.current.videoWidth) {
                  break;
                }
              } catch {
                // Continue to next fallback or safe default
              }
            }
            if (!stream.getVideoTracks().some((t) => t.readyState === 'live')) {
              const safeStream = await navigator.mediaDevices.getUserMedia({
                video: { facingMode: { ideal: requestedFacing } },
                audio: false,
              });
              stream = safeStream;
              videoTrack = safeStream.getVideoTracks()[0];
              videoRef.current.srcObject = safeStream;
              await videoRef.current.play();
            }
          }

          if (videoRef.current.videoWidth && videoRef.current.videoHeight) {
            setVideoDims({
              w: videoRef.current.videoWidth,
              h: videoRef.current.videoHeight,
            });
          }
        }

        if (videoTrack && typeof videoTrack.getCapabilities === 'function') {
          try {
            const caps = videoTrack.getCapabilities() as MediaTrackCapabilities & {
              focusMode?: string[];
              exposureMode?: string[];
              whiteBalanceMode?: string[];
              zoom?: { min?: number; max?: number; step?: number };
            };
            const settings =
              typeof videoTrack.getSettings === 'function'
                ? (videoTrack.getSettings() as MediaTrackSettings & { zoom?: number })
                : undefined;
            const advanced: Array<Record<string, unknown>> = [];
            if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
              advanced.push({ focusMode: 'continuous' });
            }
            if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes('continuous')) {
              advanced.push({ exposureMode: 'continuous' });
            }
            if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes('continuous')) {
              advanced.push({ whiteBalanceMode: 'continuous' });
            }
            if (caps.zoom && typeof caps.zoom.min === 'number') {
              setHardwareMinZoom(caps.zoom.min);
              const currentZoom = typeof settings?.zoom === 'number' ? settings.zoom : 1;
              if (currentZoom > 1.05) {
                const normalZoom = Math.max(caps.zoom.min, Math.min(caps.zoom.max ?? 1, 1));
                advanced.push({ zoom: normalZoom });
              }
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
        if (videoTrack) {
          const ImageCaptureCtor = (
            window as unknown as { ImageCapture?: new (t: MediaStreamTrack) => ImageCaptureLike }
          ).ImageCapture;
          if (ImageCaptureCtor) {
            try {
              const ic = new ImageCaptureCtor(videoTrack);
              if (typeof ic.getPhotoCapabilities === 'function') {
                void ic
                  .getPhotoCapabilities()
                  .then((pCaps) => {
                    if (pCaps?.imageWidth?.max && pCaps?.imageHeight?.max) {
                      photoSettingsRef.current = {
                        imageWidth: Math.min(4608, pCaps.imageWidth.max),
                        imageHeight: Math.min(4608, pCaps.imageHeight.max),
                      };
                    } else {
                      photoSettingsRef.current = undefined;
                    }
                  })
                  .catch(() => {
                    photoSettingsRef.current = undefined;
                  });
              } else {
                photoSettingsRef.current = undefined;
              }
            } catch {
              photoSettingsRef.current = undefined;
            }
          }
        }
        setCameraActive(true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[CameraScanner] Failed to start camera:', err);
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
    [mode, stopStream]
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

  // Always keep live camera viewfinder strictly 9:16 (like Google Drive Scan), centered inside the scanner stage
  const videoDisplayLayout = useMemo(() => {
    const cw = Math.max(100, viewportSize.w);
    const ch = Math.max(100, viewportSize.h);
    const targetAspect = 9 / 16;
    let w: number;
    let h: number;
    if (cw / ch > targetAspect) {
      h = ch;
      w = Math.max(100, Math.round(ch * targetAspect));
    } else {
      w = cw;
      h = Math.max(100, Math.round(cw / targetAspect));
    }
    return { w, h, isCover: true };
  }, [viewportSize]);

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

  // Extract exact visible 9:16 sensor sub-region so live corner probes & overlays align 1:1 with the 9:16 viewfinder
  const getVisibleSourceRegion = useCallback(
    (srcW: number, srcH: number) => {
      if (!videoDisplayLayout.isCover) {
        return { sx: 0, sy: 0, sw: srcW, sh: srcH, cw: srcW, ch: srcH };
      }
      const cw = Math.max(100, videoDisplayLayout.w);
      const ch = Math.max(100, videoDisplayLayout.h);
      const coverScale = Math.max(cw / srcW, ch / srcH);
      const sw = Math.min(srcW, Math.max(64, Math.round(cw / coverScale)));
      const sh = Math.min(srcH, Math.max(64, Math.round(ch / coverScale)));
      const sx = Math.max(0, Math.round((srcW - sw) / 2));
      const sy = Math.max(0, Math.round((srcH - sh) / 2));
      return { sx, sy, sw, sh, cw: sw, ch: sh };
    },
    [videoDisplayLayout.h, videoDisplayLayout.isCover, videoDisplayLayout.w]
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
    async (
      detectedViewportQuad: QuadPoints | null,
      openManualEditor = false,
      skipSnapRefine = false
    ) => {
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
        let fovOffsetX = 0;
        let fovOffsetY = 0;
        let fovScaleX = 1;
        let fovScaleY = 1;

        let alreadyCroppedToViewport = false;
        const ImageCaptureCtor = (window as unknown as { ImageCapture?: new (t: MediaStreamTrack) => ImageCaptureLike })
          .ImageCapture;
        const track = streamRef.current?.getVideoTracks()[0];

        // Always prefer full-resolution hardware still photo capture when supported
        if (track && ImageCaptureCtor) {
          try {
            const ic = new ImageCaptureCtor(track);
            let photoSettings: { imageWidth?: number; imageHeight?: number } | undefined =
              photoSettingsRef.current === null ? undefined : photoSettingsRef.current;
            if (photoSettingsRef.current === null && typeof ic.getPhotoCapabilities === 'function') {
              const pCaps = await Promise.race([
                ic.getPhotoCapabilities().catch(() => null),
                new Promise<null>((r) => window.setTimeout(() => r(null), 110)),
              ]);
              if (pCaps?.imageWidth?.max && pCaps?.imageHeight?.max) {
                photoSettings = {
                  imageWidth: Math.min(4608, pCaps.imageWidth.max),
                  imageHeight: Math.min(4608, pCaps.imageHeight.max),
                };
              }
              photoSettingsRef.current = photoSettings;
            }
            const blob = await Promise.race<Blob | null>([
              ic.takePhoto(photoSettings),
              new Promise<null>((r) => window.setTimeout(() => r(null), 440)),
            ]);
            if (blob) {
              const url = await blobToDataUrl(blob);
              const decoded = await loadImageElement(url);
              const dw = decoded.naturalWidth || photoW;
              const dh = decoded.naturalHeight || photoH;
              const vRatio = vW / Math.max(1, vH);
              const pRatio = dw / Math.max(1, dh);
              if ((dw >= dh) === videoIsLandscape && Math.abs(pRatio - vRatio) <= 0.34) {
                if (dw > dh) {
                  // Landscape sensor (e.g. desktop webcam): crop to the exact center 9:16 portrait viewfinder frame
                  const cropRegion = getVisibleSourceRegion(dw, dh);
                  const cropCanvas = document.createElement('canvas');
                  cropCanvas.width = cropRegion.sw;
                  cropCanvas.height = cropRegion.sh;
                  const cropCtx = cropCanvas.getContext('2d');
                  if (cropCtx) {
                    cropCtx.drawImage(
                      decoded,
                      cropRegion.sx,
                      cropRegion.sy,
                      cropRegion.sw,
                      cropRegion.sh,
                      0,
                      0,
                      cropRegion.sw,
                      cropRegion.sh
                    );
                    capturedUrl = cropCanvas.toDataURL('image/jpeg', 0.99);
                    cropCanvas.width = 0;
                    cropCanvas.height = 0;
                    photoW = cropRegion.sw;
                    photoH = cropRegion.sh;
                    alreadyCroppedToViewport = true;
                  }
                } else {
                  photoW = dw;
                  photoH = dh;
                  capturedUrl = url;
                  if (Math.abs(pRatio - vRatio) > 0.03) {
                    // Remap center-cropped 9:16 preview coordinates into full 3:4 photo sensor coordinates
                    if (pRatio > vRatio) {
                      fovScaleX = vRatio / pRatio;
                      fovOffsetX = (1 - fovScaleX) * 0.5;
                    } else {
                      fovScaleY = pRatio / vRatio;
                      fovOffsetY = (1 - fovScaleY) * 0.5;
                    }
                  }
                }
              }
            }
          } catch (err) {
            console.warn('[CameraScanner] Hardware ImageCapture failed, falling back to video frame:', err);
            capturedUrl = null;
          }
        }

        if (!capturedUrl) {
          const region = getVisibleSourceRegion(vW, vH);
          const canvas = document.createElement('canvas');
          canvas.width = region.sw;
          canvas.height = region.sh;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (!ctx) {
            setCameraError('Could not access 2D canvas context for capture.');
            capturedLockRef.current = false;
            return;
          }

          const grabSharpFrame = () => {
            ctx.drawImage(video, region.sx, region.sy, region.sw, region.sh, 0, 0, region.sw, region.sh);
            const pw = Math.min(240, region.sw);
            const ph = Math.min(160, region.sh);
            const px = Math.max(0, Math.round((region.sw - pw) * 0.5));
            const py = Math.max(0, Math.round((region.sh - ph) * 0.5));
            return computeNativeSharpnessScore(ctx.getImageData(px, py, pw, ph).data, pw, ph).score;
          };

          let bestScore = grabSharpFrame();
          // Grab at most 1 fast fallback frame only when motion or borderline focus is detected
          if (latestMotionMadRef.current >= 2.6 || bestScore < 12.5) {
            const bestData = ctx.getImageData(0, 0, region.sw, region.sh);
            await new Promise((r) => window.setTimeout(r, 24));
            const nextScore = grabSharpFrame();
            if (nextScore <= bestScore + 0.35) {
              ctx.putImageData(bestData, 0, 0);
            }
          }
          capturedUrl = canvas.toDataURL('image/jpeg', 0.99);
          canvas.width = 0;
          canvas.height = 0;
          photoW = region.sw;
          photoH = region.sh;
          alreadyCroppedToViewport = true;
        }

        let sensorQuad: QuadPoints | null = null;
        if (detectedViewportQuad) {
          const orderedVp = orderQuadPoints(detectedViewportQuad);
          if (alreadyCroppedToViewport) {
            sensorQuad = orderedVp;
          } else {
            const vpMapped = mapViewportQuadToSensorQuad(orderedVp, vW, vH);
            sensorQuad = vpMapped.map((p) => ({
              x: Math.max(0.005, Math.min(0.995, fovOffsetX + p.x * fovScaleX)),
              y: Math.max(0.005, Math.min(0.995, fovOffsetY + p.y * fovScaleY)),
            })) as QuadPoints;
          }
        }

        const scanTypeMode = mode === 'nid' ? 'nid' : 'document';
        const recentAi =
          aiLiveGuideRef.current && Date.now() - aiLiveGuideRef.current.ts < 3500
            ? aiLiveGuideRef.current
            : null;
        const preserveColoredBorders = Boolean(
          recentAi?.hasColoredEdgeDesign || liveMetaRef.current.hasColoredEdgeDesign
        );
        if (sensorQuad && !openManualEditor && !skipSnapRefine) {
          // Re-snap live corners pixel-accurately onto the frozen high-res photo's inner paper/card edge
          sensorQuad = await refineQuadOnImageUrl(
            capturedUrl,
            sensorQuad,
            scanTypeMode,
            preserveColoredBorders
          );
        }

        const rawMeta = liveMetaRef.current;
        const meta: LiveCaptureMeta = {
          liveText: rawMeta.liveText,
          detectedName: rawMeta.detectedName,
          objectType: rawMeta.objectType,
          hasColoredEdgeDesign: preserveColoredBorders,
          corners: rawMeta.corners ?? null,
          ...(rawMeta.orientationDegrees !== undefined
            ? {
                orientationDegrees: rawMeta.orientationDegrees,
                orientationAt: rawMeta.orientationAt,
              }
            : {}),
          ...(preferredQuarterTurnRef.current
            ? { preferredQuarterTurn: preferredQuarterTurnRef.current }
            : {}),
        };

        // Require 4 corners before leaving camera: if manual modal requested or no quad found yet,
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
      } catch (err) {
        console.error('[CameraScanner] Capture failed:', err);
        setCameraError('Could not capture photo cleanly. Try again or upload a file.');
        capturedLockRef.current = false;
      } finally {
        setCapturing(false);
      }
    },
    [cameraActive, disabled, getVisibleSourceRegion, mapViewportQuadToSensorQuad, mode, onCapture, stopStream]
  );

  const toggleManualCornerMode = useCallback(() => {
    setManualMode((prev) => {
      const next = !prev;
      manualModeRef.current = next;
      if (next) {
        const seed = orderQuadPoints(
          smoothQuadRef.current ?? targetQuadRef.current ?? DEFAULT_MANUAL_QUAD
        );
        targetQuadRef.current = seed;
        smoothQuadRef.current = seed;
        setLiveQuad(seed);
        setAlignState('locked');
        setSubtitleText('Drag corners to adjust, then tap shutter');
      } else {
        steadyTicksRef.current = 0;
        steadySinceRef.current = 0;
        prevLockedQuadRef.current = null;
        setAlignState('searching');
        setSubtitleText(
          mode === 'nid' ? 'Place ID card inside view' : 'Searching for document...'
        );
      }
      return next;
    });
  }, [mode]);

  const updateManualCornerFromPointer = useCallback((clientX: number, clientY: number, index: number) => {
    const stageEl = liveStageRef.current;
    if (!stageEl) return;
    const rect = stageEl.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return;
    const nx = Math.max(0.015, Math.min(0.985, (clientX - rect.left) / rect.width));
    const ny = Math.max(0.015, Math.min(0.985, (clientY - rect.top) / rect.height));
    const base = smoothQuadRef.current ?? targetQuadRef.current ?? DEFAULT_MANUAL_QUAD;
    const next = [...base] as QuadPoints;
    next[index] = { x: nx, y: ny };
    targetQuadRef.current = next;
    smoothQuadRef.current = next;
    setLiveQuad(next);
  }, []);

  // 1) 60fps corner interpolation for clean, jitter-free perspective brackets
  useEffect(() => {
    if (!cameraActive || disabled) return;
    let rafId = 0;

    const tickSmooth = () => {
      if (manualModeRef.current || draggingCornerIdxRef.current !== null) {
        rafId = window.requestAnimationFrame(tickSmooth);
        return;
      }
      const target = targetQuadRef.current;
      if (target) {
        const cur = smoothQuadRef.current;
        if (!cur) {
          smoothQuadRef.current = target;
          setLiveQuad(target);
        } else {
          const dist = maxCornerMove(cur, target);
          if (dist > 0.0008) {
            const alpha = dist < 0.015 ? 0.44 : dist < 0.05 ? 0.72 : 1.0;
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

  // 2) Throttled (~11 FPS / 90ms) downscaled local CV edge detection with strict in-flight skip guard
  //    (zero per-frame Gemini/server calls during live preview)
  useEffect(() => {
    if (!cameraActive || disabled) return;

    const probeCanvas = document.createElement('canvas');
    const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
    if (!probeCtx) {
      setCameraError('2D canvas is unavailable for live edge detection.');
      return;
    }

    const sharpCanvas = document.createElement('canvas');
    sharpCanvas.width = 240;
    sharpCanvas.height = 160;
    const sharpCtx = sharpCanvas.getContext('2d', { willReadFrequently: true });

    const scanMode = mode === 'nid' ? 'nid' : 'document';

    const timer = window.setInterval(() => {
      if (isDetectingRef.current || capturedLockRef.current || manualModeRef.current) {
        return;
      }
      const video = videoRef.current;
      if (!video || !video.videoWidth || !video.videoHeight) return;

      // Skip duplicate video frames so motion & steady-hold counts only measure genuine fresh frames
      if (video.currentTime === lastVideoTimeRef.current && staleTimeTicksRef.current < 2) {
        staleTimeTicksRef.current += 1;
        return;
      }
      lastVideoTimeRef.current = video.currentTime;
      staleTimeTicksRef.current = 0;

      isDetectingRef.current = true;
      try {
        const { sx, sy, sw, sh, cw, ch } = getVisibleSourceRegion(video.videoWidth, video.videoHeight);
        // Downscaled probe canvas (360px max) for ultra-fast smooth real-time contour detection
        const maxProbe = 360;
        const pw = cw >= ch ? maxProbe : Math.max(180, Math.round((cw / ch) * maxProbe));
        const ph = ch >= cw ? maxProbe : Math.max(180, Math.round((ch / cw) * maxProbe));
        if (probeCanvas.width !== pw || probeCanvas.height !== ph) {
          probeCanvas.width = pw;
          probeCanvas.height = ph;
          prevProbeLumaRef.current = null;
        }

        probeCtx.drawImage(video, sx, sy, sw, sh, 0, 0, pw, ph);
        const rgba = probeCtx.getImageData(0, 0, pw, ph).data;

        // Measure frame-to-frame motion + ambient scene brightness
        const lumaGrid = new Uint8Array(Math.ceil((pw * ph) / 4));
        let li = 0;
        let motionSum = 0;
        let lumTotal = 0;
        const prevLuma = prevProbeLumaRef.current;
        for (let i = 0; i < pw * ph; i += 4) {
          const p = i * 4;
          const l = (0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]) | 0;
          lumaGrid[li] = l;
          lumTotal += l;
          if (prevLuma && li < prevLuma.length) {
            motionSum += Math.abs(l - prevLuma[li]);
          }
          li++;
        }
        const motionMad = prevLuma && li > 0 ? motionSum / li : 0;
        const meanLuminance = li > 0 ? lumTotal / li : 128;
        latestMotionMadRef.current = motionMad;
        prevProbeLumaRef.current = lumaGrid;

        const now = Date.now();
        let localResult: ReturnType<typeof detectDocumentQuadDetailed> = null;
        try {
          localResult = detectDocumentQuadDetailed(rgba, pw, ph, scanMode);
        } catch (err) {
          console.error('[CameraScanner] Local CV quad detection error:', err);
        }

        const aiGuide =
          aiLiveGuideRef.current && now - aiLiveGuideRef.current.ts <= 2400
            ? aiLiveGuideRef.current
            : null;

        let detected = localResult?.quad ?? null;
        let fusedScore = localResult?.score ?? 0;

        // Suppress false desk glare / table edge locks when Gemini + Cloud Vision sees no paper document
        if (aiGuide && !aiGuide.isDocument && scanMode === 'document' && fusedScore < 88) {
          detected = null;
        } else if (aiGuide && aiGuide.isDocument && aiGuide.aiQuad) {
          if (!detected) {
            detected = aiGuide.aiQuad;
            fusedScore = Math.max(fusedScore, 74);
          } else {
            const localArea = quadArea(detected);
            const aiArea = quadArea(aiGuide.aiQuad);
            const cornerDrift = maxCornerMove(detected, aiGuide.aiQuad);
            if (
              (aiGuide.hasColoredEdgeDesign && aiArea > localArea * 1.08 && aiArea <= 0.96) ||
              (cornerDrift > 0.085 && aiArea >= 0.14 && aiArea <= 0.96 && fusedScore < 76)
            ) {
              detected = aiGuide.aiQuad;
              fusedScore = Math.max(fusedScore, 74);
            }
          }
        }

        if (detected) {
          lowLightWarnedRef.current = false;
          const prevTarget = targetQuadRef.current;
          if (
            prevTarget &&
            !localResult?.hasBlackBorder &&
            maxCornerMove(prevTarget, detected) > 0.34 &&
            outlierTicksRef.current < 1
          ) {
            outlierTicksRef.current += 1;
            return;
          }
          outlierTicksRef.current = 0;
          missedFramesRef.current = 0;
          targetQuadRef.current = detected;

          const persp = evaluatePerspectiveQuad(detected, scanMode, pw, ph);
          if (!persp.ok) {
            steadyTicksRef.current = 0;
            steadySinceRef.current = 0;
            blurGraceRef.current = 0;
            peakNativeSharpRef.current = 0;
            prevLockedQuadRef.current = null;
            setAlignState('aligning');
            setSubtitleText(persp.subtitle);
            return;
          }

          // Measure 1:1 native optical focus across interior & border zones inside the quad
          const sharpness = computeSharpnessScore(rgba, pw, ph, detected);
          let nativeSharp = { score: 0, edgeCount: 0 };
          if (sharpCtx && sw >= 320 && sh >= 240) {
            const patchW = 240;
            const patchH = 160;
            const sampleQuadPoint = (u: number, v: number) => {
              const topX = detected[0].x + (detected[1].x - detected[0].x) * u;
              const topY = detected[0].y + (detected[1].y - detected[0].y) * u;
              const botX = detected[3].x + (detected[2].x - detected[3].x) * u;
              const botY = detected[3].y + (detected[2].y - detected[3].y) * u;
              return {
                x: topX + (botX - topX) * v,
                y: topY + (botY - topY) * v,
              };
            };
            const probeZones: Array<[number, number]> = [
              [0.5, 0.5],
              [0.32, 0.35],
              [0.68, 0.65],
            ];
            for (const [zu, zv] of probeZones) {
              const pt = sampleQuadPoint(zu, zv);
              const cropX = Math.max(
                0,
                Math.min(video.videoWidth - patchW, Math.round(sx + pt.x * sw - patchW * 0.5))
              );
              const cropY = Math.max(
                0,
                Math.min(video.videoHeight - patchH, Math.round(sy + pt.y * sh - patchH * 0.5))
              );
              sharpCtx.drawImage(video, cropX, cropY, patchW, patchH, 0, 0, patchW, patchH);
              const res = computeNativeSharpnessScore(
                sharpCtx.getImageData(0, 0, patchW, patchH).data,
                patchW,
                patchH
              );
              if (
                res.score > nativeSharp.score ||
                (res.score >= nativeSharp.score - 1 && res.edgeCount > nativeSharp.edgeCount)
              ) {
                nativeSharp = res;
              }
              if (nativeSharp.edgeCount >= 16 && nativeSharp.score >= 12) break;
            }
          }

          const isStill = motionMad < (scanMode === 'nid' ? 4.4 : 4.8);
          const minNativeSharp = scanMode === 'nid' ? 10.5 : 9.0;
          const hasNativeEdges = nativeSharp.edgeCount >= 10;
          const focusStable =
            !hasNativeEdges ||
            peakNativeSharpRef.current < minNativeSharp ||
            nativeSharp.score >= peakNativeSharpRef.current * 0.8;
          const isOpticallySharp = hasNativeEdges
            ? nativeSharp.score >= minNativeSharp && sharpness >= 5.8 && focusStable
            : sharpness >= 8.5;
          const isFrameClear = isStill && isOpticallySharp;

          if (!isFrameClear) {
            const isSevereBlurOrMotion =
              motionMad >= 6.0 || (hasNativeEdges && nativeSharp.score < minNativeSharp * 0.76);
            if (!isSevereBlurOrMotion && steadyTicksRef.current >= 1 && blurGraceRef.current < 1) {
              blurGraceRef.current += 1;
              return;
            }
            blurGraceRef.current = 0;
            steadyTicksRef.current = 0;
            steadySinceRef.current = 0;
            if (!isStill) peakNativeSharpRef.current = 0;
            prevLockedQuadRef.current = null;
            setAlignState('blurry');
            setSubtitleText('Hold steady...');
            return;
          }
          blurGraceRef.current = 0;

          if (hasNativeEdges && nativeSharp.score > peakNativeSharpRef.current) {
            peakNativeSharpRef.current = nativeSharp.score;
          }

          const steadyTol = scanMode === 'nid' ? 0.032 : 0.03;
          const moveDist = prevLockedQuadRef.current ? maxCornerMove(prevLockedQuadRef.current, detected) : 1;
          if (prevLockedQuadRef.current && moveDist < steadyTol) {
            steadyTicksRef.current += 1;
            if (!steadySinceRef.current) steadySinceRef.current = now;
            prevLockedQuadRef.current = lerpQuad(prevLockedQuadRef.current, detected, 0.45);
          } else {
            steadyTicksRef.current = 1;
            steadySinceRef.current = now;
            peakNativeSharpRef.current = hasNativeEdges ? nativeSharp.score : 0;
            prevLockedQuadRef.current = detected;
          }

          const holdMs = steadySinceRef.current ? now - steadySinceRef.current : 0;
          const localScore = fusedScore;
          const hasBlackBorder = Boolean(localResult?.hasBlackBorder);
          let readyToSnap = false;
          if (scanMode === 'nid') {
            readyToSnap =
              (hasBlackBorder && steadyTicksRef.current >= 2 && holdMs >= 90) ||
              (localScore >= 66 && steadyTicksRef.current >= 2 && holdMs >= 130);
          } else {
            readyToSnap =
              (localScore >= 68 &&
                steadyTicksRef.current >= 2 &&
                holdMs >= 95 &&
                motionMad < 5.0 &&
                (!hasNativeEdges || nativeSharp.score >= 8.2)) ||
              (localScore >= 62 && steadyTicksRef.current >= 3 && holdMs >= 160);
          }

          if (autoCapture) {
            setAlignState('locked');
            if (readyToSnap) {
              setSubtitleText('Edges locked · Capturing...');
              void captureHighResPhoto(targetQuadRef.current ?? smoothQuadRef.current ?? detected, false);
            } else {
              setSubtitleText('Hold steady...');
            }
          } else {
            setAlignState('locked');
            setSubtitleText('Edges locked');
          }
        } else {
          missedFramesRef.current += 1;
          if (missedFramesRef.current > 2) {
            targetQuadRef.current = null;
            steadyTicksRef.current = 0;
            steadySinceRef.current = 0;
            blurGraceRef.current = 0;
            peakNativeSharpRef.current = 0;
            prevLockedQuadRef.current = null;
            setAlignState('searching');
            if (meanLuminance < 44) {
              if (!lowLightWarnedRef.current) {
                lowLightWarnedRef.current = true;
                console.warn('[CameraScanner] Low light detected during live document scan (meanLum=', Math.round(meanLuminance), ')');
              }
              setSubtitleText('Low light — improve lighting or tap Manual');
            } else {
              lowLightWarnedRef.current = false;
              const aiNoDoc =
                aiGuide && !aiGuide.isDocument && aiGuide.guidance
                  ? aiGuide.guidance
                  : aiGuide && !aiGuide.isDocument
                    ? scanMode === 'nid'
                      ? 'Point camera at ID card...'
                      : 'Point camera at paper...'
                    : null;
              setSubtitleText(
                aiNoDoc ||
                  (scanMode === 'nid' ? 'Searching for ID card...' : 'Searching for document...')
              );
            }
          }
        }
      } finally {
        isDetectingRef.current = false;
      }
    }, 75);

    return () => {
      window.clearInterval(timer);
      isDetectingRef.current = false;
      probeCanvas.width = 0;
      probeCanvas.height = 0;
      sharpCanvas.width = 0;
      sharpCanvas.height = 0;
    };
  }, [autoCapture, cameraActive, captureHighResPhoto, disabled, getVisibleSourceRegion, mode]);

  // 3) Throttled Gemini + Cloud Vision human-eye verification (~1.05s) fused with local CV
  useEffect(() => {
    if (!cameraActive || disabled || !getAuthToken || (mode !== 'document' && mode !== 'nid')) {
      return;
    }

    let cancelled = false;
    const visionCanvas = document.createElement('canvas');
    const visionCtx = visionCanvas.getContext('2d');
    if (!visionCtx) return;

    const runVisionCheck = async () => {
      if (
        cancelled ||
        aiVisionInFlightRef.current ||
        capturedLockRef.current ||
        manualModeRef.current
      ) {
        return;
      }
      const video = videoRef.current;
      if (!video || !video.videoWidth || !video.videoHeight) return;

      aiVisionInFlightRef.current = true;
      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), 4500);
      try {
        const token = await getAuthToken();
        if (!token || cancelled) return;

        const { sx, sy, sw, sh, cw, ch } = getVisibleSourceRegion(video.videoWidth, video.videoHeight);
        const maxDim = 480;
        const vw = cw >= ch ? maxDim : Math.max(180, Math.round((cw / ch) * maxDim));
        const vh = ch >= cw ? maxDim : Math.max(180, Math.round((ch / cw) * maxDim));
        if (visionCanvas.width !== vw || visionCanvas.height !== vh) {
          visionCanvas.width = vw;
          visionCanvas.height = vh;
        }
        visionCtx.drawImage(video, sx, sy, sw, sh, 0, 0, vw, vh);
        const imageBase64 = visionCanvas.toDataURL('image/jpeg', 0.72);

        const res = await fetch('/api/scan/live-vision', {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ imageBase64, mimeType: 'image/jpeg', mode }),
        });

        if (!res.ok || cancelled) return;
        const data = (await res.json()) as LiveVisionResponse;
        if (cancelled) return;

        const aiQuad = data.isDocument ? parseAiVisionQuad(data.corners) : null;
        const orient: 0 | 90 | 180 | 270 =
          data.orientationDegrees === 90 ||
          data.orientationDegrees === 180 ||
          data.orientationDegrees === 270
            ? data.orientationDegrees
            : 0;

        aiLiveGuideRef.current = {
          isDocument: Boolean(data.isDocument),
          hasColoredEdgeDesign: Boolean(data.hasColoredEdgeDesign),
          hasPlasticSleeve: Boolean(data.hasPlasticSleeve),
          orientationDegrees: orient,
          objectType: data.objectType || '',
          guidance: data.guidance || '',
          aiQuad,
          ts: Date.now(),
        };

        liveMetaRef.current = {
          ...liveMetaRef.current,
          objectType: data.objectType || liveMetaRef.current.objectType,
          hasColoredEdgeDesign: Boolean(data.hasColoredEdgeDesign),
          corners: aiQuad,
          orientationDegrees: orient,
          orientationAt: Date.now(),
        };
      } catch {
        // Silent background fallback: local CV keeps running at zero lag
      } finally {
        window.clearTimeout(timeoutId);
        aiVisionInFlightRef.current = false;
      }
    };

    const initialTimer = window.setTimeout(() => void runVisionCheck(), 260);
    const intervalTimer = window.setInterval(() => void runVisionCheck(), 1050);

    return () => {
      cancelled = true;
      window.clearTimeout(initialTimer);
      window.clearInterval(intervalTimer);
      visionCanvas.width = 0;
      visionCanvas.height = 0;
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
      setManualPending({ url: dataUrl, quad: fallbackQuad, meta: {} });
    } catch {
      setCameraError('Could not read that image file. Please try JPEG, PNG, or WebP.');
    } finally {
      e.target.value = '';
    }
  };

  // Build crisp pixel-space polygon, dimmed exterior cutout, and corner handles inside videoDisplayLayout
  const overlayGeometry = useMemo(() => {
    if (!liveQuad) return null;
    const { w, h } = videoDisplayLayout;
    const pts = liveQuad.map((p) => ({ x: p.x * w, y: p.y * h }));
    const polyPoints = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    const cutoutPath = `M 0 0 H ${w} V ${h} H 0 Z M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)} L ${pts[1].x.toFixed(1)} ${pts[1].y.toFixed(1)} L ${pts[2].x.toFixed(1)} ${pts[2].y.toFixed(1)} L ${pts[3].x.toFixed(1)} ${pts[3].y.toFixed(1)} Z`;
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
    return { w, h, pts, cutoutPath, polyPoints, bracketPaths };
  }, [liveQuad, videoDisplayLayout]);

  const strokeColor = manualMode
    ? '#38bdf8'
    : alignState === 'locked'
      ? '#10b981'
      : alignState === 'blurry'
        ? '#f59e0b'
        : '#3b82f6';

  if (manualPending) {
    return (
      <CornerAdjustModal
        rawImageUrl={manualPending.url}
        initialQuad={manualPending.quad}
        applyLabel="Apply Crop"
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

  const targetGuideEl =
    cameraActive && !liveQuad ? (
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-5 py-10">
        {mode === 'nid' ? (
          <div
            className={`${
              physicalHorizontal
                ? 'h-[68%] max-w-[84%] aspect-[1/1.586]'
                : 'w-[86%] max-w-[380px] aspect-[1.586/1]'
            } border-2 border-dashed border-sky-300/80 rounded-xl flex items-center justify-center bg-sky-500/5 transition-all duration-200`}
          >
            <span
              className={`px-3 py-1 rounded-md bg-black/55 text-xs font-medium text-sky-100 whitespace-nowrap ${
                physicalHorizontal ? '-rotate-90' : ''
              }`}
            >
              {physicalHorizontal ? 'Full NID Area (Horizontal)' : 'Align Full NID Card Here'}
            </span>
          </div>
        ) : (
          <div className="w-[86%] max-h-[82%] aspect-[210/297] border border-dashed border-white/45 rounded-lg" />
        )}
      </div>
    ) : null;

  const viewfinderEl = (
    <div
      ref={containerRef}
      onPointerMove={(e) => {
        if (draggingCornerIdxRef.current === null) return;
        updateManualCornerFromPointer(e.clientX, e.clientY, draggingCornerIdxRef.current);
      }}
      onPointerUp={() => {
        if (draggingCornerIdxRef.current !== null) {
          setDraggingCornerIdx(null);
          const cur = smoothQuadRef.current;
          if (cur) {
            const ordered = orderQuadPoints(cur);
            targetQuadRef.current = ordered;
            smoothQuadRef.current = ordered;
            setLiveQuad(ordered);
          }
        }
      }}
      onPointerCancel={() => {
        setDraggingCornerIdx(null);
      }}
      className="absolute inset-0 h-full w-full overflow-hidden flex items-center justify-center bg-black"
    >
      <div
        ref={liveStageRef}
        className="relative flex items-center justify-center overflow-hidden ring-1 ring-white/15"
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

        {/* Live Paper Edge Overlay & Interactive Corner Handles */}
        {cameraActive && overlayGeometry && (
          <>
            <svg
              viewBox={`0 0 ${overlayGeometry.w} ${overlayGeometry.h}`}
              className="pointer-events-none absolute inset-0 w-full h-full"
            >
              <path d={overlayGeometry.cutoutPath} fill="rgba(0, 0, 0, 0.34)" fillRule="evenodd" />
              <polygon
                points={overlayGeometry.polyPoints}
                fill={strokeColor}
                fillOpacity={manualMode ? 0.14 : alignState === 'locked' ? 0.12 : 0.07}
                stroke={strokeColor}
                strokeOpacity="0.95"
                strokeWidth="2.4"
              />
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
            </svg>

            {liveQuad?.map((pt, idx) => (
              <button
                key={`live-handle-${idx}`}
                type="button"
                aria-label={`Drag corner ${idx + 1}`}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  if (!manualModeRef.current) {
                    manualModeRef.current = true;
                    setManualMode(true);
                    setAlignState('locked');
                    setSubtitleText('Drag corners to adjust, then tap shutter');
                  }
                  setDraggingCornerIdx(idx);
                }}
                style={{
                  left: `${pt.x * 100}%`,
                  top: `${pt.y * 100}%`,
                }}
                className="absolute -translate-x-1/2 -translate-y-1/2 w-11 h-11 touch-none flex items-center justify-center cursor-grab active:cursor-grabbing z-10"
              >
                <span
                  className={`rounded-full border-2 border-white shadow-md transition-transform ${
                    draggingCornerIdx === idx
                      ? 'w-5 h-5 scale-125 bg-sky-400'
                      : manualMode
                        ? 'w-4 h-4 bg-sky-500'
                        : 'w-3 h-3 bg-emerald-400/90'
                  }`}
                />
              </button>
            ))}
          </>
        )}

        {targetGuideEl}
      </div>

      {!cameraActive && (
        <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center gap-3 z-10">
          <div className="w-14 h-14 rounded-2xl bg-slate-800/90 text-slate-200 flex items-center justify-center">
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

  const statusPillEl = cameraActive ? (
    <p
      className={`px-3.5 py-1.5 rounded-lg text-xs font-medium text-center shadow-md backdrop-blur-md transition-colors max-w-[90vw] truncate ${
        manualMode
          ? 'bg-sky-950/85 text-sky-100 border border-sky-400/50'
          : alignState === 'locked'
            ? 'bg-emerald-950/85 text-emerald-100 border border-emerald-400/50'
            : alignState === 'blurry'
              ? 'bg-amber-950/85 text-amber-100 border border-amber-400/50'
              : 'bg-black/65 text-slate-100 border border-white/20'
      }`}
    >
      {capturing
        ? 'Capturing...'
        : manualMode
          ? 'Manual corners · Drag handles, then tap shutter'
          : subtitleText}
    </p>
  ) : null;

  const scannerUi = (
    <div
      ref={scannerRootRef}
      className="fixed inset-0 z-50 w-screen h-[100dvh] bg-black overflow-hidden select-none"
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        onChange={handleFileChange}
        className="hidden"
      />

      {/* Full-Screen Edge-to-Edge Live Viewfinder */}
      {viewfinderEl}

      {isLandscapeViewport ? (
        <>
          {/* Horizontal / Full-Screen Mode: Translucent Floating Left Utility Rail */}
          <div className="pointer-events-none absolute left-0 inset-y-0 z-20 flex flex-col justify-between bg-gradient-to-r from-black/75 via-black/35 to-transparent pt-[max(0.625rem,env(safe-area-inset-top))] pb-[max(0.625rem,env(safe-area-inset-bottom))] pl-[max(0.625rem,env(safe-area-inset-left))] pr-6">
            <div className="pointer-events-auto w-14 sm:w-16 flex flex-col items-center justify-between gap-2 h-full overflow-y-auto [scrollbar-width:none]">
              <div className="flex flex-col items-center gap-1.5 w-full">
                {onCancel && (
                  <button
                    type="button"
                    onClick={() => {
                      stopStream();
                      onCancel();
                    }}
                    aria-label="Back to previous screen"
                    title="Back"
                    className="min-h-[38px] w-full px-1.5 py-1.5 text-[10px] sm:text-[11px] font-medium rounded-xl border border-white/25 bg-black/45 backdrop-blur-md text-white hover:bg-black/65 transition-colors inline-flex flex-col items-center justify-center gap-0.5 cursor-pointer"
                  >
                    <ArrowLeft className="w-4 h-4 shrink-0" />
                    <span className="truncate max-w-full">Back</span>
                  </button>
                )}

                {hardwareMinZoom < 0.85 && (
                  <button
                    type="button"
                    onClick={() => void handleToggleWideZoom()}
                    title="Switch camera zoom"
                    className={`min-h-[38px] w-full px-1.5 py-1.5 text-[10px] sm:text-[11px] font-medium rounded-xl border backdrop-blur-md transition-colors cursor-pointer ${
                      wideZoomActive
                        ? 'border-sky-400/75 bg-sky-500/35 text-sky-100'
                        : 'border-white/25 bg-black/45 text-white hover:bg-black/65'
                    }`}
                  >
                    {wideZoomActive ? `${hardwareMinZoom.toFixed(1)}x` : '1x'}
                  </button>
                )}
              </div>

              <div className="flex flex-col items-center gap-1.5 w-full">
                <button
                  type="button"
                  onClick={() => {
                    if (manualMode) toggleManualCornerMode();
                    else setAutoCapture((prev) => !prev);
                  }}
                  title="Toggle auto capture"
                  className={`min-h-[38px] w-full px-1.5 py-1.5 text-[10px] sm:text-[11px] font-medium rounded-xl border backdrop-blur-md transition-colors cursor-pointer ${
                    !manualMode && autoCapture
                      ? 'border-emerald-400/75 bg-emerald-500/30 text-emerald-100'
                      : 'border-white/25 bg-black/45 text-slate-200'
                  }`}
                >
                  {manualMode ? 'Auto' : autoCapture ? 'Auto' : 'Hold'}
                </button>

                {canFullscreen && (
                  <button
                    type="button"
                    onClick={() => void handleToggleFullscreen()}
                    aria-label={isFullscreen ? 'Exit full screen' : 'Enter full screen'}
                    title={isFullscreen ? 'Exit full screen' : 'Full screen'}
                    className="min-h-[38px] w-full px-1.5 py-1.5 text-[10px] sm:text-[11px] font-medium rounded-xl border border-white/25 bg-black/45 backdrop-blur-md text-white hover:bg-black/65 transition-colors inline-flex flex-col items-center justify-center gap-0.5 cursor-pointer"
                  >
                    {isFullscreen ? (
                      <Minimize2 className="w-3.5 h-3.5 shrink-0" />
                    ) : (
                      <Maximize2 className="w-3.5 h-3.5 shrink-0" />
                    )}
                    <span className="truncate max-w-full">Full</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'))}
                  aria-label="Flip camera"
                  title="Flip camera"
                  className="min-h-[38px] w-full px-1.5 py-1.5 text-[10px] sm:text-[11px] font-medium rounded-xl border border-white/25 bg-black/45 backdrop-blur-md text-white hover:bg-black/65 transition-colors inline-flex flex-col items-center justify-center gap-0.5 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate max-w-full">Flip</span>
                </button>
              </div>
            </div>
          </div>

          {/* Horizontal / Full-Screen Mode: Top Floating Label & Bottom Floating Status */}
          <div className="pointer-events-none absolute top-3 inset-x-24 z-20 flex justify-center">
            <span className="px-3 py-1 rounded-lg bg-black/50 backdrop-blur-md border border-white/15 text-xs font-medium text-white truncate max-w-xs">
              {label} · {mode === 'nid' ? 'ID Card' : manualMode ? 'Manual Edges' : 'Auto Scan'}
            </span>
          </div>
          {statusPillEl && (
            <div className="pointer-events-none absolute bottom-3 inset-x-24 z-20 flex justify-center">
              {statusPillEl}
            </div>
          )}

          {/* Horizontal / Full-Screen Mode: Translucent Floating Right Shutter Dock */}
          <div className="pointer-events-none absolute right-0 inset-y-0 z-20 flex flex-col justify-center bg-gradient-to-l from-black/75 via-black/35 to-transparent pt-[max(0.625rem,env(safe-area-inset-top))] pb-[max(0.625rem,env(safe-area-inset-bottom))] pl-6 pr-[max(0.75rem,env(safe-area-inset-right))]">
            <div className="pointer-events-auto w-20 sm:w-22 h-full max-h-[340px] flex flex-col items-center justify-between gap-3 overflow-y-auto [scrollbar-width:none]">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={disabled || capturing}
                className="min-h-[42px] w-full px-2 py-1.5 text-[11px] font-medium rounded-xl border border-white/25 bg-black/45 backdrop-blur-md text-white hover:bg-black/65 transition-colors inline-flex flex-col items-center justify-center gap-0.5 cursor-pointer disabled:opacity-50"
              >
                <Upload className="w-4 h-4 shrink-0" />
                <span className="truncate max-w-full">Upload</span>
              </button>

              <button
                type="button"
                onClick={() => void captureHighResPhoto(liveQuad, !liveQuad, manualMode)}
                disabled={!cameraActive || disabled || capturing}
                aria-label="Capture document"
                className={`w-16 h-16 sm:w-[68px] sm:h-[68px] shrink-0 rounded-full flex items-center justify-center ring-4 transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shadow-xl ${
                  manualMode
                    ? 'bg-sky-500 text-white ring-sky-300/45 hover:bg-sky-400'
                    : alignState === 'locked'
                      ? 'bg-emerald-500 text-white ring-emerald-300/45 hover:bg-emerald-400'
                      : 'bg-white text-slate-900 ring-white/35 hover:bg-slate-100'
                }`}
              >
                <span className="w-12 h-12 sm:w-13 sm:h-13 rounded-full border-2 border-current/20 flex items-center justify-center">
                  <Camera className="w-6 h-6 shrink-0" />
                </span>
              </button>

              <button
                type="button"
                onClick={toggleManualCornerMode}
                disabled={!cameraActive || disabled || capturing}
                className={`min-h-[42px] w-full px-2 py-1.5 text-[11px] font-medium rounded-xl border backdrop-blur-md transition-colors inline-flex flex-col items-center justify-center gap-0.5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                  manualMode
                    ? 'border-sky-400/75 bg-sky-500/35 text-sky-100'
                    : 'border-white/25 bg-black/45 text-white hover:bg-black/65'
                }`}
              >
                <Crop className="w-4 h-4 shrink-0" />
                <span className="truncate max-w-full">{manualMode ? 'Auto' : 'Manual'}</span>
              </button>
            </div>
          </div>
        </>
      ) : (
        <>
          {/* Portrait Full-Screen Mode: Translucent Floating Top Bar */}
          <div className="pointer-events-none absolute top-0 inset-x-0 z-20 flex items-center justify-between gap-2 bg-gradient-to-b from-black/80 via-black/40 to-transparent pt-[max(0.625rem,env(safe-area-inset-top))] pb-6 pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))]">
            <div className="pointer-events-auto flex items-center gap-2 min-w-0">
              {onCancel && (
                <button
                  type="button"
                  onClick={() => {
                    stopStream();
                    onCancel();
                  }}
                  aria-label="Back to previous screen"
                  className="min-h-[38px] min-w-[38px] px-2.5 py-1.5 text-xs font-medium rounded-xl border border-white/25 bg-black/45 backdrop-blur-md text-white hover:bg-black/65 transition-colors inline-flex items-center justify-center gap-1 shrink-0 cursor-pointer"
                >
                  <ArrowLeft className="w-4 h-4 shrink-0" />
                  <span className="hidden min-[380px]:inline">Back</span>
                </button>
              )}
              <div className="min-w-0 drop-shadow-sm">
                <p className="text-xs sm:text-sm font-semibold text-white truncate">{label}</p>
                <p className="text-[11px] text-slate-200 truncate">
                  {manualMode
                    ? 'Manual corner adjust'
                    : mode === 'nid'
                      ? 'Point at ID card'
                      : 'Auto-detecting edges'}
                </p>
              </div>
            </div>

            <div className="pointer-events-auto flex items-center gap-1.5 shrink-0">
              {hardwareMinZoom < 0.85 && (
                <button
                  type="button"
                  onClick={() => void handleToggleWideZoom()}
                  title="Switch camera zoom"
                  className={`min-h-[38px] px-2 py-1.5 text-xs font-medium rounded-xl border backdrop-blur-md transition-colors whitespace-nowrap cursor-pointer ${
                    wideZoomActive
                      ? 'border-sky-400/75 bg-sky-500/35 text-sky-100'
                      : 'border-white/25 bg-black/45 text-white hover:bg-black/65'
                  }`}
                >
                  {wideZoomActive ? `${hardwareMinZoom.toFixed(1)}x` : '1x'}
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  if (manualMode) toggleManualCornerMode();
                  else setAutoCapture((prev) => !prev);
                }}
                className={`min-h-[38px] px-2.5 py-1.5 text-xs font-medium rounded-xl border backdrop-blur-md transition-colors whitespace-nowrap cursor-pointer ${
                  !manualMode && autoCapture
                    ? 'border-emerald-400/75 bg-emerald-500/30 text-emerald-100'
                    : 'border-white/25 bg-black/45 text-slate-200'
                }`}
              >
                {manualMode ? 'Auto Off' : `Auto ${autoCapture ? 'On' : 'Off'}`}
              </button>

              {canFullscreen && (
                <button
                  type="button"
                  onClick={() => void handleToggleFullscreen()}
                  aria-label={isFullscreen ? 'Exit full screen' : 'Enter full screen'}
                  title={isFullscreen ? 'Exit full screen' : 'Full screen'}
                  className="min-h-[38px] min-w-[38px] px-2 py-1.5 text-xs font-medium rounded-xl border border-white/25 bg-black/45 backdrop-blur-md text-white hover:bg-black/65 transition-colors inline-flex items-center justify-center shrink-0 cursor-pointer"
                >
                  {isFullscreen ? (
                    <Minimize2 className="w-4 h-4 shrink-0" />
                  ) : (
                    <Maximize2 className="w-4 h-4 shrink-0" />
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={() => setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'))}
                aria-label="Flip camera"
                className="min-h-[38px] min-w-[38px] px-2.5 py-1.5 text-xs font-medium rounded-xl border border-white/25 bg-black/45 backdrop-blur-md text-white hover:bg-black/65 transition-colors inline-flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden sm:inline">Flip</span>
              </button>
            </div>
          </div>

          {/* Portrait Full-Screen Mode: Translucent Floating Bottom Dock + Circular Shutter */}
          <div className="pointer-events-none absolute bottom-0 inset-x-0 z-20 flex flex-col items-center gap-3 bg-gradient-to-t from-black/85 via-black/45 to-transparent pt-8 pb-[max(1rem,calc(env(safe-area-inset-bottom)+0.5rem))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))]">
            {statusPillEl && <div className="pointer-events-none flex justify-center w-full">{statusPillEl}</div>}

            <div className="pointer-events-auto grid grid-cols-3 items-center gap-3 max-w-sm w-full mx-auto">
              <div className="flex justify-start">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={disabled || capturing}
                  className="min-h-[44px] px-3 py-2 text-xs sm:text-sm font-medium rounded-xl border border-white/25 bg-black/45 backdrop-blur-md text-white hover:bg-black/65 transition-colors inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Upload className="w-4 h-4 shrink-0" />
                  <span className="truncate">Upload</span>
                </button>
              </div>

              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => void captureHighResPhoto(liveQuad, !liveQuad, manualMode)}
                  disabled={!cameraActive || disabled || capturing}
                  aria-label="Capture document"
                  className={`w-16 h-16 sm:w-[68px] sm:h-[68px] shrink-0 rounded-full flex items-center justify-center ring-4 transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shadow-xl ${
                    manualMode
                      ? 'bg-sky-500 text-white ring-sky-300/45 hover:bg-sky-400'
                      : alignState === 'locked'
                        ? 'bg-emerald-500 text-white ring-emerald-300/45 hover:bg-emerald-400'
                        : 'bg-white text-slate-900 ring-white/35 hover:bg-slate-100'
                  }`}
                >
                  <span className="w-12 h-12 sm:w-13 sm:h-13 rounded-full border-2 border-current/20 flex items-center justify-center">
                    <Camera className="w-6 h-6 shrink-0" />
                  </span>
                </button>
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={toggleManualCornerMode}
                  disabled={!cameraActive || disabled || capturing}
                  className={`min-h-[44px] px-3 py-2 text-xs sm:text-sm font-medium rounded-xl border backdrop-blur-md transition-colors inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                    manualMode
                      ? 'border-sky-400/75 bg-sky-500/35 text-sky-100'
                      : 'border-white/25 bg-black/45 text-white hover:bg-black/65'
                  }`}
                >
                  <Crop className="w-4 h-4 shrink-0" />
                  <span className="truncate">{manualMode ? 'Auto' : 'Manual'}</span>
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );

  if (typeof document === 'undefined') return scannerUi;
  return createPortal(scannerUi, document.body);
}
