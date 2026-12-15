import type { BoundingBox, ColorMode, DocumentBlock, ScanType } from '../types';
import {
  detectDocumentQuad,
  quadPixelSize,
  snapQuadToDocumentEdges,
  warpPerspectiveToCanvas,
  type QuadPoints,
} from './perspectiveScanner';

export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read file.'));
      }
    };
    reader.onerror = () => reject(new Error('Could not read the selected file.'));
    reader.readAsDataURL(file);
  });
}

export function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not decode captured image.'));
    img.src = src;
  });
}

export interface EnhanceOptions {
  quad?: QuadPoints | null;
  boundingBox?: BoundingBox;
  rotationDegrees?: number;
  uprightRotation?: 0 | 90 | 180 | 270;
  colorMode: ColorMode;
  scanType: ScanType;
  contrast?: number;
  brightness?: number;
  maxDimension?: number;
  disableAutoTurn?: boolean;
}

/**
 * Estimates local paper white surface across uneven shadows, folds, and lighting gradients.
 */
function buildIlluminationMap(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  ds = 8,
  rad = 3,
  sRad = 2
): Float32Array {
  const gw = Math.max(8, Math.ceil(w / ds));
  const gh = Math.max(8, Math.ceil(h / ds));
  const grid = new Float32Array(gw * gh);

  for (let gy = 0; gy < gh; gy++) {
    const sy = Math.min(h - 1, gy * ds);
    for (let gx = 0; gx < gw; gx++) {
      const sx = Math.min(w - 1, gx * ds);
      const idx = (sy * w + sx) * 4;
      grid[gy * gw + gx] = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
    }
  }

  // Local max dilation picks paper surface luminance over text strokes & narrow fold creases
  const dilated = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      let maxVal = 0;
      const y0 = Math.max(0, gy - rad);
      const y1 = Math.min(gh - 1, gy + rad);
      const x0 = Math.max(0, gx - rad);
      const x1 = Math.min(gw - 1, gx + rad);
      for (let yy = y0; yy <= y1; yy++) {
        const row = yy * gw;
        for (let xx = x0; xx <= x1; xx++) {
          const v = grid[row + xx];
          if (v > maxVal) maxVal = v;
        }
      }
      dilated[gy * gw + gx] = Math.max(80, maxVal);
    }
  }

  // Smooth box blur pass prevents halos
  const smoothed = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      let sum = 0;
      let count = 0;
      const y0 = Math.max(0, gy - sRad);
      const y1 = Math.min(gh - 1, gy + sRad);
      const x0 = Math.max(0, gx - sRad);
      const x1 = Math.min(gw - 1, gx + sRad);
      for (let yy = y0; yy <= y1; yy++) {
        const row = yy * gw;
        for (let xx = x0; xx <= x1; xx++) {
          sum += dilated[row + xx];
          count++;
        }
      }
      smoothed[gy * gw + gx] = sum / count;
    }
  }

  const full = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const fy = (y / h) * (gh - 1);
    const y0 = Math.floor(fy);
    const y1 = Math.min(gh - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = (x / w) * (gw - 1);
      const x0 = Math.floor(fx);
      const x1 = Math.min(gw - 1, x0 + 1);
      const wx = fx - x0;

      const v00 = smoothed[y0 * gw + x0];
      const v10 = smoothed[y0 * gw + x1];
      const v01 = smoothed[y1 * gw + x0];
      const v11 = smoothed[y1 * gw + x1];

      const top = v00 + (v10 - v00) * wx;
      const bot = v01 + (v11 - v01) * wx;
      full[y * w + x] = top + (bot - top) * wy;
    }
  }
  return full;
}

function applySharpen(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  amount = 0.24,
  photoMask?: Float32Array
): void {
  const copy = new Uint8ClampedArray(data);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const pIdx = y * w + x;
      const i = pIdx * 4;
      // Leave pure white #ffffff paper completely crisp & spotless
      if (copy[i] >= 253 && copy[i + 1] >= 253 && copy[i + 2] >= 253) continue;
      const localAmount =
        photoMask && photoMask[pIdx] > 0.35 ? Math.min(0.14, amount * 0.55) : amount;

      const top = ((y - 1) * w + x) * 4;
      const bot = ((y + 1) * w + x) * 4;
      const lft = (y * w + (x - 1)) * 4;
      const rgt = (y * w + (x + 1)) * 4;

      for (let c = 0; c < 3; c++) {
        const center = copy[i + c];
        const avg = (copy[top + c] + copy[bot + c] + copy[lft + c] + copy[rgt + c]) * 0.25;
        const diff = center - avg;
        // Edge-thresholded sharpen: crisps true character/line strokes without boosting faint noise
        if (Math.abs(diff) < 7) continue;
        const val = center + diff * localAmount;
        data[i + c] = val < 0 ? 0 : val > 255 ? 255 : Math.round(val);
      }
    }
  }
}

/**
 * Strictly detects ONLY real large embedded color photos/portraits/seals (>= 6 connected 24x24 tiles).
 * Never flags handwritten cursive text, signatures, or gray fold smudges, preventing gray box artifacts.
 */
function buildPhotoRegionMask(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  illum: Float32Array
): Float32Array {
  const tile = 24;
  const gw = Math.max(4, Math.ceil(w / tile));
  const gh = Math.max(4, Math.ceil(h / tile));
  const rawPhoto = new Uint8Array(gw * gh);

  for (let gy = 0; gy < gh; gy++) {
    const y0 = gy * tile;
    const y1 = Math.min(h - 2, y0 + tile);
    for (let gx = 0; gx < gw; gx++) {
      const x0 = gx * tile;
      const x1 = Math.min(w - 2, x0 + tile);

      let total = 0;
      let paperCount = 0;
      let colorCount = 0;
      let continuousMidCount = 0;
      let strokeTransitions = 0;

      for (let y = y0; y < y1; y += 2) {
        let prevBright = true;
        for (let x = x0; x < x1; x += 2) {
          const pIdx = y * w + x;
          const p = pIdx * 4;
          const r = data[p];
          const g = data[p + 1];
          const b = data[p + 2];
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          const sat = Math.max(r, g, b) - Math.min(r, g, b);
          const lw = Math.max(95, illum[pIdx]);
          const rel = lum / lw;
          const isWarmSkin = r > g && g >= b && r - b >= 16 && lum >= 95 && lum <= 235;
          const isBright = rel >= 0.84;

          if (isBright && sat < 24) paperCount++;
          if (sat >= 28 || isWarmSkin) colorCount++;
          if (rel < 0.8 && lum >= 38 && sat < 24) continuousMidCount++;
          if (x > x0 && isBright !== prevBright) strokeTransitions++;
          prevBright = isBright;
          total++;
        }
      }

      if (total > 0) {
        const paperRatio = paperCount / total;
        const colorRatio = colorCount / total;
        const midToneRatio = continuousMidCount / total;
        const transitionRatio = strokeTransitions / total;
        // Reject high-frequency ink stroke lines / handwriting; keep genuine dense color/portrait regions
        if (
          paperRatio <= 0.28 &&
          (colorRatio >= 0.24 || (midToneRatio >= 0.68 && transitionRatio < 0.18))
        ) {
          rawPhoto[gy * gw + gx] = 1;
        }
      }
    }
  }

  // Require connected regions of >= 6 tiles (>= ~3450 px^2) so signatures/headings never trigger boxes
  const visited = new Uint8Array(gw * gh);
  const filtered = new Uint8Array(gw * gh);
  const queue = new Int32Array(gw * gh);

  for (let start = 0; start < gw * gh; start++) {
    if (!rawPhoto[start] || visited[start]) continue;
    let head = 0;
    let tail = 0;
    const comp: number[] = [];
    visited[start] = 1;
    queue[tail++] = start;
    while (head < tail) {
      const curr = queue[head++];
      comp.push(curr);
      const cx = curr % gw;
      const cy = (curr - cx) / gw;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = cy + dy;
        if (ny < 0 || ny >= gh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = cx + dx;
          if (nx < 0 || nx >= gw) continue;
          const nIdx = ny * gw + nx;
          if (rawPhoto[nIdx] && !visited[nIdx]) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }
    }
    if (comp.length >= 6) {
      for (const idx of comp) filtered[idx] = 1;
    }
  }

  const filled = new Uint8Array(filtered);
  for (let gy = 1; gy < gh - 1; gy++) {
    for (let gx = 1; gx < gw - 1; gx++) {
      if (filtered[gy * gw + gx]) continue;
      let neighbors = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          if (filtered[(gy + dy) * gw + (gx + dx)]) neighbors++;
        }
      }
      if (neighbors >= 5) filled[gy * gw + gx] = 1;
    }
  }

  const fullMask = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const fy = (y / Math.max(1, h)) * (gh - 1);
    const y0 = Math.floor(fy);
    const y1 = Math.min(gh - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = (x / Math.max(1, w)) * (gw - 1);
      const x0 = Math.floor(fx);
      const x1 = Math.min(gw - 1, x0 + 1);
      const wx = fx - x0;

      const v00 = filled[y0 * gw + x0];
      const v10 = filled[y0 * gw + x1];
      const v01 = filled[y1 * gw + x0];
      const v11 = filled[y1 * gw + x1];
      const top = v00 + (v10 - v00) * wx;
      const bot = v01 + (v11 - v01) * wx;
      fullMask[y * w + x] = top + (bot - top) * wy;
    }
  }
  return fullMask;
}

/**
 * Automatically detects the document/card perspective quad on an image if none is provided.
 * Runs at crisp 420px probe resolution for accurate corner localization.
 */
export async function detectQuadFromImageUrl(
  sourceDataUrl: string,
  mode: ScanType = 'document'
): Promise<QuadPoints | null> {
  const img = await loadImageElement(sourceDataUrl);
  const w = 420;
  const h = Math.max(200, Math.round(((img.naturalHeight || 1000) / (img.naturalWidth || 1000)) * w));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, w, h);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  return detectDocumentQuad(rgba, w, h, mode === 'nid' ? 'nid' : 'document');
}

/**
 * Snaps an auto-detected live camera quad onto the exact physical paper/card borders of the
 * full-res captured photo and trims any outer lamination plastic sleeve or desk rim.
 */
export async function refineQuadOnImageUrl(
  sourceDataUrl: string,
  seedQuad: QuadPoints,
  mode: ScanType = 'document'
): Promise<QuadPoints> {
  const img = await loadImageElement(sourceDataUrl);
  const w = 420;
  const h = Math.max(200, Math.round(((img.naturalHeight || 1000) / (img.naturalWidth || 1000)) * w));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return seedQuad;
  ctx.drawImage(img, 0, 0, w, h);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  return snapQuadToDocumentEdges(rgba, w, h, seedQuad, mode === 'nid' ? 'nid' : 'document');
}

/**
 * Checks all 4 edges independently after perspective warp & flood-fills inward to strip any
 * remaining desk, shadow, colored table, or clear/frosted lamination plastic rim to pure #ffffff
 * while strictly preserving opaque card artwork, crisp black printed borders, and document text.
 */
function stripOuterPlasticRim(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  scanType: 'nid' | 'document' = 'document',
  preIllum = false
): Uint8Array {
  const maxDepth = Math.max(
    24,
    Math.round(Math.min(w, h) * (scanType === 'nid' ? 0.105 : 0.12))
  );
  const visited = new Uint8Array(w * h);
  const cleaned = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;

  const sampleEdgeRgb = (indices: number[]) => {
    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    for (const idx of indices) {
      const p = idx * 4;
      rs.push(data[p]);
      gs.push(data[p + 1]);
      bs.push(data[p + 2]);
    }
    rs.sort((a, b) => a - b);
    gs.sort((a, b) => a - b);
    bs.sort((a, b) => a - b);
    const m = rs.length >> 1;
    return {
      r: rs[m] ?? 240,
      g: gs[m] ?? 240,
      b: bs[m] ?? 240,
    };
  };

  const topEdgeIndices: number[] = [];
  const botEdgeIndices: number[] = [];
  const lftEdgeIndices: number[] = [];
  const rgtEdgeIndices: number[] = [];
  for (let x = 0; x < w; x += 2) {
    topEdgeIndices.push(x);
    botEdgeIndices.push((h - 1) * w + x);
  }
  for (let y = 1; y < h - 1; y += 2) {
    lftEdgeIndices.push(y * w);
    rgtEdgeIndices.push(y * w + (w - 1));
  }

  const topRim = sampleEdgeRgb(topEdgeIndices);
  const botRim = sampleEdgeRgb(botEdgeIndices);
  const lftRim = sampleEdgeRgb(lftEdgeIndices);
  const rgtRim = sampleEdgeRgb(rgtEdgeIndices);

  const innerLumSamples: number[] = [];
  const innerStep = Math.max(8, Math.round(Math.min(w, h) * 0.08));
  for (let y = innerStep; y < h - innerStep; y += Math.max(12, Math.floor(h / 24))) {
    for (let x = innerStep; x < w - innerStep; x += Math.max(12, Math.floor(w / 24))) {
      const p = (y * w + x) * 4;
      const lum = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
      const sat = Math.max(data[p], data[p + 1], data[p + 2]) - Math.min(data[p], data[p + 1], data[p + 2]);
      if (lum >= 120 && sat <= 34) innerLumSamples.push(lum);
    }
  }
  innerLumSamples.sort((a, b) => a - b);
  const paperRefLum =
    innerLumSamples.length > 0 ? innerLumSamples[Math.floor(innerLumSamples.length * 0.6)] : 225;

  const isCleanPaperPixel = (idx: number): boolean => {
    const p = idx * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    const thresh = preIllum ? Math.max(156, paperRefLum - 22) : 206;
    return lum >= thresh && sat <= 28;
  };

  // Preserve crisp thin black printed borders or lines sitting next to bright paper inward
  const isPrintedBlackBorder = (idx: number): boolean => {
    const p = idx * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    if (lum >= 85 || sat > 32) return false;

    const x = idx % w;
    const y = (idx - x) / w;
    const dx = x < w * 0.5 ? 1 : -1;
    const dy = y < h * 0.5 ? 1 : -1;
    for (let step = 2; step <= 26; step += 2) {
      const nx = x + dx * step;
      if (nx >= 0 && nx < w && isCleanPaperPixel(y * w + nx)) return true;
      const ny = y + dy * step;
      if (ny >= 0 && ny < h && isCleanPaperPixel(ny * w + x)) return true;
    }
    return false;
  };

  const getNearestSideRim = (x: number, y: number) => {
    const dTop = y;
    const dBot = h - 1 - y;
    const dLft = x;
    const dRgt = w - 1 - x;
    const minD = Math.min(dTop, dBot, dLft, dRgt);
    if (minD === dTop) return topRim;
    if (minD === dBot) return botRim;
    if (minD === dLft) return lftRim;
    return rgtRim;
  };

  const isRimNoise = (idx: number): boolean => {
    const p = idx * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
    const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
    const sat = maxC - minC;

    if (lum < 84 && sat <= 30 && isPrintedBlackBorder(idx)) return false;

    const x = idx % w;
    const y = (idx - x) / w;
    const edgeDist = Math.min(x, w - 1 - x, y, h - 1 - y);
    const sideRim = getNearestSideRim(x, y);
    const distFromRim =
      (Math.abs(r - sideRim.r) + Math.abs(g - sideRim.g) + Math.abs(b - sideRim.b)) * 0.3333;

    if (scanType === 'nid') {
      if (edgeDist >= 4 && distFromRim >= 34 && (sat >= 36 || lum < 120)) return false;
      if (edgeDist >= 6 && lum < 125 && sat <= 34) return false;
      const stopLum = preIllum ? Math.max(190, paperRefLum - 14) : 244;
      if (edgeDist >= 5 && lum >= stopLum && sat <= 18 && distFromRim >= 24) return false;
      return true;
    }

    // Document mode: per-edge background & shadow check
    if (preIllum) {
      const cleanPaperCut = Math.max(166, paperRefLum - 18);
      if (lum >= cleanPaperCut && sat <= 20) return false;
      if (edgeDist >= 4 && lum < 86 && sat <= 26) return false;
      if (edgeDist <= 6 && (sat >= 20 || lum < cleanPaperCut - 6)) return true;
      return distFromRim <= 36 || sat >= 22 || lum < cleanPaperCut - 14;
    }

    if (lum >= 232 && sat <= 18) return false;
    if (edgeDist >= 4 && lum < 130 && sat <= 32) return false;
    return true;
  };

  const trySeed = (idx: number) => {
    if (!visited[idx] && isRimNoise(idx)) {
      visited[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < w; x++) {
    trySeed(x);
    trySeed((h - 1) * w + x);
  }
  for (let y = 1; y < h - 1; y++) {
    trySeed(y * w);
    trySeed(y * w + (w - 1));
  }

  while (head < tail) {
    const curr = queue[head++];
    cleaned[curr] = 1;
    const x = curr % w;
    const y = (curr - x) / w;
    const p = curr * 4;
    data[p] = 255;
    data[p + 1] = 255;
    data[p + 2] = 255;

    const minEdgeDist = Math.min(x, w - 1 - x, y, h - 1 - y);
    if (minEdgeDist >= maxDepth) continue;

    if (x > 0) trySeed(curr - 1);
    if (x < w - 1) trySeed(curr + 1);
    if (y > 0) trySeed(curr - w);
    if (y < h - 1) trySeed(curr + w);
  }

  // Row/column outer-band check on all 4 edges: catch flat background/shadow strips left after warp
  if (scanType === 'document') {
    const bandMaxY = Math.min(maxDepth, Math.round(h * 0.085));
    const bandMaxX = Math.min(maxDepth, Math.round(w * 0.085));

    const isOuterBandPixel = (p: number): boolean => {
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      const cut = preIllum ? Math.max(166, paperRefLum - 18) : 234;
      return sat > 22 || lum < cut;
    };

    // Sweep top rows inward
    for (let y = 0; y < bandMaxY; y++) {
      let bgCount = 0;
      let total = 0;
      for (let x = 0; x < w; x += 3) {
        if (isOuterBandPixel((y * w + x) * 4)) bgCount++;
        total++;
      }
      if (total > 0 && bgCount / total >= 0.45) {
        for (let x = 0; x < w; x++) {
          const idx = y * w + x;
          const p = idx * 4;
          data[p] = 255;
          data[p + 1] = 255;
          data[p + 2] = 255;
          cleaned[idx] = 1;
        }
      } else {
        break;
      }
    }

    // Sweep bottom rows inward
    for (let y = h - 1; y >= h - bandMaxY; y--) {
      let bgCount = 0;
      let total = 0;
      for (let x = 0; x < w; x += 3) {
        if (isOuterBandPixel((y * w + x) * 4)) bgCount++;
        total++;
      }
      if (total > 0 && bgCount / total >= 0.45) {
        for (let x = 0; x < w; x++) {
          const idx = y * w + x;
          const p = idx * 4;
          data[p] = 255;
          data[p + 1] = 255;
          data[p + 2] = 255;
          cleaned[idx] = 1;
        }
      } else {
        break;
      }
    }

    // Sweep left columns inward
    for (let x = 0; x < bandMaxX; x++) {
      let bgCount = 0;
      let total = 0;
      for (let y = 0; y < h; y += 3) {
        if (isOuterBandPixel((y * w + x) * 4)) bgCount++;
        total++;
      }
      if (total > 0 && bgCount / total >= 0.45) {
        for (let y = 0; y < h; y++) {
          const idx = y * w + x;
          const p = idx * 4;
          data[p] = 255;
          data[p + 1] = 255;
          data[p + 2] = 255;
          cleaned[idx] = 1;
        }
      } else {
        break;
      }
    }

    // Sweep right columns inward
    for (let x = w - 1; x >= w - bandMaxX; x--) {
      let bgCount = 0;
      let total = 0;
      for (let y = 0; y < h; y += 3) {
        if (isOuterBandPixel((y * w + x) * 4)) bgCount++;
        total++;
      }
      if (total > 0 && bgCount / total >= 0.45) {
        for (let y = 0; y < h; y++) {
          const idx = y * w + x;
          const p = idx * 4;
          data[p] = 255;
          data[p + 1] = 255;
          data[p + 2] = 255;
          cleaned[idx] = 1;
        }
      } else {
        break;
      }
    }
  }

  // Clean outer 4px perimeter plastic/shadow remnants (preserving crisp dark printed borders)
  const edgePad = scanType === 'nid' ? 4 : 5;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x < edgePad || x >= w - edgePad || y < edgePad || y >= h - edgePad) {
        const idx = y * w + x;
        const p = idx * 4;
        const lum = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        const sat = Math.max(data[p], data[p + 1], data[p + 2]) - Math.min(data[p], data[p + 1], data[p + 2]);
        if (sat > 20 || lum >= 88) {
          if (lum < 252 || sat > 10) {
            data[p] = 255;
            data[p + 1] = 255;
            data[p + 2] = 255;
            cleaned[idx] = 1;
          }
        }
      }
    }
  }
  return cleaned;
}

/**
 * Removes faint paper dust spots / lint while preserving 100% of dark ink, punctuation,
 * Arabic/Bengali dots & diacritics, and thin serif strokes in every script.
 */
function removePaperDustSpeckles(data: Uint8ClampedArray, w: number, h: number): void {
  const copy = new Uint8ClampedArray(data);
  const ringOffsets = [
    -2 * w - 2, -2 * w, -2 * w + 2,
    -2,                  2,
     2 * w - 2,  2 * w,  2 * w + 2,
  ];

  for (let y = 10; y < h - 10; y++) {
    for (let x = 10; x < w - 10; x++) {
      const idx = y * w + x;
      const p = idx * 4;
      const r = copy[p];
      const g = copy[p + 1];
      const b = copy[p + 2];
      const cLum = 0.299 * r + 0.587 * g + 0.114 * b;
      const cSat = Math.max(r, g, b) - Math.min(r, g, b);

      // Strictly never touch dark ink (dots, diacritics, punctuation, thin serifs) or clean paper
      if (cLum < 142 || cLum >= 225 || cSat > 36) continue;

      let ringMin = 255;
      let ringMax = 0;
      let ringSatMax = 0;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumLum = 0;

      for (let k = 0; k < 8; k++) {
        const rp = (idx + ringOffsets[k]) * 4;
        const rr = copy[rp];
        const rg = copy[rp + 1];
        const rb = copy[rp + 2];
        const rl = 0.299 * rr + 0.587 * rg + 0.114 * rb;
        const rs = Math.max(rr, rg, rb) - Math.min(rr, rg, rb);
        if (rl < ringMin) ringMin = rl;
        if (rl > ringMax) ringMax = rl;
        if (rs > ringSatMax) ringSatMax = rs;
        sumR += rr;
        sumG += rg;
        sumB += rb;
        sumLum += rl;
      }

      const ringAvgLum = sumLum * 0.125;
      if (ringMin >= 175 && ringMax - ringMin <= 30 && ringSatMax <= 30 && ringAvgLum - cLum >= 20) {
        let keepInkDot = false;
        for (let oy = -9; oy <= 9 && !keepInkDot; oy += 2) {
          for (let ox = -9; ox <= 9; ox += 2) {
            if (Math.abs(ox) <= 2 && Math.abs(oy) <= 2) continue;
            const np = ((y + oy) * w + (x + ox)) * 4;
            const nl = 0.299 * copy[np] + 0.587 * copy[np + 1] + 0.114 * copy[np + 2];
            if (nl < 160) {
              keepInkDot = true;
              break;
            }
          }
        }
        if (!keepInkDot) {
          data[p] = Math.round(sumR * 0.125);
          data[p + 1] = Math.round(sumG * 0.125);
          data[p + 2] = Math.round(sumB * 0.125);
        }
      }
    }
  }
}

/**
 * Connected-component artifact & glitch remover for processed white-page documents:
 * Wipes outer shadow rectangles, chunky margin blobs, low-contrast gray noise islands,
 * and isolated dust specks to pure #ffffff while preserving real text, punctuation, dots,
 * signatures, stamps, tables, and embedded color photos.
 */
function removeDocumentGlitchBlotches(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  photoMask?: Float32Array
): void {
  const n = w * h;
  const fg = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (photoMask && photoMask[i] >= 0.35) continue;
    const p = i * 4;
    if (data[p] < 240 || data[p + 1] < 240 || data[p + 2] < 240) {
      fg[i] = 1;
    }
  }

  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  const compIndices: number[] = [];

  const wipeComponent = (indices: number[]) => {
    for (let k = 0; k < indices.length; k++) {
      const idx = indices[k];
      const p = idx * 4;
      data[p] = 255;
      data[p + 1] = 255;
      data[p + 2] = 255;
      fg[idx] = 0;
    }
  };

  const hasNeighborFg = (cx: number, cy: number, minX: number, maxX: number, minY: number, maxY: number): boolean => {
    const r = 14;
    const x0 = Math.max(0, cx - r);
    const x1 = Math.min(w - 1, cx + r);
    const y0 = Math.max(0, cy - r);
    const y1 = Math.min(h - 1, cy + r);
    for (let y = y0; y <= y1; y++) {
      const row = y * w;
      for (let x = x0; x <= x1; x++) {
        if (x >= minX && x <= maxX && y >= minY && y <= maxY) continue;
        if (fg[row + x]) return true;
      }
    }
    return false;
  };

  for (let start = 0; start < n; start++) {
    if (!fg[start] || visited[start]) continue;

    let head = 0;
    let tail = 0;
    compIndices.length = 0;
    visited[start] = 1;
    queue[tail++] = start;

    let minX = w;
    let maxX = 0;
    let minY = h;
    let maxY = 0;
    let sumLum = 0;
    let darkInkCount = 0;
    let richColorCount = 0;

    while (head < tail) {
      const curr = queue[head++];
      compIndices.push(curr);
      const x = curr % w;
      const y = (curr - x) / w;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      const p = curr * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      sumLum += lum;
      if (lum < 120) darkInkCount++;
      if (sat >= 28 && lum < 228) richColorCount++;

      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        const nRow = ny * w;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const nIdx = nRow + nx;
          if (fg[nIdx] && !visited[nIdx]) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }
    }

    const pxCount = compIndices.length;
    const boxW = maxX - minX + 1;
    const boxH = maxY - minY + 1;
    const boxArea = Math.max(1, boxW * boxH);
    const fillRatio = pxCount / boxArea;
    const meanLum = sumLum / pxCount;
    const darkRatio = darkInkCount / pxCount;
    const colorRatio = richColorCount / pxCount;

    const touchesEdgeStrip = minX <= 5 || minY <= 5 || maxX >= w - 6 || maxY >= h - 6;
    const nearMarginStrip = minX <= 16 || minY <= 16 || maxX >= w - 17 || maxY >= h - 17;
    const isLongThinRule = (boxW > w * 0.28 && boxH <= 8) || (boxH > h * 0.25 && boxW <= 8);

    // 1. Giant gray vignette box / hollow shadow frame enclosing the page
    if (
      (boxW > w * 0.48 && boxH > h * 0.45 && fillRatio < 0.36 && darkRatio < 0.25) ||
      (pxCount > 4500 && darkRatio < 0.14 && colorRatio < 0.12)
    ) {
      wipeComponent(compIndices);
      continue;
    }

    // 2. Chunky edge blobs, desk slivers & jagged black bars stuck to outer perimeter
    if (
      touchesEdgeStrip &&
      !isLongThinRule &&
      colorRatio < 0.35 &&
      (pxCount >= 85 || Math.min(boxW, boxH) >= 11)
    ) {
      wipeComponent(compIndices);
      continue;
    }

    // 3. Low-contrast gray shadow blotches / glitch islands anywhere on page (zero crisp ink)
    if (
      meanLum >= 132 &&
      darkRatio < 0.12 &&
      colorRatio < 0.2 &&
      (nearMarginStrip || pxCount >= 18 || boxW >= 6 || boxH >= 6)
    ) {
      wipeComponent(compIndices);
      continue;
    }

    // 4. Isolated single-speck dust/glitch dots floating alone far away from any text/stroke
    if (pxCount <= 9 && boxW <= 4 && boxH <= 4 && !hasNeighborFg(Math.round((minX + maxX) * 0.5), Math.round((minY + maxY) * 0.5), minX, maxX, minY, maxY)) {
      wipeComponent(compIndices);
    }
  }
}

/**
 * Detects subtle horizontal text-baseline slant (-5°..+5°) using horizontal projection profile variance.
 * Works identically across any language/script without altering character geometry.
 */
function detectTextBaselineSkewDegrees(data: Uint8ClampedArray, w: number, h: number): number {
  const sw = 240;
  const sh = Math.max(120, Math.round((h / Math.max(1, w)) * sw));
  const xPts: number[] = [];
  const yPts: number[] = [];
  const cx = sw * 0.5;
  const cy = sh * 0.5;

  const yStart = Math.round(sh * 0.08);
  const yEnd = Math.round(sh * 0.92);
  const xStart = Math.round(sw * 0.08);
  const xEnd = Math.round(sw * 0.92);

  for (let sy = yStart; sy < yEnd; sy++) {
    const oy = Math.min(h - 1, Math.round((sy / sh) * h));
    for (let sx = xStart; sx < xEnd; sx++) {
      const ox = Math.min(w - 1, Math.round((sx / sw) * w));
      const p = (oy * w + ox) * 4;
      const lum = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
      if (lum < 148) {
        xPts.push(sx - cx);
        yPts.push(sy - cy);
      }
    }
  }

  const areaSampled = (xEnd - xStart) * (yEnd - yStart);
  if (xPts.length < Math.max(60, areaSampled * 0.012) || xPts.length > areaSampled * 0.55) {
    return 0;
  }

  const bins = sh;
  const counts = new Float32Array(bins);
  let zeroScore = 0;
  let bestAngle = 0;
  let bestScore = 0;

  for (let deg = -5; deg <= 5; deg += 0.5) {
    counts.fill(0);
    const rad = (deg * Math.PI) / 180;
    const cosA = Math.cos(rad);
    const sinA = Math.sin(rad);

    for (let k = 0; k < xPts.length; k++) {
      const ry = Math.round(yPts[k] * cosA - xPts[k] * sinA + cy);
      if (ry >= 0 && ry < bins) {
        counts[ry] += 1;
      }
    }

    let score = 0;
    for (let b = 0; b < bins; b++) {
      score += counts[b] * counts[b];
    }
    if (deg === 0) zeroScore = score;
    if (score > bestScore) {
      bestScore = score;
      bestAngle = deg;
    }
  }

  if (Math.abs(bestAngle) < 0.75 || bestScore <= zeroScore * 1.075) {
    return 0;
  }
  return -bestAngle;
}

/**
 * High-resolution perspective straightening + complete paper background removal + sharpening.
 * Preserves natural aspect ratio across horizontal/vertical camera orientations without stretching.
 */
export async function processAndEnhanceScan(
  sourceDataUrl: string,
  options: EnhanceOptions
): Promise<string> {
  const img = await loadImageElement(sourceDataUrl);
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;

  let outW: number;
  let outH: number;
  if (options.scanType === 'nid') {
    outW = 1600;
    outH = 1009; // Crisp 1600px wide at exact 1.586:1 ISO ID-1 aspect ratio for large A4 clarity
  } else {
    outW = 1400;
    outH = 1980;
  }

  let outCanvas: HTMLCanvasElement;

  const extraRot = options.uprightRotation ?? 0;

  if (options.quad) {
    let warpQuad = options.quad;
    // If an NID card was captured rotated vertically (taller than wide),
    // rotate quad corners 90° so its long axis aligns horizontally into 1400x883.
    if (options.scanType === 'nid' && !options.disableAutoTurn) {
      const sz = quadPixelSize(warpQuad, srcW, srcH);
      if (sz.height > sz.width) {
        const [tl, tr, br, bl] = warpQuad;
        warpQuad = [bl, tl, tr, br];
      }
    }
    // Apply explicit 90/180/270 upright rotation losslessly on the quad prior to warping
    if (extraRot === 90) {
      const [tl, tr, br, bl] = warpQuad;
      warpQuad = [bl, tl, tr, br];
    } else if (extraRot === 180) {
      const [tl, tr, br, bl] = warpQuad;
      warpQuad = [br, bl, tl, tr];
    } else if (extraRot === 270) {
      const [tl, tr, br, bl] = warpQuad;
      warpQuad = [tr, br, bl, tl];
    }

    // Snap portrait A4 scans to true 200 DPI A4 dimensions (1654x2339) for 0 edge gap & razor-sharp text
    if (options.scanType === 'document') {
      const sz = quadPixelSize(warpQuad, srcW, srcH);
      const natRatio = Math.max(0.42, Math.min(2.4, sz.width / Math.max(1, sz.height)));
      if (natRatio >= 0.65 && natRatio <= 0.77) {
        outW = 1654;
        outH = 2339;
      } else if (natRatio >= 1.0) {
        outW = 2339;
        outH = Math.round(outW / natRatio);
      } else {
        outH = 2339;
        outW = Math.round(outH * natRatio);
      }
    }

    // Projective homography warp strips 100% of outer background & straightens skewed pages
    outCanvas = warpPerspectiveToCanvas(img, warpQuad, outW, outH);
  } else {
    const box = options.boundingBox ?? { ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 };
    const cropX = Math.max(0, Math.round((box.xmin / 1000) * srcW));
    const cropY = Math.max(0, Math.round((box.ymin / 1000) * srcH));
    const cropW = Math.max(64, Math.min(srcW - cropX, Math.round(((box.xmax - box.xmin) / 1000) * srcW)));
    const cropH = Math.max(64, Math.min(srcH - cropY, Math.round(((box.ymax - box.ymin) / 1000) * srcH)));

    if (options.scanType === 'document') {
      const swapped = extraRot === 90 || extraRot === 270;
      const effW = swapped ? cropH : cropW;
      const effH = swapped ? cropW : cropH;
      const ratio = effW / effH;
      if (ratio >= 0.65 && ratio <= 0.77) {
        outW = 1654;
        outH = 2339;
      } else if (ratio >= 1.0) {
        outW = 2339;
        outH = Math.round(outW / ratio);
      } else {
        outH = 2339;
        outW = Math.round(outH * ratio);
      }
    }

    outCanvas = document.createElement('canvas');
    outCanvas.width = outW;
    outCanvas.height = outH;
    const ctx = outCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas 2D context unavailable.');

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outW, outH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const autoTurn90 =
      options.scanType === 'nid' &&
      cropH > cropW * 1.12 &&
      !options.disableAutoTurn
        ? 90
        : 0;
    const totalDeg = (options.rotationDegrees ?? 0) + autoTurn90 + extraRot;
    const normQuarter = (((Math.round(totalDeg / 90) * 90) % 360) + 360) % 360;
    const rotRad = (totalDeg * Math.PI) / 180;
    if (Math.abs(rotRad) > 0.002) {
      ctx.save();
      ctx.translate(outW / 2, outH / 2);
      ctx.rotate(rotRad);
      if (normQuarter === 90 || normQuarter === 270) {
        ctx.drawImage(img, cropX, cropY, cropW, cropH, -outH / 2, -outW / 2, outH, outW);
      } else {
        ctx.drawImage(img, cropX, cropY, cropW, cropH, -outW / 2, -outH / 2, outW, outH);
      }
      ctx.restore();
    } else {
      ctx.drawImage(img, cropX, cropY, cropW, cropH, 0, 0, outW, outH);
    }
  }

  const ctx = outCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D context unavailable.');

  // Pre-illumination peel of any outer lamination plastic sleeve / desk slivers / cast border shadows
  let imageData = ctx.getImageData(0, 0, outW, outH);
  let data = imageData.data;
  const rimType: 'nid' | 'document' = options.scanType === 'nid' ? 'nid' : 'document';
  stripOuterPlasticRim(data, outW, outH, rimType, true);
  ctx.putImageData(imageData, 0, 0);

  // Deskew document text lines strictly straight (in any script) when tiny residual slant >= 0.75° is detected
  if (options.scanType === 'document') {
    const autoSkew = detectTextBaselineSkewDegrees(data, outW, outH);
    const extraFine = options.quad ? (options.rotationDegrees ?? 0) : 0;
    const fineDeg = Math.max(-7, Math.min(7, autoSkew + extraFine));
    if (Math.abs(fineDeg) >= 0.75) {
      const rotCanvas = document.createElement('canvas');
      rotCanvas.width = outW;
      rotCanvas.height = outH;
      const rCtx = rotCanvas.getContext('2d', { willReadFrequently: true });
      if (rCtx) {
        rCtx.fillStyle = '#ffffff';
        rCtx.fillRect(0, 0, outW, outH);
        rCtx.imageSmoothingEnabled = true;
        rCtx.imageSmoothingQuality = 'high';
        rCtx.translate(outW / 2, outH / 2);
        rCtx.rotate((fineDeg * Math.PI) / 180);
        rCtx.drawImage(outCanvas, -outW / 2, -outH / 2, outW, outH);
        ctx.drawImage(rotCanvas, 0, 0);
        imageData = ctx.getImageData(0, 0, outW, outH);
        data = imageData.data;
      }
    }
  }

  if (options.scanType === 'document') {
    removePaperDustSpeckles(data, outW, outH);
  }

  // Smooth document paper illumination field (larger 16px grid spans fold shadows & uneven lighting without gray margin halos)
  const illum =
    options.scanType === 'document'
      ? buildIlluminationMap(data, outW, outH, 16, 4, 3)
      : buildIlluminationMap(data, outW, outH, 10, 5, 3);

  const photoMask =
    options.scanType === 'document' && options.colorMode !== 'bw'
      ? buildPhotoRegionMask(data, outW, outH, illum)
      : undefined;

  const contrast = options.contrast ?? (options.scanType === 'document' ? 1.16 : 1.2);
  const brightness = options.brightness ?? (options.scanType === 'document' ? 4 : 6);
  const whiteThresh = Math.max(194, Math.min(230, 214 - brightness * 0.45));

  // Precompute normalized luminance map for fast local gradient check (protects anti-aliased text strokes!)
  const normLumMap = options.scanType === 'document' ? new Float32Array(outW * outH) : null;
  if (normLumMap) {
    for (let p = 0; p < outW * outH; p++) {
      const i = p * 4;
      const lw = Math.max(95, illum[p]);
      const nr = Math.min(255, (data[i] / lw) * 255);
      const ng = Math.min(255, (data[i + 1] / lw) * 255);
      const nb = Math.min(255, (data[i + 2] / lw) * 255);
      normLumMap[p] = 0.299 * nr + 0.587 * ng + 0.114 * nb;
    }
  }

  for (let p = 0; p < outW * outH; p++) {
    const i = p * 4;
    const localWhite = Math.max(95, illum[p]);

    if (options.scanType === 'document' && normLumMap) {
      const origR = data[i];
      const origG = data[i + 1];
      const origB = data[i + 2];
      const normR = Math.min(255, (origR / localWhite) * 255);
      const normG = Math.min(255, (origG / localWhite) * 255);
      const normB = Math.min(255, (origB / localWhite) * 255);
      const normLum = normLumMap[p];
      const origSat = Math.max(origR, origG, origB) - Math.min(origR, origG, origB);
      const normSat = Math.max(normR, normG, normB) - Math.min(normR, normG, normB);
      const isPhotoPixel = photoMask ? photoMask[p] >= 0.45 : false;

      if (isPhotoPixel) {
        const r = origR * 0.85 + normR * 0.15;
        const g = origG * 0.85 + normG * 0.15;
        const b = origB * 0.85 + normB * 0.15;
        data[i] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r);
        data[i + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
        data[i + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
      } else if ((origSat >= 24 || normSat >= 28) && normLum < whiteThresh + 4) {
        // Blue/red pen, stamps & seals: clean vibrant ink on pure #ffffff white paper
        const cAmt = Math.min(1.22, Math.max(1.06, contrast));
        const r = Math.max(0, Math.min(255, (normR - 148) * cAmt + 138));
        const g = Math.max(0, Math.min(255, (normG - 148) * cAmt + 138));
        const b = Math.max(0, Math.min(255, (normB - 148) * cAmt + 138));
        if (options.colorMode === 'bw') {
          const bw = Math.max(0, Math.min(255, Math.round(0.299 * r + 0.587 * g + 0.114 * b)));
          data[i] = bw;
          data[i + 1] = bw;
          data[i + 2] = bw;
        } else {
          data[i] = Math.round(r);
          data[i + 1] = Math.round(g);
          data[i + 2] = Math.round(b);
        }
      } else if (normLum >= whiteThresh && normSat <= 28) {
        data[i] = 255;
        data[i + 1] = 255;
        data[i + 2] = 255;
      } else {
        // Measure local stroke sharpness (4-neighbor + 2px stroke delta) so thin headings & fine fonts are NEVER erased,
        // while smooth flat gray paper shadows melt cleanly to pure #ffffff!
        const x = p % outW;
        const y = (p - x) / outW;
        let localGrad = 0;
        let minNeighLum = normLum;
        if (x > 1 && x < outW - 2 && y > 1 && y < outH - 2) {
          const l1 = normLumMap[p - 1];
          const r1 = normLumMap[p + 1];
          const u1 = normLumMap[p - outW];
          const d1 = normLumMap[p + outW];
          const l2 = normLumMap[p - 2];
          const r2 = normLumMap[p + 2];
          const u2 = normLumMap[p - 2 * outW];
          const d2 = normLumMap[p + 2 * outW];
          localGrad = Math.max(
            Math.abs(l1 - r1),
            Math.abs(u1 - d1),
            Math.abs(l2 - r2) * 0.85,
            Math.abs(u2 - d2) * 0.85
          );
          minNeighLum = Math.min(l1, r1, u1, d1, l2, r2, u2, d2);
        }

        // Smooth paper shadow or faint fold gradient with zero nearby crisp ink -> lift to pure white
        if (normLum >= 162 && normSat <= 26 && localGrad < 16 && minNeighLum >= 152) {
          data[i] = 255;
          data[i + 1] = 255;
          data[i + 2] = 255;
        } else {
          // Real ink pixel or anti-aliased glyph edge: preserve full letter body smoothly & deepen clarity
          const cAmt = Math.max(1.06, Math.min(1.34, contrast * 1.04));
          const cLum = Math.max(0, Math.min(normLum, (normLum - 152) * cAmt + 132));
          if (options.colorMode === 'bw') {
            const bw = Math.round(cLum);
            data[i] = bw;
            data[i + 1] = bw;
            data[i + 2] = bw;
          } else {
            const scale = normLum > 1 ? cLum / normLum : 1;
            data[i] = Math.max(0, Math.min(255, Math.round(normR * scale)));
            data[i + 1] = Math.max(0, Math.min(255, Math.round(normG * scale)));
            data[i + 2] = Math.max(0, Math.min(255, Math.round(normB * scale)));
          }
        }
      }
    } else {
      const gain = 255 / localWhite;
      let r = Math.min(255, data[i] * gain);
      let g = Math.min(255, data[i + 1] * gain);
      let b = Math.min(255, data[i + 2] * gain);

      if (options.colorMode === 'bw') {
        let lum = 0.299 * r + 0.587 * g + 0.114 * b;
        lum = (lum - 128) * contrast + 128 + brightness;
        if (lum >= 194) lum = 255;
        const c = lum < 0 ? 0 : lum > 255 ? 255 : Math.round(lum);
        data[i] = c;
        data[i + 1] = c;
        data[i + 2] = c;
      } else {
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);

        if (lum > 188 && sat < 36) {
          data[i] = 255;
          data[i + 1] = 255;
          data[i + 2] = 255;
        } else {
          r = (r - 128) * contrast + 128 + brightness;
          g = (g - 128) * contrast + 128 + brightness;
          b = (b - 128) * contrast + 128 + brightness;
          data[i] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r);
          data[i + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
          data[i + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
        }
      }
    }
  }

  applySharpen(data, outW, outH, options.scanType === 'nid' ? 0.36 : 0.18, photoMask);
  stripOuterPlasticRim(data, outW, outH, rimType, false);
  if (options.scanType === 'document') {
    removeDocumentGlitchBlotches(data, outW, outH, photoMask);
  }
  ctx.putImageData(imageData, 0, 0);

  // High-detail output for zero-blur A4 PDF export
  return outCanvas.toDataURL('image/jpeg', 0.96);
}

/**
 * Compresses a high-resolution scan within Firestore's 335 KB per-field limit
 * when saving/syncing across devices, without degrading the local PDF export.
 */
export async function compressForCloudSync(dataUrl: string, maxBytes = 330_000): Promise<string> {
  if (dataUrl.length <= maxBytes) return dataUrl;
  const img = await loadImageElement(dataUrl);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;

  const scale = Math.min(1, 1654 / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * scale);
  c.height = Math.round(h * scale);
  const ctx = c.getContext('2d');
  if (!ctx) return dataUrl.slice(0, maxBytes);
  ctx.drawImage(img, 0, 0, c.width, c.height);

  let q = 0.82;
  let out = c.toDataURL('image/jpeg', q);
  while (out.length > maxBytes && q > 0.48) {
    q -= 0.08;
    out = c.toDataURL('image/jpeg', q);
  }
  return out;
}

function parsePlainTextIntoBlocks(rawText: string): DocumentBlock[] {
  const lines = rawText.replace(/\r\n/g, '\n').split('\n');
  const result: DocumentBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (/^([•\-*]|\d+[.)])\s+/.test(trimmed)) {
      result.push({
        type: 'bullet',
        text: trimmed.replace(/^([•\-*])\s+/, ''),
        align: 'left',
      });
    } else if (i === 0 && trimmed.length <= 72) {
      result.push({ type: 'heading', text: trimmed, align: 'left' });
    } else if (trimmed.length <= 54 && trimmed.endsWith(':')) {
      result.push({ type: 'subheading', text: trimmed, align: 'left' });
    } else {
      result.push({ type: 'paragraph', text: trimmed, align: 'left' });
    }
  }
  return result;
}

function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const paragraphs = text.replace(/\r\n/g, '\n').split('\n');
  const lines: string[] = [];

  for (const para of paragraphs) {
    const clean = para.trim();
    if (!clean) {
      lines.push('');
      continue;
    }
    const words = clean.split(/\s+/);
    let current = '';

    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
      } else {
        if (current) {
          lines.push(current);
          current = '';
        }
        // Fallback character wrapping for very long tokens or CJK strings
        if (ctx.measureText(word).width > maxWidth) {
          let chunk = '';
          for (const ch of Array.from(word)) {
            if (ctx.measureText(chunk + ch).width > maxWidth && chunk) {
              lines.push(chunk);
              chunk = ch;
            } else {
              chunk += ch;
            }
          }
          current = chunk;
        } else {
          current = word;
        }
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

/**
 * Generates a brand-new 200 DPI (1654×2339) pure-white A4 document image from
 * free Gemini structured layout blocks or verbatim text, completely free of shadows/background.
 */
export function renderStructuredDocumentImage(
  blocks: DocumentBlock[],
  colorMode: ColorMode,
  fallbackText = ''
): string {
  const pageW = 1654;
  const pageH = 2339;
  const canvas = document.createElement('canvas');
  canvas.width = pageW;
  canvas.height = pageH;

  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const resolvedBlocks =
    blocks.length > 0 ? blocks : parsePlainTextIntoBlocks(fallbackText);

  const fontStack =
    '"Inter", "Noto Sans", "Noto Sans Bengali", "Noto Sans Arabic", system-ui, -apple-system, "Segoe UI", sans-serif';
  const inkColor = colorMode === 'bw' ? '#000000' : '#0f172a';
  const subInkColor = colorMode === 'bw' ? '#111111' : '#1e293b';

  const measureLayoutHeight = (scale: number): number => {
    const marginX = 148;
    const maxW = pageW - marginX * 2;
    let y = 148;

    for (const block of resolvedBlocks) {
      const isHeading = block.type === 'heading';
      const isSub = block.type === 'subheading';
      const isBullet = block.type === 'bullet';
      const fontSize = Math.round((isHeading ? 42 : isSub ? 32 : 27) * scale);
      const lineGap = Math.round(fontSize * 1.46);
      const indent = isBullet ? 52 : 0;

      ctx.font = `${isHeading || isSub ? '700' : '400'} ${fontSize}px ${fontStack}`;
      const lines = wrapCanvasText(ctx, block.text, maxW - indent);
      y += lines.length * lineGap;
      y += Math.round((isHeading ? 24 : isSub ? 16 : isBullet ? 10 : 20) * scale);
    }
    return y + 140;
  };

  let scale = 1.0;
  while (scale > 0.64 && measureLayoutHeight(scale) > pageH) {
    scale -= 0.06;
  }

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, pageW, pageH);

  const marginX = 148;
  const maxW = pageW - marginX * 2;
  let cursorY = 152;

  for (const block of resolvedBlocks) {
    if (cursorY > pageH - 110) break;

    const isHeading = block.type === 'heading';
    const isSub = block.type === 'subheading';
    const isBullet = block.type === 'bullet';
    const fontSize = Math.round((isHeading ? 42 : isSub ? 32 : 27) * scale);
    const lineGap = Math.round(fontSize * 1.46);
    const indent = isBullet ? 52 : 0;
    const isRtl = /[\u0590-\u08FF]/.test(block.text);

    ctx.font = `${isHeading || isSub ? '700' : '400'} ${fontSize}px ${fontStack}`;
    ctx.fillStyle = isHeading ? inkColor : subInkColor;
    ctx.textBaseline = 'top';

    const cleanText = isBullet
      ? block.text.replace(/^[•\-*]\s+/, '').trim()
      : block.text;
    const lines = wrapCanvasText(ctx, cleanText, maxW - indent);

    const align: CanvasTextAlign = block.align ?? (isRtl ? 'right' : 'left');
    ctx.textAlign = align;
    ctx.direction = isRtl ? 'rtl' : 'ltr';

    for (let li = 0; li < lines.length; li++) {
      if (cursorY + lineGap > pageH - 96) break;
      const line = lines[li];

      if (isBullet && li === 0) {
        ctx.textAlign = 'left';
        ctx.fillText('•', isRtl ? pageW - marginX - 24 : marginX + 14, cursorY);
        ctx.textAlign = align;
      }

      let drawX = marginX + indent;
      if (align === 'center') {
        drawX = pageW / 2;
      } else if (align === 'right') {
        drawX = pageW - marginX - (isBullet ? indent : 0);
      }

      ctx.fillText(line, drawX, cursorY);
      cursorY += lineGap;
    }

    cursorY += Math.round((isHeading ? 24 : isSub ? 16 : isBullet ? 10 : 20) * scale);
  }

  return canvas.toDataURL('image/jpeg', 0.94);
}

/**
 * Extracts pure paper-free document contents (text, signatures, stamps, tables, embedded photos)
 * from an already cleaned/warped canvas buffer and centers them onto a spotless pure #ffffff A4 page.
 * Avoids double-running aggressive illumination/sharpening halos over compressed JPEGs.
 */
function placeCleanContentOnWhiteA4(
  canvas: HTMLCanvasElement,
  data: Uint8ClampedArray,
  outW: number,
  outH: number,
  photoMask?: Float32Array
): string {
  removeDocumentGlitchBlotches(data, outW, outH, photoMask);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (ctx) {
    ctx.putImageData(new ImageData(new Uint8ClampedArray(data), outW, outH), 0, 0);
  }

  const marginEdge = Math.max(8, Math.round(Math.min(outW, outH) * 0.01));
  let minX = outW;
  let minY = outH;
  let maxX = -1;
  let maxY = -1;

  // Measure real dark ink / rich colored ink bounds (ignore pale gray stray traces >= 205)
  for (let y = marginEdge; y < outH - marginEdge; y++) {
    let rowInk = 0;
    for (let x = marginEdge; x < outW - marginEdge; x += 2) {
      const p = (y * outW + x) * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (lum < 196 || sat >= 28) {
        rowInk++;
      }
    }
    if (rowInk >= 2) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  for (let x = marginEdge; x < outW - marginEdge; x++) {
    let colInk = 0;
    for (let y = Math.max(marginEdge, minY); y <= Math.min(outH - marginEdge - 1, maxY); y += 2) {
      const p = (y * outW + x) * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (lum < 196 || sat >= 28) {
        colInk++;
      }
    }
    if (colInk >= 2) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
  }

  const isLandscapePage = outW > outH * 1.08;
  const pageW = isLandscapePage ? 2339 : 1654;
  const pageH = isLandscapePage ? 1654 : 2339;

  const whitePage = document.createElement('canvas');
  whitePage.width = pageW;
  whitePage.height = pageH;
  const wCtx = whitePage.getContext('2d');
  if (!wCtx) return canvas.toDataURL('image/jpeg', 0.96);

  wCtx.fillStyle = '#ffffff';
  wCtx.fillRect(0, 0, pageW, pageH);
  wCtx.imageSmoothingEnabled = true;
  wCtx.imageSmoothingQuality = 'high';

  const contentW = maxX - minX + 1;
  const contentH = maxY - minY + 1;
  if (contentW >= outW * 0.08 && contentH >= outH * 0.06) {
    const padX = Math.round(pageW * 0.06);
    const padY = Math.round(pageH * 0.055);
    const availW = pageW - padX * 2;
    const availH = pageH - padY * 2;
    const fitScale = Math.min(availW / contentW, availH / contentH);
    const drawW = Math.round(contentW * fitScale);
    const drawH = Math.round(contentH * fitScale);
    const drawX = Math.round((pageW - drawW) / 2);
    const drawY = Math.round((pageH - drawH) / 2);
    wCtx.drawImage(canvas, minX, minY, contentW, contentH, drawX, drawY, drawW, drawH);
    return whitePage.toDataURL('image/jpeg', 0.96);
  }

  const fitScale = Math.min(pageW / outW, pageH / outH);
  const drawW = Math.round(outW * fitScale);
  const drawH = Math.round(outH * fitScale);
  const drawX = Math.round((pageW - drawW) / 2);
  const drawY = Math.round((pageH - drawH) / 2);
  wCtx.drawImage(canvas, 0, 0, outW, outH, drawX, drawY, drawW, drawH);
  return whitePage.toDataURL('image/jpeg', 0.96);
}

/**
 * Generates a spotless pure #ffffff full-A4 White Page directly from a processed scan WITHOUT
 * compounding illumination normalization or edge halos over already-thresholded paper.
 */
export async function regenerateDetailedPlainDocument(
  cleanedDataUrl: string,
  colorMode: ColorMode,
  _contrast = 1.16,
  _brightness = 4
): Promise<string> {
  const img = await loadImageElement(cleanedDataUrl);
  const srcW = img.naturalWidth || img.width || 1654;
  const srcH = img.naturalHeight || img.height || 2339;
  const isLandscape = srcW > srcH * 1.08;
  const outW = isLandscape ? 2339 : 1654;
  const outH = isLandscape ? 1654 : 2339;

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return cleanedDataUrl;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outW, outH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const fitScale = Math.min(outW / srcW, outH / srcH);
  const drawW = Math.round(srcW * fitScale);
  const drawH = Math.round(srcH * fitScale);
  const drawX = Math.round((outW - drawW) / 2);
  const drawY = Math.round((outH - drawH) / 2);
  ctx.drawImage(img, 0, 0, srcW, srcH, drawX, drawY, drawW, drawH);

  const imageData = ctx.getImageData(0, 0, outW, outH);
  const data = imageData.data;

  stripOuterPlasticRim(data, outW, outH, 'document', false);
  removePaperDustSpeckles(data, outW, outH);

  const lumBuf = new Float32Array(outW * outH);
  for (let p = 0; p < outW * outH; p++) {
    const i = p * 4;
    lumBuf[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }

  // Gently whiten faint residual shadow grain while keeping 100% of anti-aliased & sharp ink strokes crisp
  for (let p = 0; p < outW * outH; p++) {
    const i = p * 4;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const lum = lumBuf[p];
    const sat = Math.max(r, g, b) - Math.min(r, g, b);

    let localGrad = 0;
    const x = p % outW;
    const y = (p - x) / outW;
    if (x > 0 && x < outW - 1 && y > 0 && y < outH - 1) {
      localGrad = Math.max(
        Math.abs(lumBuf[p - 1] - lumBuf[p + 1]),
        Math.abs(lumBuf[p - outW] - lumBuf[p + outW])
      );
    }

    if ((lum >= 198 && sat <= 24) || (lum >= 174 && sat <= 20 && localGrad < 14)) {
      data[i] = 255;
      data[i + 1] = 255;
      data[i + 2] = 255;
    } else if (colorMode === 'bw') {
      const bw = Math.round(lum);
      data[i] = bw;
      data[i + 1] = bw;
      data[i + 2] = bw;
    }
  }

  return placeCleanContentOnWhiteA4(canvas, data, outW, outH);
}

/**
 * Post-scan self-repair: applies Gemini's inspected cleanContentBox crop, fixes upright rotation
 * if wrong, strips remaining glitch blotches/shadow boxes, and re-centers onto a full #ffffff A4 page.
 */
export async function repairDocumentPageFromVerifyBox(
  pageImageUrl: string,
  cleanBox: BoundingBox,
  orientationDegrees: 0 | 90 | 180 | 270,
  colorMode: ColorMode
): Promise<string> {
  const img = await loadImageElement(pageImageUrl);
  const srcW = img.naturalWidth || img.width || 1654;
  const srcH = img.naturalHeight || img.height || 2339;

  const cropX = Math.max(0, Math.round((cleanBox.xmin / 1000) * srcW));
  const cropY = Math.max(0, Math.round((cleanBox.ymin / 1000) * srcH));
  const cropW = Math.max(
    48,
    Math.min(srcW - cropX, Math.round(((cleanBox.xmax - cleanBox.xmin) / 1000) * srcW))
  );
  const cropH = Math.max(
    48,
    Math.min(srcH - cropY, Math.round(((cleanBox.ymax - cleanBox.ymin) / 1000) * srcH))
  );

  const rotatedSwapped = orientationDegrees === 90 || orientationDegrees === 270;
  const effW = rotatedSwapped ? cropH : cropW;
  const effH = rotatedSwapped ? cropW : cropH;
  const isLandscape = effW > effH * 1.08;

  const pageW = isLandscape ? 2339 : 1654;
  const pageH = isLandscape ? 1654 : 2339;

  const canvas = document.createElement('canvas');
  canvas.width = pageW;
  canvas.height = pageH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return pageImageUrl;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, pageW, pageH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const padX = Math.round(pageW * 0.06);
  const padY = Math.round(pageH * 0.055);
  const fitScale = Math.min((pageW - padX * 2) / effW, (pageH - padY * 2) / effH);
  const drawW = Math.round(cropW * fitScale);
  const drawH = Math.round(cropH * fitScale);

  ctx.save();
  ctx.translate(pageW / 2, pageH / 2);
  if (orientationDegrees !== 0) {
    ctx.rotate((orientationDegrees * Math.PI) / 180);
  }
  ctx.drawImage(img, cropX, cropY, cropW, cropH, -drawW / 2, -drawH / 2, drawW, drawH);
  ctx.restore();

  const imageData = ctx.getImageData(0, 0, pageW, pageH);
  const data = imageData.data;

  stripOuterPlasticRim(data, pageW, pageH, 'document', false);
  removePaperDustSpeckles(data, pageW, pageH);

  for (let p = 0; p < pageW * pageH; p++) {
    const i = p * 4;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    if (lum >= 198 && sat <= 24) {
      data[i] = 255;
      data[i + 1] = 255;
      data[i + 2] = 255;
    } else if (colorMode === 'bw') {
      const bw = Math.round(lum);
      data[i] = bw;
      data[i + 1] = bw;
      data[i + 2] = bw;
    }
  }

  return placeCleanContentOnWhiteA4(canvas, data, pageW, pageH);
}

function optionsColorIsBw(colorMode: ColorMode): boolean {
  return colorMode === 'bw';
}


