import { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, Eye, EyeOff, RefreshCw, Sparkles, Upload, X } from 'lucide-react';
import type { LiveVisionResponse, PassportBgColor, WorkspaceMode } from '../types';
import { fileToDataUrl, loadImageElement } from '../lib/imageProcessor';
import {
  checkPassportPoseFromRgba,
  PASSPORT_ASPECT,
  PASSPORT_BG_PALETTE,
  resolvePromptPaletteFallback,
} from '../lib/passportProcessor';
import {
  computeSharpnessScore,
  detectDocumentQuad,
  orderQuadPoints,
  quadArea,
  type Point2D,
  type QuadPoints,
} from '../lib/perspectiveScanner';

export interface LiveCaptureMeta {
  liveText?: string;
  detectedName?: string;
  objectType?: string;
}

interface CameraScannerProps {
  mode: WorkspaceMode;
  label: string;
  passportBg?: PassportBgColor;
  passportPrompt?: string;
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
  passportBg = 'skyblue',
  passportPrompt,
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
  const lastStableQuadRef = useRef<QuadPoints | null>(null);
  const prevProbeLumaRef = useRef<Uint8Array | null>(null);
  const outlierTicksRef = useRef(0);
  const stableTicksRef = useRef(0);
  const missedFramesRef = useRef(0);
  const capturedLockRef = useRef(false);
  const aiCornersRef = useRef<{ quad: QuadPoints; at: number } | null>(null);
  const aiStatusRef = useRef<{ isDocument: boolean; poseReady: boolean; guidance: string; at: number } | null>(null);
  const liveMetaRef = useRef<LiveCaptureMeta>({});

  const [facingMode, setFacingMode] = useState<'environment' | 'user'>(() =>
    mode === 'passport' ? 'environment' : 'environment'
  );
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [autoCapture, setAutoCapture] = useState(true);
  const [showLiveText, setShowLiveText] = useState(true);
  const [liveQuad, setLiveQuad] = useState<QuadPoints | null>(null);
  const [alignState, setAlignState] = useState<'searching' | 'aligning' | 'blurry' | 'locked'>('searching');
  const [liveGuidance, setLiveGuidance] = useState<string>('');
  const [resolutionLabel, setResolutionLabel] = useState<string>('');
  const [isLandscapeViewport, setIsLandscapeViewport] = useState<boolean>(
    () => window.innerWidth >= window.innerHeight
  );

  const [geminiState, setGeminiState] = useState<'off' | 'scanning' | 'active' | 'unavailable'>(
    getAuthToken ? 'scanning' : 'off'
  );
  const [recognizedObject, setRecognizedObject] = useState<string>('');
  const [liveSeenText, setLiveSeenText] = useState<string>('');

  const lastLandscapeRef = useRef<boolean>(window.innerWidth >= window.innerHeight);
  const startCameraRef = useRef<((requestedFacing: 'environment' | 'user') => Promise<void>) | null>(null);

  useEffect(() => {
    let orientTimer: number | null = null;
    const updateViewportOrient = () => {
      const nextLandscape = window.innerWidth >= window.innerHeight;
      setIsLandscapeViewport(nextLandscape);
      const v = videoRef.current;
      if (v && v.videoWidth && v.videoHeight) {
        setResolutionLabel(`${v.videoWidth}×${v.videoHeight}`);
      }
      if (nextLandscape !== lastLandscapeRef.current) {
        lastLandscapeRef.current = nextLandscape;
        if (orientTimer) window.clearTimeout(orientTimer);
        orientTimer = window.setTimeout(() => {
          const streamLandscape = v && v.videoWidth && v.videoHeight ? v.videoWidth >= v.videoHeight : nextLandscape;
          if (streamRef.current && streamLandscape !== nextLandscape) {
            void startCameraRef.current?.(facingMode);
          }
        }, 220);
      }
    };
    window.addEventListener('resize', updateViewportOrient);
    window.addEventListener('orientationchange', updateViewportOrient);
    return () => {
      if (orientTimer) window.clearTimeout(orientTimer);
      window.removeEventListener('resize', updateViewportOrient);
      window.removeEventListener('orientationchange', updateViewportOrient);
    };
  }, [facingMode]);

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
      missedFramesRef.current = 0;
      outlierTicksRef.current = 0;
      smoothQuadRef.current = null;
      targetQuadRef.current = null;
      lastStableQuadRef.current = null;
      prevProbeLumaRef.current = null;
      aiCornersRef.current = null;
      aiStatusRef.current = null;
      liveMetaRef.current = {};
      setLiveQuad(null);
      setAlignState('searching');
      setLiveGuidance('');
      setRecognizedObject('');
      setLiveSeenText('');
      setGeminiState(getAuthToken ? 'scanning' : 'off');
      setStarting(true);
      setCameraError(null);

      try {
        // Match user's actual phone orientation so rotating any way works naturally without side bias
        const preferHorizontal = window.innerWidth >= window.innerHeight;
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: requestedFacing },
            width: { ideal: preferHorizontal ? 3840 : 2160 },
            height: { ideal: preferHorizontal ? 2160 : 3840 },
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
              const longSide = Math.max(maxW, maxH);
              const shortSide = Math.min(maxW, maxH);
              constraintPatch.width = { ideal: Math.min(4096, preferHorizontal ? longSide : shortSide) };
              constraintPatch.height = { ideal: Math.min(4096, preferHorizontal ? shortSide : longSide) };
            }
            if (advanced.length > 0) {
              constraintPatch.advanced = advanced;
            }
            if (Object.keys(constraintPatch).length > 0) {
              await videoTrack.applyConstraints(constraintPatch);
            }
          } catch {
            // Device kept default capabilities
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

  const getVisibleSourceRegion = useCallback((srcW: number, srcH: number) => {
    const container = containerRef.current;
    if (!container) return { sx: 0, sy: 0, sw: srcW, sh: srcH, cw: srcW, ch: srcH };
    const cRect = container.getBoundingClientRect();
    if (cRect.width < 20 || cRect.height < 20) {
      return { sx: 0, sy: 0, sw: srcW, sh: srcH, cw: srcW, ch: srcH };
    }

    const scale = Math.max(cRect.width / srcW, cRect.height / srcH);
    const renderedW = srcW * scale;
    const renderedH = srcH * scale;
    const offsetX = (renderedW - cRect.width) / 2;
    const offsetY = (renderedH - cRect.height) / 2;

    const sx = Math.max(0, offsetX / scale);
    const sy = Math.max(0, offsetY / scale);
    const sw = Math.min(srcW - sx, cRect.width / scale);
    const sh = Math.min(srcH - sy, cRect.height / scale);
    return { sx, sy, sw, sh, cw: cRect.width, ch: cRect.height };
  }, []);

  const getCenteredPassportViewportQuad = useCallback((): QuadPoints | null => {
    const container = containerRef.current;
    if (!container) return null;
    const cRect = container.getBoundingClientRect();
    if (cRect.width < 20 || cRect.height < 20) return null;

    const maxH = cRect.height * 0.78;
    const maxW = cRect.width * 0.84;
    let frameH = maxH;
    let frameW = frameH * PASSPORT_ASPECT;
    if (frameW > maxW) {
      frameW = maxW;
      frameH = frameW / PASSPORT_ASPECT;
    }

    const nx0 = (cRect.width - frameW) / (2 * cRect.width);
    const ny0 = (cRect.height - frameH) / (2 * cRect.height);
    const nx1 = nx0 + frameW / cRect.width;
    const ny1 = ny0 + frameH / cRect.height;

    return [
      { x: nx0, y: ny0 },
      { x: nx1, y: ny0 },
      { x: nx1, y: ny1 },
      { x: nx0, y: ny1 },
    ];
  }, []);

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
        const vW = video.videoWidth || 1080;
        const vH = video.videoHeight || 1920;
        const videoIsLandscape = vW >= vH;
        let capturedUrl: string | null = null;
        let photoW = vW;
        let photoH = vH;

        // If the live video stream is already HD/4K (>=1280px), grab the frame directly (~20ms)
        // so shutter capture is immediate and guaranteed to share exact orientation with liveQuad.
        const streamIsHighRes = Math.max(vW, vH) >= 1280;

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
              new Promise<null>((r) => window.setTimeout(() => r(null), 1200)),
            ]);
            if (blob) {
              const url = await blobToDataUrl(blob);
              const decoded = await loadImageElement(url);
              const dw = decoded.naturalWidth || photoW;
              const dh = decoded.naturalHeight || photoH;
              // Reject takePhoto blobs whose orientation disagrees with the live video stream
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

        const effectiveViewportQuad =
          detectedViewportQuad ?? (mode === 'passport' ? getCenteredPassportViewportQuad() : null);

        const sensorQuad = effectiveViewportQuad
          ? mapViewportQuadToSensorQuad(effectiveViewportQuad, photoW, photoH)
          : null;

        const meta = { ...liveMetaRef.current };
        stopStream();
        onCapture(capturedUrl, sensorQuad, meta);
      } finally {
        setCapturing(false);
      }
    },
    [
      cameraActive,
      disabled,
      getCenteredPassportViewportQuad,
      mapViewportQuadToSensorQuad,
      mode,
      onCapture,
      stopStream,
    ]
  );

  // 1) 60fps velocity-adaptive corner smoothing (rock-steady on lock, snappy in motion)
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
          if (dist > 0.0007) {
            // Adaptive human-eye smoothing: suppress micro-jitter when steady, track swiftly when panning
            const alpha = dist < 0.014 ? 0.18 : dist < 0.045 ? 0.38 : 0.72;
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

  // 2) Intelligent human-like vision detector (blur gate + motion stability + Passport pose & corner check)
  useEffect(() => {
    if (!cameraActive || disabled) return;

    const probeCanvas = document.createElement('canvas');
    const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
    if (!probeCtx) return;

    const timer = window.setInterval(() => {
      if (capturedLockRef.current) return;
      const video = videoRef.current;
      if (!video || !video.videoWidth || !video.videoHeight) return;

      const { sx, sy, sw, sh, cw, ch } = getVisibleSourceRegion(video.videoWidth, video.videoHeight);
      const maxProbe = 200;
      const pw = cw >= ch ? maxProbe : Math.max(112, Math.round((cw / ch) * maxProbe));
      const ph = ch >= cw ? maxProbe : Math.max(112, Math.round((ch / cw) * maxProbe));
      if (probeCanvas.width !== pw || probeCanvas.height !== ph) {
        probeCanvas.width = pw;
        probeCanvas.height = ph;
        prevProbeLumaRef.current = null;
      }

      probeCtx.drawImage(video, sx, sy, sw, sh, 0, 0, pw, ph);
      const rgba = probeCtx.getImageData(0, 0, pw, ph).data;

      // Fast frame-to-frame hand-shake / motion detector on subsampled luma grid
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

      const freshAiStatus =
        aiStatusRef.current && Date.now() - aiStatusRef.current.at < 3200 ? aiStatusRef.current : null;

      if (mode === 'passport') {
        const passportQuad = getCenteredPassportViewportQuad();
        targetQuadRef.current = passportQuad;

        const sharpness = computeSharpnessScore(rgba, pw, ph, passportQuad);
        const pose = checkPassportPoseFromRgba(rgba, pw, ph, passportQuad);
        const isBlurryOrMoving = sharpness < 13.5 || motionMad > 13.5;

        if (isBlurryOrMoving) {
          stableTicksRef.current = 0;
          setAlignState('blurry');
          setLiveGuidance(motionMad > 13.5 ? 'Hand moving — hold steady' : 'Camera blurred — focusing...');
          return;
        }

        // Fuse Gemini human pose critique when available
        const aiBlocksPose =
          freshAiStatus && (!freshAiStatus.isDocument || !freshAiStatus.poseReady);

        if (!pose.poseOk || aiBlocksPose) {
          stableTicksRef.current = 0;
          setAlignState('aligning');
          setLiveGuidance(
            (aiBlocksPose && freshAiStatus?.guidance) || pose.hint
          );
          return;
        }

        if (autoCapture) {
          stableTicksRef.current += 1;
          if (stableTicksRef.current >= 3) {
            setAlignState('locked');
            setLiveGuidance('Perfect pose — capturing studio photo!');
            void captureHighResPhoto(passportQuad);
          } else {
            setAlignState('aligning');
            setLiveGuidance('Perfect pose — hold steady...');
          }
        } else {
          setAlignState('aligning');
          setLiveGuidance('Pose centered — tap Capture Scan');
        }
        return;
      }

      // Document & NID Corner + Sharpness Intelligence
      const localQuad = detectDocumentQuad(rgba, pw, ph);
      const freshAi =
        aiCornersRef.current && Date.now() - aiCornersRef.current.at < 3200
          ? aiCornersRef.current.quad
          : null;

      let detected: QuadPoints | null = null;
      if (localQuad && freshAi) {
        const diverge = maxCornerMove(localQuad, freshAi);
        detected = lerpQuad(localQuad, freshAi, diverge > 0.16 ? 0.42 : 0.24);
      } else {
        detected = localQuad ?? freshAi;
      }

      if (detected) {
        // Outlier rejection: ignore single-frame wild jumps unless sustained for 2 frames
        const prevTarget = targetQuadRef.current;
        if (prevTarget && maxCornerMove(prevTarget, detected) > 0.28 && outlierTicksRef.current < 1) {
          outlierTicksRef.current += 1;
          return;
        }
        outlierTicksRef.current = 0;
        missedFramesRef.current = 0;
        targetQuadRef.current = detected;

        const sharpness = computeSharpnessScore(rgba, pw, ph, detected);
        const isBlurryOrShaking = sharpness < 15.5 || motionMad > 14.5;

        if (isBlurryOrShaking) {
          stableTicksRef.current = 0;
          setAlignState('blurry');
          setLiveGuidance(motionMad > 14.5 ? 'Camera moving — hold still' : 'Out of focus — hold steady...');
          return;
        }

        // If Gemini Live Vision explicitly says no physical document/card is present, do not auto-snap
        const aiRejectsDoc = freshAiStatus && !freshAiStatus.isDocument;
        if (aiRejectsDoc) {
          stableTicksRef.current = 0;
          setAlignState('aligning');
          setLiveGuidance(freshAiStatus.guidance || 'Aim squarely at card or document');
          return;
        }

        if (autoCapture) {
          const prevStable = lastStableQuadRef.current;
          const move = prevStable ? maxCornerMove(prevStable, detected) : 1;
          lastStableQuadRef.current = detected;

          const requiredTicks = localQuad && freshAi ? 2 : 3;
          if (move < 0.032) {
            stableTicksRef.current += 1;
            if (stableTicksRef.current >= requiredTicks) {
              setAlignState('locked');
              setLiveGuidance('Sharp & aligned — snapping!');
              void captureHighResPhoto(smoothQuadRef.current ?? detected);
            } else {
              setAlignState('aligning');
              setLiveGuidance(freshAiStatus?.guidance || 'Corners crisp — holding steady...');
            }
          } else {
            stableTicksRef.current = 0;
            setAlignState('aligning');
            setLiveGuidance('Aligning corners...');
          }
        } else {
          setAlignState('aligning');
          setLiveGuidance('Sharp corners ready');
        }
      } else {
        missedFramesRef.current += 1;
        if (missedFramesRef.current > 4) {
          targetQuadRef.current = null;
          lastStableQuadRef.current = null;
          stableTicksRef.current = 0;
          setAlignState('searching');
          setLiveGuidance(freshAiStatus?.guidance || 'Searching white paper / card corners...');
        }
      }
    }, 65);

    return () => window.clearInterval(timer);
  }, [
    autoCapture,
    cameraActive,
    captureHighResPhoto,
    disabled,
    getCenteredPassportViewportQuad,
    getVisibleSourceRegion,
    mode,
  ]);

  // 3) Fast sequential Gemini Live Scan loop (human-like scene, pose, blur & tight edge intelligence)
  useEffect(() => {
    if (!cameraActive || disabled || !getAuthToken) {
      setGeminiState(getAuthToken ? 'scanning' : 'off');
      return;
    }
    let cancelled = false;

    const visionCanvas = document.createElement('canvas');
    const vCtx = visionCanvas.getContext('2d');
    if (!vCtx) return;

    const runSequentialVision = async () => {
      await new Promise((r) => window.setTimeout(r, 160));

      while (!cancelled && !capturedLockRef.current) {
        const video = videoRef.current;
        if (!video || !video.videoWidth || !video.videoHeight) {
          await new Promise((r) => window.setTimeout(r, 180));
          continue;
        }

        const token = await getAuthToken().catch(() => null);
        if (!token || cancelled) {
          setGeminiState('off');
          break;
        }

        try {
          const { sx, sy, sw, sh, cw, ch } = getVisibleSourceRegion(video.videoWidth, video.videoHeight);
          const maxVis = 512;
          const vwOut = cw >= ch ? maxVis : Math.max(288, Math.round((cw / ch) * maxVis));
          const vhOut = ch >= cw ? maxVis : Math.max(288, Math.round((ch / cw) * maxVis));
          if (visionCanvas.width !== vwOut || visionCanvas.height !== vhOut) {
            visionCanvas.width = vwOut;
            visionCanvas.height = vhOut;
          }

          vCtx.drawImage(video, sx, sy, sw, sh, 0, 0, vwOut, vhOut);
          const frameDataUrl = visionCanvas.toDataURL('image/jpeg', 0.66);

          const controller = new AbortController();
          const timeout = window.setTimeout(() => controller.abort(), 4200);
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
            setGeminiState('active');
            const data = (await res.json()) as LiveVisionResponse;
            aiStatusRef.current = {
              isDocument: Boolean(data.isDocument),
              poseReady: data.poseReady !== undefined ? Boolean(data.poseReady) : Boolean(data.isDocument),
              guidance: (data.guidance || '').trim(),
              at: Date.now(),
            };
            if (data.objectType) {
              setRecognizedObject(data.objectType);
              liveMetaRef.current.objectType = data.objectType;
            }
            if (data.liveText?.trim()) {
              setLiveSeenText(data.liveText.trim());
              liveMetaRef.current.liveText = data.liveText.trim();
            } else if (!data.isDocument) {
              setLiveSeenText('');
            }
            if (data.detectedName?.trim()) {
              liveMetaRef.current.detectedName = data.detectedName.trim();
            }
            if (data.isDocument && Array.isArray(data.corners) && data.corners.length === 4) {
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
            setGeminiState('unavailable');
            break;
          }
        } catch {
          // Transient timeout/network error; keep looping
        }

        if (!cancelled) {
          await new Promise((r) => window.setTimeout(r, 150));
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

  const cutoutPath = liveQuad
    ? `M 0 0 H 1000 V 1000 H 0 Z M ${(liveQuad[0].x * 1000).toFixed(1)} ${(liveQuad[0].y * 1000).toFixed(1)} L ${(liveQuad[1].x * 1000).toFixed(1)} ${(liveQuad[1].y * 1000).toFixed(1)} L ${(liveQuad[2].x * 1000).toFixed(1)} ${(liveQuad[2].y * 1000).toFixed(1)} L ${(liveQuad[3].x * 1000).toFixed(1)} ${(liveQuad[3].y * 1000).toFixed(1)} Z`
    : '';

  return (
    <div className="fixed inset-0 z-50 bg-black flex flex-col select-none">
      {/* Top Bar */}
      <div className="relative z-20 flex items-center justify-between gap-2 px-4 py-3 bg-black/80 backdrop-blur-md border-b border-white/10">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-semibold text-white truncate">{label}</p>
            {recognizedObject ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-md bg-blue-600/85 text-white whitespace-nowrap shrink-0">
                <Sparkles className="w-3 h-3" />
                {recognizedObject}
              </span>
            ) : geminiState === 'scanning' || geminiState === 'active' ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-md bg-white/10 text-blue-200 whitespace-nowrap shrink-0">
                <Sparkles className="w-3 h-3" />
                Gemini Live
              </span>
            ) : null}
          </div>
          <p className="text-[11px] text-slate-300 truncate">
            {capturing
              ? 'Capturing full-resolution frame...'
              : liveGuidance
                ? liveGuidance
                : mode === 'passport'
                  ? `1.77 × 2.17 in Pose Auto-Capture · ${resolvePromptPaletteFallback(passportPrompt, passportBg).label} BG`
                  : liveQuad
                    ? alignState === 'locked'
                      ? 'Corners locked · Live BG Cutout'
                      : 'Live BG Cutout active — hold steady...'
                    : mode === 'nid'
                      ? 'Align NID inside frame (rotate phone any way)'
                      : 'Searching white paper / card corners...'}
            {resolutionLabel ? ` · ${resolutionLabel}` : ''}
          </p>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {mode === 'passport' ? (
            <span className="min-h-[36px] px-2.5 py-1.5 text-xs font-medium rounded-lg border border-white/20 bg-white/10 text-white inline-flex items-center gap-1.5 whitespace-nowrap">
              <span
                className="w-3 h-3 rounded-xs border border-white/60 shrink-0"
                style={{
                  backgroundColor: passportPrompt?.trim()
                    ? `rgb(${resolvePromptPaletteFallback(passportPrompt, passportBg).centerRgb.join(',')})`
                    : PASSPORT_BG_PALETTE[passportBg].hex,
                }}
              />
              <span className="max-w-[96px] truncate">
                {resolvePromptPaletteFallback(passportPrompt, passportBg).label}
              </span>
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setShowLiveText((prev) => !prev)}
              title={showLiveText ? 'Hide live text' : 'Show live text'}
              className="min-h-[40px] px-2.5 py-1.5 text-xs font-medium rounded-lg border border-white/20 bg-white/10 text-white hover:bg-white/20 transition-colors inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
            >
              {showLiveText ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
              <span className="hidden sm:inline">Live Text</span>
            </button>
          )}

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

      {/* Full-Screen Live Camera + Live Perspective Quad Overlay */}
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

        {/* Live Outer Background Cutout Mask + Perspective Polygon + Corner Handles */}
        {cameraActive && liveQuad && (
          <div className="pointer-events-none absolute inset-0">
            <svg viewBox="0 0 1000 1000" preserveAspectRatio="none" className="w-full h-full">
              <path
                d={cutoutPath}
                fillRule="evenodd"
                fill={mode === 'passport' ? 'rgba(2, 6, 23, 0.72)' : 'rgba(2, 6, 23, 0.78)'}
              />
              <polygon
                points={polyPoints}
                fill={
                  mode === 'passport'
                    ? 'transparent'
                    : alignState === 'locked'
                      ? 'rgba(16, 185, 129, 0.08)'
                      : alignState === 'blurry'
                        ? 'rgba(245, 158, 11, 0.08)'
                        : 'rgba(59, 130, 246, 0.06)'
                }
                stroke={
                  alignState === 'locked'
                    ? '#10b981'
                    : alignState === 'blurry'
                      ? '#f59e0b'
                      : mode === 'passport'
                        ? '#ffffff'
                        : '#60a5fa'
                }
                strokeWidth={mode === 'passport' ? '2.5' : '3'}
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            {liveQuad.map((pt, idx) => (
              <div
                key={idx}
                style={{ left: `${pt.x * 100}%`, top: `${pt.y * 100}%` }}
                className={`absolute -translate-x-1/2 -translate-y-1/2 w-4 h-4 rounded-full border-2 border-white shadow-md ${
                  alignState === 'locked'
                    ? 'bg-emerald-500'
                    : alignState === 'blurry'
                      ? 'bg-amber-500'
                      : mode === 'passport'
                        ? 'bg-blue-600'
                        : 'bg-blue-500'
                }`}
              />
            ))}

            {/* Biometric Head & Shoulders Guide inside exact 1.77 × 2.17 in frame */}
            {mode === 'passport' && (
              <div
                style={{
                  left: `${liveQuad[0].x * 100}%`,
                  top: `${liveQuad[0].y * 100}%`,
                  width: `${(liveQuad[1].x - liveQuad[0].x) * 100}%`,
                  height: `${(liveQuad[3].y - liveQuad[0].y) * 100}%`,
                }}
                className="absolute flex flex-col items-center justify-between p-3"
              >
                <span className="text-[11px] font-medium text-white bg-black/55 px-2.5 py-0.5 rounded">
                  1.77 × 2.17 in
                </span>
                <svg
                  viewBox="0 0 177 217"
                  className="w-[74%] h-[76%] opacity-65"
                  fill="none"
                >
                  <ellipse
                    cx="88.5"
                    cy="84"
                    rx="38"
                    ry="50"
                    stroke="#ffffff"
                    strokeWidth="1.8"
                    strokeDasharray="5 4"
                  />
                  <path
                    d="M 20 212 C 26 164 52 148 88.5 148 C 125 148 151 164 157 212"
                    stroke="#ffffff"
                    strokeWidth="1.8"
                    strokeDasharray="5 4"
                  />
                </svg>
                <span className="text-[11px] text-white/90 bg-black/55 px-2 py-0.5 rounded">
                  Align face inside oval
                </span>
              </div>
            )}
          </div>
        )}

        {/* Framing Hint: Natural horizontal NID guide in any phone orientation, Portrait A4 Guide for Document */}
        {cameraActive && !liveQuad && mode !== 'passport' && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-5">
            {mode === 'nid' ? (
              <div
                className={`${
                  isLandscapeViewport ? 'w-[76%] max-w-[680px] max-h-[82%]' : 'w-[88%] max-w-[440px]'
                } aspect-[1.586/1] border border-dashed border-white/60 rounded-lg flex items-center justify-center`}
              >
                <span className="text-xs font-medium text-white/95 bg-black/65 px-3 py-1.5 rounded text-center">
                  Align NID inside frame (any phone side)
                </span>
              </div>
            ) : (
              <div className="h-[82%] max-w-[92%] aspect-[210/297] border border-dashed border-white/60 rounded-md flex items-center justify-center">
                <span className="text-xs font-medium text-white/95 bg-black/60 px-3 py-1.5 rounded">
                  Searching white paper corners...
                </span>
              </div>
            )}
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
