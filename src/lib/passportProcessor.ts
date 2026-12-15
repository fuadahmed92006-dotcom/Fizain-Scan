import type {
  BoundingBox,
  ColorMode,
  PassportAnalyzeResponse,
  PassportBgColor,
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
    centerRgb: [110, 194, 238],
    edgeRgb: [86, 172, 222],
    hex: '#66BBE8',
  },
  blue: {
    label: 'Blue',
    centerRgb: [33, 88, 204],
    edgeRgb: [22, 66, 168],
    hex: '#1D4ED8',
  },
  white: {
    label: 'White',
    centerRgb: [255, 255, 255],
    edgeRgb: [255, 255, 255],
    hex: '#FFFFFF',
  },
};

export interface PassportProcessOptions {
  bgColor: PassportBgColor;
  quad?: QuadPoints | null;
  analysis?: PassportAnalyzeResponse | null;
  zoom?: number;
  offsetY?: number;
  detailStrength?: number;
  brightnessOffset?: number;
  colorMode?: ColorMode;
}

const DEFAULT_PORTRAIT_POLYGON: Array<{ x: number; y: number }> = [
  { x: 500, y: 120 },
  { x: 615, y: 145 },
  { x: 690, y: 245 },
  { x: 705, y: 380 },
  { x: 660, y: 505 },
  { x: 625, y: 590 },
  { x: 785, y: 695 },
  { x: 915, y: 830 },
  { x: 960, y: 998 },
  { x: 40, y: 998 },
  { x: 85, y: 830 },
  { x: 215, y: 695 },
  { x: 375, y: 590 },
  { x: 340, y: 505 },
  { x: 295, y: 380 },
  { x: 310, y: 245 },
  { x: 385, y: 145 },
];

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

function colorDistanceYCbCr(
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
 * Crops the source portrait cleanly to 1.77 × 2.17 in aspect ratio centered around
 * the detected face box (if available) or camera frame quad, preserving natural proportions.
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

  // Determine exact 1.77:2.17 crop window in source coordinates
  let cropH: number;
  let cropW: number;
  let centerX: number;
  let cropTop: number;

  if (faceBox) {
    const faceH = ((faceBox.ymax - faceBox.ymin) / 1000) * srcH;
    const faceCenterX = (((faceBox.xmin + faceBox.xmax) / 2) / 1000) * srcW;
    const faceTopY = (faceBox.ymin / 1000) * srcH;

    // Passport standard: head covers ~56% of frame height, ~11% headroom above hair
    cropH = Math.min(srcH, Math.max(srcH * 0.42, (faceH / 0.56) / zoom));
    cropW = cropH * PASSPORT_ASPECT;
    if (cropW > srcW) {
      cropW = srcW;
      cropH = cropW / PASSPORT_ASPECT;
    }
    centerX = faceCenterX;
    cropTop = faceTopY - cropH * 0.11 + offsetY * cropH;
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
 * Applies studio lighting, detail sharpening, and background replacement to a captured portrait
 * strictly WITHOUT altering the person's facial features.
 */
export async function processPassportPortrait(
  sourceDataUrl: string,
  options: PassportProcessOptions
): Promise<string> {
  const img = await loadImageElement(sourceDataUrl);
  const zoom = options.zoom ?? 1.0;
  const offsetY = options.offsetY ?? 0;
  const detailStrength = options.detailStrength ?? 0.36;
  const brightnessOffset = options.brightnessOffset ?? 0;

  // If quad wasn't passed, analysis coordinates refer to the full source image.
  // If quad WAS passed, analysis was run on the cropped portrait (coordinates in 0..1000 of cropped frame).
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

  // 1) Build coarse working grid (148 x 181) for fast geodesic background matting
  const gw = 148;
  const gh = 181;
  const gridCanvas = document.createElement('canvas');
  gridCanvas.width = gw;
  gridCanvas.height = gh;
  const gCtx = gridCanvas.getContext('2d', { willReadFrequently: true });
  if (!gCtx) throw new Error('Grid context unavailable.');
  gCtx.drawImage(canvas, 0, 0, gw, gh);
  const gData = gCtx.getImageData(0, 0, gw, gh).data;

  // Transform subjectOutline into cropped grid coordinates (0..gw, 0..gh)
  const hasAnalysisOutline = Boolean(analysis?.subjectOutline && analysis.subjectOutline.length >= 6);
  const rawPoly = hasAnalysisOutline ? analysis!.subjectOutline : DEFAULT_PORTRAIT_POLYGON;

  const polyGrid = rawPoly.map((p) => {
    const nx = hasAnalysisOutline ? (p.x / 1000 - cropNorm.x0) / cropNorm.w : p.x / 1000;
    const ny = hasAnalysisOutline ? (p.y / 1000 - cropNorm.y0) / cropNorm.h : p.y / 1000;
    return {
      x: Math.max(-0.2, Math.min(1.2, nx)) * gw,
      y: Math.max(-0.2, Math.min(1.2, ny)) * gh,
    };
  });

  // Guarantee core face area is locked foreground
  const rawFace = analysis?.faceBox ?? { ymin: 160, xmin: 310, ymax: 600, xmax: 690 };
  const fx0 = analysis?.faceBox ? (rawFace.xmin / 1000 - cropNorm.x0) / cropNorm.w : rawFace.xmin / 1000;
  const fx1 = analysis?.faceBox ? (rawFace.xmax / 1000 - cropNorm.x0) / cropNorm.w : rawFace.xmax / 1000;
  const fy0 = analysis?.faceBox ? (rawFace.ymin / 1000 - cropNorm.y0) / cropNorm.h : rawFace.ymin / 1000;
  const fy1 = analysis?.faceBox ? (rawFace.ymax / 1000 - cropNorm.y0) / cropNorm.h : rawFace.ymax / 1000;

  const coreX0 = (fx0 + (fx1 - fx0) * 0.08) * gw;
  const coreX1 = (fx1 - (fx1 - fx0) * 0.08) * gw;
  const coreY0 = (fy0 + (fy1 - fy0) * 0.08) * gh;
  const coreY1 = (fy1 - (fy1 - fy0) * 0.05) * gh;

  const signedDist = new Float32Array(gw * gh);
  const bgSamples: Array<[number, number, number]> = [];

  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      const idx = y * gw + x;
      const inside = pointInPolygon(x, y, polyGrid);
      const edgeDist = distToPolygonEdge(x, y, polyGrid);
      const sd = inside ? edgeDist : -edgeDist;
      signedDist[idx] = sd;

      // Sample guaranteed background pixels from outer perimeter (top/sides above shoulder)
      if (sd < -6 && y < gh * 0.85 && (x % 2 === 0 && y % 2 === 0)) {
        const pi = idx * 4;
        bgSamples.push([gData[pi], gData[pi + 1], gData[pi + 2]]);
      }
    }
  }

  // Fallback border sampling if polygon fills near frame edges
  if (bgSamples.length < 24) {
    for (let y = 2; y < gh * 0.7; y += 3) {
      for (const x of [2, 6, gw - 7, gw - 3]) {
        const pi = (y * gw + x) * 4;
        bgSamples.push([gData[pi], gData[pi + 1], gData[pi + 2]]);
      }
    }
    for (let x = 4; x < gw - 4; x += 4) {
      const pi = (2 * gw + x) * 4;
      bgSamples.push([gData[pi], gData[pi + 1], gData[pi + 2]]);
    }
  }

  // Quantize bgSamples into up to 8 representative clusters for speed
  const bgClusters: Array<[number, number, number]> = [];
  const step = Math.max(1, Math.floor(bgSamples.length / 40));
  for (let i = 0; i < bgSamples.length; i += step) {
    const s = bgSamples[i];
    const matched = bgClusters.some(
      (c) => colorDistanceYCbCr(c[0], c[1], c[2], s[0], s[1], s[2]) < 22
    );
    if (!matched) {
      bgClusters.push(s);
      if (bgClusters.length >= 10) break;
    }
  }

  const gridAlpha = new Float32Array(gw * gh);
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      const idx = y * gw + x;
      if (x >= coreX0 && x <= coreX1 && y >= coreY0 && y <= coreY1) {
        gridAlpha[idx] = 1;
        continue;
      }
      const sd = signedDist[idx];
      if (sd >= 10) {
        gridAlpha[idx] = 1;
        continue;
      }
      if (sd <= -8) {
        gridAlpha[idx] = 0;
        continue;
      }

      const pi = idx * 4;
      const r = gData[pi];
      const g = gData[pi + 1];
      const b = gData[pi + 2];

      let minBgDist = 255;
      for (const c of bgClusters) {
        const d = colorDistanceYCbCr(r, g, b, c[0], c[1], c[2]);
        if (d < minBgDist) minBgDist = d;
      }

      const geomAlpha = Math.max(0, Math.min(1, (sd + 5) / 13));
      const colorSep = Math.max(0, Math.min(1, (minBgDist - 16) / 34));

      // Inside outline: keep foreground unless pixel closely matches background color
      if (sd > 0) {
        gridAlpha[idx] = minBgDist < 20 && sd < 6 ? Math.min(geomAlpha, colorSep + 0.15) : Math.max(geomAlpha, colorSep);
      } else {
        // Slightly outside outline: allow hair wisps that strongly differ from wall color
        gridAlpha[idx] = minBgDist > 34 ? Math.min(0.85, geomAlpha * 0.7 + colorSep * 0.3) : geomAlpha * colorSep;
      }
    }
  }

  // Smooth 3x3 feather pass on gridAlpha for silky hair/shoulder transitions
  const smoothAlpha = new Float32Array(gw * gh);
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      let sum = 0;
      let cnt = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = Math.max(0, Math.min(gh - 1, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const xx = Math.max(0, Math.min(gw - 1, x + dx));
          sum += gridAlpha[yy * gw + xx];
          cnt++;
        }
      }
      smoothAlpha[y * gw + x] = sum / cnt;
    }
  }

  // 2) Studio Lighting Enhancement + Luminance Unsharp Detail (without altering face)
  const expBoost = (analysis?.exposureDelta ?? 8) + brightnessOffset;
  const warmCast = analysis?.warmCast ?? 0;
  const rWb = -warmCast * 0.45;
  const bWb = warmCast * 0.55;

  // Precompute luminance buffer for crisp luminance-only detail sharpening
  const lumOrig = new Float32Array(w * h);
  for (let p = 0; p < w * h; p++) {
    const i = p * 4;
    lumOrig[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }

  const palette = PASSPORT_BG_PALETTE[options.bgColor];
  const isBw = options.colorMode === 'bw';

  for (let y = 0; y < h; y++) {
    const fy = (y / (h - 1)) * (gh - 1);
    const y0 = Math.floor(fy);
    const y1 = Math.min(gh - 1, y0 + 1);
    const wy = fy - y0;

    // Gentle vertical/radial studio backdrop glow
    const ny = (y / h - 0.38) / 0.65;

    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const i = p * 4;

      const fx = (x / (w - 1)) * (gw - 1);
      const x0 = Math.floor(fx);
      const x1 = Math.min(gw - 1, x0 + 1);
      const wx = fx - x0;

      const a00 = smoothAlpha[y0 * gw + x0];
      const a10 = smoothAlpha[y0 * gw + x1];
      const a01 = smoothAlpha[y1 * gw + x0];
      const a11 = smoothAlpha[y1 * gw + x1];
      const alpha = (a00 + (a10 - a00) * wx) * (1 - wy) + (a01 + (a11 - a01) * wx) * wy;

      // Studio backdrop color at (x, y)
      const nx = (x / w - 0.5) / 0.58;
      const radial = Math.min(1, Math.sqrt(nx * nx + ny * ny));
      const bgR = palette.centerRgb[0] + (palette.edgeRgb[0] - palette.centerRgb[0]) * radial;
      const bgG = palette.centerRgb[1] + (palette.edgeRgb[1] - palette.centerRgb[1]) * radial;
      const bgB = palette.centerRgb[2] + (palette.edgeRgb[2] - palette.centerRgb[2]) * radial;

      if (alpha <= 0.02) {
        data[i] = Math.round(bgR);
        data[i + 1] = Math.round(bgG);
        data[i + 2] = Math.round(bgB);
        data[i + 3] = 255;
        continue;
      }

      // Apply studio fill lighting, WB correction & micro-contrast detail
      let r = data[i] + rWb;
      let g = data[i + 1];
      let b = data[i + 2] + bWb;

      const curLum = lumOrig[p];
      // Soft shadow fill (opens dark under-eye/chin shadows softly without blowing highlights)
      const shadowFill = curLum < 120 ? (1 - curLum / 120) * (12 + Math.max(0, expBoost) * 0.55) : 0;
      const shift = expBoost + shadowFill;

      // Gentle studio S-curve contrast (1.09)
      r = (r - 128) * 1.09 + 128 + shift;
      g = (g - 128) * 1.09 + 128 + shift;
      b = (b - 128) * 1.09 + 128 + shift;

      // Luminance-only detail sharpening inside interior pixels
      if (x > 0 && x < w - 1 && y > 0 && y < h - 1 && alpha > 0.6) {
        const avgNeighbor =
          (lumOrig[p - w] + lumOrig[p + w] + lumOrig[p - 1] + lumOrig[p + 1]) * 0.25;
        const deltaLum = (curLum - avgNeighbor) * detailStrength;
        r += deltaLum;
        g += deltaLum;
        b += deltaLum;
      }

      r = r < 0 ? 0 : r > 255 ? 255 : r;
      g = g < 0 ? 0 : g > 255 ? 255 : g;
      b = b < 0 ? 0 : b > 255 ? 255 : b;

      if (isBw) {
        const gray = 0.299 * r + 0.587 * g + 0.114 * b;
        r = gray;
        g = gray;
        b = gray;
      }

      // Composite foreground smoothly over chosen studio backdrop
      data[i] = Math.round(r * alpha + bgR * (1 - alpha));
      data[i + 1] = Math.round(g * alpha + bgG * (1 - alpha));
      data[i + 2] = Math.round(b * alpha + bgB * (1 - alpha));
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
