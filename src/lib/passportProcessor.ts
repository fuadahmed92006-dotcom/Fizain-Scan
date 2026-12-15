import type {
  BoundingBox,
  ColorMode,
  PassportAnalyzeResponse,
  PassportBgColor,
  PassportPromptPalette,
} from '../types';
import { loadImageElement } from './imageProcessor';
import { warpPerspectiveToCanvas, type QuadPoints } from './perspectiveScanner';

export const PASSPORT_WIDTH_IN = 1.77;
export const PASSPORT_HEIGHT_IN = 2.17;
export const PASSPORT_WIDTH_MM = PASSPORT_WIDTH_IN * 25.4; // 44.958 mm
export const PASSPORT_HEIGHT_MM = PASSPORT_HEIGHT_IN * 25.4; // 55.118 mm
export const PASSPORT_ASPECT = PASSPORT_WIDTH_IN / PASSPORT_HEIGHT_IN; // ~0.81567

export const PASSPORT_OUT_W = 885; // 500 DPI at 1.77 in
export const PASSPORT_OUT_H = 1085; // 500 DPI at 2.17 in

export const PASSPORT_BG_PALETTE: Record<
  PassportBgColor,
  { label: string; centerRgb: [number, number, number]; edgeRgb: [number, number, number]; hex: string }
> = {
  skyblue: {
    label: 'Sky Blue',
    centerRgb: [122, 204, 244],
    edgeRgb: [86, 172, 224],
    hex: '#66BBE8',
  },
  blue: {
    label: 'Blue',
    centerRgb: [36, 94, 212],
    edgeRgb: [20, 64, 166],
    hex: '#1D4ED8',
  },
  white: {
    label: 'White',
    centerRgb: [255, 255, 255],
    edgeRgb: [248, 250, 252],
    hex: '#FFFFFF',
  },
};

export interface PassportProcessOptions {
  bgColor: PassportBgColor;
  bgPrompt?: string;
  quad?: QuadPoints | null;
  analysis?: PassportAnalyzeResponse | null;
  zoom?: number;
  offsetY?: number;
  detailStrength?: number;
  retouchStrength?: number;
  brightnessOffset?: number;
  colorMode?: ColorMode;
}

/**
 * Resolves any user background prompt into clean studio RGB backdrop tones instantaneously
 * (paired with Gemini's semantic prompt palette when online).
 */
export function resolvePromptPaletteFallback(
  bgPrompt: string | undefined,
  bgColor: PassportBgColor
): PassportPromptPalette {
  const clean = (bgPrompt || '').trim().toLowerCase();
  if (!clean) {
    const p = PASSPORT_BG_PALETTE[bgColor];
    return { label: p.label, centerRgb: p.centerRgb, edgeRgb: p.edgeRgb };
  }

  if (clean.includes('sky') || clean.includes('baby blue') || clean.includes('light blue')) {
    return { label: 'Sky Blue Studio', centerRgb: [122, 204, 244], edgeRgb: [86, 172, 224] };
  }
  if (clean.includes('navy') || clean.includes('dark blue') || clean.includes('deep blue')) {
    return { label: 'Navy Blue Studio', centerRgb: [30, 62, 138], edgeRgb: [18, 42, 102] };
  }
  if (clean.includes('royal') || clean.includes('cobalt') || clean === 'blue') {
    return { label: 'Royal Blue Studio', centerRgb: [36, 94, 212], edgeRgb: [20, 64, 166] };
  }
  if (clean.includes('pure white') || clean === 'white' || clean.includes('bright white')) {
    return { label: 'Pure White Studio', centerRgb: [255, 255, 255], edgeRgb: [248, 250, 252] };
  }
  if (clean.includes('off-white') || clean.includes('off white') || clean.includes('cream') || clean.includes('ivory')) {
    return { label: 'Warm Off-White Studio', centerRgb: [250, 246, 238], edgeRgb: [236, 230, 218] };
  }
  if (clean.includes('gray') || clean.includes('grey') || clean.includes('silver')) {
    return { label: 'Neutral Gray Studio', centerRgb: [224, 229, 236], edgeRgb: [194, 201, 212] };
  }
  if (clean.includes('teal') || clean.includes('cyan') || clean.includes('aqua') || clean.includes('mint')) {
    return { label: 'Teal Studio', centerRgb: [94, 196, 206], edgeRgb: [62, 164, 176] };
  }
  if (clean.includes('red') || clean.includes('crimson') || clean.includes('maroon')) {
    return { label: 'Crimson Studio', centerRgb: [192, 46, 58], edgeRgb: [148, 28, 40] };
  }
  if (clean.includes('green') || clean.includes('emerald')) {
    return { label: 'Emerald Studio', centerRgb: [72, 168, 126], edgeRgb: [46, 132, 96] };
  }

  const p = PASSPORT_BG_PALETTE[bgColor];
  return { label: p.label, centerRgb: p.centerRgb, edgeRgb: p.edgeRgb };
}

/**
 * Fast live pose & framing analyzer for Passport Camera mode (< 1 ms on 200px canvas).
 * Checks whether a person's face is centered inside the 1.77 × 2.17 frame with balanced framing.
 */
export function checkPassportPoseFromRgba(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  frameQuad: QuadPoints | null
): { poseOk: boolean; hint: string } {
  const x0 = frameQuad ? Math.max(0, Math.floor(frameQuad[0].x * w)) : Math.floor(w * 0.15);
  const x1 = frameQuad ? Math.min(w - 1, Math.ceil(frameQuad[1].x * w)) : Math.floor(w * 0.85);
  const y0 = frameQuad ? Math.max(0, Math.floor(frameQuad[0].y * h)) : Math.floor(h * 0.1);
  const y1 = frameQuad ? Math.min(h - 1, Math.ceil(frameQuad[3].y * h)) : Math.floor(h * 0.9);

  const fw = x1 - x0;
  const fh = y1 - y0;
  if (fw < 24 || fh < 30) {
    return { poseOk: false, hint: 'Frame head & shoulders inside crop box' };
  }

  const scanX0 = x0 + Math.floor(fw * 0.12);
  const scanX1 = x0 + Math.floor(fw * 0.88);
  const scanY0 = y0 + Math.floor(fh * 0.1);
  const scanY1 = y0 + Math.floor(fh * 0.68);

  let skinCount = 0;
  let totalCount = 0;
  let sumNx = 0;
  let sumNy = 0;
  let leftSkin = 0;
  let rightSkin = 0;

  for (let y = scanY0; y <= scanY1; y += 2) {
    for (let x = scanX0; x <= scanX1; x += 2) {
      totalCount++;
      const p = (y * w + x) * 4;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];

      const Y = 0.299 * r + 0.587 * g + 0.114 * b;
      const cb = 128 - 0.1687 * r - 0.3313 * g + 0.5 * b;
      const cr = 128 + 0.5 * r - 0.4187 * g - 0.0813 * b;

      if (Y > 45 && cb >= 74 && cb <= 134 && cr >= 130 && cr <= 180) {
        skinCount++;
        const nx = (x - x0) / fw;
        const ny = (y - y0) / fh;
        sumNx += nx;
        sumNy += ny;
        if (nx < 0.5) leftSkin++;
        else rightSkin++;
      }
    }
  }

  if (totalCount === 0) return { poseOk: false, hint: 'Searching for subject...' };
  const ratio = skinCount / totalCount;

  if (ratio < 0.055) {
    return { poseOk: false, hint: 'Center face & shoulders in frame' };
  }
  if (ratio > 0.72) {
    return { poseOk: false, hint: 'Move slightly back to fit shoulders' };
  }

  const cx = sumNx / skinCount;
  const cy = sumNy / skinCount;

  if (cx < 0.39) return { poseOk: false, hint: 'Move slightly left to center face' };
  if (cx > 0.61) return { poseOk: false, hint: 'Move slightly right to center face' };
  if (cy < 0.22) return { poseOk: false, hint: 'Lower camera slightly for headroom' };
  if (cy > 0.56) return { poseOk: false, hint: 'Raise camera slightly toward eye level' };

  const symmetry = Math.min(leftSkin, rightSkin) / Math.max(1, Math.max(leftSkin, rightSkin));
  if (symmetry < 0.38) {
    return { poseOk: false, hint: 'Face camera straight ahead' };
  }

  return { poseOk: true, hint: 'Sharp & centered — holding steady...' };
}

function pointInPolygon(px: number, py: number, poly: Array<{ x: number; y: number }>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const intersect =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-7) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function distToPolygonEdge(px: number, py: number, poly: Array<{ x: number; y: number }>): number {
  let minSq = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const ax = poly[j].x;
    const ay = poly[j].y;
    const bx = poly[i].x;
    const by = poly[i].y;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy + 1e-7;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
    const cx = ax + t * dx;
    const cy = ay + t * dy;
    const dSq = (px - cx) * (px - cx) + (py - cy) * (py - cy);
    if (dSq < minSq) minSq = dSq;
  }
  return Math.sqrt(minSq);
}

function colorDist(
  r1: number,
  g1: number,
  b1: number,
  r2: number,
  g2: number,
  b2: number
): number {
  const y1 = 0.299 * r1 + 0.587 * g1 + 0.114 * b1;
  const cb1 = -0.169 * r1 - 0.331 * g1 + 0.5 * b1;
  const cr1 = 0.5 * r1 - 0.419 * g1 - 0.081 * b1;

  const y2 = 0.299 * r2 + 0.587 * g2 + 0.114 * b2;
  const cb2 = -0.169 * r2 - 0.331 * g2 + 0.5 * b2;
  const cr2 = 0.5 * r2 - 0.419 * g2 - 0.081 * b2;

  const dy = y1 - y2;
  const dcb = (cb1 - cb2) * 1.45;
  const dcr = (cr1 - cr2) * 1.45;
  return Math.sqrt(dy * dy + dcb * dcb + dcr * dcr);
}

class MinHeap {
  private nodes: Int32Array;
  private costs: Float32Array;
  private size = 0;

  constructor(capacity: number) {
    this.nodes = new Int32Array(capacity);
    this.costs = new Float32Array(capacity);
  }

  get empty(): boolean {
    return this.size === 0;
  }

  push(node: number, cost: number): void {
    let i = this.size++;
    if (i >= this.nodes.length) return;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.costs[parent] <= cost) break;
      this.nodes[i] = this.nodes[parent];
      this.costs[i] = this.costs[parent];
      i = parent;
    }
    this.nodes[i] = node;
    this.costs[i] = cost;
  }

  pop(): { node: number; cost: number } {
    const node = this.nodes[0];
    const cost = this.costs[0];
    const lastIdx = --this.size;
    if (lastIdx > 0) {
      const lNode = this.nodes[lastIdx];
      const lCost = this.costs[lastIdx];
      let i = 0;
      const half = lastIdx >> 1;
      while (i < half) {
        let child = (i << 1) + 1;
        const right = child + 1;
        if (right < lastIdx && this.costs[right] < this.costs[child]) {
          child = right;
        }
        if (this.costs[child] >= lCost) break;
        this.nodes[i] = this.nodes[child];
        this.costs[i] = this.costs[child];
        i = child;
      }
      this.nodes[i] = lNode;
      this.costs[i] = lCost;
    }
    return { node, cost };
  }
}

interface CroppedPortraitResult {
  canvas: HTMLCanvasElement;
  cropNorm: { x0: number; y0: number; w: number; h: number };
}

/**
 * Extracts a quad region directly to a clean portrait JPEG before background replacement,
 * so Gemini portrait analysis sees the exact 1.77 × 2.17 framing.
 */
export async function cropQuadToDataUrl(
  sourceDataUrl: string,
  quad: QuadPoints
): Promise<string> {
  const img = await loadImageElement(sourceDataUrl);
  const canvas = warpPerspectiveToCanvas(img, quad, PASSPORT_OUT_W, PASSPORT_OUT_H);
  return canvas.toDataURL('image/jpeg', 0.94);
}

/**
 * Fast local skin-cluster face detector so uploaded photos (without quad or before AI)
 * automatically frame cleanly around head & shoulders in 1.77 × 2.17 aspect ratio.
 */
function detectLocalFaceBounds(img: HTMLImageElement): BoundingBox | null {
  const sw = 160;
  const natW = img.naturalWidth || img.width || 800;
  const natH = img.naturalHeight || img.height || 1000;
  const sh = Math.max(80, Math.round((natH / natW) * sw));

  const c = document.createElement('canvas');
  c.width = sw;
  c.height = sh;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, sw, sh);
  const data = ctx.getImageData(0, 0, sw, sh).data;

  // Find skin pixels in upper 75% of photo
  const skinPts: Array<{ x: number; y: number }> = [];
  const yEnd = Math.floor(sh * 0.78);
  for (let y = Math.floor(sh * 0.04); y < yEnd; y++) {
    for (let x = Math.floor(sw * 0.08); x < Math.floor(sw * 0.92); x++) {
      const p = (y * sw + x) * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const Y = 0.299 * r + 0.587 * g + 0.114 * b;
      const cb = 128 - 0.1687 * r - 0.3313 * g + 0.5 * b;
      const cr = 128 + 0.5 * r - 0.4187 * g - 0.0813 * b;
      if (Y > 45 && cb >= 76 && cb <= 132 && cr >= 132 && cr <= 178) {
        skinPts.push({ x, y });
      }
    }
  }

  if (skinPts.length < 40) return null;

  // Find median center and discard outlier hands/arms far below/outside face cluster
  const xs = skinPts.map((p) => p.x).sort((a, b) => a - b);
  const ys = skinPts.map((p) => p.y).sort((a, b) => a - b);
  const medX = xs[Math.floor(xs.length * 0.5)];
  const q1Y = ys[Math.floor(ys.length * 0.25)];

  const facePts = skinPts.filter(
    (p) => Math.abs(p.x - medX) < sw * 0.26 && Math.abs(p.y - q1Y) < sh * 0.32
  );
  if (facePts.length < 25) return null;

  const fxs = facePts.map((p) => p.x).sort((a, b) => a - b);
  const fys = facePts.map((p) => p.y).sort((a, b) => a - b);
  const p05x = fxs[Math.floor(fxs.length * 0.05)];
  const p95x = fxs[Math.floor(fxs.length * 0.95)];
  const p05y = fys[Math.floor(fys.length * 0.05)];
  const p95y = fys[Math.floor(fys.length * 0.95)];

  const faceH = Math.max(18, p95y - p05y);
  const ymin = Math.max(20, Math.round(((p05y - faceH * 0.22) / sh) * 1000));
  const ymax = Math.min(900, Math.round((p95y / sh) * 1000));
  const xmin = Math.max(40, Math.round((p05x / sw) * 1000));
  const xmax = Math.min(960, Math.round((p95x / sw) * 1000));
  if (ymax - ymin < 80 || xmax - xmin < 60) return null;

  return { ymin, xmin, ymax, xmax };
}

/**
 * Crops the source portrait cleanly to 1.77 × 2.17 in aspect ratio centered around
 * the detected face box (AI or local skin detector) or camera frame quad.
 */
function buildCroppedPortraitCanvas(
  img: HTMLImageElement,
  quad: QuadPoints | null | undefined,
  faceBox: BoundingBox | null | undefined,
  zoom: number,
  offsetY: number
): CroppedPortraitResult {
  if (quad) {
    const base = warpPerspectiveToCanvas(img, quad, PASSPORT_OUT_W, PASSPORT_OUT_H);
    if (Math.abs(zoom - 1) < 0.01 && Math.abs(offsetY) < 0.005) {
      return { canvas: base, cropNorm: { x0: 0, y0: 0, w: 1, h: 1 } };
    }
    const zoomed = document.createElement('canvas');
    zoomed.width = PASSPORT_OUT_W;
    zoomed.height = PASSPORT_OUT_H;
    const zCtx = zoomed.getContext('2d', { willReadFrequently: true });
    if (!zCtx) return { canvas: base, cropNorm: { x0: 0, y0: 0, w: 1, h: 1 } };
    zCtx.fillStyle = '#ffffff';
    zCtx.fillRect(0, 0, PASSPORT_OUT_W, PASSPORT_OUT_H);
    const sw = PASSPORT_OUT_W / zoom;
    const sh = PASSPORT_OUT_H / zoom;
    const sx = Math.max(0, Math.min(PASSPORT_OUT_W - sw, (PASSPORT_OUT_W - sw) / 2));
    const sy = Math.max(
      0,
      Math.min(PASSPORT_OUT_H - sh, (PASSPORT_OUT_H - sh) / 2 + offsetY * PASSPORT_OUT_H)
    );
    zCtx.imageSmoothingEnabled = true;
    zCtx.imageSmoothingQuality = 'high';
    zCtx.drawImage(base, sx, sy, sw, sh, 0, 0, PASSPORT_OUT_W, PASSPORT_OUT_H);
    return {
      canvas: zoomed,
      cropNorm: {
        x0: sx / PASSPORT_OUT_W,
        y0: sy / PASSPORT_OUT_H,
        w: sw / PASSPORT_OUT_W,
        h: sh / PASSPORT_OUT_H,
      },
    };
  }

  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  const resolvedFace = faceBox ?? detectLocalFaceBounds(img);

  let cropH: number;
  let cropW: number;
  let centerX: number;
  let cropTop: number;

  if (resolvedFace) {
    const faceH = ((resolvedFace.ymax - resolvedFace.ymin) / 1000) * srcH;
    const faceCenterX = (((resolvedFace.xmin + resolvedFace.xmax) / 2) / 1000) * srcW;
    const faceTopY = (resolvedFace.ymin / 1000) * srcH;

    cropH = Math.min(srcH, Math.max(srcH * 0.36, (faceH / 0.52) / zoom));
    cropW = cropH * PASSPORT_ASPECT;
    if (cropW > srcW) {
      cropW = srcW;
      cropH = cropW / PASSPORT_ASPECT;
    }
    centerX = faceCenterX;
    cropTop = faceTopY - cropH * 0.12 + offsetY * cropH;
  } else {
    if (srcW / srcH > PASSPORT_ASPECT) {
      cropH = srcH / zoom;
      cropW = cropH * PASSPORT_ASPECT;
    } else {
      cropW = srcW / zoom;
      cropH = cropW / PASSPORT_ASPECT;
    }
    centerX = srcW / 2;
    cropTop = (srcH - cropH) / 2 + offsetY * cropH;
  }

  const sx = Math.max(0, Math.min(srcW - cropW, centerX - cropW / 2));
  const sy = Math.max(0, Math.min(srcH - cropH, cropTop));

  const out = document.createElement('canvas');
  out.width = PASSPORT_OUT_W;
  out.height = PASSPORT_OUT_H;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D context unavailable.');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, cropW, cropH, 0, 0, PASSPORT_OUT_W, PASSPORT_OUT_H);
  return {
    canvas: out,
    cropNorm: { x0: sx / srcW, y0: sy / srcH, w: cropW / srcW, h: cropH / srcH },
  };
}

/**
 * Multi-scale Geodesic Trimap Alpha Matting:
 * 1) Coarse geodesic Dijkstra segmentation on 265×325 grid with clothing & hair preservation.
 * 2) Returns coarse matte + faceBox bounds + background color samples for full-res refinement.
 */
function computeRealPortraitMatte(
  canvas: HTMLCanvasElement,
  analysis: PassportAnalyzeResponse | null,
  cropNorm: { x0: number; y0: number; w: number; h: number }
): {
  gw: number;
  gh: number;
  alpha: Float32Array;
  bgSamplesRgb: Array<[number, number, number]>;
  faceNorm: { fx0: number; fx1: number; fy0: number; fy1: number };
} {
  const gw = 265;
  const gh = 325;
  const n = gw * gh;

  const gridCanvas = document.createElement('canvas');
  gridCanvas.width = gw;
  gridCanvas.height = gh;
  const gCtx = gridCanvas.getContext('2d', { willReadFrequently: true });
  if (!gCtx) throw new Error('Grid context unavailable.');
  gCtx.drawImage(canvas, 0, 0, gw, gh);
  const gData = gCtx.getImageData(0, 0, gw, gh).data;

  // 1) Compute edge barrier map (Sobel luminance + chroma gradient)
  const edgeMap = new Float32Array(n);
  const lumGrid = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    lumGrid[i] = 0.299 * gData[p] + 0.587 * gData[p + 1] + 0.114 * gData[p + 2];
  }
  for (let y = 1; y < gh - 1; y++) {
    for (let x = 1; x < gw - 1; x++) {
      const i = y * gw + x;
      const gx = lumGrid[i + 1] - lumGrid[i - 1];
      const gy = lumGrid[i + gw] - lumGrid[i - gw];
      const pL = (i - 1) * 4;
      const pR = (i + 1) * 4;
      const pU = (i - gw) * 4;
      const pD = (i + gw) * 4;
      const cgx = colorDist(gData[pL], gData[pL + 1], gData[pL + 2], gData[pR], gData[pR + 1], gData[pR + 2]);
      const cgy = colorDist(gData[pU], gData[pU + 1], gData[pU + 2], gData[pD], gData[pD + 1], gData[pD + 2]);
      const mag = Math.hypot(gx, gy) * 0.55 + Math.hypot(cgx, cgy) * 0.9;
      edgeMap[i] = Math.min(1, mag / 50);
    }
  }

  // 2) Auto-detect skin region if Gemini faceBox isn't available yet
  let autoFx0 = 0.31;
  let autoFx1 = 0.69;
  let autoFy0 = 0.18;
  let autoFy1 = 0.56;
  if (!analysis?.faceBox) {
    let minSx = gw, maxSx = 0, minSy = gh, maxSy = 0, cnt = 0;
    for (let y = Math.floor(gh * 0.1); y < Math.floor(gh * 0.64); y++) {
      for (let x = Math.floor(gw * 0.18); x < Math.floor(gw * 0.82); x++) {
        const p = (y * gw + x) * 4;
        const r = gData[p], g = gData[p + 1], b = gData[p + 2];
        const Y = 0.299 * r + 0.587 * g + 0.114 * b;
        const cb = 128 - 0.1687 * r - 0.3313 * g + 0.5 * b;
        const cr = 128 + 0.5 * r - 0.4187 * g - 0.0813 * b;
        if (Y > 50 && cb >= 76 && cb <= 132 && cr >= 132 && cr <= 178) {
          cnt++;
          if (x < minSx) minSx = x;
          if (x > maxSx) maxSx = x;
          if (y < minSy) minSy = y;
          if (y > maxSy) maxSy = y;
        }
      }
    }
    if (cnt > 100) {
      autoFx0 = Math.max(0.18, minSx / gw);
      autoFx1 = Math.min(0.82, maxSx / gw);
      autoFy0 = Math.max(0.1, minSy / gh);
      autoFy1 = Math.min(0.65, maxSy / gh);
    }
  }

  const rawFace = analysis?.faceBox;
  const fx0 = rawFace ? (rawFace.xmin / 1000 - cropNorm.x0) / cropNorm.w : autoFx0;
  const fx1 = rawFace ? (rawFace.xmax / 1000 - cropNorm.x0) / cropNorm.w : autoFx1;
  const fy0 = rawFace ? (rawFace.ymin / 1000 - cropNorm.y0) / cropNorm.h : autoFy0;
  const fy1 = rawFace ? (rawFace.ymax / 1000 - cropNorm.y0) / cropNorm.h : autoFy1;

  const faceCx = Math.max(0.25, Math.min(0.75, (fx0 + fx1) * 0.5));
  const faceW = Math.max(0.18, Math.min(0.56, fx1 - fx0));
  const faceH = Math.max(0.22, Math.min(0.58, fy1 - fy0));

  const hasOutline = Boolean(analysis?.subjectOutline && analysis.subjectOutline.length >= 8);
  const polyGrid = hasOutline
    ? analysis!.subjectOutline.map((p) => ({
        x: Math.max(-0.1, Math.min(1.1, (p.x / 1000 - cropNorm.x0) / cropNorm.w)) * gw,
        y: Math.max(-0.1, Math.min(1.1, (p.y / 1000 - cropNorm.y0) / cropNorm.h)) * gh,
      }))
    : null;

  // 3) Collect wall background color clusters from top & upper-side perimeter
  const bgSamplesRgb: Array<[number, number, number]> = [];
  for (let x = 2; x < gw - 2; x += 4) {
    const pTop = (2 * gw + x) * 4;
    bgSamplesRgb.push([gData[pTop], gData[pTop + 1], gData[pTop + 2]]);
  }
  for (let y = 6; y < Math.floor(gh * 0.68); y += 4) {
    const pL = (y * gw + 2) * 4;
    const pR = (y * gw + gw - 3) * 4;
    bgSamplesRgb.push([gData[pL], gData[pL + 1], gData[pL + 2]]);
    bgSamplesRgb.push([gData[pR], gData[pR + 1], gData[pR + 2]]);
  }

  const bgClusters: Array<[number, number, number]> = [];
  for (const s of bgSamplesRgb) {
    if (!bgClusters.some((c) => colorDist(c[0], c[1], c[2], s[0], s[1], s[2]) < 22)) {
      bgClusters.push(s);
      if (bgClusters.length >= 14) break;
    }
  }

  const distToBgColor = (idx: number): number => {
    const p = idx * 4;
    const r = gData[p], g = gData[p + 1], b = gData[p + 2];
    let minD = 255;
    for (const c of bgClusters) {
      const d = colorDist(r, g, b, c[0], c[1], c[2]);
      if (d < minD) minD = d;
    }
    return minD;
  };

  // Sample chest/clothing color below chin so shoulders/collar/shirt are preserved reliably
  const chestClusters: Array<[number, number, number]> = [];
  const chestY0 = Math.min(gh - 12, Math.floor((fy1 + faceH * 0.25) * gh));
  const chestY1 = Math.min(gh - 4, Math.floor(gh * 0.94));
  const chestX0 = Math.max(4, Math.floor((faceCx - faceW * 0.35) * gw));
  const chestX1 = Math.min(gw - 5, Math.floor((faceCx + faceW * 0.35) * gw));
  for (let y = chestY0; y <= chestY1; y += 5) {
    for (let x = chestX0; x <= chestX1; x += 6) {
      const p = (y * gw + x) * 4;
      const sample: [number, number, number] = [gData[p], gData[p + 1], gData[p + 2]];
      if (!chestClusters.some((c) => colorDist(c[0], c[1], c[2], sample[0], sample[1], sample[2]) < 24)) {
        chestClusters.push(sample);
        if (chestClusters.length >= 8) break;
      }
    }
    if (chestClusters.length >= 8) break;
  }

  const distToChestColor = (idx: number): number => {
    if (chestClusters.length === 0) return 255;
    const p = idx * 4;
    const r = gData[p], g = gData[p + 1], b = gData[p + 2];
    let minD = 255;
    for (const c of chestClusters) {
      const d = colorDist(r, g, b, c[0], c[1], c[2]);
      if (d < minD) minD = d;
    }
    return minD;
  };

  // 4) Seed Foreground (1) and Background (2)
  const trimap = new Uint8Array(n);
  const distBg = new Float32Array(n).fill(1e9);
  const distFg = new Float32Array(n).fill(1e9);
  const bgHeap = new MinHeap(n * 2);
  const fgHeap = new MinHeap(n * 2);

  for (let x = 0; x < gw; x++) {
    for (const y of [0, 1]) {
      const idx = y * gw + x;
      if (Math.abs(x / gw - faceCx) > faceW * 0.42 || y / gh < fy0 - 0.04) {
        trimap[idx] = 2;
        distBg[idx] = 0;
        bgHeap.push(idx, 0);
      }
    }
  }
  for (let y = 2; y < Math.floor(gh * 0.76); y++) {
    for (const x of [0, 1, gw - 2, gw - 1]) {
      const idx = y * gw + x;
      trimap[idx] = 2;
      distBg[idx] = 0;
      bgHeap.push(idx, 0);
    }
  }

  if (polyGrid) {
    for (let y = 3; y < Math.floor(gh * 0.88); y += 2) {
      for (let x = 3; x < gw - 3; x += 2) {
        const idx = y * gw + x;
        if (trimap[idx] !== 0) continue;
        const inside = pointInPolygon(x, y, polyGrid);
        const sd = inside ? distToPolygonEdge(x, y, polyGrid) : -distToPolygonEdge(x, y, polyGrid);
        if (sd <= -18 || (sd <= -9 && distToBgColor(idx) < 42)) {
          trimap[idx] = 2;
          distBg[idx] = 0;
          bgHeap.push(idx, 0);
        } else if (sd >= 12) {
          trimap[idx] = 1;
          distFg[idx] = 0;
          fgHeap.push(idx, 0);
        }
      }
    }
  }

  const faceCy = (fy0 + fy1) * 0.5;
  const coreRx = faceW * 0.37 * gw;
  const coreRy = faceH * 0.44 * gh;
  const torsoTop = Math.min(gh - 12, Math.floor((fy1 + 0.06) * gh));

  for (let y = 2; y < gh; y++) {
    for (let x = 2; x < gw - 2; x++) {
      const idx = y * gw + x;
      if (trimap[idx] === 2) continue;

      const dx = (x - faceCx * gw) / Math.max(8, coreRx);
      const dy = (y - faceCy * gh) / Math.max(10, coreRy);
      const inFaceCore = dx * dx + dy * dy <= 0.88;

      const inNeckChest =
        y >= Math.floor(fy1 * gh - 4) &&
        y < torsoTop + 26 &&
        Math.abs(x - faceCx * gw) <= faceW * 0.28 * gw;

      const inTorsoClothing =
        y >= Math.floor(gh * 0.78) &&
        Math.abs(x - faceCx * gw) <= gw * 0.36 &&
        (distToChestColor(idx) < 28 || distToBgColor(idx) > 22);

      const inHairCrown =
        y >= Math.floor(Math.max(4, (fy0 - faceH * 0.28) * gh)) &&
        y <= Math.floor((fy0 + faceH * 0.16) * gh) &&
        Math.abs(x - faceCx * gw) <= faceW * 0.4 * gw &&
        distToBgColor(idx) > 22;

      if (inFaceCore || inNeckChest || inTorsoClothing || inHairCrown) {
        trimap[idx] = 1;
        distFg[idx] = 0;
        fgHeap.push(idx, 0);
      }
    }
  }

  const runDijkstra = (heap: MinHeap, distArr: Float32Array, blockLabel: number, isBg: boolean) => {
    const dirs = [-1, 1, -gw, gw];
    while (!heap.empty) {
      const { node, cost } = heap.pop();
      if (cost > distArr[node]) continue;

      const x = node % gw;
      const y = (node - x) / gw;
      const pNode = node * 4;
      const r0 = gData[pNode], g0 = gData[pNode + 1], b0 = gData[pNode + 2];

      for (let d = 0; d < 4; d++) {
        if (d === 0 && x === 0) continue;
        if (d === 1 && x === gw - 1) continue;
        if (d === 2 && y === 0) continue;
        if (d === 3 && y === gh - 1) continue;

        const nb = node + dirs[d];
        if (trimap[nb] === blockLabel) continue;

        const pNb = nb * 4;
        const cJump = colorDist(r0, g0, b0, gData[pNb], gData[pNb + 1], gData[pNb + 2]);
        const wallBias = isBg ? Math.max(0, distToBgColor(nb) - 18) * 0.4 : 0;
        const step = 0.55 + cJump * 0.85 + edgeMap[nb] * 38 + wallBias;
        const nextCost = cost + step;

        if (nextCost < distArr[nb]) {
          distArr[nb] = nextCost;
          heap.push(nb, nextCost);
        }
      }
    }
  };

  runDijkstra(bgHeap, distBg, 1, true);
  runDijkstra(fgHeap, distFg, 2, false);

  const rawAlpha = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (trimap[i] === 1) {
      rawAlpha[i] = 1;
    } else if (trimap[i] === 2) {
      rawAlpha[i] = 0;
    } else {
      const db = distBg[i];
      const df = distFg[i];
      const ratio = db / (db + df + 1e-5);
      const a = Math.max(0, Math.min(1, (ratio - 0.42) / 0.16));
      rawAlpha[i] = a * a * (3 - 2 * a);
    }
  }

  // Keep connected foreground region from face center
  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qHead = 0, qTail = 0;
  const seedCenter =
    Math.max(1, Math.min(gh - 2, Math.floor(faceCy * gh))) * gw +
    Math.max(1, Math.min(gw - 2, Math.floor(faceCx * gw)));
  visited[seedCenter] = 1;
  queue[qTail++] = seedCenter;
  while (qHead < qTail) {
    const curr = queue[qHead++];
    const x = curr % gw;
    const y = (curr - x) / gw;
    if (x > 0 && !visited[curr - 1] && rawAlpha[curr - 1] > 0.15) {
      visited[curr - 1] = 1;
      queue[qTail++] = curr - 1;
    }
    if (x < gw - 1 && !visited[curr + 1] && rawAlpha[curr + 1] > 0.15) {
      visited[curr + 1] = 1;
      queue[qTail++] = curr + 1;
    }
    if (y > 0 && !visited[curr - gw] && rawAlpha[curr - gw] > 0.15) {
      visited[curr - gw] = 1;
      queue[qTail++] = curr - gw;
    }
    if (y < gh - 1 && !visited[curr + gw] && rawAlpha[curr + gw] > 0.15) {
      visited[curr + gw] = 1;
      queue[qTail++] = curr + gw;
    }
  }
  for (let i = 0; i < n; i++) {
    if (!visited[i]) rawAlpha[i] = 0;
  }

  // Gentle 3x3 boundary feather
  const smoothAlpha = new Float32Array(n);
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      const idx = y * gw + x;
      const cur = rawAlpha[idx];
      if (cur === 0 || cur === 1) {
        let allSame = true;
        for (let dy = -1; dy <= 1 && allSame; dy++) {
          const yy = Math.max(0, Math.min(gh - 1, y + dy));
          for (let dx = -1; dx <= 1; dx++) {
            const xx = Math.max(0, Math.min(gw - 1, x + dx));
            if (Math.abs(rawAlpha[yy * gw + xx] - cur) > 0.05) {
              allSame = false;
              break;
            }
          }
        }
        if (allSame) {
          smoothAlpha[idx] = cur;
          continue;
        }
      }
      let sum = 0;
      let cnt = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = Math.max(0, Math.min(gh - 1, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const xx = Math.max(0, Math.min(gw - 1, x + dx));
          sum += rawAlpha[yy * gw + xx];
          cnt++;
        }
      }
      smoothAlpha[idx] = sum / cnt;
    }
  }

  const finalWallSamples: Array<[number, number, number]> = [];
  for (let i = 0; i < n; i += 8) {
    if (smoothAlpha[i] < 0.02) {
      const p = i * 4;
      finalWallSamples.push([gData[p], gData[p + 1], gData[p + 2]]);
      if (finalWallSamples.length >= 32) break;
    }
  }

  return {
    gw,
    gh,
    alpha: smoothAlpha,
    bgSamplesRgb: finalWallSamples.length > 0 ? finalWallSamples : bgClusters,
    faceNorm: { fx0, fx1, fy0, fy1 },
  };
}

/**
 * Full-resolution joint color bilateral alpha refinement on the transition band,
 * snapping the cutout edge tightly to hair, ears, glasses, and shirt collar at 500 DPI.
 */
function refineAlphaAtFullRes(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  gridAlpha: Float32Array,
  gw: number,
  gh: number
): Float32Array {
  const n = w * h;
  const baseAlpha = new Float32Array(n);

  for (let y = 0; y < h; y++) {
    const fy = (y / (h - 1)) * (gh - 1);
    const y0 = Math.floor(fy);
    const y1 = Math.min(gh - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = (x / (w - 1)) * (gw - 1);
      const x0 = Math.floor(fx);
      const x1 = Math.min(gw - 1, x0 + 1);
      const wx = fx - x0;
      const a00 = gridAlpha[y0 * gw + x0];
      const a10 = gridAlpha[y0 * gw + x1];
      const a01 = gridAlpha[y1 * gw + x0];
      const a11 = gridAlpha[y1 * gw + x1];
      baseAlpha[y * w + x] = (a00 + (a10 - a00) * wx) * (1 - wy) + (a01 + (a11 - a01) * wx) * wy;
    }
  }

  const refined = new Float32Array(baseAlpha);
  const inv2SigmaColorSq = 1 / (2 * 24 * 24);

  for (let y = 4; y < h - 4; y++) {
    for (let x = 4; x < w - 4; x++) {
      const p = y * w + x;
      const a0 = baseAlpha[p];
      if (a0 <= 0.015 || a0 >= 0.985) continue;

      const i0 = p * 4;
      const r0 = data[i0];
      const g0 = data[i0 + 1];
      const b0 = data[i0 + 2];

      let wSum = 0;
      let aSum = 0;
      for (let dy = -4; dy <= 4; dy += 2) {
        const yy = y + dy;
        for (let dx = -4; dx <= 4; dx += 2) {
          const xx = x + dx;
          const np = yy * w + xx;
          const ni = np * 4;
          const dr = data[ni] - r0;
          const dg = data[ni + 1] - g0;
          const db = data[ni + 2] - b0;
          const cDistSq = dr * dr + dg * dg + db * db;
          const weight = Math.exp(-cDistSq * inv2SigmaColorSq);
          wSum += weight;
          aSum += weight * baseAlpha[np];
        }
      }

      if (wSum > 0) {
        const edgeAlpha = aSum / wSum;
        // S-curve contrast sharpen slightly so hair/collar edges are crisp, never blurry
        const sharpened = Math.max(0, Math.min(1, (edgeAlpha - 0.14) / 0.72));
        refined[p] = sharpened * sharpened * (3 - 2 * sharpened);
      }
    }
  }

  return refined;
}

/**
 * Separable edge-preserving bilateral skin smoother on full-res RGB buffer (~25 ms),
 * smoothing harsh pores/blotches while leaving eyes, brows, lashes, lips, and hair crisp.
 */
function buildSeparableSmoothLayer(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  alphaFull: Float32Array
): { sr: Float32Array; sg: Float32Array; sb: Float32Array } {
  const n = w * h;
  const tmpR = new Float32Array(n);
  const tmpG = new Float32Array(n);
  const tmpB = new Float32Array(n);
  const sr = new Float32Array(n);
  const sg = new Float32Array(n);
  const sb = new Float32Array(n);

  const radius = 5;
  const inv2Sigma = 1 / (2 * 22 * 22);

  // Horizontal pass (only on foreground pixels)
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const p = row + x;
      const i = p * 4;
      const r0 = data[i], g0 = data[i + 1], b0 = data[i + 2];
      if (alphaFull[p] < 0.25) {
        tmpR[p] = r0;
        tmpG[p] = g0;
        tmpB[p] = b0;
        continue;
      }

      let wSum = 1;
      let sumR = r0;
      let sumG = g0;
      let sumB = b0;
      const xStart = Math.max(0, x - radius);
      const xEnd = Math.min(w - 1, x + radius);
      for (let xx = xStart; xx <= xEnd; xx += 2) {
        if (xx === x) continue;
        const np = row + xx;
        const ni = np * 4;
        const dr = data[ni] - r0;
        const dg = data[ni + 1] - g0;
        const db = data[ni + 2] - b0;
        const wt = Math.exp(-(dr * dr + dg * dg + db * db) * inv2Sigma);
        wSum += wt;
        sumR += wt * data[ni];
        sumG += wt * data[ni + 1];
        sumB += wt * data[ni + 2];
      }
      tmpR[p] = sumR / wSum;
      tmpG[p] = sumG / wSum;
      tmpB[p] = sumB / wSum;
    }
  }

  // Vertical pass
  for (let y = 0; y < h; y++) {
    const yStart = Math.max(0, y - radius);
    const yEnd = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const r0 = tmpR[p], g0 = tmpG[p], b0 = tmpB[p];
      if (alphaFull[p] < 0.25) {
        sr[p] = r0;
        sg[p] = g0;
        sb[p] = b0;
        continue;
      }

      let wSum = 1;
      let sumR = r0;
      let sumG = g0;
      let sumB = b0;
      for (let yy = yStart; yy <= yEnd; yy += 2) {
        if (yy === y) continue;
        const np = yy * w + x;
        const dr = tmpR[np] - r0;
        const dg = tmpG[np] - g0;
        const db = tmpB[np] - b0;
        const wt = Math.exp(-(dr * dr + dg * dg + db * db) * inv2Sigma);
        wSum += wt;
        sumR += wt * tmpR[np];
        sumG += wt * tmpG[np];
        sumB += wt * tmpB[np];
      }
      sr[p] = sumR / wSum;
      sg[p] = sumG / wSum;
      sb[p] = sumB / wSum;
    }
  }

  return { sr, sg, sb };
}

/**
 * Measures face illumination asymmetry & color balance inside the face region
 * so pro studio fill-light equalizes side shadows and neutralizes indoor color casts.
 */
function analyzeFaceLighting(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  faceNorm: { fx0: number; fx1: number; fy0: number; fy1: number }
): {
  avgSkinLum: number;
  leftRightDelta: number;
  autoWarmCast: number;
  faceCxPx: number;
  faceCyPx: number;
  faceWpx: number;
} {
  const x0 = Math.max(0, Math.floor(faceNorm.fx0 * w));
  const x1 = Math.min(w - 1, Math.ceil(faceNorm.fx1 * w));
  const y0 = Math.max(0, Math.floor(faceNorm.fy0 * h));
  const y1 = Math.min(h - 1, Math.ceil(faceNorm.fy1 * h));
  const cx = (x0 + x1) * 0.5;
  const cy = (y0 + y1) * 0.5;

  let leftSum = 0, leftCnt = 0;
  let rightSum = 0, rightCnt = 0;
  let lumSum = 0, cbSum = 0, crSum = 0, skinCnt = 0;

  for (let y = y0; y <= y1; y += 3) {
    for (let x = x0; x <= x1; x += 3) {
      const i = (y * w + x) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const Y = 0.299 * r + 0.587 * g + 0.114 * b;
      const cb = 128 - 0.1687 * r - 0.3313 * g + 0.5 * b;
      const cr = 128 + 0.5 * r - 0.4187 * g - 0.0813 * b;
      if (Y > 45 && cb >= 76 && cb <= 132 && cr >= 132 && cr <= 178) {
        skinCnt++;
        lumSum += Y;
        cbSum += cb;
        crSum += cr;
        if (x < cx) {
          leftSum += Y;
          leftCnt++;
        } else {
          rightSum += Y;
          rightCnt++;
        }
      }
    }
  }

  const avgSkinLum = skinCnt > 0 ? lumSum / skinCnt : 138;
  const leftAvg = leftCnt > 0 ? leftSum / leftCnt : avgSkinLum;
  const rightAvg = rightCnt > 0 ? rightSum / rightCnt : avgSkinLum;
  const leftRightDelta = Math.max(-28, Math.min(28, rightAvg - leftAvg));

  // Ideal healthy studio skin Cb ~ 112, Cr ~ 146; compute gentle cast offset
  const avgCb = skinCnt > 0 ? cbSum / skinCnt : 112;
  const autoWarmCast = Math.max(-14, Math.min(14, (112 - avgCb) * 0.65));

  return {
    avgSkinLum,
    leftRightDelta,
    autoWarmCast,
    faceCxPx: cx,
    faceCyPx: cy,
    faceWpx: Math.max(80, x1 - x0),
  };
}

/**
 * Generates a pro-studio passport portrait (1.77 × 2.17 in):
 * - Removes original room/wall background cleanly with multi-scale geodesic matting + full-res bilateral edge snapping
 * - Applies studio softbox directional fill-light, auto skin tone balance, specular shine roll-off,
 *   and skin-masked edge-preserving retouching (preserving exact facial identity & sharp eyes/hair)
 * - Composites onto a smooth, dithered studio backdrop
 */
export async function processPassportPortrait(
  sourceDataUrl: string,
  options: PassportProcessOptions
): Promise<string> {
  const img = await loadImageElement(sourceDataUrl);
  const zoom = options.zoom ?? 1.0;
  const offsetY = options.offsetY ?? 0;
  const detailStrength = options.detailStrength ?? 0.36;
  const retouchStrength = options.retouchStrength ?? 0.55;
  const brightnessOffset = options.brightnessOffset ?? 0;

  const analysis = options.analysis ?? null;
  const { canvas, cropNorm } = buildCroppedPortraitCanvas(
    img,
    options.quad,
    options.quad ? null : analysis?.faceBox,
    zoom,
    offsetY
  );
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D context unavailable.');

  const w = canvas.width;
  const h = canvas.height;
  const imageData = ctx.getImageData(0, 0, w, h);
  const data = imageData.data;

  // 1) Multi-scale geodesic matting + full-resolution joint color bilateral alpha refinement
  const { gw, gh, alpha: gridAlpha, bgSamplesRgb, faceNorm } = computeRealPortraitMatte(
    canvas,
    analysis,
    cropNorm
  );
  const alphaFull = refineAlphaAtFullRes(data, w, h, gridAlpha, gw, gh);

  // Average background tint for hair-edge color decontamination
  let avgWallR = 200, avgWallG = 200, avgWallB = 200;
  if (bgSamplesRgb.length > 0) {
    let sr = 0, sg = 0, sb = 0;
    for (const c of bgSamplesRgb) {
      sr += c[0];
      sg += c[1];
      sb += c[2];
    }
    avgWallR = sr / bgSamplesRgb.length;
    avgWallG = sg / bgSamplesRgb.length;
    avgWallB = sb / bgSamplesRgb.length;
  }

  // 2) Analyze facial lighting & build edge-preserving studio skin-retouch layer
  const faceLight = analyzeFaceLighting(data, w, h, faceNorm);
  const { sr: smoothR, sg: smoothG, sb: smoothB } = buildSeparableSmoothLayer(data, w, h, alphaFull);

  const lumOrig = new Float32Array(w * h);
  for (let p = 0; p < w * h; p++) {
    const i = p * 4;
    lumOrig[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }

  // Target bright, even studio exposure (~148 skin lum) + user brightness offset
  const autoExpDelta = Math.max(-6, Math.min(24, (148 - faceLight.avgSkinLum) * 0.42));
  const expBoost = (analysis?.exposureDelta ?? autoExpDelta) + brightnessOffset;
  const warmCast = analysis?.warmCast ?? faceLight.autoWarmCast;
  const rWb = -warmCast * 0.42;
  const bWb = warmCast * 0.52;

  const palette = analysis?.promptBg ?? resolvePromptPaletteFallback(options.bgPrompt, options.bgColor);
  const isBw = options.colorMode === 'bw';

  for (let y = 0; y < h; y++) {
    const ny = (y / h - 0.36) / 0.66;

    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const i = p * 4;
      const alpha = alphaFull[p];

      // Studio softbox backdrop gradient + subtle pseudo-random dither (prevents banding)
      const nx = (x / w - 0.5) / 0.56;
      const radial = Math.min(1, Math.sqrt(nx * nx + ny * ny));
      const dither = (((x * 37 + y * 17) & 3) - 1.5) * 0.32;
      const bgR = Math.max(0, Math.min(255, palette.centerRgb[0] + (palette.edgeRgb[0] - palette.centerRgb[0]) * radial + dither));
      const bgG = Math.max(0, Math.min(255, palette.centerRgb[1] + (palette.edgeRgb[1] - palette.centerRgb[1]) * radial + dither));
      const bgB = Math.max(0, Math.min(255, palette.centerRgb[2] + (palette.edgeRgb[2] - palette.centerRgb[2]) * radial + dither));

      if (alpha <= 0.015) {
        data[i] = (bgR + 0.5) | 0;
        data[i + 1] = (bgG + 0.5) | 0;
        data[i + 2] = (bgB + 0.5) | 0;
        data[i + 3] = 255;
        continue;
      }

      let r = data[i];
      let g = data[i + 1];
      let b = data[i + 2];

      // Decontaminate semi-transparent hair/collar edge from original room/wall color spill
      if (alpha < 0.88 && alpha > 0.14) {
        const inv = 1 / Math.max(0.35, alpha);
        r = Math.max(0, Math.min(255, avgWallR + (r - avgWallR) * inv));
        g = Math.max(0, Math.min(255, avgWallG + (g - avgWallG) * inv));
        b = Math.max(0, Math.min(255, avgWallB + (b - avgWallB) * inv));
      }

      // Compute smooth skin probability + local edge damping (never blur eyes, brows, lashes, lips, or hair!)
      const curLum = lumOrig[p];
      let skinWeight = 0;
      if (retouchStrength > 0.01 && x > 0 && x < w - 1 && y > 0 && y < h - 1 && alpha > 0.75) {
        const cb = 128 - 0.1687 * r - 0.3313 * g + 0.5 * b;
        const cr = 128 + 0.5 * r - 0.4187 * g - 0.0813 * b;
        if (curLum > 55 && cb >= 76 && cb <= 132 && cr >= 132 && cr <= 178) {
          const edgeMag =
            Math.abs(lumOrig[p + 1] - lumOrig[p - 1]) +
            Math.abs(lumOrig[p + w] - lumOrig[p - w]);
          const edgeKeep = Math.max(0, 1 - edgeMag / 48);
          skinWeight = retouchStrength * edgeKeep * 0.72;
        }
      }

      if (skinWeight > 0.02) {
        r = r * (1 - skinWeight) + smoothR[p] * skinWeight;
        g = g * (1 - skinWeight) + smoothG[p] * skinWeight;
        b = b * (1 - skinWeight) + smoothB[p] * skinWeight;
      }

      // Directional studio softbox fill light (balances left-vs-right facial shadow)
      const sideFactor = Math.max(-1, Math.min(1, (x - faceLight.faceCxPx) / faceLight.faceWpx));
      const sideFill =
        faceLight.leftRightDelta > 0
          ? Math.max(0, -sideFactor) * faceLight.leftRightDelta * 0.55
          : Math.max(0, sideFactor) * -faceLight.leftRightDelta * 0.55;

      // White balance + softbox fill + shadow fill + highlight shine roll-off
      r += rWb;
      b += bWb;

      const shadowFill = curLum < 126 ? (1 - curLum / 126) * (10 + Math.max(0, expBoost) * 0.48) : 0;
      const shineRoll = skinWeight > 0.1 && curLum > 222 ? -(curLum - 222) * 0.35 : 0;
      const shift = expBoost + shadowFill + sideFill + shineRoll;

      // Gentle pro-studio S-curve tone lift
      r = (r - 128) * 1.07 + 128 + shift;
      g = (g - 128) * 1.07 + 128 + shift;
      b = (b - 128) * 1.07 + 128 + shift;

      // Crisp eye/hair/collar micro-clarity (suppressed on smooth skin so retouch stays clean)
      if (x > 0 && x < w - 1 && y > 0 && y < h - 1 && alpha > 0.65) {
        const avgNeighbor =
          (lumOrig[p - w] + lumOrig[p + w] + lumOrig[p - 1] + lumOrig[p + 1]) * 0.25;
        const localSharpness = detailStrength * (1 - skinWeight * 0.75);
        const deltaLum = (curLum - avgNeighbor) * localSharpness;
        r += deltaLum;
        g += deltaLum;
        b += deltaLum;
      }

      r = r < 0 ? 0 : r > 255 ? 255 : r;
      g = g < 0 ? 0 : g > 255 ? 255 : g;
      b = b < 0 ? 0 : b > 255 ? 255 : b;

      // Ultra-subtle studio backdrop ambient edge wrap on outermost hair fringe
      if (alpha < 0.72) {
        const wrap = (1 - alpha / 0.72) * 0.12;
        r = r * (1 - wrap) + bgR * wrap;
        g = g * (1 - wrap) + bgG * wrap;
        b = b * (1 - wrap) + bgB * wrap;
      }

      if (isBw) {
        const gray = 0.299 * r + 0.587 * g + 0.114 * b;
        r = gray;
        g = gray;
        b = gray;
      }

      data[i] = (r * alpha + bgR * (1 - alpha) + 0.5) | 0;
      data[i + 1] = (g * alpha + bgG * (1 - alpha) + 0.5) | 0;
      data[i + 2] = (b * alpha + bgB * (1 - alpha) + 0.5) | 0;
      data[i + 3] = 255;
    }
  }

  ctx.putImageData(imageData, 0, 0);
  return canvas.toDataURL('image/jpeg', 0.95);
}

/**
 * Composites requested number of 1.77 × 2.17 in passport photos onto a 200 DPI A4 sheet
 * with light white spacing and solid black borders around each copy.
 */
export async function renderPassportA4SheetImage(
  singlePassportDataUrl: string,
  copies: number
): Promise<string> {
  const img = await loadImageElement(singlePassportDataUrl);

  const pageW = 1654; // 200 DPI A4 width (210mm)
  const pageH = 2339; // 200 DPI A4 height (297mm)
  const pxPerMm = pageW / 210;

  const canvas = document.createElement('canvas');
  canvas.width = pageW;
  canvas.height = pageH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable.');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, pageW, pageH);

  const count = Math.max(1, Math.min(20, Math.round(copies)));
  const cols = 4;
  const rowsUsed = Math.ceil(count / cols);

  const photoW = PASSPORT_WIDTH_MM * pxPerMm;
  const photoH = PASSPORT_HEIGHT_MM * pxPerMm;
  const gapMm = rowsUsed >= 5 ? 3.4 : 4.6;
  const gapPx = gapMm * pxPerMm;

  const actualCols = Math.min(cols, count);
  const gridW = actualCols * photoW + (actualCols - 1) * gapPx;
  const gridH = rowsUsed * photoH + (rowsUsed - 1) * gapPx;

  const startX = (pageW - gridW) / 2;
  const startY = rowsUsed >= 5 ? (pageH - gridH) / 2 : Math.max(12 * pxPerMm, (pageH - gridH) * 0.25);

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const borderPx = Math.max(2.5, 0.38 * pxPerMm);

  for (let i = 0; i < count; i++) {
    const row = Math.floor(i / cols);
    const col = i % cols;
    const x = startX + col * (photoW + gapPx);
    const y = startY + row * (photoH + gapPx);

    ctx.drawImage(img, x, y, photoW, photoH);
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = borderPx;
    ctx.strokeRect(x, y, photoW, photoH);
  }

  return canvas.toDataURL('image/jpeg', 0.94);
}
