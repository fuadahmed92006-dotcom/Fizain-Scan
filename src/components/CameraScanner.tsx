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

interface AiLiveStatus {
  isDocument: boolean;
  angleOk: boolean;
  placementOk: boolean;
  hasPlasticSleeve: boolean;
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
  const scannerRootRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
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
  const photoSettingsRef = useRef<{ imageWidth?: number; imageHeight?: number } | undefined | null>(null);
  const capturedLockRef = useRef(false);
  const aiCornersRef = useRef<{ quad: QuadPoints; at: number } | null>(null);
  const aiStatusRef = useRef<AiLiveStatus | null>(null);
  const liveMetaRef = useRef<LiveCaptureMeta>({});
  const preferredQuarterTurnRef = useRef<90 | 270 | null>(null);
  const geminiStateRef = useRef<'off' | 'scanning' | 'active' | 'unavailable'>(
    getAuthToken ? 'scanning' : 'off'
  );

  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [autoCapture, setAutoCapture] = useState(true);
  const [liveQuad, setLiveQuad] = useState<QuadPoints | null>(null);
  const [alignState, setAlignState] = useState<'searching' | 'aligning' | 'blurry' | 'locked'>('searching');
  const [subtitleText, setSubtitleText] = useState<string>(
    mode === 'nid' ? 'Place ID card flat inside view' : 'Place document flat inside view'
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
      steadyTicksRef.current = 0;
      steadySinceRef.current = 0;
      prevLockedQuadRef.current = null;
      lastVideoTimeRef.current = -1;
      staleTimeTicksRef.current = 0;
      peakNativeSharpRef.current = 0;
      latestMotionMadRef.current = 0;
      missedFramesRef.current = 0;
      blurGraceRef.current = 0;
      photoSettingsRef.current = null;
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
        mode === 'nid' ? 'Place ID card flat inside view' : 'Place document flat inside view'
      );
      setManualPending(null);
      setVideoDims(null);
      const initialAiState = getAuthToken ? 'scanning' : 'off';
      geminiStateRef.current = initialAiState;
      setGeminiState(initialAiState);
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
                new Promise<null>((r) => window.setTimeout(() => r(null), 180)),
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
              new Promise<null>((r) => window.setTimeout(() => r(null), 700)),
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
          } catch {
            capturedUrl = null;
          }
        }

        if (!capturedUrl) {
          const region = getVisibleSourceRegion(vW, vH);
          const canvas = document.createElement('canvas');
          canvas.width = region.sw;
          canvas.height = region.sh;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (!ctx) return;

          const grabSharpFrame = () => {
            ctx.drawImage(video, region.sx, region.sy, region.sw, region.sh, 0, 0, region.sw, region.sh);
            const pw = Math.min(240, region.sw);
            const ph = Math.min(160, region.sh);
            const px = Math.max(0, Math.round((region.sw - pw) * 0.5));
            const py = Math.max(0, Math.round((region.sh - ph) * 0.5));
            return computeNativeSharpnessScore(ctx.getImageData(px, py, pw, ph).data, pw, ph).score;
          };

          let bestScore = grabSharpFrame();
          // Sample up to 3 rapid frames spaced 30ms apart on manual tap, motion, or borderline sharpness and keep the crispest
          if (openManualEditor || latestMotionMadRef.current >= 1.8 || bestScore < 14) {
            let bestData = ctx.getImageData(0, 0, region.sw, region.sh);
            for (let b = 0; b < 2; b++) {
              await new Promise((r) => window.setTimeout(r, 30));
              const nextScore = grabSharpFrame();
              if (nextScore > bestScore + 0.35) {
                bestScore = nextScore;
                bestData = ctx.getImageData(0, 0, region.sw, region.sh);
              }
            }
            ctx.putImageData(bestData, 0, 0);
          }
          capturedUrl = canvas.toDataURL('image/jpeg', 0.99);
          photoW = region.sw;
          photoH = region.sh;
          alreadyCroppedToViewport = true;
        }

        let sensorQuad: QuadPoints | null = null;
        if (detectedViewportQuad) {
          if (alreadyCroppedToViewport) {
            sensorQuad = detectedViewportQuad;
          } else {
            const vpMapped = mapViewportQuadToSensorQuad(detectedViewportQuad, vW, vH);
            sensorQuad = vpMapped.map((p) => ({
              x: Math.max(0.005, Math.min(0.995, fovOffsetX + p.x * fovScaleX)),
              y: Math.max(0.005, Math.min(0.995, fovOffsetY + p.y * fovScaleY)),
            })) as QuadPoints;
          }
        }

        const scanTypeMode = mode === 'nid' ? 'nid' : 'document';
        if (sensorQuad && !openManualEditor) {
          // Re-snap live corners pixel-accurately onto the frozen high-res photo's inner paper/card edge
          sensorQuad = await refineQuadOnImageUrl(capturedUrl, sensorQuad, scanTypeMode);
        }

        const rawMeta = liveMetaRef.current;
        const orientFresh =
          typeof rawMeta.orientationAt === 'number' &&
          Date.now() - rawMeta.orientationAt <= 2400 &&
          (rawMeta.orientationDegrees === 0 ||
            rawMeta.orientationDegrees === 90 ||
            rawMeta.orientationDegrees === 180 ||
            rawMeta.orientationDegrees === 270);
        const meta: LiveCaptureMeta = {
          liveText: rawMeta.liveText,
          detectedName: rawMeta.detectedName,
          objectType: rawMeta.objectType,
          ...(orientFresh
            ? { orientationDegrees: rawMeta.orientationDegrees, orientationAt: rawMeta.orientationAt }
            : {}),
          ...(preferredQuarterTurnRef.current
            ? { preferredQuarterTurn: preferredQuarterTurnRef.current }
            : {}),
        };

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
    [cameraActive, disabled, getVisibleSourceRegion, mapViewportQuadToSensorQuad, mode, onCapture, stopStream]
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
            const alpha = dist < 0.015 ? 0.48 : dist < 0.05 ? 0.72 : 0.92;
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

  // 2) Fast 50ms perspective + 1:1 native sharpness + steady-frame auto-capture loop
  useEffect(() => {
    if (!cameraActive || disabled) return;

    const probeCanvas = document.createElement('canvas');
    const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
    if (!probeCtx) return;

    const sharpCanvas = document.createElement('canvas');
    sharpCanvas.width = 240;
    sharpCanvas.height = 160;
    const sharpCtx = sharpCanvas.getContext('2d', { willReadFrequently: true });

    const scanMode = mode === 'nid' ? 'nid' : 'document';

    const timer = window.setInterval(() => {
      if (capturedLockRef.current) return;
      const video = videoRef.current;
      if (!video || !video.videoWidth || !video.videoHeight) return;

      // Skip duplicate video frames so motion & steady-hold counts only measure genuine fresh camera frames
      if (video.currentTime === lastVideoTimeRef.current && staleTimeTicksRef.current < 3) {
        staleTimeTicksRef.current += 1;
        return;
      }
      lastVideoTimeRef.current = video.currentTime;
      staleTimeTicksRef.current = 0;

      const { sx, sy, sw, sh, cw, ch } = getVisibleSourceRegion(video.videoWidth, video.videoHeight);
      const maxProbe = 320;
      const pw = cw >= ch ? maxProbe : Math.max(120, Math.round((cw / ch) * maxProbe));
      const ph = ch >= cw ? maxProbe : Math.max(120, Math.round((ch / cw) * maxProbe));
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
      latestMotionMadRef.current = motionMad;
      prevProbeLumaRef.current = lumaGrid;

      const now = Date.now();
      const freshAiStatus =
        aiStatusRef.current && now - aiStatusRef.current.at < 1800 ? aiStatusRef.current : null;
      const localResult = detectDocumentQuadDetailed(rgba, pw, ph, scanMode);
      const localQuad = localResult?.quad ?? null;
      const localStrong = Boolean(
        localResult &&
          (scanMode === 'nid'
            ? localResult.hasBlackBorder || localResult.score >= 88
            : localResult.score >= 88)
      );

      // Clear false desk/wall perspective only when live vision recently rejected frame AND local detection is weak
      if (
        freshAiStatus &&
        !freshAiStatus.isDocument &&
        now - freshAiStatus.at < 800 &&
        motionMad < 6 &&
        (localResult?.score ?? 0) < 70
      ) {
        targetQuadRef.current = null;
        smoothQuadRef.current = null;
        setLiveQuad(null);
        steadyTicksRef.current = 0;
        steadySinceRef.current = 0;
        prevLockedQuadRef.current = null;
        setAlignState('searching');
        setSubtitleText(
          freshAiStatus.guidance ||
            (scanMode === 'nid' ? 'Place ID card flat inside view' : 'Place document flat inside view')
        );
        return;
      }

      const freshAi =
        aiCornersRef.current && now - aiCornersRef.current.at < 1600
          ? aiCornersRef.current.quad
          : null;

      let detected: QuadPoints | null = null;
      if (localQuad && freshAi) {
        const diverge = maxCornerMove(localQuad, freshAi);
        const aiTighterSleeve =
          Boolean(freshAiStatus?.hasPlasticSleeve) &&
          !localResult?.hasBlackBorder &&
          quadArea(freshAi) < quadArea(localQuad) * 0.92;
        const aiIsFullSize = quadArea(freshAi) >= quadArea(localQuad) * 0.72;
        if (localResult?.hasBlackBorder) {
          detected = diverge <= 0.045 ? lerpQuad(localQuad, freshAi, 0.2) : localQuad;
        } else if (aiTighterSleeve && quadArea(freshAi) >= 0.08) {
          detected = freshAi;
        } else if (aiIsFullSize && diverge <= 0.06) {
          // Keep blending subtle once steady so AI expiry does not cause a corner jump
          const blendAlpha = steadyTicksRef.current >= 1 ? 0.16 : 0.28;
          detected = lerpQuad(localQuad, freshAi, blendAlpha);
        } else {
          detected = localStrong || !aiIsFullSize ? localQuad : freshAi;
        }
      } else if (localQuad) {
        detected =
          freshAiStatus?.hasPlasticSleeve &&
          !localResult?.hasBlackBorder &&
          aiCornersRef.current &&
          now - aiCornersRef.current.at < 1300 &&
          quadArea(aiCornersRef.current.quad) >= 0.08 &&
          quadArea(localQuad) > quadArea(aiCornersRef.current.quad) * 1.18
            ? aiCornersRef.current.quad
            : localQuad;
      } else if (freshAi) {
        detected = freshAi;
      }

      if (detected) {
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
        const allCornersInside = detected.every(
          (p) => p.x >= 0.015 && p.x <= 0.985 && p.y >= 0.015 && p.y <= 0.985
        );
        const geometryConfident =
          persp.ok && allCornersInside && ((localResult?.score ?? 0) >= 62 || Boolean(freshAi));
        const aiFreshForGate = freshAiStatus && now - freshAiStatus.at < 950;
        const localConfident = localStrong || geometryConfident;
        const aiAngleBad = aiFreshForGate && !localConfident ? !freshAiStatus.angleOk : false;
        const aiPlaceBad = aiFreshForGate && !localConfident ? !freshAiStatus.placementOk : false;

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

        if (aiAngleBad || aiPlaceBad) {
          steadyTicksRef.current = 0;
          steadySinceRef.current = 0;
          blurGraceRef.current = 0;
          peakNativeSharpRef.current = 0;
          prevLockedQuadRef.current = null;
          setAlignState('aligning');
          setSubtitleText(
            freshAiStatus?.guidance ||
              (aiAngleBad ? 'Hold camera flatter above page' : 'Move back — show full page')
          );
          return;
        }

        // Measure 1:1 native optical focus across multiple interior & border zones inside the quad
        // (eliminates false "no edges" bypass when center is blank white, and strictly blocks defocused frames)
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
            [0.3, 0.34],
            [0.7, 0.34],
            [0.3, 0.66],
            [0.7, 0.66],
            [0.5, 0.03],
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
            if (res.score > nativeSharp.score || (res.score >= nativeSharp.score - 1 && res.edgeCount > nativeSharp.edgeCount)) {
              nativeSharp = res;
            }
            if (nativeSharp.edgeCount >= 28 && nativeSharp.score >= 16) break;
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
          setSubtitleText(!isStill ? 'Hold steady...' : 'Focusing...');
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
        const aiConfirmed = Boolean(freshAiStatus?.isDocument);
        const localScore = localResult?.score ?? 0;
        const hasBlackBorder = Boolean(localResult?.hasBlackBorder);
        let readyToSnap = false;
        if (scanMode === 'nid') {
          // Capture immediately once NID has sharp corners and steady hold
          readyToSnap =
            (hasBlackBorder && steadyTicksRef.current >= 2 && holdMs >= 40) ||
            ((aiConfirmed || localScore >= 66) && steadyTicksRef.current >= 2 && holdMs >= 55) ||
            (Boolean(detected) && !freshAiStatus?.hasPlasticSleeve && steadyTicksRef.current >= 2 && holdMs >= 80);
        } else {
          // Capture immediately once all 4 sharp corners of the document lock cleanly
          readyToSnap =
            (localScore >= 68 &&
              steadyTicksRef.current >= 2 &&
              holdMs >= 40 &&
              motionMad < 4.5 &&
              (!hasNativeEdges || nativeSharp.score >= 9.0)) ||
            ((aiConfirmed || localScore >= 62) && steadyTicksRef.current >= 2 && holdMs >= 65) ||
            (Boolean(detected) && steadyTicksRef.current >= 2 && holdMs >= 95);
        }

        if (autoCapture) {
          if (readyToSnap) {
            setAlignState('locked');
            setSubtitleText(hasBlackBorder ? 'Card detected · Capturing...' : 'Capturing...');
            void captureHighResPhoto(targetQuadRef.current ?? smoothQuadRef.current ?? detected, false);
          } else {
            setAlignState('locked');
            setSubtitleText(scanMode === 'nid' ? 'Card locked · Capturing...' : 'Page locked · Hold steady...');
          }
        } else {
          setAlignState('locked');
          setSubtitleText('Ready to capture');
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
          setSubtitleText(
            freshAiStatus?.guidance ||
              (scanMode === 'nid' ? 'Place ID card flat inside view' : 'Place document flat inside view')
          );
        }
      }
    }, 50);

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

    const runSequentialVision = async () => {
      while (!cancelled && !capturedLockRef.current) {
        const video = videoRef.current;
        if (!video || !video.videoWidth || !video.videoHeight) {
          await new Promise((r) => window.setTimeout(r, 60));
          continue;
        }

        const token = await getAuthToken().catch(() => null);
        if (!token || cancelled) {
          geminiStateRef.current = 'off';
          setGeminiState('off');
          break;
        }

        try {
          const sentAt = Date.now();
          const { sx, sy, sw, sh, cw, ch } = getVisibleSourceRegion(video.videoWidth, video.videoHeight);
          const maxVis = 768;
          const vwOut = cw >= ch ? maxVis : Math.max(160, Math.round((cw / ch) * maxVis));
          const vhOut = ch >= cw ? maxVis : Math.max(160, Math.round((ch / cw) * maxVis));
          if (visionCanvas.width !== vwOut || visionCanvas.height !== vhOut) {
            visionCanvas.width = vwOut;
            visionCanvas.height = vhOut;
          }

          vCtx.drawImage(video, sx, sy, sw, sh, 0, 0, vwOut, vhOut);
          const frameDataUrl = visionCanvas.toDataURL('image/jpeg', 0.85);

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
            geminiStateRef.current = 'active';
            setGeminiState('active');
            const data = (await res.json()) as LiveVisionResponse;

            const isDoc = Boolean(data.isDocument);
            const angleOk = data.angleOk !== undefined ? Boolean(data.angleOk) : isDoc;
            const placementOk = data.placementOk !== undefined ? Boolean(data.placementOk) : isDoc;
            const hasPlasticSleeve = Boolean(data.hasPlasticSleeve);

            aiStatusRef.current = {
              isDocument: isDoc,
              angleOk,
              placementOk,
              hasPlasticSleeve,
              guidance: (data.guidance || '').trim(),
              at: sentAt,
            };

            if (isDoc) {
              if (data.objectType) {
                liveMetaRef.current.objectType = data.objectType;
              }
              const orientDeg = data.orientationDegrees;
              if (orientDeg === 0 || orientDeg === 90 || orientDeg === 180 || orientDeg === 270) {
                liveMetaRef.current.orientationDegrees = orientDeg;
                liveMetaRef.current.orientationAt = sentAt;
              }
            } else {
              delete liveMetaRef.current.orientationDegrees;
              delete liveMetaRef.current.orientationAt;
            }

            if (isDoc && Array.isArray(data.corners) && data.corners.length === 4) {
              const quad = orderQuadPoints(
                data.corners.map((pt) => ({
                  x: Math.max(0.005, Math.min(0.995, pt.x / 1000)),
                  y: Math.max(0.005, Math.min(0.995, pt.y / 1000)),
                }))
              );
              if (quadArea(quad) >= 0.04) {
                aiCornersRef.current = { quad, at: sentAt };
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
          // Transient timeout/network error; keep looping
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

  const strokeColor =
    alignState === 'locked' ? '#10b981' : alignState === 'blurry' ? '#f59e0b' : '#3b82f6';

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
      className="absolute inset-0 h-full w-full overflow-hidden flex items-center justify-center bg-black"
    >
      <div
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

        {/* Live Paper Edge Overlay */}
        {cameraActive && overlayGeometry && (
          <svg
            viewBox={`0 0 ${overlayGeometry.w} ${overlayGeometry.h}`}
            className="pointer-events-none absolute inset-0 w-full h-full"
          >
            <path d={overlayGeometry.cutoutPath} fill="rgba(0, 0, 0, 0.34)" fillRule="evenodd" />
            <polygon
              points={overlayGeometry.polyPoints}
              fill={strokeColor}
              fillOpacity={alignState === 'locked' ? 0.12 : 0.07}
              stroke={strokeColor}
              strokeOpacity="0.9"
              strokeWidth="2.2"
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
            {overlayGeometry.pts.map((pt, idx) => (
              <circle
                key={`node-${idx}`}
                cx={pt.x.toFixed(1)}
                cy={pt.y.toFixed(1)}
                r="4.5"
                fill={strokeColor}
                stroke="#ffffff"
                strokeWidth="1.6"
              />
            ))}
          </svg>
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
        alignState === 'locked'
          ? 'bg-emerald-950/85 text-emerald-100 border border-emerald-400/50'
          : alignState === 'blurry'
            ? 'bg-amber-950/85 text-amber-100 border border-amber-400/50'
            : 'bg-black/65 text-slate-100 border border-white/20'
      }`}
    >
      {capturing
        ? 'Capturing...'
        : !liveQuad && alignState === 'searching'
          ? mode === 'nid'
            ? 'Fit full ID card inside view'
            : 'Fit all 4 paper corners inside view'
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
                  onClick={() => setAutoCapture((prev) => !prev)}
                  title="Toggle auto capture"
                  className={`min-h-[38px] w-full px-1.5 py-1.5 text-[10px] sm:text-[11px] font-medium rounded-xl border backdrop-blur-md transition-colors cursor-pointer ${
                    autoCapture
                      ? 'border-emerald-400/75 bg-emerald-500/30 text-emerald-100'
                      : 'border-white/25 bg-black/45 text-slate-200'
                  }`}
                >
                  {autoCapture ? 'Auto' : 'Man'}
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
              {label} · {mode === 'nid' ? 'ID Card' : 'Auto Scan'}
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
                onClick={() => void captureHighResPhoto(liveQuad, !liveQuad)}
                disabled={!cameraActive || disabled || capturing}
                aria-label="Capture document"
                className={`w-16 h-16 sm:w-[68px] sm:h-[68px] shrink-0 rounded-full flex items-center justify-center ring-4 transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shadow-xl ${
                  alignState === 'locked'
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
                onClick={() => void captureHighResPhoto(liveQuad, true)}
                disabled={!cameraActive || disabled || capturing}
                className="min-h-[42px] w-full px-2 py-1.5 text-[11px] font-medium rounded-xl border border-white/25 bg-black/45 backdrop-blur-md text-white hover:bg-black/65 transition-colors inline-flex flex-col items-center justify-center gap-0.5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Crop className="w-4 h-4 shrink-0" />
                <span className="truncate max-w-full">Manual</span>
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
                  {mode === 'nid' ? 'Point at ID card' : 'Auto-detecting edges'}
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
                onClick={() => setAutoCapture((prev) => !prev)}
                className={`min-h-[38px] px-2.5 py-1.5 text-xs font-medium rounded-xl border backdrop-blur-md transition-colors whitespace-nowrap cursor-pointer ${
                  autoCapture
                    ? 'border-emerald-400/75 bg-emerald-500/30 text-emerald-100'
                    : 'border-white/25 bg-black/45 text-slate-200'
                }`}
              >
                Auto {autoCapture ? 'On' : 'Off'}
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
                  onClick={() => void captureHighResPhoto(liveQuad, !liveQuad)}
                  disabled={!cameraActive || disabled || capturing}
                  aria-label="Capture document"
                  className={`w-16 h-16 sm:w-[68px] sm:h-[68px] shrink-0 rounded-full flex items-center justify-center ring-4 transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shadow-xl ${
                    alignState === 'locked'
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
                  onClick={() => void captureHighResPhoto(liveQuad, true)}
                  disabled={!cameraActive || disabled || capturing}
                  className="min-h-[44px] px-3 py-2 text-xs sm:text-sm font-medium rounded-xl border border-white/25 bg-black/45 backdrop-blur-md text-white hover:bg-black/65 transition-colors inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <Crop className="w-4 h-4 shrink-0" />
                  <span className="truncate">Manual</span>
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
