import type { BoundingBox, ColorMode, ScanType } from '../types';
import {
  detectDocumentQuad,
  estimatePerspectiveAspectRatio,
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

export const DEFAULT_DOC_CONTRAST = 1.85;
export const DEFAULT_DOC_BRIGHTNESS = -14;
export const DEFAULT_NID_CONTRAST = 1.38;
export const DEFAULT_NID_BRIGHTNESS = 4;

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

interface RgbBackgroundGrid {
  gw: number;
  gh: number;
  r: Float32Array;
  g: Float32Array;
  b: Float32Array;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-5, edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function separableBoxBlur(src: Float32Array, gw: number, gh: number, rad: number, passes: number): void {
  const tmp = new Float32Array(gw * gh);
  for (let pass = 0; pass < passes; pass++) {
    for (let y = 0; y < gh; y++) {
      const row = y * gw;
      for (let x = 0; x < gw; x++) {
        const x0 = x > rad ? x - rad : 0;
        const x1 = x + rad < gw ? x + rad : gw - 1;
        let sum = 0;
        for (let xx = x0; xx <= x1; xx++) sum += src[row + xx];
        tmp[row + x] = sum / (x1 - x0 + 1);
      }
    }
    for (let y = 0; y < gh; y++) {
      const y0 = y > rad ? y - rad : 0;
      const y1 = y + rad < gh ? y + rad : gh - 1;
      const inv = 1 / (y1 - y0 + 1);
      const row = y * gw;
      for (let x = 0; x < gw; x++) {
        let sum = 0;
        for (let yy = y0; yy <= y1; yy++) sum += tmp[yy * gw + x];
        src[row + x] = sum * inv;
      }
    }
  }
}

/**
 * Estimates the local RGB paper surface across shadows and uneven/warm lighting
 * while ignoring pre-cleaned border pixels, clipped pixels, ink strokes, and embedded photos.
 */
function buildRgbPaperBackgroundMap(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  skipMask: Uint8Array | null,
  ds = 14,
  isNid = false
): RgbBackgroundGrid {
  const gw = Math.max(8, Math.ceil(w / ds));
  const gh = Math.max(8, Math.ceil(h / ds));
  const count = gw * gh;
  const rGrid = new Float32Array(count);
  const gGrid = new Float32Array(count);
  const bGrid = new Float32Array(count);
  const valid = new Uint8Array(count);

  const validRs: number[] = [];
  const validGs: number[] = [];
  const validBs: number[] = [];
  const cellCands: Array<{ lum: number; r: number; g: number; b: number }> = [];

  for (let gy = 0; gy < gh; gy++) {
    const y0 = gy * ds;
    const y1 = Math.min(h, y0 + ds);
    for (let gx = 0; gx < gw; gx++) {
      const x0 = gx * ds;
      const x1 = Math.min(w, x0 + ds);
      cellCands.length = 0;
      let cellTotal = 0;

      for (let y = y0; y < y1; y += 2) {
        const row = y * w;
        for (let x = x0; x < x1; x += 2) {
          const pIdx = row + x;
          if (skipMask && skipMask[pIdx]) continue;
          const i = pIdx * 4;
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          if (r >= 254 && g >= 254 && b >= 254) continue;
          cellTotal++;
          const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
          const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
          const sat = maxC - minC;
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          if (sat <= (isNid ? 68 : 48) && lum >= 70) {
            cellCands.push({ lum, r, g, b });
          }
        }
      }

      if (cellCands.length >= Math.max(3, Math.floor(cellTotal * 0.24))) {
        cellCands.sort((a, b) => a.lum - b.lum);
        const pickIdx =
          cellCands.length <= 8
            ? Math.max(0, cellCands.length - 2)
            : Math.min(cellCands.length - 1, Math.floor(cellCands.length * 0.85));
        const pick = cellCands[pickIdx];
        const cIdx = gy * gw + gx;
        rGrid[cIdx] = pick.r;
        gGrid[cIdx] = pick.g;
        bGrid[cIdx] = pick.b;
        valid[cIdx] = 1;
        validRs.push(pick.r);
        validGs.push(pick.g);
        validBs.push(pick.b);
      }
    }
  }

  let globalR = 225;
  let globalG = 225;
  let globalB = 225;
  const validCount = validRs.length;
  if (validCount > 0) {
    validRs.sort((a, b) => a - b);
    validGs.sort((a, b) => a - b);
    validBs.sort((a, b) => a - b);
    const mid = validCount >> 1;
    globalR = validRs[mid];
    globalG = validGs[mid];
    globalB = validBs[mid];
  }

  // Luminance-guided dilation (rad = 3) over valid paper cells so bold headings never pull background dark
  const dilR = new Float32Array(rGrid);
  const dilG = new Float32Array(gGrid);
  const dilB = new Float32Array(bGrid);
  const dilRad = 2;
  for (let gy = 0; gy < gh; gy++) {
    const y0 = Math.max(0, gy - dilRad);
    const y1 = Math.min(gh - 1, gy + dilRad);
    for (let gx = 0; gx < gw; gx++) {
      const cIdx = gy * gw + gx;
      if (!valid[cIdx]) continue;
      let bestLum = 0.299 * rGrid[cIdx] + 0.587 * gGrid[cIdx] + 0.114 * bGrid[cIdx];
      let bestIdx = cIdx;
      const x0 = Math.max(0, gx - dilRad);
      const x1 = Math.min(gw - 1, gx + dilRad);
      for (let yy = y0; yy <= y1; yy++) {
        const row = yy * gw;
        for (let xx = x0; xx <= x1; xx++) {
          const nIdx = row + xx;
          if (!valid[nIdx]) continue;
          const nl = 0.299 * rGrid[nIdx] + 0.587 * gGrid[nIdx] + 0.114 * bGrid[nIdx];
          if (nl > bestLum) {
            bestLum = nl;
            bestIdx = nIdx;
          }
        }
      }
      dilR[cIdx] = rGrid[bestIdx];
      dilG[cIdx] = gGrid[bestIdx];
      dilB[cIdx] = bGrid[bestIdx];
    }
  }
  rGrid.set(dilR);
  gGrid.set(dilG);
  bGrid.set(dilB);

  // 16-pass iterative 8-neighbor masked hole-fill across dense photos, banners, and pre-cleaned edges
  let curValid = valid;
  let nxtValid = new Uint8Array(curValid);
  for (let pass = 0; pass < 16; pass++) {
    let filledAny = false;
    nxtValid.set(curValid);
    for (let gy = 0; gy < gh; gy++) {
      const y0 = gy > 0 ? gy - 1 : 0;
      const y1 = gy < gh - 1 ? gy + 1 : gh - 1;
      for (let gx = 0; gx < gw; gx++) {
        const cIdx = gy * gw + gx;
        if (curValid[cIdx]) continue;
        const x0 = gx > 0 ? gx - 1 : 0;
        const x1 = gx < gw - 1 ? gx + 1 : gw - 1;
        let sR = 0;
        let sG = 0;
        let sB = 0;
        let cnt = 0;
        for (let yy = y0; yy <= y1; yy++) {
          const row = yy * gw;
          for (let xx = x0; xx <= x1; xx++) {
            const nIdx = row + xx;
            if (curValid[nIdx]) {
              sR += rGrid[nIdx];
              sG += gGrid[nIdx];
              sB += bGrid[nIdx];
              cnt++;
            }
          }
        }
        if (cnt > 0) {
          rGrid[cIdx] = sR / cnt;
          gGrid[cIdx] = sG / cnt;
          bGrid[cIdx] = sB / cnt;
          nxtValid[cIdx] = 1;
          filledAny = true;
        }
      }
    }
    const swap = curValid;
    curValid = nxtValid;
    nxtValid = swap;
    if (!filledAny) break;
  }

  for (let i = 0; i < count; i++) {
    if (!curValid[i]) {
      rGrid[i] = globalR;
      gGrid[i] = globalG;
      bGrid[i] = globalB;
    }
  }

  // Dark-poster / full-bleed artwork safeguard when almost no neutral paper is visible
  const validRatio = validCount / Math.max(1, count);
  if (validRatio < 0.06) {
    const lift = Math.min(0.88, (0.06 - validRatio) / 0.06);
    for (let i = 0; i < count; i++) {
      if (rGrid[i] < 235) rGrid[i] += (235 - rGrid[i]) * lift;
      if (gGrid[i] < 235) gGrid[i] += (235 - gGrid[i]) * lift;
      if (bGrid[i] < 235) bGrid[i] += (235 - bGrid[i]) * lift;
    }
  }

  separableBoxBlur(rGrid, gw, gh, 2, 2);
  separableBoxBlur(gGrid, gw, gh, 2, 2);
  separableBoxBlur(bGrid, gw, gh, 2, 2);

  return { gw, gh, r: rGrid, g: gGrid, b: bGrid };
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
  bgGrid: RgbBackgroundGrid,
  isNid = false
): Float32Array {
  const tile = 24;
  const gw = Math.max(4, Math.ceil(w / tile));
  const gh = Math.max(4, Math.ceil(h / tile));
  const rawPhoto = new Uint8Array(gw * gh);
  const bgW = bgGrid.gw;
  const bgH = bgGrid.gh;
  const bgR = bgGrid.r;
  const bgG = bgGrid.g;
  const bgB = bgGrid.b;
  const scaleX = (bgW - 1) / Math.max(1, w);
  const scaleY = (bgH - 1) / Math.max(1, h);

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
        const fy = y * scaleY;
        const by0 = fy | 0;
        const by1 = by0 + 1 < bgH ? by0 + 1 : bgH - 1;
        const wy = fy - by0;
        const row0 = by0 * bgW;
        const row1 = by1 * bgW;
        let prevBright = true;
        for (let x = x0; x < x1; x += 2) {
          const fx = x * scaleX;
          const bx0 = fx | 0;
          const bx1 = bx0 + 1 < bgW ? bx0 + 1 : bgW - 1;
          const wx = fx - bx0;
          const w00 = (1 - wx) * (1 - wy);
          const w10 = wx * (1 - wy);
          const w01 = (1 - wx) * wy;
          const w11 = wx * wy;
          const lr = Math.max(
            88,
            bgR[row0 + bx0] * w00 + bgR[row0 + bx1] * w10 + bgR[row1 + bx0] * w01 + bgR[row1 + bx1] * w11
          );
          const lg = Math.max(
            88,
            bgG[row0 + bx0] * w00 + bgG[row0 + bx1] * w10 + bgG[row1 + bx0] * w01 + bgG[row1 + bx1] * w11
          );
          const lb = Math.max(
            88,
            bgB[row0 + bx0] * w00 + bgB[row0 + bx1] * w10 + bgB[row1 + bx0] * w01 + bgB[row1 + bx1] * w11
          );

          const p = (y * w + x) * 4;
          const r = Math.min(255, (data[p] / lr) * 255);
          const g = Math.min(255, (data[p + 1] / lg) * 255);
          const b = Math.min(255, (data[p + 2] / lb) * 255);
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          const sat = Math.max(r, g, b) - Math.min(r, g, b);
          const rel = lum / 255;
          const isWarmSkin = isNid
            ? r > g && g >= b && r - b >= 24 && lum >= 70 && lum <= 218
            : r > g && g >= b && r - b >= 16 && lum >= 95 && lum <= 238;
          const isBright = rel >= 0.85;

          if (isBright && sat < (isNid ? 36 : 22)) paperCount++;
          if (isNid ? sat >= 46 || (sat >= 30 && lum < 175) || isWarmSkin : sat >= 26 || isWarmSkin) {
            colorCount++;
          }
          if (rel < 0.82 && lum >= 36 && sat < (isNid ? 30 : 22)) continuousMidCount++;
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
        if (
          isNid
            ? paperRatio <= 0.22 &&
              ((colorRatio >= 0.32 && transitionRatio < 0.22) ||
                (midToneRatio >= 0.62 && transitionRatio < 0.18))
            : paperRatio <= 0.3 &&
              (colorRatio >= 0.22 || (midToneRatio >= 0.66 && transitionRatio < 0.18))
        ) {
          rawPhoto[gy * gw + gx] = 1;
        }
      }
    }
  }

  // Require connected regions of >= 4 tiles so signatures/headings never trigger boxes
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
    if (comp.length >= (isNid ? 7 : 4)) {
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
  const w = 480;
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
  const w = 440;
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

interface OutsideSideSamples {
  samples: Array<[number, number, number]>;
  medR: number;
  medG: number;
  medB: number;
}

type FourOutsideSides = [
  OutsideSideSamples,
  OutsideSideSamples,
  OutsideSideSamples,
  OutsideSideSamples,
];

function rgbDist(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  return (Math.abs(r1 - r2) + Math.abs(g1 - g2) + Math.abs(b1 - b2)) * 0.3333;
}

function chromaDist(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  return (
    (Math.abs(r1 - g1 - (r2 - g2)) +
      Math.abs(g1 - b1 - (g2 - b2)) +
      Math.abs(b1 - r1 - (b2 - r2))) *
    0.3333
  );
}

/**
 * Samples representative exterior RGB colors immediately outside each of the 4 edges
 * of the oriented warp quad (0: top, 1: right, 2: bottom, 3: left) on a lightweight probe canvas.
 */
function sampleOutsideQuadSides(img: HTMLImageElement, quad: QuadPoints): FourOutsideSides | undefined {
  const natW = img.naturalWidth || img.width;
  const natH = img.naturalHeight || img.height;
  if (!natW || !natH) return undefined;
  const scale = Math.min(1, 320 / Math.max(natW, natH));
  const pw = Math.max(48, Math.round(natW * scale));
  const ph = Math.max(48, Math.round(natH * scale));
  const c = document.createElement('canvas');
  c.width = pw;
  c.height = ph;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return undefined;
  ctx.drawImage(img, 0, 0, pw, ph);
  const d = ctx.getImageData(0, 0, pw, ph).data;

  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) * 0.25 * (pw - 1);
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) * 0.25 * (ph - 1);
  const sides: OutsideSideSamples[] = [];

  for (let e = 0; e < 4; e++) {
    const ax = quad[e].x * (pw - 1);
    const ay = quad[e].y * (ph - 1);
    const bx = quad[(e + 1) % 4].x * (pw - 1);
    const by = quad[(e + 1) % 4].y * (ph - 1);
    let nx = -(by - ay);
    let ny = bx - ax;
    if (nx * ((ax + bx) * 0.5 - cx) + ny * ((ay + by) * 0.5 - cy) < 0) {
      nx = -nx;
      ny = -ny;
    }
    const nLen = Math.hypot(nx, ny) || 1;
    nx /= nLen;
    ny /= nLen;

    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    const reps: Array<[number, number, number]> = [];

    for (let s = 0; s < 24; s++) {
      const t = 0.04 + (0.92 * s) / 23;
      const ex = ax + (bx - ax) * t;
      const ey = ay + (by - ay) * t;
      for (const off of [3, 7, 13]) {
        const px = Math.round(ex + nx * off);
        const py = Math.round(ey + ny * off);
        if (px < 0 || px >= pw || py < 0 || py >= ph) continue;
        const p = (py * pw + px) * 4;
        const r = d[p];
        const g = d[p + 1];
        const b = d[p + 2];
        rs.push(r);
        gs.push(g);
        bs.push(b);
        if (reps.length < 24) {
          let dup = false;
          for (let k = 0; k < reps.length; k++) {
            if (rgbDist(r, g, b, reps[k][0], reps[k][1], reps[k][2]) < 14) {
              dup = true;
              break;
            }
          }
          if (!dup) reps.push([r, g, b]);
        }
      }
    }

    rs.sort((a, b) => a - b);
    gs.sort((a, b) => a - b);
    bs.sort((a, b) => a - b);
    const m = rs.length >> 1;
    sides.push({
      samples: reps,
      medR: rs[m] ?? 0,
      medG: gs[m] ?? 0,
      medB: bs[m] ?? 0,
    });
  }

  return sides as FourOutsideSides;
}

/**
 * Checks all 4 edges independently after perspective warp & flood-fills inward (including from
 * any previously cleaned frontier) to strip remaining desk, green mat, shadow, finger, wood, or
 * lamination plastic rim to pure #ffffff while preserving interior text, photos, and full-bleed banners.
 */
function stripOuterPlasticRim(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  scanType: 'nid' | 'document' = 'document',
  preIllum = false,
  outsideSides?: FourOutsideSides,
  prevCleanedMask?: Uint8Array | null,
  protectedBannerSides: [boolean, boolean, boolean, boolean] = [false, false, false, false]
): Uint8Array {
  const maxDepth = Math.max(
    scanType === 'nid' ? 10 : 18,
    Math.round(Math.min(w, h) * (scanType === 'nid' ? 0.07 : preIllum ? 0.095 : 0.06))
  );
  const visited = new Uint8Array(w * h);
  const cleaned = new Uint8Array(w * h);
  if (prevCleanedMask) {
    cleaned.set(prevCleanedMask);
  }
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;

  const sampleEdgeRgb = (indices: number[]) => {
    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    for (const idx of indices) {
      if (prevCleanedMask && prevCleanedMask[idx]) continue;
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
      r: rs[m] ?? 245,
      g: gs[m] ?? 245,
      b: bs[m] ?? 245,
    };
  };

  const topEdgeIndices: number[] = [];
  const rgtEdgeIndices: number[] = [];
  const botEdgeIndices: number[] = [];
  const lftEdgeIndices: number[] = [];
  for (let x = 0; x < w; x += 2) {
    topEdgeIndices.push(x);
    botEdgeIndices.push((h - 1) * w + x);
  }
  for (let y = 1; y < h - 1; y += 2) {
    lftEdgeIndices.push(y * w);
    rgtEdgeIndices.push(y * w + (w - 1));
  }

  const sideRims = [
    sampleEdgeRgb(topEdgeIndices),
    sampleEdgeRgb(rgtEdgeIndices),
    sampleEdgeRgb(botEdgeIndices),
    sampleEdgeRgb(lftEdgeIndices),
  ] as const;

  let paperR = 252;
  let paperG = 252;
  let paperB = 252;
  let paperRefLum = 252;
  if (preIllum) {
    const innerPts: Array<{ lum: number; r: number; g: number; b: number }> = [];
    const innerStep = Math.max(8, Math.round(Math.min(w, h) * 0.1));
    const stepY = Math.max(12, Math.floor(h / 24));
    const stepX = Math.max(12, Math.floor(w / 24));
    for (let y = innerStep; y < h - innerStep; y += stepY) {
      for (let x = innerStep; x < w - innerStep; x += stepX) {
        const p = (y * w + x) * 4;
        const r = data[p];
        const g = data[p + 1];
        const b = data[p + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        if (lum >= 85 && sat <= 52) innerPts.push({ lum, r, g, b });
      }
    }
    innerPts.sort((a, b) => a.lum - b.lum);
    if (innerPts.length > 0) {
      const pick = innerPts[Math.floor(innerPts.length * 0.65)];
      paperR = pick.r;
      paperG = pick.g;
      paperB = pick.b;
      paperRefLum = pick.lum;
    } else {
      paperR = 220;
      paperG = 220;
      paperB = 220;
      paperRefLum = 220;
    }
  }

  // Keep only exterior background samples that meaningfully differ from interior paper
  const distinctOutside: Array<Array<[number, number, number]>> = [[], [], [], []];
  if (preIllum && outsideSides) {
    for (let e = 0; e < 4; e++) {
      for (const s of outsideSides[e].samples) {
        if (
          rgbDist(s[0], s[1], s[2], paperR, paperG, paperB) >= 22 ||
          chromaDist(s[0], s[1], s[2], paperR, paperG, paperB) >= 13
        ) {
          distinctOutside[e].push(s);
        }
      }
    }
  }

  // Protect true full-bleed colored printed headers/banners that differ from the outside desk
  // and continue uniformly past maxDepth inward
  if (scanType === 'document' && preIllum && outsideSides) {
    const checkSideBanner = (e: 0 | 1 | 2 | 3) => {
      if (distinctOutside[e].length < 2) return false;
      const rim = sideRims[e];
      const out = outsideSides[e];
      if (chromaDist(rim.r, rim.g, rim.b, paperR, paperG, paperB) < 28) return false;
      if (
        rgbDist(rim.r, rim.g, rim.b, out.medR, out.medG, out.medB) < 34 ||
        chromaDist(rim.r, rim.g, rim.b, out.medR, out.medG, out.medB) < 22
      ) {
        return false;
      }
      let edgeSatCnt = 0;
      let deepMatchCnt = 0;
      let total = 0;
      const probeD = Math.min(maxDepth, Math.floor(Math.min(w, h) * 0.25));
      for (let s = 0; s < 32; s++) {
        const t = 0.08 + (0.84 * s) / 31;
        const ex = e === 0 || e === 2 ? Math.round(t * (w - 1)) : e === 1 ? w - 1 : 0;
        const ey = e === 1 || e === 3 ? Math.round(t * (h - 1)) : e === 2 ? h - 1 : 0;
        const dx = e === 1 ? ex - probeD : e === 3 ? ex + probeD : ex;
        const dy = e === 2 ? ey - probeD : e === 0 ? ey + probeD : ey;
        const ep = (ey * w + ex) * 4;
        const dp = (dy * w + dx) * 4;
        if (chromaDist(data[ep], data[ep + 1], data[ep + 2], paperR, paperG, paperB) >= 26) {
          edgeSatCnt++;
        }
        if (rgbDist(data[dp], data[dp + 1], data[dp + 2], rim.r, rim.g, rim.b) <= 30) {
          deepMatchCnt++;
        }
        total++;
      }
      return total > 0 && edgeSatCnt / total >= 0.72 && deepMatchCnt / total >= 0.65;
    };
    protectedBannerSides[0] = checkSideBanner(0);
    protectedBannerSides[1] = checkSideBanner(1);
    protectedBannerSides[2] = checkSideBanner(2);
    protectedBannerSides[3] = checkSideBanner(3);
  }

  const matchesOutsideBg = (r: number, g: number, b: number, x: number, y: number): boolean => {
    if (!preIllum) return false;
    const reach = maxDepth + 12;
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    for (let e = 0; e < 4; e++) {
      const distSide = e === 0 ? y : e === 1 ? w - 1 - x : e === 2 ? h - 1 - y : x;
      if (distSide > reach) continue;
      const list = distinctOutside[e];
      for (let k = 0; k < list.length; k++) {
        const s = list[k];
        const rd = rgbDist(r, g, b, s[0], s[1], s[2]);
        if (rd <= 30 && chromaDist(r, g, b, s[0], s[1], s[2]) <= 22) return true;
        if (lum < 75 && rd <= 38) {
          const sLum = 0.299 * s[0] + 0.587 * s[1] + 0.114 * s[2];
          if (sLum < 80) return true;
        }
      }
    }
    return false;
  };

  const getNearestSideIndex = (x: number, y: number): 0 | 1 | 2 | 3 => {
    const dTop = y;
    const dRgt = w - 1 - x;
    const dBot = h - 1 - y;
    const dLft = x;
    const minD = Math.min(dTop, dRgt, dBot, dLft);
    if (minD === dTop) return 0;
    if (minD === dRgt) return 1;
    if (minD === dBot) return 2;
    return 3;
  };

  const isCleanPaperPixel = (idx: number): boolean => {
    const p = idx * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    if (preIllum) {
      const thresh = Math.max(138, paperRefLum - 22);
      return (
        lum >= thresh &&
        chromaDist(r, g, b, paperR, paperG, paperB) <= (scanType === 'nid' ? 18 : 14) &&
        rgbDist(r, g, b, paperR, paperG, paperB) <= 30
      );
    }
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    return lum >= 234 && sat <= 16;
  };

  // Preserve thin black printed borders separated from the outer frame (never protect flush dark desks!)
  const isPrintedBlackBorder = (idx: number, x: number, y: number, edgeDist: number): boolean => {
    if (edgeDist <= (scanType === 'nid' ? 2 : 4)) return false;
    const p = idx * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    if (scanType === 'document' && matchesOutsideBg(r, g, b, x, y)) return false;
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    if (lum >= (scanType === 'nid' ? 108 : 65) || sat > (scanType === 'nid' ? 38 : 20)) return false;

    const dx = x < w * 0.5 ? 1 : -1;
    const dy = y < h * 0.5 ? 1 : -1;
    const maxStep = scanType === 'nid' ? 26 : 6;
    const inc = scanType === 'nid' ? 2 : 1;
    for (let step = inc; step <= maxStep; step += inc) {
      const nx = x + dx * step;
      if (nx >= 0 && nx < w && isCleanPaperPixel(y * w + nx)) return true;
      const ny = y + dy * step;
      if (ny >= 0 && ny < h && isCleanPaperPixel(ny * w + x)) return true;
    }
    return false;
  };

  const isRimNoise = (
    idx: number,
    fromEdgeSeed: boolean,
    pr: number,
    pg: number,
    pb: number
  ): boolean => {
    if (cleaned[idx]) return false;
    if (isCleanPaperPixel(idx)) return false;

    const p = idx * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
    const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
    const sat = maxC - minC;

    const x = idx % w;
    const y = (idx - x) / w;
    const edgeDist = Math.min(x, w - 1 - x, y, h - 1 - y);
    const side = getNearestSideIndex(x, y);
    const sideRim = sideRims[side];
    const distFromRim = rgbDist(r, g, b, sideRim.r, sideRim.g, sideRim.b);

    if (scanType === 'nid') {
      if (lum < 105 && sat <= 36 && isPrintedBlackBorder(idx, x, y, edgeDist)) return false;
      if (preIllum && matchesOutsideBg(r, g, b, x, y)) return true;
      if (edgeDist >= 4 && distFromRim >= 34 && (sat >= 36 || lum < 120)) return false;
      if (edgeDist >= 6 && lum < 125 && sat <= 34) return false;
      const stopLum = preIllum ? Math.max(190, paperRefLum - 14) : 244;
      if (edgeDist >= 5 && lum >= stopLum && sat <= 18 && distFromRim >= 24) return false;
      return true;
    }

    const isOutMatch = matchesOutsideBg(r, g, b, x, y);
    if (protectedBannerSides[side] && !isOutMatch && distFromRim <= 34) return false;
    if (lum < 68 && sat <= 24 && isPrintedBlackBorder(idx, x, y, edgeDist)) return false;

    const pChroma = preIllum ? chromaDist(r, g, b, paperR, paperG, paperB) : sat;
    const parentDist = rgbDist(r, g, b, pr, pg, pb);

    if (preIllum) {
      if (isOutMatch) return true;
      if (edgeDist <= 3) return true;
      if (fromEdgeSeed && (lum < paperRefLum - 14 || pChroma >= 13)) return true;
      // Never jump across a sharp luminance cliff from light gray edge shadow into dark printed ink
      if (edgeDist >= 8 && lum < 88 && sat <= 24 && parentDist > 42 && distFromRim > 30) return false;
      if (pChroma <= 18 && lum < paperRefLum - 20 && (lum >= 100 || parentDist <= 42 || distFromRim <= 30)) {
        return true;
      }
      if (
        (lum < paperRefLum - 14 || pChroma >= 15) &&
        (parentDist <= 38 || distFromRim <= 30)
      ) {
        return true;
      }
      return false;
    }

    // Post-illumination cleanup of remaining faint gray shadows, halos & tinted fringes
    if (edgeDist <= 3 && (lum < 246 || sat >= 14)) return true;
    if (edgeDist >= 8 && lum < 88 && sat <= 20) return false;
    if (fromEdgeSeed && (lum < 236 || sat >= 16)) return true;
    return (lum < 234 || sat >= 18) && (parentDist <= 38 || lum >= 110);
  };

  const trySeed = (idx: number, fromEdgeSeed: boolean, pr: number, pg: number, pb: number) => {
    if (!visited[idx] && isRimNoise(idx, fromEdgeSeed, pr, pg, pb)) {
      visited[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < w; x++) {
    const t = x;
    const b = (h - 1) * w + x;
    trySeed(t, true, data[t * 4], data[t * 4 + 1], data[t * 4 + 2]);
    trySeed(b, true, data[b * 4], data[b * 4 + 1], data[b * 4 + 2]);
  }
  for (let y = 1; y < h - 1; y++) {
    const l = y * w;
    const r = y * w + (w - 1);
    trySeed(l, true, data[l * 4], data[l * 4 + 1], data[l * 4 + 2]);
    trySeed(r, true, data[r * 4], data[r * 4 + 1], data[r * 4 + 2]);
  }

  // Also seed the exact 1px frontier adjacent to the previous pass's cleaned background mask
  if (prevCleanedMask) {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      const dY = y < h - 1 - y ? y : h - 1 - y;
      for (let x = 0; x < w; x++) {
        const dX = x < w - 1 - x ? x : w - 1 - x;
        if (dY > maxDepth && dX > maxDepth) {
          x = Math.max(x, w - maxDepth - 2);
          continue;
        }
        const idx = row + x;
        if (prevCleanedMask[idx]) continue;
        if (
          (x > 0 && prevCleanedMask[idx - 1]) ||
          (x < w - 1 && prevCleanedMask[idx + 1]) ||
          (y > 0 && prevCleanedMask[idx - w]) ||
          (y < h - 1 && prevCleanedMask[idx + w])
        ) {
          const p = idx * 4;
          trySeed(idx, true, data[p], data[p + 1], data[p + 2]);
        }
      }
    }
  }

  while (head < tail) {
    const curr = queue[head++];
    cleaned[curr] = 1;
    const x = curr % w;
    const y = (curr - x) / w;
    const p = curr * 4;
    const pr = data[p];
    const pg = data[p + 1];
    const pb = data[p + 2];
    data[p] = 255;
    data[p + 1] = 255;
    data[p + 2] = 255;

    const minEdgeDist = Math.min(x, w - 1 - x, y, h - 1 - y);
    if (minEdgeDist >= maxDepth) continue;

    if (x > 0) trySeed(curr - 1, false, pr, pg, pb);
    if (x < w - 1) trySeed(curr + 1, false, pr, pg, pb);
    if (y > 0) trySeed(curr - w, false, pr, pg, pb);
    if (y < h - 1) trySeed(curr + w, false, pr, pg, pb);
  }

  // 2px inward seam dilation removes bilinear half-desk/half-paper anti-aliased fringe along cleaned edges
  if (scanType === 'document' && preIllum && tail > 0) {
    for (let pass = 0; pass < 2; pass++) {
      const toWipe: number[] = [];
      for (let y = 0; y < h; y++) {
        const dY = y < h - 1 - y ? y : h - 1 - y;
        const row = y * w;
        for (let x = 0; x < w; x++) {
          const dX = x < w - 1 - x ? x : w - 1 - x;
          if (dY > maxDepth && dX > maxDepth) {
            x = Math.max(x, w - maxDepth - 2);
            continue;
          }
          const idx = row + x;
          if (cleaned[idx]) continue;
          if (
            (x > 0 && cleaned[idx - 1]) ||
            (x < w - 1 && cleaned[idx + 1]) ||
            (y > 0 && cleaned[idx - w]) ||
            (y < h - 1 && cleaned[idx + w])
          ) {
            const p = idx * 4;
            const r = data[p];
            const g = data[p + 1];
            const b = data[p + 2];
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            const pChroma = chromaDist(r, g, b, paperR, paperG, paperB);
            const edgeDist = Math.min(dX, dY);
            const side = getNearestSideIndex(x, y);
            if (
              (lum >= 92 || edgeDist <= 6) &&
              (lum < paperRefLum - 8 || pChroma >= 10) &&
              !(protectedBannerSides[side] && rgbDist(r, g, b, sideRims[side].r, sideRims[side].g, sideRims[side].b) <= 32)
            ) {
              toWipe.push(idx);
            }
          }
        }
      }
      for (let k = 0; k < toWipe.length; k++) {
        const idx = toWipe[k];
        const p = idx * 4;
        data[p] = 255;
        data[p + 1] = 255;
        data[p + 2] = 255;
        cleaned[idx] = 1;
      }
    }
  }

  // Row/column outer-band check on all 4 edges: catches residual speckled desk/mat strips
  if (scanType === 'document') {
    const bandMaxY = Math.min(maxDepth, Math.round(h * 0.065));
    const bandMaxX = Math.min(maxDepth, Math.round(w * 0.065));

    const isOuterBandDirty = (idx: number): boolean => {
      if (cleaned[idx] || isCleanPaperPixel(idx)) return false;
      const p = idx * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (preIllum) {
        return lum < paperRefLum - 18 || chromaDist(r, g, b, paperR, paperG, paperB) >= 14;
      }
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      return lum < 224 || sat >= 18;
    };

    const sweepRow = (y: number): boolean => {
      let bgOrClean = 0;
      let dirty = 0;
      let alreadyClean = 0;
      let total = 0;
      const row = y * w;
      for (let x = 0; x < w; x += 3) {
        const idx = row + x;
        if (cleaned[idx]) {
          alreadyClean++;
          bgOrClean++;
        } else if (isOuterBandDirty(idx)) {
          dirty++;
          bgOrClean++;
        }
        total++;
      }
      if (total > 0 && bgOrClean / total >= 0.9 && dirty > 0) {
        for (let x = 0; x < w; x++) {
          const idx = row + x;
          const p = idx * 4;
          data[p] = 255;
          data[p + 1] = 255;
          data[p + 2] = 255;
          cleaned[idx] = 1;
        }
        return true;
      }
      return total > 0 && alreadyClean / total >= 0.94;
    };

    const sweepCol = (x: number): boolean => {
      let bgOrClean = 0;
      let dirty = 0;
      let alreadyClean = 0;
      let total = 0;
      for (let y = 0; y < h; y += 3) {
        const idx = y * w + x;
        if (cleaned[idx]) {
          alreadyClean++;
          bgOrClean++;
        } else if (isOuterBandDirty(idx)) {
          dirty++;
          bgOrClean++;
        }
        total++;
      }
      if (total > 0 && bgOrClean / total >= 0.9 && dirty > 0) {
        for (let y = 0; y < h; y++) {
          const idx = y * w + x;
          const p = idx * 4;
          data[p] = 255;
          data[p + 1] = 255;
          data[p + 2] = 255;
          cleaned[idx] = 1;
        }
        return true;
      }
      return total > 0 && alreadyClean / total >= 0.94;
    };

    if (!protectedBannerSides[0]) {
      for (let y = 0; y < bandMaxY; y++) if (!sweepRow(y)) break;
    }
    if (!protectedBannerSides[2]) {
      for (let y = h - 1; y >= h - bandMaxY; y--) if (!sweepRow(y)) break;
    }
    if (!protectedBannerSides[3]) {
      for (let x = 0; x < bandMaxX; x++) if (!sweepCol(x)) break;
    }
    if (!protectedBannerSides[1]) {
      for (let x = w - 1; x >= w - bandMaxX; x--) if (!sweepCol(x)) break;
    }
  }

  // Clean tiny outer perimeter warp edge sliver without cutting protected full-bleed designs
  const edgePad = scanType === 'document' ? 3 : 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x < edgePad || x >= w - edgePad || y < edgePad || y >= h - edgePad) {
        const idx = y * w + x;
        if (cleaned[idx]) continue;
        const p = idx * 4;
        const lum = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        const sat = Math.max(data[p], data[p + 1], data[p + 2]) - Math.min(data[p], data[p + 1], data[p + 2]);
        const side = getNearestSideIndex(x, y);
        const shouldClean =
          scanType === 'document'
            ? !protectedBannerSides[side] && !isCleanPaperPixel(idx)
            : (sat > 22 || lum >= 105) && (lum < 252 || sat > 12);
        if (shouldClean) {
          data[p] = 255;
          data[p + 1] = 255;
          data[p + 2] = 255;
          cleaned[idx] = 1;
        }
      }
    }
  }
  return cleaned;
}

/**
 * Trims contiguous outer rows/columns that were entirely stripped as edge background
 * so the physical paper reaches cleanly edge-to-edge without asymmetric white margins.
 */
function cropFullyCleanedBorder(
  srcCanvas: HTMLCanvasElement,
  w: number,
  h: number,
  cleaned: Uint8Array,
  maxFrac = 0.11
): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  imageData: ImageData;
  w: number;
  h: number;
  cleaned: Uint8Array;
} | null {
  const maxY = Math.round(h * maxFrac);
  const maxX = Math.round(w * maxFrac);
  const rowAllCleaned = (y: number) => {
    let hit = 0;
    let total = 0;
    const row = y * w;
    for (let x = 0; x < w; x += 2) {
      if (cleaned[row + x]) hit++;
      total++;
    }
    return total > 0 && hit / total >= 0.985;
  };
  const colAllCleaned = (x: number) => {
    let hit = 0;
    let total = 0;
    for (let y = 0; y < h; y += 2) {
      if (cleaned[y * w + x]) hit++;
      total++;
    }
    return total > 0 && hit / total >= 0.985;
  };

  let top = 0;
  let bottom = 0;
  let left = 0;
  let right = 0;
  while (top < maxY && rowAllCleaned(top)) top++;
  while (bottom < maxY && rowAllCleaned(h - 1 - bottom)) bottom++;
  while (left < maxX && colAllCleaned(left)) left++;
  while (right < maxX && colAllCleaned(w - 1 - right)) right++;

  if (top + bottom + left + right < 6) return null;
  const nw = w - left - right;
  const nh = h - top - bottom;
  if (nw < 240 || nh < 240) return null;

  const canvas = document.createElement('canvas');
  canvas.width = nw;
  canvas.height = nh;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(srcCanvas, left, top, nw, nh, 0, 0, nw, nh);
  const imageData = ctx.getImageData(0, 0, nw, nh);
  const nextCleaned = new Uint8Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    nextCleaned.set(cleaned.subarray((y + top) * w + left, (y + top) * w + left + nw), y * nw);
  }
  return { canvas, ctx, imageData, w: nw, h: nh, cleaned: nextCleaned };
}

/**
 * Connected-component artifact & glitch remover for processed white-page documents:
 * Wipes leftover desk/mat/shadow slivers stuck to the outer page edge or cleaned rim
 * while preserving interior text, punctuation, signatures, stamps, tables, and photos.
 */
function removeDocumentGlitchBlotches(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  photoMask?: Float32Array,
  cleanedMask?: Uint8Array | null,
  protectedBannerSides: [boolean, boolean, boolean, boolean] = [false, false, false, false]
): void {
  const n = w * h;
  const fg = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const x = i % w;
    const y = (i - x) / w;
    const minEdge = Math.min(x, w - 1 - x, y, h - 1 - y);
    if (photoMask && minEdge > 16 && photoMask[i] >= 0.35) continue;
    const p = i * 4;
    if (data[p] < 238 || data[p + 1] < 238 || data[p + 2] < 238) {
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
    let touchesCleaned = false;

    while (head < tail) {
      const curr = queue[head++];
      compIndices.push(curr);
      const x = curr % w;
      const y = (curr - x) / w;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      if (
        !touchesCleaned &&
        cleanedMask &&
        ((x > 0 && cleanedMask[curr - 1]) ||
          (x < w - 1 && cleanedMask[curr + 1]) ||
          (y > 0 && cleanedMask[curr - w]) ||
          (y < h - 1 && cleanedMask[curr + w]))
      ) {
        touchesCleaned = true;
      }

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
    const meanLum = sumLum / pxCount;
    const darkRatio = darkInkCount / pxCount;
    const colorRatio = richColorCount / pxCount;

    const touchesEdgeStrip =
      touchesCleaned || minX <= 8 || minY <= 8 || maxX >= w - 9 || maxY >= h - 9;
    const isLongThinRule = (boxW > w * 0.28 && boxH <= 7) || (boxH > h * 0.25 && boxW <= 7);
    const isNarrowEdgeSliver =
      (boxW < w * 0.18 || boxH < h * 0.18) && pxCount <= w * h * 0.035 && pxCount >= 10;
    const isNeutralEdgeBlob =
      boxW < w * 0.4 &&
      boxH < h * 0.4 &&
      colorRatio < 0.18 &&
      pxCount <= w * h * 0.02 &&
      (pxCount >= 16 || (meanLum >= 120 && darkRatio < 0.35));

    const onProtectedBanner =
      (minY <= 8 && protectedBannerSides[0]) ||
      (maxX >= w - 9 && protectedBannerSides[1]) ||
      (maxY >= h - 9 && protectedBannerSides[2]) ||
      (minX <= 8 && protectedBannerSides[3]);
    if (touchesEdgeStrip && !onProtectedBanner && !isLongThinRule && (isNarrowEdgeSliver || isNeutralEdgeBlob)) {
      wipeComponent(compIndices);
    }
  }
}

/**
 * Detects subtle horizontal text-baseline slant (-5°..+5°) using horizontal projection profile variance.
 * Works identically across any language/script without altering character geometry.
 */
function detectTextBaselineSkewDegrees(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  strict = false
): number {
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

  const minDeg = strict ? 0.9 : 0.75;
  const maxDeg = strict ? 3.2 : 5.0;
  const minGain = strict ? 1.16 : 1.075;
  if (Math.abs(bestAngle) < minDeg || Math.abs(bestAngle) > maxDeg || bestScore <= zeroScore * minGain) {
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
  let outsideSides: FourOutsideSides | undefined;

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

    // Preserve true 3D perspective aspect ratio so tilted/sideways shots never narrow text
    if (options.scanType === 'nid') {
      const estRatio = estimatePerspectiveAspectRatio(warpQuad, srcW, srcH);
      const snapped = Math.abs(estRatio - 1.586) <= 0.045 ? 1.586 : estRatio;
      const nidRatio = Math.max(1.36, Math.min(1.82, snapped));
      outW = 1600;
      outH = Math.round(outW / nidRatio);
    } else if (options.scanType === 'document') {
      const estRatio = estimatePerspectiveAspectRatio(warpQuad, srcW, srcH);
      const natRatio = Math.max(0.42, Math.min(2.4, estRatio));
      if (natRatio >= 0.685 && natRatio <= 0.73) {
        outW = 1654;
        outH = 2339;
      } else if (natRatio >= 1.37 && natRatio <= 1.46) {
        outW = 2339;
        outH = 1654;
      } else if (natRatio >= 1.0) {
        outW = 2339;
        outH = Math.round(outW / natRatio);
      } else {
        outH = 2339;
        outW = Math.round(outH * natRatio);
      }
    }

    outsideSides = sampleOutsideQuadSides(img, warpQuad);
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
      if (ratio >= 0.685 && ratio <= 0.73) {
        outW = 1654;
        outH = 2339;
      } else if (ratio >= 1.37 && ratio <= 1.46) {
        outW = 2339;
        outH = 1654;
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

  let ctx = outCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D context unavailable.');

  // Pre-illumination peel of any outer lamination plastic sleeve / desk slivers / colored mats / cast shadows
  let imageData = ctx.getImageData(0, 0, outW, outH);
  let data = imageData.data;
  const rimType: 'nid' | 'document' = options.scanType === 'nid' ? 'nid' : 'document';
  const protectedBannerSides: [boolean, boolean, boolean, boolean] = [false, false, false, false];
  let skipMask: Uint8Array | null = stripOuterPlasticRim(
    data,
    outW,
    outH,
    rimType,
    true,
    outsideSides,
    null,
    protectedBannerSides
  );
  ctx.putImageData(imageData, 0, 0);

  if ((options.scanType === 'document' || options.scanType === 'nid') && skipMask) {
    const cropped = cropFullyCleanedBorder(
      outCanvas,
      outW,
      outH,
      skipMask,
      options.scanType === 'nid' ? 0.08 : 0.11
    );
    if (cropped) {
      outCanvas = cropped.canvas;
      ctx = cropped.ctx;
      imageData = cropped.imageData;
      data = imageData.data;
      outW = cropped.w;
      outH = cropped.h;
      skipMask = cropped.cleaned;
    }
  }

  // Straighten subtle residual text-line tilt uniformly (zero aspect stretch or edge clipping)
  if (options.scanType === 'document') {
    const autoSkew = detectTextBaselineSkewDegrees(data, outW, outH, Boolean(options.quad));
    const extraFine = options.quad ? (options.rotationDegrees ?? 0) : 0;
    const fineDeg = Math.max(-7, Math.min(7, autoSkew + extraFine));
    if (Math.abs(fineDeg) >= 0.75) {
      const rotCanvas = document.createElement('canvas');
      rotCanvas.width = outW;
      rotCanvas.height = outH;
      const rCtx = rotCanvas.getContext('2d', { willReadFrequently: true });
      if (rCtx) {
        const rad = (fineDeg * Math.PI) / 180;
        const absSin = Math.sin(Math.abs(rad));
        const cosA = Math.cos(rad);
        const aspectMax = Math.max(outW / Math.max(1, outH), outH / Math.max(1, outW));
        const fitScale = 1 / Math.max(1, cosA + absSin * aspectMax);
        rCtx.fillStyle = '#ffffff';
        rCtx.fillRect(0, 0, outW, outH);
        rCtx.imageSmoothingEnabled = true;
        rCtx.imageSmoothingQuality = 'high';
        rCtx.translate(outW / 2, outH / 2);
        rCtx.rotate(rad);
        rCtx.scale(fitScale, fitScale);
        rCtx.drawImage(outCanvas, -outW / 2, -outH / 2, outW, outH);
        ctx.drawImage(rotCanvas, 0, 0);
        imageData = ctx.getImageData(0, 0, outW, outH);
        data = imageData.data;
        skipMask = null;
      }
    }
  }

  const isDoc = options.scanType === 'document';
  const isNid = options.scanType === 'nid';

  // Smooth RGB local paper white-balance field (removes warm cast, shadows & faint NID tints)
  const bgGrid = buildRgbPaperBackgroundMap(data, outW, outH, skipMask, 14, isNid);
  const photoMask = buildPhotoRegionMask(data, outW, outH, bgGrid, isNid);

  const contrast = options.contrast ?? (isDoc ? DEFAULT_DOC_CONTRAST : DEFAULT_NID_CONTRAST);
  const brightness = options.brightness ?? (isDoc ? DEFAULT_DOC_BRIGHTNESS : DEFAULT_NID_BRIGHTNESS);
  const minBg = isDoc ? 88 : 104;
  const wbBlend = isDoc ? 0.98 : 0.94;
  const invWbBlend = 1 - wbBlend;

  const baseWhite = isDoc
    ? Math.max(196, Math.min(244, 224 - brightness * 0.55))
    : Math.max(192, Math.min(246, 222 - brightness * 0.5));
  const baseBlack = Math.max(-10, Math.min(54, (contrast - 1.0) * 62));
  const gammaBase = Math.max(0.75, Math.min(1.62, Math.pow(contrast, 0.78)));
  const photoContrast = 1 + (contrast - 1) * (isNid ? 0.18 : 0.22);
  const photoBright = brightness * (isNid ? 0.18 : 0.22);

  const bgW = bgGrid.gw;
  const bgH = bgGrid.gh;
  const bgRArr = bgGrid.r;
  const bgGArr = bgGrid.g;
  const bgBArr = bgGrid.b;
  const scaleX = (bgW - 1) / Math.max(1, outW);
  const scaleY = (bgH - 1) / Math.max(1, outH);
  const isBw = options.colorMode === 'bw';

  for (let y = 0; y < outH; y++) {
    const fy = y * scaleY;
    const by0 = fy | 0;
    const by1 = by0 + 1 < bgH ? by0 + 1 : bgH - 1;
    const wy = fy - by0;
    const invWy = 1 - wy;
    const r0 = by0 * bgW;
    const r1 = by1 * bgW;
    const rowOff = y * outW;

    for (let x = 0; x < outW; x++) {
      const p = rowOff + x;
      const i = p * 4;
      if (skipMask && skipMask[p]) {
        data[i] = 255;
        data[i + 1] = 255;
        data[i + 2] = 255;
        continue;
      }

      const fx = x * scaleX;
      const bx0 = fx | 0;
      const bx1 = bx0 + 1 < bgW ? bx0 + 1 : bgW - 1;
      const wx = fx - bx0;
      const w00 = (1 - wx) * invWy;
      const w10 = wx * invWy;
      const w01 = (1 - wx) * wy;
      const w11 = wx * wy;

      const bgR = Math.max(
        minBg,
        bgRArr[r0 + bx0] * w00 + bgRArr[r0 + bx1] * w10 + bgRArr[r1 + bx0] * w01 + bgRArr[r1 + bx1] * w11
      );
      const bgG = Math.max(
        minBg,
        bgGArr[r0 + bx0] * w00 + bgGArr[r0 + bx1] * w10 + bgGArr[r1 + bx0] * w01 + bgGArr[r1 + bx1] * w11
      );
      const bgB = Math.max(
        minBg,
        bgBArr[r0 + bx0] * w00 + bgBArr[r0 + bx1] * w10 + bgBArr[r1 + bx0] * w01 + bgBArr[r1 + bx1] * w11
      );

      const oR = data[i];
      const oG = data[i + 1];
      const oB = data[i + 2];

      const sR = Math.min(255, (oR / bgR) * 255);
      const sG = Math.min(255, (oG / bgG) * 255);
      const sB = Math.min(255, (oB / bgB) * 255);

      let nR = sR * wbBlend + oR * invWbBlend;
      let nG = sG * wbBlend + oG * invWbBlend;
      let nB = sB * wbBlend + oB * invWbBlend;

      const nMax = nR > nG ? (nR > nB ? nR : nB) : nG > nB ? nG : nB;
      const nMin = nR < nG ? (nR < nB ? nR : nB) : nG < nB ? nG : nB;
      const nSat = nMax - nMin;

      let colorProtect = smoothstep(14, 42, nSat);
      if (isNid) {
        // Fade pale pastel NID security tints (high lum & high min channel) so text stays razor sharp
        // while keeping dark text, red blood group, green emblem, and blue signatures vivid
        const nLum = 0.299 * nR + 0.587 * nG + 0.114 * nB;
        const pastelBg =
          smoothstep(154, 198, nLum) *
          smoothstep(132, 178, nMin) *
          (1 - smoothstep(58, 98, nSat));
        if (pastelBg > 0.001) {
          const lift = pastelBg * 0.76;
          nR += (252 - nR) * lift;
          nG += (252 - nG) * lift;
          nB += (252 - nB) * lift;
          colorProtect *= 1 - pastelBg * 0.9;
        }
      }
      const effWhite = baseWhite + (248 - baseWhite) * colorProtect * 0.85;
      const effBlack = baseBlack * (1 - colorProtect * 0.65);
      const effGamma = 1 + (gammaBase - 1) * (1 - colorProtect * 0.45);
      const invSpan = 1 / Math.max(32, effWhite - effBlack);

      const tR = Math.max(0, Math.min(1, (nR - effBlack) * invSpan));
      const tG = Math.max(0, Math.min(1, (nG - effBlack) * invSpan));
      const tB = Math.max(0, Math.min(1, (nB - effBlack) * invSpan));

      let cR = Math.pow(tR, effGamma) * 255;
      let cG = Math.pow(tG, effGamma) * 255;
      let cB = Math.pow(tB, effGamma) * 255;

      // Smoothly snap near-white neutral paper to exact #ffffff without graying text anti-aliasing
      const mLum = 0.299 * cR + 0.587 * cG + 0.114 * cB;
      const whiteSnap =
        smoothstep(isNid ? 222 : 232, isNid ? 242 : 248, mLum) * (1 - colorProtect);
      if (whiteSnap > 0) {
        cR += (255 - cR) * whiteSnap;
        cG += (255 - cG) * whiteSnap;
        cB += (255 - cB) * whiteSnap;
      }

      const pm = photoMask[p];
      if (pm > 0.001) {
        const pR = Math.max(0, Math.min(255, (oR * 0.72 + nR * 0.28 - 128) * photoContrast + 128 + photoBright));
        const pG = Math.max(0, Math.min(255, (oG * 0.72 + nG * 0.28 - 128) * photoContrast + 128 + photoBright));
        const pB = Math.max(0, Math.min(255, (oB * 0.72 + nB * 0.28 - 128) * photoContrast + 128 + photoBright));
        const invPm = 1 - pm;
        cR = cR * invPm + pR * pm;
        cG = cG * invPm + pG * pm;
        cB = cB * invPm + pB * pm;
      }

      if (isBw) {
        const bw = Math.max(0, Math.min(255, Math.round(0.299 * cR + 0.587 * cG + 0.114 * cB)));
        data[i] = bw;
        data[i + 1] = bw;
        data[i + 2] = bw;
      } else {
        data[i] = cR <= 0 ? 0 : cR >= 255 ? 255 : Math.round(cR);
        data[i + 1] = cG <= 0 ? 0 : cG >= 255 ? 255 : Math.round(cG);
        data[i + 2] = cB <= 0 ? 0 : cB >= 255 ? 255 : Math.round(cB);
      }
    }
  }

  applySharpen(data, outW, outH, isNid ? 0.24 : 0.18, photoMask);
  const allCleanedMask = stripOuterPlasticRim(
    data,
    outW,
    outH,
    rimType,
    false,
    outsideSides,
    skipMask,
    protectedBannerSides
  );
  if (isDoc) {
    removeDocumentGlitchBlotches(data, outW, outH, photoMask, allCleanedMask, protectedBannerSides);
  }
  ctx.putImageData(imageData, 0, 0);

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


