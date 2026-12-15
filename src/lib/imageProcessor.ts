import type { BoundingBox, ColorMode, DocumentBlock, ScanType } from '../types';
import {
  detectDocumentQuad,
  quadPixelSize,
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
  ds = 10,
  rad = 6,
  sRad = 4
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
        photoMask && photoMask[pIdx] > 0.35 ? Math.min(0.18, amount * 0.75) : amount;

      const top = ((y - 1) * w + x) * 4;
      const bot = ((y + 1) * w + x) * 4;
      const lft = (y * w + (x - 1)) * 4;
      const rgt = (y * w + (x + 1)) * 4;

      for (let c = 0; c < 3; c++) {
        const center = copy[i + c];
        const avg = (copy[top + c] + copy[bot + c] + copy[lft + c] + copy[rgt + c]) * 0.25;
        const val = center + (center - avg) * localAmount;
        data[i + c] = val < 0 ? 0 : val > 255 ? 255 : Math.round(val);
      }
    }
  }
}

/**
 * Strictly detects ONLY real large embedded photos/portraits/faces (>= 4 connected 24x24 tiles
 * with <= 35% bare white paper). Never flags handwritten or printed text lines, eliminating gray word boxes.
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
      let midToneCount = 0;

      for (let y = y0; y < y1; y += 2) {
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
          const isWarmSkin = r > g && g >= b && r - b >= 14 && lum >= 90 && lum <= 238;

          if (rel >= 0.85 && sat < 22) paperCount++;
          if (sat >= 24 || isWarmSkin) colorCount++;
          if (rel < 0.84 && lum >= 36 && sat < 24) midToneCount++;
          total++;
        }
      }

      if (total > 0) {
        const paperRatio = paperCount / total;
        const colorRatio = colorCount / total;
        const midToneRatio = midToneCount / total;
        // Text tiles on white paper have 55%-92% paper; real photos have <= 36% bare paper
        if (paperRatio <= 0.36 && (colorRatio >= 0.18 || midToneRatio >= 0.56)) {
          rawPhoto[gy * gw + gx] = 1;
        }
      }
    }
  }

  // Require connected regions of >= 4 tiles (>= ~2300 px^2) so isolated ink blobs never trigger gray boxes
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
    if (comp.length >= 4) {
      for (const idx of comp) filtered[idx] = 1;
    }
  }

  // Smoothly fill interior highlights inside confirmed large photo regions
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
      if (neighbors >= 4) filled[gy * gw + gx] = 1;
    }
  }

  const dilated = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      let has = 0;
      for (let dy = -1; dy <= 1 && !has; dy++) {
        const yy = gy + dy;
        if (yy < 0 || yy >= gh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = gx + dx;
          if (xx < 0 || xx >= gw) continue;
          if (filled[yy * gw + xx]) {
            has = 1;
            break;
          }
        }
      }
      dilated[gy * gw + gx] = has;
    }
  }

  // Upsample softly to pixel mask (0..1)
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

      const v00 = dilated[y0 * gw + x0];
      const v10 = dilated[y0 * gw + x1];
      const v01 = dilated[y1 * gw + x0];
      const v11 = dilated[y1 * gw + x1];
      const top = v00 + (v10 - v00) * wx;
      const bot = v01 + (v11 - v01) * wx;
      fullMask[y * w + x] = top + (bot - top) * wy;
    }
  }
  return fullMask;
}

/**
 * Automatically detects the document/card perspective quad on an image if none is provided.
 */
export async function detectQuadFromImageUrl(
  sourceDataUrl: string,
  mode: ScanType = 'document'
): Promise<QuadPoints | null> {
  const img = await loadImageElement(sourceDataUrl);
  const w = 180;
  const h = Math.max(100, Math.round(((img.naturalHeight || 1000) / (img.naturalWidth || 1000)) * w));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, w, h);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  return detectDocumentQuad(rgba, w, h, mode);
}

/**
 * Flood-fills inward from the 4 edges (up to ~3.2% depth) to wipe out colored desk slivers,
 * shadows, and laminated plastic edges to #ffffff — while strictly preserving crisp black
 * printed borders around documents or ID cards.
 */
function stripOuterPlasticRim(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  scanType: 'nid' | 'document' = 'document'
): void {
  const maxDepth = Math.max(
    12,
    Math.round(Math.min(w, h) * (scanType === 'nid' ? 0.055 : 0.032))
  );
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;

  const isCleanWhite = (idx: number): boolean => {
    const p = idx * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    return lum >= 192 && sat <= 34;
  };

  // Detect whether a dark perimeter pixel is part of a thin crisp black printed border
  // sitting next to bright white paper inward (not a broad dark desk corner).
  const isPrintedBlackBorder = (idx: number): boolean => {
    const p = idx * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    if (lum >= 82 || sat > 30) return false;

    const x = idx % w;
    const y = (idx - x) / w;
    const dx = x < w * 0.5 ? 1 : -1;
    const dy = y < h * 0.5 ? 1 : -1;
    const probeMax = 24;

    for (let step = 2; step <= probeMax; step += 2) {
      const nx = x + dx * step;
      if (nx >= 0 && nx < w && isCleanWhite(y * w + nx)) return true;
      const ny = y + dy * step;
      if (ny >= 0 && ny < h && isCleanWhite(ny * w + x)) return true;
    }
    return false;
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

    // Preserve crisp dark printed card/document borders everywhere
    if (lum < 82 && sat <= 30 && isPrintedBlackBorder(idx)) return false;

    const x = idx % w;
    const y = (idx - x) / w;
    const edgeDist = Math.min(x, w - 1 - x, y, h - 1 - y);

    // For NID cards, stop flood-fill once opaque colored card artwork/emblem or crisp ink begins
    if (scanType === 'nid' && edgeDist >= 4) {
      if (sat > 42 && lum < 212) return false;
      if (lum < 135 && sat <= 34) return false;
    } else if (lum >= 216 && sat <= 26) {
      return false;
    }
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

  // Clean outer 3px perimeter plastic/shadow remnants (preserving crisp printed black borders)
  const edgePad = scanType === 'nid' ? 3 : 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x < edgePad || x >= w - edgePad || y < edgePad || y >= h - edgePad) {
        const idx = y * w + x;
        const p = idx * 4;
        const lum = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        const sat = Math.max(data[p], data[p + 1], data[p + 2]) - Math.min(data[p], data[p + 1], data[p + 2]);
        if (sat > 26 || (lum >= 82 && lum < 224)) {
          data[p] = 255;
          data[p + 1] = 255;
          data[p + 2] = 255;
        }
      }
    }
  }
}

/**
 * Strictly removes residual desk/table background wedges & jagged shadows left along
 * folded or curved document edges after perspective warp, seamlessly turning them
 * into clean natural paper page without ever touching black/colored text near margins.
 */
function removeFoldedEdgeBackgroundAndTurnIntoPage(
  data: Uint8ClampedArray,
  w: number,
  h: number
): void {
  // 1) Estimate true interior clean paper RGB from 60th..88th luminance percentiles inside [18%..82%]
  const samples: Array<{ r: number; g: number; b: number; lum: number }> = [];
  const xStart = Math.floor(w * 0.18);
  const xEnd = Math.ceil(w * 0.82);
  const yStart = Math.floor(h * 0.18);
  const yEnd = Math.ceil(h * 0.82);
  const step = Math.max(4, Math.floor(Math.min(w, h) / 70));

  for (let y = yStart; y < yEnd; y += step) {
    for (let x = xStart; x < xEnd; x += step) {
      const p = (y * w + x) * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      samples.push({ r, g, b, lum });
    }
  }

  let paperR = 238;
  let paperG = 238;
  let paperB = 238;
  if (samples.length >= 16) {
    samples.sort((a, b) => a.lum - b.lum);
    const lo = Math.floor(samples.length * 0.6);
    const hi = Math.max(lo + 1, Math.floor(samples.length * 0.9));
    const slice = samples.slice(lo, hi);
    const mid = slice[Math.floor(slice.length * 0.55)];
    paperR = mid.r;
    paperG = mid.g;
    paperB = mid.b;
  }
  const paperLum = 0.299 * paperR + 0.587 * paperG + 0.114 * paperB;
  const paperSat = Math.max(paperR, paperG, paperB) - Math.min(paperR, paperG, paperB);

  // 2) Build coarse 20x20 local paper reference grid so replaced edges blend seamlessly into nearby paper
  const gw = 20;
  const gh = 20;
  const gridR = new Float32Array(gw * gh);
  const gridG = new Float32Array(gw * gh);
  const gridB = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    const cy0 = Math.floor((gy / gh) * h);
    const cy1 = Math.min(h, Math.ceil(((gy + 1) / gh) * h));
    for (let gx = 0; gx < gw; gx++) {
      const cx0 = Math.floor((gx / gw) * w);
      const cx1 = Math.min(w, Math.ceil(((gx + 1) / gw) * w));
      let bestLum = -1;
      let bR = paperR;
      let bG = paperG;
      let bB = paperB;
      const cStep = Math.max(3, Math.floor((cx1 - cx0) / 8));
      for (let yy = cy0; yy < cy1; yy += cStep) {
        for (let xx = cx0; xx < cx1; xx += cStep) {
          const p = (yy * w + xx) * 4;
          const r = data[p];
          const g = data[p + 1];
          const b = data[p + 2];
          const l = 0.299 * r + 0.587 * g + 0.114 * b;
          const dist = (Math.abs(r - paperR) + Math.abs(g - paperG) + Math.abs(b - paperB)) * 0.3333;
          if (dist <= 34 && l > bestLum && l <= 251) {
            bestLum = l;
            bR = r;
            bG = g;
            bB = b;
          }
        }
      }
      const gi = gy * gw + gx;
      gridR[gi] = bR;
      gridG[gi] = bG;
      gridB[gi] = bB;
    }
  }

  // Smooth the paper grid from interior outward so edge cells inherit clean interior paper tone
  for (let pass = 0; pass < 3; pass++) {
    const nR = new Float32Array(gridR);
    const nG = new Float32Array(gridG);
    const nB = new Float32Array(gridB);
    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++) {
        let sR = 0, sG = 0, sB = 0, cnt = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = gy + dy;
          if (yy < 0 || yy >= gh) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = gx + dx;
            if (xx < 0 || xx >= gw) continue;
            const ii = yy * gw + xx;
            sR += gridR[ii];
            sG += gridG[ii];
            sB += gridB[ii];
            cnt++;
          }
        }
        const gi = gy * gw + gx;
        nR[gi] = sR / cnt;
        nG[gi] = sG / cnt;
        nB[gi] = sB / cnt;
      }
    }
    gridR.set(nR);
    gridG.set(nG);
    gridB.set(nB);
  }

  const getLocalPaper = (x: number, y: number): [number, number, number] => {
    const fx = Math.max(0, Math.min(gw - 1.001, (x / Math.max(1, w)) * (gw - 1)));
    const fy = Math.max(0, Math.min(gh - 1.001, (y / Math.max(1, h)) * (gh - 1)));
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const wx = fx - x0, wy = fy - y0;
    const i00 = y0 * gw + x0, i10 = i00 + 1, i01 = i00 + gw, i11 = i01 + 1;
    const r = (gridR[i00] * (1 - wx) + gridR[i10] * wx) * (1 - wy) + (gridR[i01] * (1 - wx) + gridR[i11] * wx) * wy;
    const g = (gridG[i00] * (1 - wx) + gridG[i10] * wx) * (1 - wy) + (gridG[i01] * (1 - wx) + gridG[i11] * wx) * wy;
    const b = (gridB[i00] * (1 - wx) + gridB[i10] * wx) * (1 - wy) + (gridB[i01] * (1 - wx) + gridB[i11] * wx) * wy;
    return [Math.round(r), Math.round(g), Math.round(b)];
  };

  // 3) BFS inward from all 4 outer edges to peel folded/curved desk wedges & shadow rims
  const n = w * h;
  const bgMask = new Uint8Array(n);
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  const maxEdgeDepth = Math.max(18, Math.round(Math.min(w, h) * 0.13));
  const maxCornerDepth = Math.max(24, Math.round(Math.min(w, h) * 0.17));

  const isEdgeBackground = (idx: number): boolean => {
    const x = idx % w;
    const y = (idx - x) / w;
    const edgeDist = Math.min(x, w - 1 - x, y, h - 1 - y);
    const isCornerZone =
      (x < w * 0.18 || x > w * 0.82) && (y < h * 0.18 || y > h * 0.82);
    if (edgeDist > (isCornerZone ? maxCornerDepth : maxEdgeDepth)) return false;

    const p = idx * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);

    const distFromPaper =
      (Math.abs(r - paperR) + Math.abs(g - paperG) + Math.abs(b - paperB)) * 0.3333;
    const lumDiff = Math.abs(lum - paperLum);
    const satDiff = Math.abs(sat - paperSat);

    // Stop immediately once clean paper tone starts (protects text further inside!)
    if (distFromPaper <= 15 && lumDiff <= 16 && satDiff <= 16) return false;

    // Protect thin dark printed text/borders near edges from being treated as desk background
    if (edgeDist >= 4 && lum < 92 && sat <= 32) {
      const rx = x < w * 0.5 ? 0 : w - 1;
      const ry = y < h * 0.5 ? 0 : h - 1;
      const rimIdx =
        Math.min(x, w - 1 - x) <= Math.min(y, h - 1 - y)
          ? (y * w + rx) * 4
          : (ry * w + x) * 4;
      const rimLum = 0.299 * data[rimIdx] + 0.587 * data[rimIdx + 1] + 0.114 * data[rimIdx + 2];
      // If outer rim was bright/paper-like and this is a sharp dark ink line, DO NOT remove
      if (rimLum > 125) return false;
    }

    if (edgeDist < 3) {
      return distFromPaper >= 13 || lumDiff >= 14 || satDiff >= 15;
    }
    return distFromPaper >= 19 || lumDiff >= 21 || satDiff >= 22;
  };

  const trySeed = (idx: number) => {
    if (!bgMask[idx] && isEdgeBackground(idx)) {
      bgMask[idx] = 1;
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
    const cx = curr % w;
    const cy = (curr - cx) / w;
    if (cx > 0) trySeed(curr - 1);
    if (cx < w - 1) trySeed(curr + 1);
    if (cy > 0) trySeed(curr - w);
    if (cy < h - 1) trySeed(curr + w);
  }

  // Turn outer folded/background wedges & non-ink perimeter slivers directly into crisp #ffffff paper
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (bgMask[idx]) {
        const p = idx * 4;
        data[p] = 255;
        data[p + 1] = 255;
        data[p + 2] = 255;
      } else if (x <= 3 || x >= w - 4 || y <= 3 || y >= h - 4) {
        const p = idx * 4;
        const lum = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        const sat = Math.max(data[p], data[p + 1], data[p + 2]) - Math.min(data[p], data[p + 1], data[p + 2]);
        if (lum > 102 && (sat > 20 || Math.abs(lum - paperLum) > 18)) {
          data[p] = 255;
          data[p + 1] = 255;
          data[p + 2] = 255;
        }
      }
    }
  }
}

/**
 * Removes paper dust spots / lint / speckles while preserving 100% of punctuation,
 * diacritics, thin serif strokes, and black or colored text contents.
 */
function removePaperDustSpeckles(data: Uint8ClampedArray, w: number, h: number): void {
  const copy = new Uint8ClampedArray(data);
  const ringOffsets = [
    -2 * w - 2, -2 * w, -2 * w + 2,
    -2,                  2,
     2 * w - 2,  2 * w,  2 * w + 2,
  ];

  for (let y = 8; y < h - 8; y++) {
    for (let x = 8; x < w - 8; x++) {
      const idx = y * w + x;
      const p = idx * 4;
      const r = copy[p];
      const g = copy[p + 1];
      const b = copy[p + 2];
      const cLum = 0.299 * r + 0.587 * g + 0.114 * b;
      const cSat = Math.max(r, g, b) - Math.min(r, g, b);

      // Skip bright paper and vivid color ink
      if (cLum >= 225 || cSat > 38) continue;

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
      // Remove only isolated faint paper specks while keeping 100% of cursive/thin strokes intact
      if (ringMin >= 165 && ringMax - ringMin <= 34 && ringSatMax <= 32 && ringAvgLum - cLum >= 22) {
        let keepInkDot = false;
        if (cLum < 178) {
          for (let oy = -7; oy <= 7 && !keepInkDot; oy += 2) {
            for (let ox = -7; ox <= 7; ox += 2) {
              if (Math.abs(ox) <= 2 && Math.abs(oy) <= 2) continue;
              const np = ((y + oy) * w + (x + ox)) * 4;
              const nl = 0.299 * copy[np] + 0.587 * copy[np + 1] + 0.114 * copy[np + 2];
              if (nl < 165) {
                keepInkDot = true;
                break;
              }
            }
          }
        }
        if (!keepInkDot) {
          const fillR = Math.round(sumR * 0.125);
          const fillG = Math.round(sumG * 0.125);
          const fillB = Math.round(sumB * 0.125);
          data[p] = fillR;
          data[p + 1] = fillG;
          data[p + 2] = fillB;
        }
      }
    }
  }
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
    outW = 1296;
    outH = 817; // Crisp 1296px wide at exact 1.586:1 ISO ID-1 aspect ratio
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

  const imageData = ctx.getImageData(0, 0, outW, outH);
  const data = imageData.data;

  if (options.scanType === 'document') {
    removePaperDustSpeckles(data, outW, outH);
  }

  // Smooth paper surface illumination map (tracks lighting smoothly without blotches or glitches)
  const illum =
    options.scanType === 'document'
      ? buildIlluminationMap(data, outW, outH, 12, 5, 4)
      : buildIlluminationMap(data, outW, outH, 10, 6, 4);

  const photoMask =
    options.scanType === 'document' ? buildPhotoRegionMask(data, outW, outH, illum) : undefined;

  const contrast = options.contrast ?? (options.scanType === 'document' ? 1.18 : 1.2);
  const brightness = options.brightness ?? (options.scanType === 'document' ? 2 : 6);
  const whiteThresh = Math.max(198, Math.min(242, 232 - brightness * 0.45));
  const inkCut = whiteThresh - 24;

  for (let p = 0; p < outW * outH; p++) {
    const i = p * 4;
    const localWhite = Math.max(95, illum[p]);

    if (options.scanType === 'document') {
      const origR = data[i];
      const origG = data[i + 1];
      const origB = data[i + 2];
      const normR = Math.min(255, (origR / localWhite) * 255);
      const normG = Math.min(255, (origG / localWhite) * 255);
      const normB = Math.min(255, (origB / localWhite) * 255);
      const normLum = 0.299 * normR + 0.587 * normG + 0.114 * normB;
      const origSat = Math.max(origR, origG, origB) - Math.min(origR, origG, origB);
      const normSat = Math.max(normR, normG, normB) - Math.min(normR, normG, normB);
      const isPhotoPixel = photoMask ? photoMask[p] >= 0.35 : false;

      if (isPhotoPixel) {
        // Large embedded photos/faces: keep original natural look without white clipping
        const r = origR * 0.85 + normR * 0.15;
        const g = origG * 0.85 + normG * 0.15;
        const b = origB * 0.85 + normB * 0.15;
        if (options.colorMode === 'bw') {
          const bw = Math.max(0, Math.min(255, Math.round(0.299 * r + 0.587 * g + 0.114 * b)));
          data[i] = bw;
          data[i + 1] = bw;
          data[i + 2] = bw;
        } else {
          data[i] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r);
          data[i + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
          data[i + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
        }
      } else if ((origSat >= 22 || normSat >= 26) && normLum < whiteThresh + 4) {
        // Blue/red pen, stamps & seals: clean vibrant ink on pure white paper
        const cAmt = Math.min(1.22, Math.max(1.04, contrast));
        const r = Math.max(0, Math.min(255, (normR - 145) * cAmt + 138));
        const g = Math.max(0, Math.min(255, (normG - 145) * cAmt + 138));
        const b = Math.max(0, Math.min(255, (normB - 145) * cAmt + 138));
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
      } else if (normLum >= whiteThresh) {
        // Pure paper everywhere -> exact #ffffff white matching A4 background
        data[i] = 255;
        data[i + 1] = 255;
        data[i + 2] = 255;
      } else if (normLum <= inkCut) {
        // Dark & faint handwriting/print text: solid unbroken crisp ink without glitches
        const cAmt = Math.max(1.04, Math.min(1.42, contrast * 1.06));
        const cLum = Math.max(0, Math.min(normLum, (normLum - 150) * cAmt + 136));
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
      } else {
        // Smooth anti-aliased transition between ink edge and pure #ffffff white
        const t = (normLum - inkCut) / Math.max(1, whiteThresh - inkCut);
        const whiteBlend = t * t * (3 - 2 * t);
        if (options.colorMode === 'bw') {
          const c = Math.round(normLum + (255 - normLum) * whiteBlend);
          data[i] = c;
          data[i + 1] = c;
          data[i + 2] = c;
        } else {
          data[i] = Math.round(normR + (255 - normR) * whiteBlend);
          data[i + 1] = Math.round(normG + (255 - normG) * whiteBlend);
          data[i + 2] = Math.round(normB + (255 - normB) * whiteBlend);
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
        if (lum >= 198) lum = 255;
        const c = lum < 0 ? 0 : lum > 255 ? 255 : Math.round(lum);
        data[i] = c;
        data[i + 1] = c;
        data[i + 2] = c;
      } else {
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);

        if (lum > 192 && sat < 34) {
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

  applySharpen(data, outW, outH, options.scanType === 'nid' ? 0.42 : 0.24, photoMask);
  if (options.scanType === 'nid') {
    stripOuterPlasticRim(data, outW, outH, 'nid');
  }
  ctx.putImageData(imageData, 0, 0);

  // Keep full high-detail JPEG for crystal-clear A4 PDF export
  return outCanvas.toDataURL('image/jpeg', 0.95);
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
 * Regenerates a completely background-removed, flat, plain-white high-detail document
 * preserving 100% of the exact original design, tables, seals, boxes, and texts with sharper detail.
 */
export async function regenerateDetailedPlainDocument(
  cleanedDataUrl: string,
  colorMode: ColorMode,
  contrast = 1.2,
  brightness = 4
): Promise<string> {
  const img = await loadImageElement(cleanedDataUrl);
  const srcW = img.naturalWidth || img.width || 1400;
  const srcH = img.naturalHeight || img.height || 1980;
  const ratio = srcW / Math.max(1, srcH);

  // Upscale to crisp 200+ DPI detail (2339px long edge) for razor-sharp letters, lines, and seals
  const targetLongEdge = 2339;
  const isPortraitA4 = ratio >= 0.65 && ratio <= 0.77;
  const outW = isPortraitA4
    ? 1654
    : ratio >= 1
      ? targetLongEdge
      : Math.max(1100, Math.round(targetLongEdge * ratio));
  const outH = isPortraitA4
    ? 2339
    : ratio >= 1
      ? Math.max(1100, Math.round(targetLongEdge / ratio))
      : targetLongEdge;

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return cleanedDataUrl;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outW, outH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, outW, outH);

  const imageData = ctx.getImageData(0, 0, outW, outH);
  const data = imageData.data;

  removePaperDustSpeckles(data, outW, outH);

  // Smooth paper surface illumination map
  const illum = buildIlluminationMap(data, outW, outH, 12, 5, 4);
  const photoMask = buildPhotoRegionMask(data, outW, outH, illum);

  const inkBoost = Math.max(1.04, Math.min(1.42, contrast));
  const whiteThresh = Math.max(198, Math.min(242, 232 - brightness * 0.45));
  const inkCut = whiteThresh - 24;

  for (let p = 0; p < outW * outH; p++) {
    const i = p * 4;
    const localWhite = Math.max(95, illum[p]);
    const origR = data[i];
    const origG = data[i + 1];
    const origB = data[i + 2];
    const normR = Math.min(255, (origR / localWhite) * 255);
    const normG = Math.min(255, (origG / localWhite) * 255);
    const normB = Math.min(255, (origB / localWhite) * 255);
    const normLum = 0.299 * normR + 0.587 * normG + 0.114 * normB;
    const origSat = Math.max(origR, origG, origB) - Math.min(origR, origG, origB);
    const normSat = Math.max(normR, normG, normB) - Math.min(normR, normG, normB);

    if (photoMask[p] >= 0.35) {
      const r = origR * 0.85 + normR * 0.15;
      const g = origG * 0.85 + normG * 0.15;
      const b = origB * 0.85 + normB * 0.15;
      if (optionsColorIsBw(colorMode)) {
        const bw = Math.max(0, Math.min(255, Math.round(0.299 * r + 0.587 * g + 0.114 * b)));
        data[i] = bw;
        data[i + 1] = bw;
        data[i + 2] = bw;
      } else {
        data[i] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r);
        data[i + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
        data[i + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
      }
      continue;
    }

    if ((origSat >= 22 || normSat >= 26) && normLum < whiteThresh + 4) {
      const r = Math.max(0, Math.min(255, (normR - 145) * Math.min(1.22, inkBoost) + 138));
      const g = Math.max(0, Math.min(255, (normG - 145) * Math.min(1.22, inkBoost) + 138));
      const b = Math.max(0, Math.min(255, (normB - 145) * Math.min(1.22, inkBoost) + 138));
      if (optionsColorIsBw(colorMode)) {
        const bw = Math.max(0, Math.min(255, Math.round(0.299 * r + 0.587 * g + 0.114 * b)));
        data[i] = bw;
        data[i + 1] = bw;
        data[i + 2] = bw;
      } else {
        data[i] = Math.round(r);
        data[i + 1] = Math.round(g);
        data[i + 2] = Math.round(b);
      }
      continue;
    }

    if (normLum >= whiteThresh) {
      data[i] = 255;
      data[i + 1] = 255;
      data[i + 2] = 255;
    } else if (normLum <= inkCut) {
      const cLum = Math.max(0, Math.min(normLum, (normLum - 150) * inkBoost + 136));
      if (optionsColorIsBw(colorMode)) {
        const val = Math.round(cLum);
        data[i] = val;
        data[i + 1] = val;
        data[i + 2] = val;
      } else {
        const scale = normLum > 1 ? cLum / normLum : 1;
        data[i] = Math.max(0, Math.min(255, Math.round(normR * scale)));
        data[i + 1] = Math.max(0, Math.min(255, Math.round(normG * scale)));
        data[i + 2] = Math.max(0, Math.min(255, Math.round(normB * scale)));
      }
    } else {
      const t = (normLum - inkCut) / Math.max(1, whiteThresh - inkCut);
      const whiteBlend = t * t * (3 - 2 * t);
      if (optionsColorIsBw(colorMode)) {
        const val = Math.round(normLum + (255 - normLum) * whiteBlend);
        data[i] = val;
        data[i + 1] = val;
        data[i + 2] = val;
      } else {
        data[i] = Math.round(normR + (255 - normR) * whiteBlend);
        data[i + 1] = Math.round(normG + (255 - normG) * whiteBlend);
        data[i + 2] = Math.round(normB + (255 - normB) * whiteBlend);
      }
    }
  }

  // Crisp gentle detail restoration (keeps #ffffff white spotless & text unbroken)
  applySharpen(data, outW, outH, 0.24, photoMask);

  ctx.putImageData(imageData, 0, 0);
  return canvas.toDataURL('image/jpeg', 0.95);
}

function optionsColorIsBw(colorMode: ColorMode): boolean {
  return colorMode === 'bw';
}

