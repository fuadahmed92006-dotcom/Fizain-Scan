import type { BoundingBox, ColorMode, ScanFilterMode, ScanType } from '../types';
import {
  detectDocumentQuad,
  estimatePerspectiveAspectRatio,
  quadPixelSize,
  snapQuadToDocumentEdges,
  warpPerspectiveToCanvas,
  type QuadPoints,
} from './perspectiveScanner';

import { isR2Url, toWorkerReadUrl } from './r2Storage';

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
    const tryLoad = (url: string, allowWorkerFallback: boolean) => {
      const img = new Image();
      if (/^https?:/i.test(url)) {
        img.crossOrigin = 'anonymous';
      }
      img.onload = () => resolve(img);
      img.onerror = () => {
        if (allowWorkerFallback && isR2Url(url)) {
          const workerUrl = toWorkerReadUrl(url);
          if (workerUrl !== url) {
            tryLoad(workerUrl, false);
            return;
          }
        }
        reject(new Error('Could not decode captured image.'));
      };
      img.src = url;
    };
    tryLoad(src, true);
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
  filterMode?: ScanFilterMode;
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
  globalR: number;
  globalG: number;
  globalB: number;
  warmCast: number;
  isAgedPaper: boolean;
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
  // Packed (lum << 24) | (r << 16) | (g << 8) | b avoids per-sample object allocations & GC pauses
  const cellCands = new Uint32Array(128);
  const satCap = isNid ? 78 : 48;
  const pctScale = isNid ? 0.8 : 0.85;

  for (let gy = 0; gy < gh; gy++) {
    const y0 = gy * ds;
    const y1 = Math.min(h, y0 + ds);
    for (let gx = 0; gx < gw; gx++) {
      const x0 = gx * ds;
      const x1 = Math.min(w, x0 + ds);
      let candLen = 0;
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
          const hsvSat = maxC > 0 ? sat / maxC : 0;
          const lum = (77 * r + 150 * g + 29 * b) >> 8;
          const isNeutralPaper = hsvSat <= (isNid ? 0.34 : 0.24) && sat <= satCap && lum >= (isNid ? 70 : 92);
          const isWarmAgedDoc =
            !isNid &&
            hsvSat <= 0.28 &&
            lum >= 108 &&
            r >= g - 2 &&
            g >= b - 5 &&
            b >= r * 0.66 &&
            r - g <= 28 &&
            sat <= 64;
          if (isNeutralPaper || isWarmAgedDoc) {
            if (candLen < 128) {
              const packed = ((lum << 24) | (r << 16) | (g << 8) | b) >>> 0;
              // Inline insertion sort keeps small cell buffers (<= 49 entries) sorted with zero overhead
              let k = candLen++;
              while (k > 0 && cellCands[k - 1] > packed) {
                cellCands[k] = cellCands[k - 1];
                k--;
              }
              cellCands[k] = packed;
            }
          }
        }
      }

      if (candLen >= Math.max(3, (cellTotal * 0.24) | 0)) {
        const pickIdx =
          candLen <= 8
            ? Math.max(0, candLen - 2)
            : Math.min(candLen - 1, (candLen * pctScale) | 0);
        const packed = cellCands[pickIdx];
        const pr = (packed >>> 16) & 255;
        const pg = (packed >>> 8) & 255;
        const pb = packed & 255;
        const cIdx = gy * gw + gx;
        rGrid[cIdx] = pr;
        gGrid[cIdx] = pg;
        bGrid[cIdx] = pb;
        valid[cIdx] = 1;
        validRs.push(pr);
        validGs.push(pg);
        validBs.push(pb);
      }
    }
  }

  let globalR = 225;
  let globalG = 225;
  let globalB = 225;
  const validCount = validRs.length;
  let warmPatchCount = 0;
  if (validCount > 0) {
    validRs.sort((a, b) => a - b);
    validGs.sort((a, b) => a - b);
    validBs.sort((a, b) => a - b);
    const mid = validCount >> 1;
    globalR = validRs[mid];
    globalG = validGs[mid];
    globalB = validBs[mid];
    if (!isNid) {
      const baseWarm = globalR - globalB;
      const baseLum = 0.299 * globalR + 0.587 * globalG + 0.114 * globalB;
      for (let i = 0; i < count; i++) {
        if (!valid[i]) continue;
        const cw = rGrid[i] - bGrid[i];
        const cl = 0.299 * rGrid[i] + 0.587 * gGrid[i] + 0.114 * bGrid[i];
        if (cw - baseWarm >= 12 || (cw >= baseWarm + 6 && cw >= 28 && cl < baseLum - 16)) {
          warmPatchCount++;
        }
      }
    }
  }
  const warmCast = globalR - globalB;
  const isAgedPaper =
    !isNid &&
    validCount >= 8 &&
    globalR >= globalG - 2 &&
    globalG >= globalB - 6 &&
    ((warmCast >= 38 && globalR - globalG >= 10 && globalG - globalB >= 14) ||
      (warmCast >= 26 && warmPatchCount / validCount >= 0.18));

  // Luminance-guided dilation over valid paper cells so bold headings never pull background dark
  const dilR = new Float32Array(rGrid);
  const dilG = new Float32Array(gGrid);
  const dilB = new Float32Array(bGrid);
  const dilRad = isNid ? 1 : 2;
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

  const blurRad = isNid ? 2 : 3;
  separableBoxBlur(rGrid, gw, gh, blurRad, 2);
  separableBoxBlur(gGrid, gw, gh, blurRad, 2);
  separableBoxBlur(bGrid, gw, gh, blurRad, 2);

  return { gw, gh, r: rGrid, g: gGrid, b: bGrid, globalR, globalG, globalB, warmCast, isAgedPaper };
}

function applySharpen(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  amount = 0.28,
  photoMask?: Float32Array | null,
  smoothColors = false
): void {
  const copy = new Uint8ClampedArray(data);
  // Signed Int32Array === -1 keeps exact #ffffff comparisons in V8's fast 31-bit Smi path
  const copy32 = new Int32Array(copy.buffer);
  const stride = w * 4;
  const colorGraphicAmt = Math.min(0.14, amount * 0.38);
  const hasPhoto = Boolean(photoMask);
  for (let y = 1; y < h - 1; y++) {
    const rowP = y * w;
    for (let x = 1; x < w - 1; x++) {
      const pIdx = rowP + x;
      if (copy32[pIdx] === -1) continue;
      // Never sharpen inside embedded portraits/photos so skin tones, hair, and clothing stay clean & noise-free
      if (hasPhoto && photoMask![pIdx] > 0.12) continue;

      const i = pIdx * 4;
      const c0 = copy[i];
      const c1 = copy[i + 1];
      const c2 = copy[i + 2];
      if (c0 >= 250 && c1 >= 250 && c2 >= 250) continue;

      const cLum = (77 * c0 + 150 * c1 + 29 * c2) >> 8;
      // Avoid sharpening subtle residual paper-grain noise while giving dark text/edges crispness
      if (cLum >= 234) continue;
      const maxC = c0 > c1 ? (c0 > c2 ? c0 : c2) : c1 > c2 ? c1 : c2;
      const minC = c0 < c1 ? (c0 < c2 ? c0 : c2) : c1 < c2 ? c1 : c2;
      const cSat = maxC - minC;
      const isSmoothColorSurface = smoothColors && cSat >= 18;
      const localAmount = isSmoothColorSurface
        ? colorGraphicAmt
        : cLum < 185
          ? smoothColors
            ? Math.min(0.32, amount * 0.92)
            : Math.min(0.46, amount * 1.15)
          : smoothColors
            ? amount * 0.78
            : amount;
      const minDelta = isSmoothColorSurface ? 10 : smoothColors ? 6 : 5;

      const top = i - stride;
      const bot = i + stride;
      const lft = i - 4;
      const rgt = i + 4;

      const d0 = c0 - (copy[top] + copy[bot] + copy[lft] + copy[rgt]) * 0.25;
      if (d0 >= minDelta || d0 <= -minDelta) {
        const v0 = c0 + d0 * localAmount;
        data[i] = v0 < 0 ? 0 : v0 > 255 ? 255 : (v0 + 0.5) | 0;
      }
      const d1 = c1 - (copy[top + 1] + copy[bot + 1] + copy[lft + 1] + copy[rgt + 1]) * 0.25;
      if (d1 >= minDelta || d1 <= -minDelta) {
        const v1 = c1 + d1 * localAmount;
        data[i + 1] = v1 < 0 ? 0 : v1 > 255 ? 255 : (v1 + 0.5) | 0;
      }
      const d2 = c2 - (copy[top + 2] + copy[bot + 2] + copy[lft + 2] + copy[rgt + 2]) * 0.25;
      if (d2 >= minDelta || d2 <= -minDelta) {
        const v2 = c2 + d2 * localAmount;
        data[i + 2] = v2 < 0 ? 0 : v2 > 255 ? 255 : (v2 + 0.5) | 0;
      }
    }
  }
}

/**
 * Strictly detects ONLY real large embedded color photos/portraits/seals.
 * Returns null immediately when no photo tile exists, saving a full-frame mask allocation.
 */
function buildPhotoRegionMask(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  bgGrid: RgbBackgroundGrid,
  isNid = false,
  skipMask?: Uint8Array | null
): Float32Array | null {
  const tile = 24;
  const gw = Math.max(4, Math.ceil(w / tile));
  const gh = Math.max(4, Math.ceil(h / tile));
  const rawPhoto = new Uint8Array(gw * gh);
  const rawTransitionRatio = new Float32Array(gw * gh);
  const rawPaperRatio = new Float32Array(gw * gh);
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
          const pIdx = y * w + x;
          if (skipMask && skipMask[pIdx]) continue;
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

          const p = pIdx * 4;
          const r = Math.min(255, (data[p] / lr) * 255);
          const g = Math.min(255, (data[p + 1] / lg) * 255);
          const b = Math.min(255, (data[p + 2] / lb) * 255);
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          const sat = Math.max(r, g, b) - Math.min(r, g, b);
          const rel = lum / 255;
          const isRustFoxing =
            !isNid && r > g && g >= b - 4 && r - b <= 86 && r - g <= 46 && lum >= (bgGrid.isAgedPaper ? 108 : 148);
          const isWarmSkin = isNid
            ? r > g && g >= b && r - b >= 18 && lum >= 65 && lum <= 240
            : !isRustFoxing && r > g && g >= b && r - b >= 14 && lum >= 82 && lum <= 238;
          const isBright = rel >= 0.88;

          if (isBright && sat < (isNid ? 32 : 22)) paperCount++;
          if (
            isNid
              ? (sat >= 46 && lum < 192) || (sat >= 30 && lum < 170) || isWarmSkin
              : (!isRustFoxing && sat >= (bgGrid.isAgedPaper ? 34 : 24)) || isWarmSkin
          ) {
            colorCount++;
          }
          // Include dark clothing/suits & hair (lum >= 12) as continuous photographic tones when smooth
          if (rel < 0.84 && lum >= (isNid ? 36 : 12) && sat < (isNid ? 30 : 26)) continuousMidCount++;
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
        const tIdx = gy * gw + gx;
        rawTransitionRatio[tIdx] = transitionRatio;
        rawPaperRatio[tIdx] = paperRatio;
        if (
          isNid
            ? paperRatio <= 0.28 &&
              ((colorRatio >= 0.3 && transitionRatio < 0.22) ||
                (midToneRatio >= 0.62 && transitionRatio < 0.18))
            : paperRatio <= 0.36 &&
              (colorRatio >= 0.18 || (midToneRatio >= 0.56 && transitionRatio < 0.18))
        ) {
          rawPhoto[tIdx] = 1;
        }
      }
    }
  }

  // Require connected regions so signatures/headings never trigger boxes, then box-fill complete portrait frames
  const visited = new Uint8Array(gw * gh);
  const filtered = new Uint8Array(gw * gh);
  const queue = new Int32Array(gw * gh);
  let anyFiltered = false;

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
    let minGx = gw;
    let maxGx = 0;
    let minGy = gh;
    let maxGy = 0;
    for (const idx of comp) {
      const gx = idx % gw;
      const gy = (idx - gx) / gw;
      if (gx < minGx) minGx = gx;
      if (gx > maxGx) maxGx = gx;
      if (gy < minGy) minGy = gy;
      if (gy > maxGy) maxGy = gy;
    }
    const minTiles = isNid ? 9 : 6;
    const boxW = maxGx - minGx + 1;
    const boxH = maxGy - minGy + 1;
    const minSpanOk = boxW >= 2 && boxH >= 2;
    const touchesOuterRim = minGx === 0 || minGy === 0 || maxGx === gw - 1 || maxGy === gh - 1;
    const rimOk = isNid || !touchesOuterRim || comp.length >= 14;
    if (comp.length >= minTiles && minSpanOk && rimOk) {
      for (const idx of comp) filtered[idx] = 1;
      // Cohesively protect bright shirts, studio grey backdrops & collar highlights inside rectangular portraits
      const fillDensity = comp.length / (boxW * boxH);
      if (
        fillDensity >= 0.34 &&
        boxW <= Math.max(4, Math.floor(gw * 0.65)) &&
        boxH <= Math.max(4, Math.floor(gh * 0.65))
      ) {
        for (let gy = minGy; gy <= maxGy; gy++) {
          for (let gx = minGx; gx <= maxGx; gx++) {
            const idx = gy * gw + gx;
            if (rawTransitionRatio[idx] < 0.24) {
              filtered[idx] = 1;
            }
          }
        }
      }
      anyFiltered = true;
    }
  }
  if (!anyFiltered) return null;

  // Fill enclosed holes and expand 1 tile onto adjacent soft photo backdrop/border frames (avoiding text lines)
  const filled = new Uint8Array(filtered);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const idx = gy * gw + gx;
      if (!filtered[idx]) continue;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = gy + dy;
        if (ny < 0 || ny >= gh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = gx + dx;
          if (nx < 0 || nx >= gw) continue;
          const nIdx = ny * gw + nx;
          if (!filled[nIdx] && rawPaperRatio[nIdx] < 0.42 && rawTransitionRatio[nIdx] < 0.16) {
            filled[nIdx] = 1;
          }
        }
      }
    }
  }
  {
    const ext = new Uint8Array(gw * gh);
    let eHead = 0;
    let eTail = 0;
    for (let gx = 0; gx < gw; gx++) {
      if (!filled[gx]) { ext[gx] = 1; queue[eTail++] = gx; }
      const bIdx = (gh - 1) * gw + gx;
      if (!filled[bIdx]) { ext[bIdx] = 1; queue[eTail++] = bIdx; }
    }
    for (let gy = 1; gy < gh - 1; gy++) {
      const lIdx = gy * gw;
      const rIdx = gy * gw + (gw - 1);
      if (!filled[lIdx]) { ext[lIdx] = 1; queue[eTail++] = lIdx; }
      if (!filled[rIdx]) { ext[rIdx] = 1; queue[eTail++] = rIdx; }
    }
    while (eHead < eTail) {
      const curr = queue[eHead++];
      const cx = curr % gw;
      const cy = (curr - cx) / gw;
      if (cx > 0 && !ext[curr - 1] && !filled[curr - 1]) { ext[curr - 1] = 1; queue[eTail++] = curr - 1; }
      if (cx < gw - 1 && !ext[curr + 1] && !filled[curr + 1]) { ext[curr + 1] = 1; queue[eTail++] = curr + 1; }
      if (cy > 0 && !ext[curr - gw] && !filled[curr - gw]) { ext[curr - gw] = 1; queue[eTail++] = curr - gw; }
      if (cy < gh - 1 && !ext[curr + gw] && !filled[curr + gw]) { ext[curr + gw] = 1; queue[eTail++] = curr + gw; }
    }
    for (let i = 0; i < gw * gh; i++) {
      if (!filled[i] && !ext[i]) filled[i] = 1;
    }
  }
  const snap = new Uint8Array(filled);
  for (let gy = 1; gy < gh - 1; gy++) {
    for (let gx = 1; gx < gw - 1; gx++) {
      if (snap[gy * gw + gx]) continue;
      let neighbors = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          if (snap[(gy + dy) * gw + (gx + dx)]) neighbors++;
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
  const w = mode === 'nid' ? 512 : 384;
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
  mode: ScanType = 'document',
  preserveColoredBorders = false
): Promise<QuadPoints> {
  const img = await loadImageElement(sourceDataUrl);
  const w = mode === 'nid' ? 512 : 440;
  const h = Math.max(200, Math.round(((img.naturalHeight || 1000) / (img.naturalWidth || 1000)) * w));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return seedQuad;
  ctx.drawImage(img, 0, 0, w, h);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  return snapQuadToDocumentEdges(
    rgba,
    w,
    h,
    seedQuad,
    mode === 'nid' ? 'nid' : 'document',
    preserveColoredBorders
  );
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

interface NidBorderBounds {
  top: number | null;
  right: number | null;
  bottom: number | null;
  left: number | null;
}

/**
 * Locates the exact continuous thin printed rectangular border inside the outer band
 * of a perspective-warped NID card or bordered document so edge cleanup never erases it
 * while safely removing any plastic/desk rim strictly outside the border.
 */
function detectNidInnerBlackBorder(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  paperRefLum = 225,
  scanType: 'nid' | 'document' = 'nid',
  outsideSides?: FourOutsideSides
): NidBorderBounds {
  const isDoc = scanType === 'document';
  const maxY = Math.max(12, Math.round(h * (isDoc ? 0.065 : 0.085)));
  const maxX = Math.max(14, Math.round(w * (isDoc ? 0.065 : 0.085)));
  const darkCap = Math.min(isDoc ? 176 : 188, Math.max(118, paperRefLum - 22));
  const brightFloor = Math.max(122, paperRefLum - 46);
  const samples = 44;

  const pickMedian = (arr: number[]): number | null => {
    if (arr.length < (isDoc ? 22 : 18)) return null;
    arr.sort((a, b) => a - b);
    const med = arr[arr.length >> 1];
    let inliers = 0;
    for (let i = 0; i < arr.length; i++) {
      if (Math.abs(arr[i] - med) <= (isDoc ? 4 : 5)) inliers++;
    }
    return inliers >= (isDoc ? 20 : 16) ? med : null;
  };

  const scanSide = (side: 'top' | 'bottom' | 'left' | 'right'): number | null => {
    const sideIdx = side === 'top' ? 0 : side === 'right' ? 1 : side === 'bottom' ? 2 : 3;
    const outSample = outsideSides ? outsideSides[sideIdx] : undefined;
    const outSideLum = outSample
      ? 0.299 * outSample.medR + 0.587 * outSample.medG + 0.114 * outSample.medB
      : -1;
    const outSideSat = outSample
      ? Math.max(outSample.medR, outSample.medG, outSample.medB) -
        Math.min(outSample.medR, outSample.medG, outSample.medB)
      : 0;
    const thinHits: number[] = [];
    const flushHits: number[] = [];
    const maxD = side === 'top' || side === 'bottom' ? maxY : maxX;
    for (let s = 0; s < samples; s++) {
      const t = 0.09 + (0.82 * s) / (samples - 1);
      let recordedFlush = false;
      for (let d = 1; d <= maxD; d++) {
        const x =
          side === 'left' ? d : side === 'right' ? w - 1 - d : Math.round(t * (w - 1));
        const y =
          side === 'top' ? d : side === 'bottom' ? h - 1 - d : Math.round(t * (h - 1));
        const p = (y * w + x) * 4;
        const r = data[p];
        const g = data[p + 1];
        const b = data[p + 2];
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        const green = g - Math.max(r, b);
        if (!isDoc && (sat > 52 || green >= 16)) continue;
        let lum = 0.299 * r + 0.587 * g + 0.114 * b;
        if (lum > darkCap) continue;
        if (isDoc && sat > 120 && lum > 142) continue;

        // Track darkest center across a thin 1..7px border stroke
        let bestD = d;
        let bestSat = sat;
        for (let k = 1; k <= 5 && d + k <= maxD + 4; k++) {
          const nx = side === 'left' ? x + k : side === 'right' ? x - k : x;
          const ny = side === 'top' ? y + k : side === 'bottom' ? y - k : y;
          const np = (ny * w + nx) * 4;
          const nr = data[np];
          const ng = data[np + 1];
          const nb = data[np + 2];
          const nl = 0.299 * nr + 0.587 * ng + 0.114 * nb;
          if (nl < lum - 2) {
            lum = nl;
            bestD = d + k;
            bestSat = Math.max(nr, ng, nb) - Math.min(nr, ng, nb);
          }
        }
        if (!isDoc && bestSat > 46) continue;

        // Confirm neutral bright white paper sits shortly inward (3..28px)
        let brightIn = false;
        for (let step = 3; step <= 28; step += 2) {
          const ix = side === 'left' ? bestD + step : side === 'right' ? w - 1 - bestD - step : x;
          const iy = side === 'top' ? bestD + step : side === 'bottom' ? h - 1 - bestD - step : y;
          if (ix < 0 || ix >= w || iy < 0 || iy >= h) break;
          const ip = (iy * w + ix) * 4;
          const ir = data[ip];
          const ig = data[ip + 1];
          const ib = data[ip + 2];
          const iSat = Math.max(ir, ig, ib) - Math.min(ir, ig, ib);
          const iLum = 0.299 * ir + 0.587 * ig + 0.114 * ib;
          if (iLum >= brightFloor && iLum - lum >= 24 && iSat <= 52) {
            brightIn = true;
            break;
          }
        }
        if (!brightIn) continue;

        // Require genuinely brighter margin strictly outside bestD so flush dark desk edges never lock as borders
        let brightOut = false;
        let brightOutNeutral = false;
        if (bestD >= 2) {
          const maxStep = Math.min(bestD, 16);
          for (let step = 2; step <= maxStep; step += 1) {
            const ox = side === 'left' ? bestD - step : side === 'right' ? w - 1 - bestD + step : x;
            const oy = side === 'top' ? bestD - step : side === 'bottom' ? h - 1 - bestD + step : y;
            if (ox < 0 || ox >= w || oy < 0 || oy >= h) break;
            const op = (oy * w + ox) * 4;
            const or = data[op];
            const og = data[op + 1];
            const ob = data[op + 2];
            const oLum = 0.299 * or + 0.587 * og + 0.114 * ob;
            const oSat = Math.max(or, og, ob) - Math.min(or, og, ob);
            if (oLum - lum >= 14) {
              brightOut = true;
              if (oLum >= Math.max(108, paperRefLum - 64) && oSat <= 56) {
                brightOutNeutral = true;
                break;
              }
            }
          }
        }

        const coord =
          side === 'left'
            ? bestD
            : side === 'right'
              ? w - 1 - bestD
              : side === 'top'
                ? bestD
                : h - 1 - bestD;

        if (brightOutNeutral && bestD >= 3) {
          thinHits.push(coord);
          break;
        }
        if (
          !isDoc &&
          !recordedFlush &&
          ((brightOut && bestD >= 2) || (bestD <= 2 && lum <= 118 && bestSat <= 24))
        ) {
          flushHits.push(coord);
          recordedFlush = true;
        }
        if (
          isDoc &&
          !recordedFlush &&
          lum <= 118 &&
          ((brightOut && bestD >= 2) ||
            (bestD <= 6 &&
              lum <= 58 &&
              bestSat <= 20 &&
              outSideLum >= 0 &&
              (outSideLum - lum >= 10 || outSideSat >= 24)))
        ) {
          flushHits.push(coord);
          recordedFlush = true;
        }
      }
    }
    return pickMedian(thinHits) ?? pickMedian(flushHits);
  };

  return {
    top: scanSide('top'),
    right: scanSide('right'),
    bottom: scanSide('bottom'),
    left: scanSide('left'),
  };
}

/**
 * Checks all 4 edges independently after perspective warp & flood-fills inward only over
 * genuine outer background/desk/mat/plastic rims to pure #ffffff without eating NID borders
 * or creating choppy cutouts along normal paper-edge shading.
 */
function stripOuterPlasticRim(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  scanType: 'nid' | 'document' = 'document',
  preIllum = false,
  outsideSides?: FourOutsideSides,
  prevCleanedMask?: Uint8Array | null,
  protectedBannerSides: [boolean, boolean, boolean, boolean] = [false, false, false, false],
  nidBorder?: NidBorderBounds | null
): Uint8Array {
  const maxDepth =
    scanType === 'nid'
      ? Math.max(8, Math.round(Math.min(w, h) * 0.048))
      : preIllum
        ? Math.min(96, Math.max(18, Math.round(Math.min(w, h) * 0.055)))
        : Math.min(24, Math.max(10, Math.round(Math.min(w, h) * 0.015)));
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
        const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
        const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
        const sat = maxC - minC;
        const hsvSat = maxC > 0 ? sat / maxC : 0;
        const isWarmDocPaper =
          scanType === 'document' &&
          hsvSat <= 0.28 &&
          lum >= 108 &&
          r >= g - 2 &&
          g >= b - 5 &&
          b >= r * 0.66 &&
          r - g <= 28 &&
          sat <= 64;
        if (lum >= 92 && ((hsvSat <= 0.24 && sat <= 52) || isWarmDocPaper)) innerPts.push({ lum, r, g, b });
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

  // Protect printed dark or colored headers/banners near any side (even if inset by a few px or partial-width)
  if (scanType === 'document' && preIllum) {
    const checkSideBanner = (e: 0 | 1 | 2 | 3) => {
      const out = outsideSides ? outsideSides[e] : null;
      const baseDepths = [0, 3, 7, 12];
      for (const baseD of baseDepths) {
        let bannerPts = 0;
        let sustainedPts = 0;
        let total = 0;
        for (let s = 0; s < 36; s++) {
          const t = 0.06 + (0.88 * s) / 35;
          const bx = e === 0 || e === 2 ? Math.round(t * (w - 1)) : e === 1 ? Math.max(0, w - 1 - baseD) : Math.min(w - 1, baseD);
          const by = e === 1 || e === 3 ? Math.round(t * (h - 1)) : e === 2 ? Math.max(0, h - 1 - baseD) : Math.min(h - 1, baseD);
          const ep = (by * w + bx) * 4;
          const r = data[ep];
          const g = data[ep + 1];
          const b = data[ep + 2];
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          const sat = Math.max(r, g, b) - Math.min(r, g, b);
          const isPaperLike =
            chromaDist(r, g, b, paperR, paperG, paperB) < 16 &&
            rgbDist(r, g, b, paperR, paperG, paperB) < 32;
          const matchesOut =
            out &&
            distinctOutside[e].length > 0 &&
            ((rgbDist(r, g, b, out.medR, out.medG, out.medB) <= 32 &&
              chromaDist(r, g, b, out.medR, out.medG, out.medB) <= 22) ||
              distinctOutside[e].some(
                (o) => rgbDist(r, g, b, o[0], o[1], o[2]) <= 30 && chromaDist(r, g, b, o[0], o[1], o[2]) <= 20
              ));
          const isColoredOrDarkDesign = !isPaperLike && !matchesOut && (sat >= 20 || lum < Math.max(138, paperRefLum - 40));
          if (isColoredOrDarkDesign) {
            bannerPts++;
            const dx = e === 1 ? Math.max(0, bx - 8) : e === 3 ? Math.min(w - 1, bx + 8) : bx;
            const dy = e === 2 ? Math.max(0, by - 8) : e === 0 ? Math.min(h - 1, by + 8) : by;
            const dp = (dy * w + dx) * 4;
            if (rgbDist(data[dp], data[dp + 1], data[dp + 2], r, g, b) <= 38) {
              sustainedPts++;
            }
          }
          total++;
        }
        if (total > 0 && bannerPts / total >= 0.34 && sustainedPts / total >= 0.26) {
          return true;
        }
      }
      return false;
    };
    protectedBannerSides[0] = checkSideBanner(0);
    protectedBannerSides[1] = checkSideBanner(1);
    protectedBannerSides[2] = checkSideBanner(2);
    protectedBannerSides[3] = checkSideBanner(3);
  }

  const matchesOutsideBg = (r: number, g: number, b: number, x: number, y: number): boolean => {
    if (!preIllum) return false;
    const reach = maxDepth + 14;
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    for (let e = 0; e < 4; e++) {
      const distSide = e === 0 ? y : e === 1 ? w - 1 - x : e === 2 ? h - 1 - y : x;
      if (distSide > reach) continue;
      const list = distinctOutside[e];
      if (list.length === 0) continue;
      const nearOuterRim = distSide <= 18;
      const maxRgbTol = nearOuterRim ? 38 : 30;
      const maxChromaTol = nearOuterRim ? 26 : 22;
      for (let k = 0; k < list.length; k++) {
        const s = list[k];
        const rd = rgbDist(r, g, b, s[0], s[1], s[2]);
        if (rd <= maxRgbTol && chromaDist(r, g, b, s[0], s[1], s[2]) <= maxChromaTol) return true;
        if (lum < 85 && rd <= (nearOuterRim ? 46 : 38)) {
          const sLum = 0.299 * s[0] + 0.587 * s[1] + 0.114 * s[2];
          if (sLum < 92) return true;
        }
      }
      if (nearOuterRim && outsideSides) {
        const out = outsideSides[e];
        if (
          rgbDist(r, g, b, out.medR, out.medG, out.medB) <= 42 &&
          chromaDist(r, g, b, out.medR, out.medG, out.medB) <= 26
        ) {
          return true;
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
    if (nidBorder) {
      if (
        (nidBorder.top !== null && y >= nidBorder.top - 5) &&
        (nidBorder.bottom !== null ? y <= nidBorder.bottom + 5 : true) &&
        (nidBorder.left !== null ? x >= nidBorder.left - 5 : true) &&
        (nidBorder.right !== null ? x <= nidBorder.right + 5 : true)
      ) {
        return true;
      }
      if (
        (nidBorder.top !== null && Math.abs(y - nidBorder.top) <= 6) ||
        (nidBorder.bottom !== null && Math.abs(y - nidBorder.bottom) <= 6) ||
        (nidBorder.left !== null && Math.abs(x - nidBorder.left) <= 6) ||
        (nidBorder.right !== null && Math.abs(x - nidBorder.right) <= 6)
      ) {
        return true;
      }
    }
    if (edgeDist <= (scanType === 'nid' ? 1 : 3)) return false;
    const p = idx * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    if (scanType === 'document' && matchesOutsideBg(r, g, b, x, y)) return false;
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    if (lum >= (scanType === 'nid' ? 156 : 136) || sat > (scanType === 'nid' ? 48 : 44)) return false;

    const dx = x < w * 0.5 ? 1 : -1;
    const dy = y < h * 0.5 ? 1 : -1;
    const maxStep = scanType === 'nid' ? 30 : 16;
    const inc = scanType === 'nid' ? 2 : 1;
    for (let step = inc; step <= maxStep; step += inc) {
      const nx = x + dx * step;
      if (nx >= 0 && nx < w) {
        if (isCleanPaperPixel(y * w + nx)) return true;
        if (scanType === 'nid') {
          const np = (y * w + nx) * 4;
          const nl = 0.299 * data[np] + 0.587 * data[np + 1] + 0.114 * data[np + 2];
          if (nl >= lum + 28 && Math.max(data[np], data[np + 1], data[np + 2]) - Math.min(data[np], data[np + 1], data[np + 2]) <= 52) {
            return true;
          }
        }
      }
      const ny = y + dy * step;
      if (ny >= 0 && ny < h) {
        if (isCleanPaperPixel(ny * w + x)) return true;
        if (scanType === 'nid') {
          const np = (ny * w + x) * 4;
          const nl = 0.299 * data[np] + 0.587 * data[np + 1] + 0.114 * data[np + 2];
          if (nl >= lum + 28 && Math.max(data[np], data[np + 1], data[np + 2]) - Math.min(data[np], data[np + 1], data[np + 2]) <= 52) {
            return true;
          }
        }
      }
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
      // Hard-stop at or inside any detected NID printed black rectangular border
      let hasKnownBorderOnSide = false;
      if (nidBorder) {
        if (
          (nidBorder.top !== null && side === 0 && y >= nidBorder.top - 5) ||
          (nidBorder.right !== null && side === 1 && x <= nidBorder.right + 5) ||
          (nidBorder.bottom !== null && side === 2 && y <= nidBorder.bottom + 5) ||
          (nidBorder.left !== null && side === 3 && x >= nidBorder.left - 5)
        ) {
          return false;
        }
        hasKnownBorderOnSide =
          (side === 0 && nidBorder.top !== null && y < nidBorder.top - 5) ||
          (side === 1 && nidBorder.right !== null && x > nidBorder.right + 5) ||
          (side === 2 && nidBorder.bottom !== null && y > nidBorder.bottom + 5) ||
          (side === 3 && nidBorder.left !== null && x < nidBorder.left - 5);
      }
      if (hasKnownBorderOnSide) {
        // Strictly outside the detected printed black border: safely peel any dark desk/table/mat strip
        const pChromaOut = preIllum ? chromaDist(r, g, b, paperR, paperG, paperB) : sat;
        if (preIllum) {
          if (matchesOutsideBg(r, g, b, x, y)) return true;
          return lum < paperRefLum - 18 || pChromaOut >= 16;
        }
        return lum < 230 || sat >= 18;
      }
      if (lum < 168 && sat <= 50 && isPrintedBlackBorder(idx, x, y, edgeDist)) return false;
      const pChromaNid = preIllum ? chromaDist(r, g, b, paperR, paperG, paperB) : sat;
      if (preIllum && matchesOutsideBg(r, g, b, x, y)) {
        // Never treat the neutral thin black border as outside background
        if (lum < 130 && sat <= 36 && edgeDist >= 2) return false;
        return true;
      }
      if (edgeDist >= 3 && distFromRim >= 32 && (sat >= 36 || lum < 145)) return false;
      if (edgeDist >= 4 && lum < 150 && sat <= 46) return false;
      if (preIllum) {
        return lum < paperRefLum - 22 || pChromaNid >= 18;
      }
      return (edgeDist <= 2 && (lum < 232 || sat >= 18)) || (sat >= 22 && lum < 236);
    }

    if (nidBorder) {
      if (
        (nidBorder.top !== null && side === 0 && y >= nidBorder.top - 3) ||
        (nidBorder.right !== null && side === 1 && x <= nidBorder.right + 3) ||
        (nidBorder.bottom !== null && side === 2 && y <= nidBorder.bottom + 3) ||
        (nidBorder.left !== null && side === 3 && x >= nidBorder.left - 3)
      ) {
        return false;
      }
    }
    const isOutMatch = matchesOutsideBg(r, g, b, x, y);
    if (protectedBannerSides[side] && !isOutMatch) return false;
    if (lum < 138 && sat <= 46 && isPrintedBlackBorder(idx, x, y, edgeDist)) return false;

    const pChroma = preIllum ? chromaDist(r, g, b, paperR, paperG, paperB) : sat;
    const parentDist = rgbDist(r, g, b, pr, pg, pb);
    const hasOutSamples = distinctOutside[side].length > 0;

    if (preIllum) {
      if (isOutMatch) return true;
      const hsvSat = maxC > 0 ? sat / maxC : 0;
      // Protect printed colored headers, logos, ribbons, and dark ink designs that do NOT match exterior desk samples
      const isDarkOrColoredDesign =
        lum < Math.max(138, paperRefLum - 38) || sat >= 20 || hsvSat >= 0.22;
      if (isDarkOrColoredDesign) {
        if (!hasOutSamples && edgeDist <= 1 && lum < paperRefLum - 26 && sat < 24) return true;
        return false;
      }
      if (edgeDist <= 2 && (lum < paperRefLum - 18 || pChroma >= 16)) return true;
      if (fromEdgeSeed && (lum < paperRefLum - 28 || pChroma >= 20)) return true;
      if (
        (lum < paperRefLum - 30 || pChroma >= 20) &&
        (parentDist <= 30 || (distFromRim <= 22 && lum >= 140))
      ) {
        return true;
      }
      return false;
    }

    // Post-illumination cleanup: remove only pale neutral outer edge fringes, never dark/colored banners
    if (lum < 145 || sat > 20) return false;
    if (edgeDist <= 2 && (lum < 236 || sat >= 16)) return true;
    if (fromEdgeSeed && lum < 216) return true;
    return lum < 212 && parentDist <= 30;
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

  // 1px tight inward seam cleanup for half-desk/half-paper anti-aliased fringe along cleaned edges
  if (scanType === 'document' && preIllum && tail > 0) {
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
          const sat = Math.max(r, g, b) - Math.min(r, g, b);
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          const pChroma = chromaDist(r, g, b, paperR, paperG, paperB);
          const edgeDist = Math.min(dX, dY);
          const side = getNearestSideIndex(x, y);
          if (
            (matchesOutsideBg(r, g, b, x, y) || (lum >= 134 && sat <= 20 && (lum < paperRefLum - 22 || pChroma >= 18))) &&
            (edgeDist <= 4 || lum >= 134) &&
            !(protectedBannerSides[side] && rgbDist(r, g, b, sideRims[side].r, sideRims[side].g, sideRims[side].b) <= 34)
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

  // Row/column outer-band check on all 4 edges: catches thin desk slivers without wiping printed edge headers
  if (scanType === 'document') {
    const bandMaxY = Math.min(maxDepth, 22, Math.round(h * 0.015));
    const bandMaxX = Math.min(maxDepth, 22, Math.round(w * 0.015));

    const isOuterBandDirty = (idx: number, x: number, y: number): boolean => {
      if (cleaned[idx] || isCleanPaperPixel(idx)) return false;
      const p = idx * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (preIllum) {
        if (matchesOutsideBg(r, g, b, x, y)) return true;
        return lum >= 148 && lum < paperRefLum - 18 && sat <= 20;
      }
      return lum >= 165 && lum < 224 && sat <= 18;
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
        } else if (isOuterBandDirty(idx, x, y)) {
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
        } else if (isOuterBandDirty(idx, x, y)) {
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
      const limT = nidBorder?.top !== null && nidBorder?.top !== undefined ? Math.min(bandMaxY, Math.max(0, nidBorder.top - 6)) : bandMaxY;
      for (let y = 0; y < limT; y++) if (!sweepRow(y)) break;
    }
    if (!protectedBannerSides[2]) {
      const limB = nidBorder?.bottom !== null && nidBorder?.bottom !== undefined ? Math.min(bandMaxY, Math.max(0, h - 1 - nidBorder.bottom - 6)) : bandMaxY;
      for (let y = h - 1; y >= h - limB; y--) if (!sweepRow(y)) break;
    }
    if (!protectedBannerSides[3]) {
      const limL = nidBorder?.left !== null && nidBorder?.left !== undefined ? Math.min(bandMaxX, Math.max(0, nidBorder.left - 6)) : bandMaxX;
      for (let x = 0; x < limL; x++) if (!sweepCol(x)) break;
    }
    if (!protectedBannerSides[1]) {
      const limR = nidBorder?.right !== null && nidBorder?.right !== undefined ? Math.min(bandMaxX, Math.max(0, w - 1 - nidBorder.right - 6)) : bandMaxX;
      for (let x = w - 1; x >= w - limR; x--) if (!sweepCol(x)) break;
    }
  }

  // Clean only the outer 1px warp edge hairline without cutting protected designs or NID black borders
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x < 1 || x >= w - 1 || y < 1 || y >= h - 1) {
        const idx = y * w + x;
        if (cleaned[idx]) continue;
        const side = getNearestSideIndex(x, y);
        if (nidBorder) {
          if (
            (nidBorder.top !== null && side === 0 && y >= nidBorder.top - 4) ||
            (nidBorder.right !== null && side === 1 && x <= nidBorder.right + 4) ||
            (nidBorder.bottom !== null && side === 2 && y <= nidBorder.bottom + 4) ||
            (nidBorder.left !== null && side === 3 && x >= nidBorder.left - 4)
          ) {
            continue;
          }
        }
        const p = idx * 4;
        const r = data[p];
        const g = data[p + 1];
        const b = data[p + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
        const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
        const sat = maxC - minC;
        const hsvSat = maxC > 0 ? sat / maxC : 0;
        const shouldClean =
          scanType === 'document'
            ? !protectedBannerSides[side] &&
              !isCleanPaperPixel(idx) &&
              (matchesOutsideBg(r, g, b, x, y) || (lum >= 140 && lum < 210 && sat <= 18))
            : sat > 24 && lum >= 115;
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
  srcData: Uint8ClampedArray,
  w: number,
  h: number,
  cleaned: Uint8Array,
  maxFrac = 0.06,
  nidBorder?: NidBorderBounds | null
): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  imageData: ImageData;
  w: number;
  h: number;
  cleaned: Uint8Array;
  trimmed: { top: number; right: number; bottom: number; left: number };
} | null {
  const maxY = Math.round(h * maxFrac);
  const maxX = Math.round(w * maxFrac);
  // 0.88 cleanly trims off slightly skewed desk slivers into a straight razor edge instead of jagged notches
  const rowAllCleaned = (y: number) => {
    let hit = 0;
    let total = 0;
    const row = y * w;
    for (let x = 0; x < w; x += 2) {
      if (cleaned[row + x]) hit++;
      total++;
    }
    const hasBorder = Boolean(
      nidBorder &&
        (nidBorder.top !== null ||
          nidBorder.right !== null ||
          nidBorder.bottom !== null ||
          nidBorder.left !== null)
    );
    return total > 0 && hit / total >= (hasBorder ? 0.92 : 0.88);
  };
  const colAllCleaned = (x: number) => {
    let hit = 0;
    let total = 0;
    for (let y = 0; y < h; y += 2) {
      if (cleaned[y * w + x]) hit++;
      total++;
    }
    const hasBorder = Boolean(
      nidBorder &&
        (nidBorder.top !== null ||
          nidBorder.right !== null ||
          nidBorder.bottom !== null ||
          nidBorder.left !== null)
    );
    return total > 0 && hit / total >= (hasBorder ? 0.92 : 0.88);
  };

  let top = 0;
  let bottom = 0;
  let left = 0;
  let right = 0;
  while (top < maxY && rowAllCleaned(top)) top++;
  while (bottom < maxY && rowAllCleaned(h - 1 - bottom)) bottom++;
  while (left < maxX && colAllCleaned(left)) left++;
  while (right < maxX && colAllCleaned(w - 1 - right)) right++;

  // Never trim into or flush against an NID printed black border — preserve a clean 12px white frame outside it
  if (nidBorder) {
    const keepPad = 12;
    if (nidBorder.top !== null) top = Math.min(top, Math.max(0, nidBorder.top - keepPad));
    if (nidBorder.bottom !== null) bottom = Math.min(bottom, Math.max(0, h - 1 - nidBorder.bottom - keepPad));
    if (nidBorder.left !== null) left = Math.min(left, Math.max(0, nidBorder.left - keepPad));
    if (nidBorder.right !== null) right = Math.min(right, Math.max(0, w - 1 - nidBorder.right - keepPad));
  }

  if (top + bottom + left + right < 4) return null;
  const nw = w - left - right;
  const nh = h - top - bottom;
  if (nw < 240 || nh < 240) return null;

  const canvas = document.createElement('canvas');
  canvas.width = nw;
  canvas.height = nh;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  const imageData = ctx.createImageData(nw, nh);
  const dstData = imageData.data;
  const nextCleaned = new Uint8Array(nw * nh);
  const rowBytes = nw * 4;
  for (let y = 0; y < nh; y++) {
    const srcOff = ((y + top) * w + left) * 4;
    dstData.set(srcData.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
    nextCleaned.set(cleaned.subarray((y + top) * w + left, (y + top) * w + left + nw), y * nw);
  }
  return {
    canvas,
    ctx,
    imageData,
    w: nw,
    h: nh,
    cleaned: nextCleaned,
    trimmed: { top, right, bottom, left },
  };
}

/**
 * Fast 2-phase design-aware artifact, dust, foxing/rust, and stray-ink remover:
 * Collects 8-connected components into a flat pixel pool + 48px spatial grid, then wipes
 * leftover edge slivers, isolated dust specks, warm rust/foxing spots, and isolated random
 * ink splatters while strictly preserving text, punctuation, diacritics, bullets, dotted lines,
 * rules/borders, hollow rubber stamps, logos, vivid colored designs, and embedded photos.
 */
function removeDocumentGlitchBlotches(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  photoMask?: Float32Array | null,
  cleanedMask?: Uint8Array | null,
  protectedBannerSides: [boolean, boolean, boolean, boolean] = [false, false, false, false],
  isAgedPaper = false,
  preserveDesign = false
): void {
  const n = w * h;
  const fg = new Uint8Array(n);
  const i32 = new Int32Array(data.buffer, data.byteOffset, n);
  const hasPhoto = Boolean(photoMask);
  let fgCount = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const dY = y < h - 1 - y ? y : h - 1 - y;
    const innerY = dY > 14;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (i32[i] === -1) continue;
      const p = i * 4;
      if (data[p] >= 238 && data[p + 1] >= 238 && data[p + 2] >= 238) continue;
      if (hasPhoto && innerY && x > 10 && x < w - 11 && photoMask![i] >= 0.14) continue;
      fg[i] = 1;
      fgCount++;
    }
  }
  if (fgCount === 0) return;

  const visited = new Uint8Array(n);
  const queue = new Int32Array(fgCount);
  const pixelPool = new Int32Array(fgCount);
  let poolPtr = 0;

  interface CompInfo {
    start: number;
    pxCount: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    cx: number;
    cy: number;
    boxW: number;
    boxH: number;
    meanLum: number;
    darkRatio: number;
    deepCoreRatio: number;
    rustRatio: number;
    vividRatio: number;
    fillRatio: number;
    touchesOuterRim: boolean;
    touchesCleaned: boolean;
    isLongThinRule: boolean;
    isPaleOrFaintSmudge: boolean;
    isDesign: boolean;
    canSeedTextLine: boolean;
    lineAxis: number; // bitmask: 1 = horizontal line, 2 = vertical line
    onProtectedBanner: boolean;
  }

  const comps: CompInfo[] = [];
  const cellSize = 48;
  const gridW = Math.max(1, Math.ceil(w / cellSize));
  const gridH = Math.max(1, Math.ceil(h / cellSize));
  const gridBuckets: Array<number[] | undefined> = new Array(gridW * gridH);

  const faintLumFloor = isAgedPaper ? 186 : 206;

  for (let start = 0; start < n; start++) {
    if (!fg[start] || visited[start]) continue;

    let head = 0;
    let tail = 0;
    const compStart = poolPtr;
    visited[start] = 1;
    queue[tail++] = start;

    let minX = w;
    let maxX = 0;
    let minY = h;
    let maxY = 0;
    let sumLum = 0;
    let minLum = 255;
    let darkInkCount = 0;
    let deepCoreCount = 0;
    let rustCount = 0;
    let vividColorCount = 0;
    let touchesCleaned = false;

    while (head < tail) {
      const curr = queue[head++];
      pixelPool[poolPtr++] = curr;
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
      const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
      const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
      const sat = maxC - minC;
      sumLum += lum;
      if (lum < minLum) minLum = lum;
      if (lum < 120) {
        darkInkCount++;
        if (lum < 95 && x > 0 && x < w - 1 && y > 0 && y < h - 1) {
          const pl = p - 4;
          const pr = p + 4;
          const pu = p - w * 4;
          const pd = p + w * 4;
          if (
            data[pl] + data[pl + 1] + data[pl + 2] < 360 &&
            data[pr] + data[pr + 1] + data[pr + 2] < 360 &&
            data[pu] + data[pu + 1] + data[pu + 2] < 360 &&
            data[pd] + data[pd + 1] + data[pd + 2] < 360
          ) {
            deepCoreCount++;
          }
        }
      }
      const isRustPx =
        r > g &&
        g >= b - 4 &&
        r - g <= 64 &&
        r - b >= 22 &&
        sat >= 22 &&
        sat <= 122 &&
        lum >= 112 &&
        lum < 238;
      if (isRustPx) {
        rustCount++;
      } else if (sat >= (lum >= 205 ? 64 : isAgedPaper ? 48 : 26) && lum < 226) {
        vividColorCount++;
      }

      const y0 = y > 0 ? y - 1 : 0;
      const y1 = y < h - 1 ? y + 1 : h - 1;
      const x0 = x > 0 ? x - 1 : 0;
      const x1 = x < w - 1 ? x + 1 : w - 1;
      for (let ny = y0; ny <= y1; ny++) {
        const nRow = ny * w;
        for (let nx = x0; nx <= x1; nx++) {
          const nIdx = nRow + nx;
          if (fg[nIdx] && !visited[nIdx]) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }
    }

    const pxCount = poolPtr - compStart;
    const boxW = maxX - minX + 1;
    const boxH = maxY - minY + 1;
    const maxDim = boxW > boxH ? boxW : boxH;
    const minDim = boxW < boxH ? boxW : boxH;
    const aspect = maxDim / Math.max(1, minDim);
    const meanLum = sumLum / pxCount;
    const darkRatio = darkInkCount / pxCount;
    const deepCoreRatio = deepCoreCount / pxCount;
    const rustRatio = rustCount / pxCount;
    const vividRatio = vividColorCount / pxCount;
    const fillRatio = pxCount / (boxW * boxH);

    const touchesOuterRim = minX <= 4 || minY <= 4 || maxX >= w - 5 || maxY >= h - 5;
    const isLongThinRule =
      (boxW > w * 0.06 && boxH <= 18) || (boxH > h * 0.06 && boxW <= 18);
    const isPaleRustRing =
      rustRatio >= 0.4 && darkRatio === 0 && vividRatio < 0.14 && meanLum >= 152 && maxDim <= 130 && fillRatio >= 0.04;
    const isPaleRust =
      isPaleRustRing ||
      (rustRatio >= 0.45 && darkRatio < 0.16 && vividRatio < 0.16 && meanLum >= 112 && fillRatio >= 0.32);
    const isUltraPaleGhost =
      darkRatio === 0 &&
      vividRatio < 0.08 &&
      minLum >= (isAgedPaper ? 174 : preserveDesign ? 214 : 198) &&
      meanLum >= (isAgedPaper ? 204 : preserveDesign ? 226 : 222) &&
      maxDim <= 118 &&
      pxCount >= (preserveDesign ? 180 : 1) &&
      pxCount <= 3400;
    const isFaintSmudge =
      isUltraPaleGhost ||
      (vividRatio < 0.14 &&
        meanLum >= (preserveDesign ? 224 : faintLumFloor) &&
        darkRatio < (preserveDesign ? 0.01 : 0.04) &&
        fillRatio >= 0.52 &&
        aspect <= 2.9 &&
        pxCount >= (preserveDesign ? 220 : 18) &&
        pxCount <= 8400);
    const isPaleOrFaintSmudge = isPaleRust || isFaintSmudge;
    const isHollowStampOrGraphic =
      !isPaleOrFaintSmudge && pxCount >= 160 && fillRatio < 0.5 && (boxW >= 28 || boxH >= 28);
    const isOuterPageFrame =
      (boxW >= w * 0.45 && boxH >= h * 0.45) ||
      ((boxW >= w * 0.52 || boxH >= h * 0.52) && pxCount >= 180 && fillRatio < 0.22);
    const isColoredOrDarkRimBanner =
      touchesOuterRim &&
      !isPaleOrFaintSmudge &&
      (vividRatio >= 0.16 || (darkRatio >= 0.28 && minDim >= 6 && (boxW >= 24 || boxH >= 24)));
    const isDesign =
      isOuterPageFrame ||
      isColoredOrDarkRimBanner ||
      (!touchesOuterRim &&
        !isPaleOrFaintSmudge &&
        (isLongThinRule ||
          (vividRatio >= 0.24 && pxCount >= 14) ||
          isHollowStampOrGraphic ||
          ((boxW >= 96 || boxH >= 96) && (darkRatio >= 0.08 || vividRatio >= 0.14))));

    // Only real glyph/word-like ink shapes (not tiny dust dots, pale rust, or thick solid round splatters)
    // may seed text-line membership so stray splatter satellite dots never protect a splatter.
    // Supports small 8pt letters, faint/pencil text, long joined Indic/Bengali words, and 90°-rotated text.
    const isTinyDustLike =
      maxDim <= 5 ||
      (maxDim <= 7 && (fillRatio >= 0.56 || meanLum >= 175)) ||
      (isAgedPaper && maxDim <= 9 && fillRatio >= 0.64 && meanLum >= 145 && aspect <= 1.7);
    const isHeavySolidDrop =
      fillRatio >= 0.66 && deepCoreRatio >= 0.42 && aspect <= 1.95 && minDim >= 10 && maxDim <= 92;
    const maxHorizWord = Math.max(220, Math.round(w * 0.48));
    const maxVertWord = Math.max(220, Math.round(h * 0.48));
    const canSeedHoriz = boxH >= 7 && boxH <= 84 && boxW >= 3 && boxW <= maxHorizWord;
    const canSeedVert = boxW >= 7 && boxW <= 84 && boxH >= 3 && boxH <= maxVertWord;
    const canSeedTextLine =
      !touchesOuterRim &&
      !isLongThinRule &&
      !isPaleRust &&
      !isFaintSmudge &&
      !isTinyDustLike &&
      !isHeavySolidDrop &&
      (canSeedHoriz || canSeedVert) &&
      pxCount >= 10 &&
      (darkRatio >= 0.1 || vividRatio >= 0.22 || meanLum < 226);

    const onProtectedBanner =
      (minY <= 8 && protectedBannerSides[0]) ||
      (maxX >= w - 9 && protectedBannerSides[1]) ||
      (maxY >= h - 9 && protectedBannerSides[2]) ||
      (minX <= 8 && protectedBannerSides[3]);

    const cIdx = comps.length;
    comps.push({
      start: compStart,
      pxCount,
      minX,
      maxX,
      minY,
      maxY,
      cx: (minX + maxX) * 0.5,
      cy: (minY + maxY) * 0.5,
      boxW,
      boxH,
      meanLum,
      darkRatio,
      deepCoreRatio,
      rustRatio,
      vividRatio,
      fillRatio,
      touchesOuterRim,
      touchesCleaned,
      isLongThinRule,
      isPaleOrFaintSmudge,
      isDesign,
      canSeedTextLine,
      lineAxis: 0,
      onProtectedBanner,
    });

    if (isDesign || boxW >= cellSize || boxH >= cellSize) {
      const gx0 = Math.max(0, (minX / cellSize) | 0);
      const gx1 = Math.min(gridW - 1, (maxX / cellSize) | 0);
      const gy0 = Math.max(0, (minY / cellSize) | 0);
      const gy1 = Math.min(gridH - 1, (maxY / cellSize) | 0);
      for (let gy = gy0; gy <= gy1; gy++) {
        const gRow = gy * gridW;
        for (let gx = gx0; gx <= gx1; gx++) {
          let b = gridBuckets[gRow + gx];
          if (!b) {
            b = [];
            gridBuckets[gRow + gx] = b;
          }
          b.push(cIdx);
        }
      }
    } else {
      const gx = Math.min(gridW - 1, ((minX + maxX) * 0.5 / cellSize) | 0);
      const gy = Math.min(gridH - 1, ((minY + maxY) * 0.5 / cellSize) | 0);
      const bi = gy * gridW + gx;
      let b = gridBuckets[bi];
      if (!b) {
        b = [];
        gridBuckets[bi] = b;
      }
      b.push(cIdx);
    }
  }

  const boxGap = (a0: number, a1: number, b0: number, b1: number) =>
    a1 < b0 ? b0 - a1 : b1 < a0 ? a0 - b1 : 0;

  // Phase 1b: Identify horizontal & vertical text lines (chains of >= 2 aligned glyph/word components)
  // so small fine print, faint photocopies, joined words, slashes, quotes, and 90°-rotated text stay intact.
  const lineReachX = Math.max(108, Math.round(w * 0.085));
  const lineReachY = Math.max(108, Math.round(h * 0.065));
  const lineCellSpanX = Math.ceil(lineReachX / cellSize);
  const lineCellSpanY = Math.ceil(lineReachY / cellSize);
  const seenStamp = new Int32Array(comps.length);
  let stamp = 0;

  for (let i = 0; i < comps.length; i++) {
    const c = comps[i];
    if (!c.canSeedTextLine) continue;
    stamp++;
    seenStamp[i] = stamp;
    const gx0 = Math.max(0, ((c.minX / cellSize) | 0) - lineCellSpanX);
    const gx1 = Math.min(gridW - 1, ((c.maxX / cellSize) | 0) + lineCellSpanX);
    const gy0 = Math.max(0, ((c.minY / cellSize) | 0) - lineCellSpanY);
    const gy1 = Math.min(gridH - 1, ((c.maxY / cellSize) | 0) + lineCellSpanY);
    const maxCyDiff = Math.max(8, c.boxH * 0.62);
    const maxCxDiff = Math.max(8, c.boxW * 0.62);
    let hPeers = 0;
    let vPeers = 0;
    for (let gy = gy0; gy <= gy1 && (hPeers < 2 || vPeers < 2); gy++) {
      const gRow = gy * gridW;
      for (let gx = gx0; gx <= gx1 && (hPeers < 2 || vPeers < 2); gx++) {
        const bucket = gridBuckets[gRow + gx];
        if (!bucket) continue;
        for (let b = 0; b < bucket.length; b++) {
          const j = bucket[b];
          if (seenStamp[j] === stamp) continue;
          seenStamp[j] = stamp;
          const o = comps[j];
          if (
            !o.canSeedTextLine &&
            !(o.isDesign && !o.isLongThinRule && (o.boxH <= 84 || o.boxW <= 84))
          ) {
            continue;
          }
          if (hPeers < 2) {
            const dx = boxGap(c.minX, c.maxX, o.minX, o.maxX);
            if (dx <= lineReachX) {
              const overlapY = Math.min(c.maxY, o.maxY) - Math.max(c.minY, o.minY);
              const cyDiff = Math.abs(c.cy - o.cy);
              const hRatio = Math.max(c.boxH, o.boxH) / Math.max(1, Math.min(c.boxH, o.boxH));
              if (hRatio <= 3.0 && (overlapY >= Math.min(c.boxH, o.boxH) * 0.32 || cyDiff <= maxCyDiff)) {
                hPeers++;
              }
            }
          }
          if (vPeers < 2) {
            const dy = boxGap(c.minY, c.maxY, o.minY, o.maxY);
            if (dy <= lineReachY) {
              const overlapX = Math.min(c.maxX, o.maxX) - Math.max(c.minX, o.minX);
              const cxDiff = Math.abs(c.cx - o.cx);
              const wRatio = Math.max(c.boxW, o.boxW) / Math.max(1, Math.min(c.boxW, o.boxW));
              if (wRatio <= 3.0 && (overlapX >= Math.min(c.boxW, o.boxW) * 0.32 || cxDiff <= maxCxDiff)) {
                vPeers++;
              }
            }
          }
        }
      }
    }
    const cMaxDim = c.boxW > c.boxH ? c.boxW : c.boxH;
    const isSubstantialWord = (c.darkRatio >= 0.2 || c.meanLum < 165) && cMaxDim >= 12;
    let axis = 0;
    if (hPeers >= 2 || (hPeers >= 1 && isSubstantialWord && c.boxW >= 10)) axis |= 1;
    if (vPeers >= 2 || (vPeers >= 1 && isSubstantialWord && c.boxH >= 10)) axis |= 2;
    c.lineAxis = axis;
  }

  const wipeComp = (c: CompInfo) => {
    const end = c.start + c.pxCount;
    for (let k = c.start; k < end; k++) {
      const p = pixelPool[k] * 4;
      data[p] = 255;
      data[p + 1] = 255;
      data[p + 2] = 255;
    }
  };

  const maxSliverThick = Math.max(14, Math.round(Math.min(w, h) * 0.022));
  const maxRustArea = Math.round(n * 0.01);
  const dustMaxPx = isAgedPaper ? 92 : 38;
  const dustMaxDim = isAgedPaper ? 11 : 8;

  for (let i = 0; i < comps.length; i++) {
    const c = comps[i];
    if (c.onProtectedBanner || c.isLongThinRule || c.lineAxis !== 0) continue;

    // 1. Leftover outer desk/mat/shadow slivers & neutral edge blobs
    const touchesEdgeStrip = c.touchesOuterRim || c.touchesCleaned;
    if (touchesEdgeStrip) {
      const isNarrowEdgeSliver =
        !c.isDesign &&
        c.vividRatio < 0.16 &&
        Math.min(c.boxW, c.boxH) <= maxSliverThick &&
        c.pxCount <= n * 0.008 &&
        c.pxCount >= 8 &&
        (c.touchesOuterRim || c.darkRatio < 0.42);
      const isNeutralEdgeBlob =
        !c.isDesign &&
        c.touchesOuterRim &&
        c.boxW < w * 0.16 &&
        c.boxH < h * 0.16 &&
        c.vividRatio < 0.16 &&
        c.pxCount <= n * 0.004 &&
        c.meanLum >= 135 &&
        c.darkRatio < 0.25;
      if (isNarrowEdgeSliver || isNeutralEdgeBlob) {
        wipeComp(c);
        continue;
      }
    }

    // Never wipe vivid colored ink/stamps/logos or large/hollow designs
    if (c.isDesign || (c.vividRatio >= (c.pxCount < 120 ? 0.5 : 0.24) && c.pxCount >= 18)) continue;

    const maxDim = c.boxW > c.boxH ? c.boxW : c.boxH;
    const minDim = c.boxW < c.boxH ? c.boxW : c.boxH;
    const aspect = maxDim / Math.max(1, minDim);

    const isRustCandidate =
      c.pxCount <= maxRustArea &&
      c.vividRatio < 0.16 &&
      ((c.rustRatio >= 0.44 && c.meanLum >= 112 && c.darkRatio < 0.16 && c.fillRatio >= 0.32) ||
        (c.rustRatio >= 0.4 && c.meanLum >= 152 && c.darkRatio === 0 && maxDim <= 130 && c.fillRatio >= 0.04));
    const isAgedRoundBlob =
      isAgedPaper &&
      c.pxCount <= 190 &&
      maxDim <= 16 &&
      c.fillRatio >= 0.62 &&
      aspect <= 1.75 &&
      (c.meanLum >= 138 || c.deepCoreRatio >= 0.34);
    const isDustCandidate = preserveDesign
      ? c.pxCount <= 12 &&
        maxDim <= 4 &&
        c.vividRatio < 0.2 &&
        (c.meanLum >= 160 || c.pxCount <= 6)
      : (c.pxCount <= dustMaxPx &&
          maxDim <= dustMaxDim &&
          (c.meanLum >= 145 || c.fillRatio >= 0.56 || maxDim <= 5)) ||
        isAgedRoundBlob ||
        (c.pxCount <= 5 && maxDim <= 4 && c.meanLum >= 165 && c.darkRatio === 0);
    const isFaintSmudgeCandidate = c.isPaleOrFaintSmudge && !isRustCandidate;
    // Never delete filled dots, bullets, icons, or small dark glyphs in clean Color scans
    let isSolidSplatterCandidate =
      !preserveDesign &&
      c.pxCount >= 36 &&
      c.pxCount <= 4800 &&
      c.fillRatio >= 0.7 &&
      c.darkRatio >= 0.54 &&
      minDim >= 12 &&
      maxDim <= 96 &&
      aspect <= 1.9 &&
      (maxDim <= 14 || c.deepCoreRatio >= 0.48);
    // Keep isolated hollow bold glyphs/digits (e.g. 8, 0, B, O, 6, 9, @) which contain bright paper inside their core
    if (isSolidSplatterCandidate && maxDim <= 38) {
      const cx0 = c.minX + Math.max(2, Math.floor(c.boxW * 0.24));
      const cx1 = c.maxX - Math.max(2, Math.floor(c.boxW * 0.24));
      const cy0 = c.minY + Math.max(2, Math.floor(c.boxH * 0.2));
      const cy1 = c.maxY - Math.max(2, Math.floor(c.boxH * 0.2));
      let coreTotal = 0;
      let coreBright = 0;
      for (let yy = cy0; yy <= cy1; yy++) {
        const row = yy * w;
        for (let xx = cx0; xx <= cx1; xx++) {
          coreTotal++;
          const pp = (row + xx) * 4;
          if (0.299 * data[pp] + 0.587 * data[pp + 1] + 0.114 * data[pp + 2] >= 188) {
            coreBright++;
          }
        }
      }
      if (coreTotal >= 4 && coreBright / coreTotal >= 0.08) {
        isSolidSplatterCandidate = false;
      }
    }

    if (!isRustCandidate && !isDustCandidate && !isFaintSmudgeCandidate && !isSolidSplatterCandidate) {
      continue;
    }

    // Inspect local spatial neighbors using deduplicated stamp
    stamp++;
    seenStamp[i] = stamp;
    const gx0 = Math.max(0, ((c.minX / cellSize) | 0) - 4);
    const gx1 = Math.min(gridW - 1, ((c.maxX / cellSize) | 0) + 4);
    const gy0 = Math.max(0, ((c.minY / cellSize) | 0) - 2);
    const gy1 = Math.min(gridH - 1, ((c.maxY / cellSize) | 0) + 2);

    let nearTextLine = false;
    let nearDesign = false;
    let tightHorizDots = 0;
    let exactHorizDots = 0;
    let tightVertBullets = 0;
    const textHorizReach = isSolidSplatterCandidate && maxDim > 15 ? 64 : 165;

    for (let gy = gy0; gy <= gy1 && !nearDesign; gy++) {
      const gRow = gy * gridW;
      for (let gx = gx0; gx <= gx1 && !nearDesign; gx++) {
        const bucket = gridBuckets[gRow + gx];
        if (!bucket) continue;
        for (let b = 0; b < bucket.length; b++) {
          const j = bucket[b];
          if (seenStamp[j] === stamp) continue;
          seenStamp[j] = stamp;
          const o = comps[j];
          const dx = boxGap(c.minX, c.maxX, o.minX, o.maxX);
          const dy = boxGap(c.minY, c.maxY, o.minY, o.maxY);

          if (o.isDesign && dx <= 24 && dy <= 24) {
            nearDesign = true;
            break;
          }
          if (o.lineAxis !== 0) {
            // Same text band (punctuation, slashes, hyphens, rating dots/circles, short isolated letters)
            if (
              (o.lineAxis & 1) !== 0 &&
              ((dx <= textHorizReach && dy <= 14) || (dx <= 14 && dy <= 24))
            ) {
              nearTextLine = true;
            }
            if (
              (o.lineAxis & 2) !== 0 &&
              ((dy <= textHorizReach && dx <= 14) || (dy <= 14 && dx <= 24))
            ) {
              nearTextLine = true;
            }
          }
          // Protect strictly collinear repeated motifs: rating dot scales (●●●●○), ellipses (...), bullet columns
          const isTinyDotPair = maxDim <= 8 && o.boxW <= 8 && o.boxH <= 8;
          if (
            maxDim <= 24 &&
            (isTinyDotPair || o.rustRatio < 0.35) &&
            (o.darkRatio >= 0.04 || o.meanLum < 232 || o.vividRatio >= 0.22) &&
            o.boxW >= c.boxW * 0.4 &&
            o.boxW <= c.boxW * 2.5 &&
            o.boxH >= c.boxH * 0.4 &&
            o.boxH <= c.boxH * 2.5
          ) {
            const centerDx = Math.abs(c.cx - o.cx);
            const centerDy = Math.abs(c.cy - o.cy);
            if (centerDy <= 4 && dx <= 54) exactHorizDots++;
            if (centerDy <= 6 && dx <= 72) tightHorizDots++;
            if (centerDx <= 5 && dy <= 105 && o.rustRatio < 0.35 && (o.darkRatio >= 0.22 || o.vividRatio >= 0.22)) {
              tightVertBullets++;
            }
          }
        }
      }
    }

    if (nearDesign) continue;
    const isCollinearMotif = exactHorizDots >= 2 || tightHorizDots >= 3 || tightVertBullets >= 2;

    if (isRustCandidate) {
      if (!nearTextLine && !isCollinearMotif) wipeComp(c);
    } else if (isDustCandidate) {
      if (!nearTextLine && !isCollinearMotif) {
        wipeComp(c);
      }
    } else if (isFaintSmudgeCandidate) {
      if (!nearTextLine && !isCollinearMotif) {
        wipeComp(c);
      }
    } else if (isSolidSplatterCandidate) {
      if (!nearTextLine && !isCollinearMotif) {
        wipeComp(c);
      }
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
    outW = 1654;
    outH = 2339; // Crisp 200 DPI A4 document output preserving fine text & portraits
  }

  let outCanvas: HTMLCanvasElement;
  let outsideSides: FourOutsideSides | undefined;

  const extraRot = options.uprightRotation ?? 0;

  if (options.quad) {
    let warpQuad = options.quad;
    // If an NID card was captured vertically in a portrait-locked sensor frame (standard
    // landscape-primary 90° CCW phone hold puts card top on +X right edge), rotate 270° CW
    // ([tr, br, bl, tl]) so the card lands right-side-up instead of upside-down.
    if (options.scanType === 'nid' && !options.disableAutoTurn) {
      const sz = quadPixelSize(warpQuad, srcW, srcH);
      if (sz.height > sz.width) {
        const [tl, tr, br, bl] = warpQuad;
        warpQuad = [tr, br, bl, tl];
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
        ? 270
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
  let nidBorder: NidBorderBounds | null = null;
  if (options.scanType === 'nid' || options.scanType === 'document') {
    const lums: number[] = [];
    const sy0 = Math.round(outH * 0.14);
    const sx0 = Math.round(outW * 0.14);
    const stY = Math.max(12, Math.floor(outH / 20));
    const stX = Math.max(12, Math.floor(outW / 20));
    for (let y = sy0; y < outH - sy0; y += stY) {
      for (let x = sx0; x < outW - sx0; x += stX) {
        const p = (y * outW + x) * 4;
        const r = data[p];
        const g = data[p + 1];
        const b = data[p + 2];
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        const isWarmDoc =
          options.scanType === 'document' && r >= g - 2 && g >= b - 8 && r - b <= 98 && r - g <= 52 && sat <= 98;
        if (sat <= 64 || isWarmDoc) {
          const l = 0.299 * r + 0.587 * g + 0.114 * b;
          if (l >= 90) lums.push(l);
        }
      }
    }
    lums.sort((a, b) => a - b);
    const estPaperLum = lums.length > 0 ? lums[Math.floor(lums.length * 0.72)] : 210;
    const detected = detectNidInnerBlackBorder(
      data,
      outW,
      outH,
      Math.max(150, Math.min(238, estPaperLum)),
      rimType,
      outsideSides
    );
    const count =
      (detected.top !== null ? 1 : 0) +
      (detected.right !== null ? 1 : 0) +
      (detected.bottom !== null ? 1 : 0) +
      (detected.left !== null ? 1 : 0);
    if (options.scanType === 'nid' || count >= 2) {
      nidBorder = detected;
    }
  }
  let skipMask: Uint8Array | null = stripOuterPlasticRim(
    data,
    outW,
    outH,
    rimType,
    true,
    outsideSides,
    null,
    protectedBannerSides,
    nidBorder
  );
  if ((options.scanType === 'document' || options.scanType === 'nid') && skipMask) {
    const cropped = cropFullyCleanedBorder(
      data,
      outW,
      outH,
      skipMask,
      options.scanType === 'nid' ? 0.055 : 0.08,
      nidBorder
    );
    if (cropped) {
      outCanvas = cropped.canvas;
      ctx = cropped.ctx;
      imageData = cropped.imageData;
      data = imageData.data;
      outW = cropped.w;
      outH = cropped.h;
      skipMask = cropped.cleaned;
      if (nidBorder) {
        nidBorder = {
          top: nidBorder.top !== null ? Math.max(0, nidBorder.top - cropped.trimmed.top) : null,
          left: nidBorder.left !== null ? Math.max(0, nidBorder.left - cropped.trimmed.left) : null,
          bottom:
            nidBorder.bottom !== null
              ? Math.min(outH - 1, nidBorder.bottom - cropped.trimmed.top)
              : null,
          right:
            nidBorder.right !== null
              ? Math.min(outW - 1, nidBorder.right - cropped.trimmed.left)
              : null,
        };
      }
    }
  }

  // Straighten subtle residual text-line tilt uniformly (zero aspect stretch or edge clipping)
  if (options.scanType === 'document') {
    const autoSkew = detectTextBaselineSkewDegrees(data, outW, outH, Boolean(options.quad));
    const extraFine = options.quad ? (options.rotationDegrees ?? 0) : 0;
    const fineDeg = Math.max(-7, Math.min(7, autoSkew + extraFine));
    if (Math.abs(fineDeg) >= 0.75) {
      ctx.putImageData(imageData, 0, 0);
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
  const effectiveFilterMode: ScanFilterMode =
    options.filterMode ?? (options.colorMode === 'bw' ? 'bw' : 'clean');
  const isOriginalColor = isDoc && effectiveFilterMode === 'original';

  if (isOriginalColor) {
    // Color Original: preserve natural colors & paper tones from the perspective-warped & desk-trimmed sheet,
    // applying only subtle user-slider exposure adjustments around the baseline without artificial whitening.
    const contrastOffset = (options.contrast ?? DEFAULT_DOC_CONTRAST) - DEFAULT_DOC_CONTRAST;
    const brightOffset = (options.brightness ?? DEFAULT_DOC_BRIGHTNESS) - DEFAULT_DOC_BRIGHTNESS;
    const origContrast = Math.max(0.8, Math.min(1.35, 1.0 + contrastOffset * 0.45));
    const origBright = Math.max(-35, Math.min(35, brightOffset * 0.7));
    if (Math.abs(origContrast - 1.0) > 0.01 || Math.abs(origBright) > 0.5) {
      for (let i = 0; i < data.length; i += 4) {
        const r = (data[i] - 128) * origContrast + 128 + origBright;
        const g = (data[i + 1] - 128) * origContrast + 128 + origBright;
        const b = (data[i + 2] - 128) * origContrast + 128 + origBright;
        data[i] = r <= 0 ? 0 : r >= 255 ? 255 : (r + 0.5) | 0;
        data[i + 1] = g <= 0 ? 0 : g >= 255 ? 255 : (g + 0.5) | 0;
        data[i + 2] = b <= 0 ? 0 : b >= 255 ? 255 : (b + 0.5) | 0;
      }
      ctx.putImageData(imageData, 0, 0);
    }
    const origUrl = outCanvas.toDataURL('image/jpeg', 0.96);
    outCanvas.width = 0;
    outCanvas.height = 0;
    return origUrl;
  }

  // Coarse RGB paper white-balance field prevents portraits/graphics from distorting local lighting
  const bgDs = isNid ? 14 : Math.max(30, Math.round(Math.min(outW, outH) * 0.022));
  const bgGrid = buildRgbPaperBackgroundMap(data, outW, outH, skipMask, bgDs, isNid);
  const isAgedPaper = isDoc && bgGrid.isAgedPaper;
  const photoMask = buildPhotoRegionMask(data, outW, outH, bgGrid, isNid, skipMask);

  const contrast = options.contrast ?? (isDoc ? DEFAULT_DOC_CONTRAST : DEFAULT_NID_CONTRAST);
  const brightness = options.brightness ?? (isDoc ? DEFAULT_DOC_BRIGHTNESS : DEFAULT_NID_BRIGHTNESS);
  const isBw = effectiveFilterMode === 'bw' || options.colorMode === 'bw';
  const minBg = isDoc ? 88 : 102;
  const wbBlend = 0.99;
  const invWbBlend = 0.01;
  // Calibrated global white-balance gain for crisp, blowout-free embedded photos & portraits
  const pGainR = Math.max(0.88, Math.min(1.34, 244 / Math.max(110, bgGrid.globalR)));
  const pGainG = Math.max(0.88, Math.min(1.34, 244 / Math.max(110, bgGrid.globalG)));
  const pGainB = Math.max(0.88, Math.min(1.34, 244 / Math.max(110, bgGrid.globalB)));

  // In Color mode, keep tone curve natural & smooth so portraits, slate/colored designs, and subtle dots retain detail
  const smoothColorDoc = isDoc && !isBw;
  const baseWhite = isDoc
    ? smoothColorDoc
      ? Math.max(222, Math.min(248, 236 - brightness * 0.35))
      : Math.max(206, Math.min(246, 229 - brightness * 0.5))
    : Math.max(196, Math.min(244, 224 - brightness * 0.5));
  const baseBlack = smoothColorDoc
    ? Math.max(-6, Math.min(8, (contrast - 1.0) * 10))
    : Math.max(-10, Math.min(54, (contrast - 1.0) * 62));
  const gammaBase = isDoc
    ? smoothColorDoc
      ? Math.max(0.75, Math.min(1.18, Math.pow(contrast, 0.3)))
      : Math.max(0.75, Math.min(1.88, Math.pow(contrast, 0.92)))
    : Math.max(0.75, Math.min(1.62, Math.pow(contrast, 0.78)));
  const photoContrast = isNid ? 1 + (contrast - 1) * 0.14 : 1.03;
  const photoBright = isNid ? brightness * 0.12 : 0;

  // Precompute 33-bucket smooth tone-curve LUT (eliminates quantization banding across colored banners & gradients)
  const LUT_BUCKETS = 33;
  const gammaLut = new Float32Array(LUT_BUCKETS * 256);
  for (let b = 0; b < LUT_BUCKETS; b++) {
    const cp = b / (LUT_BUCKETS - 1);
    const effWhite = baseWhite + (250 - baseWhite) * cp * (smoothColorDoc ? 0.92 : 0.85);
    const effBlack = baseBlack * (1 - cp * (smoothColorDoc ? 0.88 : 0.65));
    const effGamma = 1 + (gammaBase - 1) * (1 - cp * (smoothColorDoc ? 0.72 : 0.45));
    const invSpan = 1 / Math.max(32, effWhite - effBlack);
    const off = b * 256;
    for (let v = 0; v < 256; v++) {
      const t = (v - effBlack) * invSpan;
      gammaLut[off + v] = t <= 0 ? 0 : t >= 1 ? 255 : Math.pow(t, effGamma) * 255;
    }
  }
  const nidInkLut = isNid ? new Float32Array(195) : null;
  if (nidInkLut) {
    for (let v = 0; v <= 194; v++) {
      nidInkLut[v] = Math.pow(1 - v / 194, 0.82) * 0.40;
    }
  }
  // In smooth Color mode, only lightly deepen genuinely dark black ink (< 156) while leaving gray dots/graphics intact
  const docInkLut = isDoc ? new Float32Array(217) : null;
  if (docInkLut) {
    const inkScale = smoothColorDoc
      ? Math.max(0.2, Math.min(0.62, (contrast - 0.85) / 1.15))
      : Math.max(0.28, Math.min(1.05, (contrast - 0.85) / 0.72));
    for (let v = 0; v <= 216; v++) {
      if (smoothColorDoc) {
        if (v >= 156) {
          docInkLut[v] = 0;
        } else {
          const fadeOut = 1 - smoothstep(96, 156, v);
          const coreBoost = 0.2 + 0.08 * (1 - v / 156);
          docInkLut[v] = coreBoost * fadeOut * inkScale;
        }
      } else {
        const fadeOut = 1 - smoothstep(148, 216, v);
        const coreBoost = 0.42 + 0.14 * (1 - v / 216);
        docInkLut[v] = coreBoost * fadeOut * inkScale;
      }
    }
  }

  const bgW = bgGrid.gw;
  const bgH = bgGrid.gh;
  const bgRArr = bgGrid.r;
  const bgGArr = bgGrid.g;
  const bgBArr = bgGrid.b;
  const scaleX = (bgW - 1) / Math.max(1, outW);
  const scaleY = (bgH - 1) / Math.max(1, outH);
  const whiteSnapLo = isNid ? 214 : isAgedPaper ? 216 : smoothColorDoc ? 220 : 216;
  const whiteSnapSpan = 1 / ((isNid ? 235 : smoothColorDoc ? 242 : 238) - whiteSnapLo);
  const rustLumLo = isAgedPaper ? 158 : 186;
  const rustLumHi = isAgedPaper ? 212 : 228;
  const rustMinLo = isAgedPaper ? 112 : 148;
  const rustMinHi = isAgedPaper ? 168 : 204;
  const rustSatHi0 = isAgedPaper ? 84 : 66;
  const rustSatHi1 = isAgedPaper ? 128 : 102;
  const rustLiftScale = isAgedPaper ? 0.90 : 0.62;

  const bgColR = new Float32Array(bgW);
  const bgColG = new Float32Array(bgW);
  const bgColB = new Float32Array(bgW);
  const rowInvR = new Float32Array(outW);
  const rowInvG = new Float32Array(outW);
  const rowInvB = new Float32Array(outW);
  const xBx0 = new Int32Array(outW);
  const xWx = new Float32Array(outW);
  for (let x = 0; x < outW; x++) {
    const fx = x * scaleX;
    const bx0 = fx | 0;
    xBx0[x] = bx0;
    xWx[x] = fx - bx0;
  }
  const hasSkip = Boolean(skipMask);
  const hasPhoto = Boolean(photoMask);
  const bgWLast = bgW - 1;

  for (let y = 0; y < outH; y++) {
    const fy = y * scaleY;
    const by0 = fy | 0;
    const by1 = by0 + 1 < bgH ? by0 + 1 : bgH - 1;
    const wy = fy - by0;
    const invWy = 1 - wy;
    const r0 = by0 * bgW;
    const r1 = by1 * bgW;

    // Invert only the ~100 coarse background cells per row (~14x fewer divisions than per-pixel)
    for (let bx = 0; bx < bgW; bx++) {
      const br = Math.max(minBg, bgRArr[r0 + bx] * invWy + bgRArr[r1 + bx] * wy);
      const bg = Math.max(minBg, bgGArr[r0 + bx] * invWy + bgGArr[r1 + bx] * wy);
      const bb = Math.max(minBg, bgBArr[r0 + bx] * invWy + bgBArr[r1 + bx] * wy);
      const bgLum = Math.max(minBg, 0.299 * br + 0.587 * bg + 0.114 * bb);
      const invLum = 255 / bgLum;
      const rawR = 255 / br;
      const rawG = 255 / bg;
      const rawB = 255 / bb;
      // Bound per-channel WB ratio relative to luminance gain so stray background hues never inject random color casts
      bgColR[bx] = Math.max(invLum * 0.82, Math.min(invLum * 1.24, rawR));
      bgColG[bx] = Math.max(invLum * 0.86, Math.min(invLum * 1.18, rawG));
      bgColB[bx] = Math.max(invLum * 0.82, Math.min(invLum * 1.28, rawB));
    }
    for (let x = 0; x < outW; x++) {
      const bx0 = xBx0[x];
      const bx1 = bx0 < bgWLast ? bx0 + 1 : bgWLast;
      const wx = xWx[x];
      const invWx = 1 - wx;
      rowInvR[x] = bgColR[bx0] * invWx + bgColR[bx1] * wx;
      rowInvG[x] = bgColG[bx0] * invWx + bgColG[bx1] * wx;
      rowInvB[x] = bgColB[bx0] * invWx + bgColB[bx1] * wx;
    }

    const rowOff = y * outW;
    for (let x = 0; x < outW; x++) {
      const p = rowOff + x;
      const i = p * 4;
      if (hasSkip && skipMask![p]) {
        data[i] = 255;
        data[i + 1] = 255;
        data[i + 2] = 255;
        continue;
      }

      const oR = data[i];
      const oG = data[i + 1];
      const oB = data[i + 2];

      const sR0 = oR * rowInvR[x];
      const sG0 = oG * rowInvG[x];
      const sB0 = oB * rowInvB[x];
      const sR = sR0 < 255 ? sR0 : 255;
      const sG = sG0 < 255 ? sG0 : 255;
      const sB = sB0 < 255 ? sB0 : 255;

      let nR = sR * wbBlend + oR * invWbBlend;
      let nG = sG * wbBlend + oG * invWbBlend;
      let nB = sB * wbBlend + oB * invWbBlend;

      const nMax = nR > nG ? (nR > nB ? nR : nB) : nG > nB ? nG : nB;
      const nMin = nR < nG ? (nR < nB ? nR : nB) : nG < nB ? nG : nB;
      const nSat = nMax - nMin;
      const nLumPre = 0.299 * nR + 0.587 * nG + 0.114 * nB;

      let colorProtect = 0;
      const satStart = smoothColorDoc ? (nLumPre >= 204 ? 15 : 7) : 14;
      const satSpan = smoothColorDoc ? (nLumPre >= 204 ? 24 : 23) : 28;
      if (nSat > satStart) {
        if (nSat >= satStart + satSpan) {
          colorProtect = 1;
        } else {
          const st = (nSat - satStart) / satSpan;
          colorProtect = st * st * (3 - 2 * st);
        }
      }
      // Protect cool navy/slate dark headers & banners even when desaturated by dim indoor light
      if (smoothColorDoc && nB > nR + 3 && nLumPre < 168) {
        const blueBias = Math.min(1, (nB - nR - 3) / 14);
        if (blueBias > colorProtect) colorProtect = blueBias;
      }

      const pm = hasPhoto ? photoMask![p] : 0;

      if (isNid && nSat > 8) {
        // Fade pale pastel NID security tints into crisp white paper while preserving ink & stamps
        const nLum = nLumPre;
        if (nLum > 192 && nMin > 134 && nSat < 132) {
          const pastelBg =
            smoothstep(192, 220, nLum) *
            smoothstep(134, 178, nMin) *
            smoothstep(8, 20, nSat) *
            (1 - smoothstep(82, 132, nSat));
          if (pastelBg > 0.001) {
            const lift = pastelBg * 0.88;
            nR += (255 - nR) * lift;
            nG += (255 - nG) * lift;
            nB += (255 - nB) * lift;
            colorProtect *= 1 - pastelBg * 0.94;
          }
        }
      } else if (
        isDoc &&
        pm < 0.25 &&
        nSat >= 24 &&
        nR > nG &&
        nG >= nB - 4 &&
        nR - nB >= 24 &&
        nR - nG <= 68
      ) {
        // Lift only genuinely pale, strongly warm yellow/amber rust & foxing stains without fading ink
        const nLum = nLumPre;
        if (nLum > rustLumLo && nMin > rustMinLo && nSat < rustSatHi1) {
          const rustStrength =
            smoothstep(rustLumLo, rustLumHi, nLum) *
            smoothstep(rustMinLo, rustMinHi, nMin) *
            smoothstep(24, 48, nSat) *
            (1 - smoothstep(rustSatHi0, rustSatHi1, nSat)) *
            (1 - smoothstep(46, 68, nR - nG)) *
            (pm > 0.05 ? 1 - smoothstep(0.05, 0.25, pm) : 1);
          if (rustStrength > 0.001) {
            const lift = rustStrength * rustLiftScale;
            nR += (255 - nR) * lift;
            nG += (255 - nG) * lift;
            nB += (255 - nB) * lift;
            colorProtect *= 1 - rustStrength * 0.95;
          }
        }
      }

      const lutOff = colorProtect <= 0 ? 0 : ((colorProtect * (LUT_BUCKETS - 1) + 0.5) | 0) * 256;
      let cR = gammaLut[lutOff + (nR >= 255 ? 255 : nR <= 0 ? 0 : (nR + 0.5) | 0)];
      let cG = gammaLut[lutOff + (nG >= 255 ? 255 : nG <= 0 ? 0 : (nG + 0.5) | 0)];
      let cB = gammaLut[lutOff + (nB >= 255 ? 255 : nB <= 0 ? 0 : (nB + 0.5) | 0)];

      // Smoothly snap near-white neutral paper to exact #ffffff without graying ink or leaving edge seams
      const mLum = 0.299 * cR + 0.587 * cG + 0.114 * cB;
      if (mLum > whiteSnapLo && colorProtect < 1) {
        const wt0 = (mLum - whiteSnapLo) * whiteSnapSpan;
        const wt = wt0 >= 1 ? 1 : wt0 * wt0 * (3 - 2 * wt0);
        const whiteSnap = wt * (1 - colorProtect);
        cR += (255 - cR) * whiteSnap;
        cG += (255 - cG) * whiteSnap;
        cB += (255 - cB) * whiteSnap;
      }

      // Gently deepen neutral dark & anti-aliased thin ink while leaving colors smooth
      if (nidInkLut && mLum < 194 && colorProtect < 0.28) {
        const inkStrength = nidInkLut[(mLum + 0.5) | 0] * (1 - colorProtect * (1 / 0.28));
        const scaleInk = 1 - inkStrength;
        cR *= scaleInk;
        cG *= scaleInk;
        cB *= scaleInk;
      } else if (docInkLut && mLum < 216 && colorProtect < 0.34) {
        const inkStrength = docInkLut[(mLum + 0.5) | 0] * (1 - colorProtect * (1 / 0.34));
        const scaleInk = 1 - inkStrength;
        cR *= scaleInk;
        cG *= scaleInk;
        cB *= scaleInk;
      }

      if (pm > 0.001) {
        const gR = oR * pGainR;
        const gG = oG * pGainG;
        const gB = oB * pGainB;
        const lR = nR < gR * 1.14 ? nR : gR * 1.14;
        const lG = nG < gG * 1.14 ? nG : gG * 1.14;
        const lB = nB < gB * 1.14 ? nB : gB * 1.14;
        const pR0 = (gR * 0.8 + lR * 0.2 - 128) * photoContrast + 128 + photoBright;
        const pG0 = (gG * 0.8 + lG * 0.2 - 128) * photoContrast + 128 + photoBright;
        const pB0 = (gB * 0.8 + lB * 0.2 - 128) * photoContrast + 128 + photoBright;
        const pR = pR0 < 0 ? 0 : pR0 > 255 ? 255 : pR0;
        const pG = pG0 < 0 ? 0 : pG0 > 255 ? 255 : pG0;
        const pB = pB0 < 0 ? 0 : pB0 > 255 ? 255 : pB0;
        const invPm = 1 - pm;
        cR = cR * invPm + pR * pm;
        cG = cG * invPm + pG * pm;
        cB = cB * invPm + pB * pm;
      }

      if (isBw) {
        const bw0 = 0.299 * cR + 0.587 * cG + 0.114 * cB;
        const bw = bw0 <= 0 ? 0 : bw0 >= 255 ? 255 : (bw0 + 0.5) | 0;
        data[i] = bw;
        data[i + 1] = bw;
        data[i + 2] = bw;
      } else {
        data[i] = cR <= 0 ? 0 : cR >= 255 ? 255 : (cR + 0.5) | 0;
        data[i + 1] = cG <= 0 ? 0 : cG >= 255 ? 255 : (cG + 0.5) | 0;
        data[i + 2] = cB <= 0 ? 0 : cB >= 255 ? 255 : (cB + 0.5) | 0;
      }
    }
  }

  applySharpen(data, outW, outH, isNid ? 0.34 : smoothColorDoc ? 0.22 : 0.34, photoMask, smoothColorDoc);
  const allCleanedMask = stripOuterPlasticRim(
    data,
    outW,
    outH,
    rimType,
    false,
    outsideSides,
    skipMask,
    protectedBannerSides,
    nidBorder
  );

  // Reinforce thin neutral-dark NID outer rectangular border strokes & whiten any stray outer halo
  if (isNid) {
    const freshBorder = detectNidInnerBlackBorder(data, outW, outH, 248);
    const postBorder: NidBorderBounds = {
      top: freshBorder.top ?? nidBorder?.top ?? null,
      right: freshBorder.right ?? nidBorder?.right ?? null,
      bottom: freshBorder.bottom ?? nidBorder?.bottom ?? null,
      left: freshBorder.left ?? nidBorder?.left ?? null,
    };
    const hasAnyBorder =
      postBorder.top !== null ||
      postBorder.right !== null ||
      postBorder.bottom !== null ||
      postBorder.left !== null;
    if (hasAnyBorder) {
      nidBorder = postBorder;
      const band = 5;
      const reinforcePixel = (idx: number) => {
        const p = idx * 4;
        const r = data[p];
        const g = data[p + 1];
        const b = data[p + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        if (lum < 204 && sat <= 50) {
          const factor = lum < 120 ? 0.36 : 0.52;
          const v = Math.max(0, Math.round(lum * factor));
          data[p] = v;
          data[p + 1] = v;
          data[p + 2] = v;
        }
      };
      if (postBorder.top !== null) {
        const y0 = Math.max(0, postBorder.top - band);
        const y1 = Math.min(outH - 1, postBorder.top + band);
        const x0 = postBorder.left !== null ? Math.max(0, postBorder.left - band) : 0;
        const x1 = postBorder.right !== null ? Math.min(outW - 1, postBorder.right + band) : outW - 1;
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) reinforcePixel(y * outW + x);
        }
      }
      if (postBorder.bottom !== null) {
        const y0 = Math.max(0, postBorder.bottom - band);
        const y1 = Math.min(outH - 1, postBorder.bottom + band);
        const x0 = postBorder.left !== null ? Math.max(0, postBorder.left - band) : 0;
        const x1 = postBorder.right !== null ? Math.min(outW - 1, postBorder.right + band) : outW - 1;
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) reinforcePixel(y * outW + x);
        }
      }
      if (postBorder.left !== null) {
        const x0 = Math.max(0, postBorder.left - band);
        const x1 = Math.min(outW - 1, postBorder.left + band);
        const y0 = postBorder.top !== null ? Math.max(0, postBorder.top - band) : 0;
        const y1 = postBorder.bottom !== null ? Math.min(outH - 1, postBorder.bottom + band) : outH - 1;
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) reinforcePixel(y * outW + x);
        }
      }
      if (postBorder.right !== null) {
        const x0 = Math.max(0, postBorder.right - band);
        const x1 = Math.min(outW - 1, postBorder.right + band);
        const y0 = postBorder.top !== null ? Math.max(0, postBorder.top - band) : 0;
        const y1 = postBorder.bottom !== null ? Math.min(outH - 1, postBorder.bottom + band) : outH - 1;
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) reinforcePixel(y * outW + x);
        }
      }
      // Clean pure white strip strictly outside the detected printed black border (7px bowing clearance)
      const clearOut = 7;
      const whitenIfHalo = (p: number) => {
        data[p] = 255;
        data[p + 1] = 255;
        data[p + 2] = 255;
      };
      if (postBorder.top !== null && postBorder.top > clearOut + 2) {
        const lim = postBorder.top - clearOut;
        for (let y = 0; y < lim; y++) {
          const row = y * outW;
          for (let x = 0; x < outW; x++) {
            whitenIfHalo((row + x) * 4);
          }
        }
      }
      if (postBorder.bottom !== null && postBorder.bottom < outH - 1 - clearOut - 2) {
        const start = postBorder.bottom + clearOut + 1;
        for (let y = start; y < outH; y++) {
          const row = y * outW;
          for (let x = 0; x < outW; x++) {
            whitenIfHalo((row + x) * 4);
          }
        }
      }
      if (postBorder.left !== null && postBorder.left > clearOut + 2) {
        const lim = postBorder.left - clearOut;
        for (let y = 0; y < outH; y++) {
          const row = y * outW;
          for (let x = 0; x < lim; x++) {
            whitenIfHalo((row + x) * 4);
          }
        }
      }
      if (postBorder.right !== null && postBorder.right < outW - 1 - clearOut - 2) {
        const start = postBorder.right + clearOut + 1;
        for (let y = 0; y < outH; y++) {
          const row = y * outW;
          for (let x = start; x < outW; x++) {
            whitenIfHalo((row + x) * 4);
          }
        }
      }
    }
  }

  if (isDoc) {
    removeDocumentGlitchBlotches(
      data,
      outW,
      outH,
      photoMask,
      allCleanedMask,
      protectedBannerSides,
      isAgedPaper,
      !isBw && !isAgedPaper
    );
  }
  ctx.putImageData(imageData, 0, 0);

  // If an NID black border ended up right against the canvas edge, add clean pure white padding so all 4 lines show clearly
  if (isNid && nidBorder) {
    const padT = nidBorder.top !== null && nidBorder.top < 12 ? 14 - nidBorder.top : 0;
    const padB =
      nidBorder.bottom !== null && outH - 1 - nidBorder.bottom < 12
        ? 14 - (outH - 1 - nidBorder.bottom)
        : 0;
    const padL = nidBorder.left !== null && nidBorder.left < 12 ? 14 - nidBorder.left : 0;
    const padR =
      nidBorder.right !== null && outW - 1 - nidBorder.right < 12
        ? 14 - (outW - 1 - nidBorder.right)
        : 0;
    if (padT + padB + padL + padR > 0) {
      const padded = document.createElement('canvas');
      padded.width = outW + padL + padR;
      padded.height = outH + padT + padB;
      const pCtx = padded.getContext('2d');
      if (pCtx) {
        pCtx.fillStyle = '#ffffff';
        pCtx.fillRect(0, 0, padded.width, padded.height);
        pCtx.drawImage(outCanvas, padL, padT);
        outCanvas = padded;
      }
    }
  }

  const outDataUrl = outCanvas.toDataURL('image/jpeg', 0.96);
  outCanvas.width = 0;
  outCanvas.height = 0;
  return outDataUrl;
}

/**
 * Fast (< 5 ms) lossless-geometry 90°/180°/270° clockwise rotation of an already-enhanced scan
 * without re-running perspective warp or tone mapping.
 */
export async function rotateImageDataUrl(
  dataUrl: string,
  degrees: 90 | 180 | 270
): Promise<string> {
  const img = await loadImageElement(dataUrl);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  const swap = degrees === 90 || degrees === 270;
  const c = document.createElement('canvas');
  c.width = swap ? h : w;
  c.height = swap ? w : h;
  const ctx = c.getContext('2d');
  if (!ctx) return dataUrl;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate((degrees * Math.PI) / 180);
  ctx.drawImage(img, -w / 2, -h / 2, w, h);
  return c.toDataURL('image/jpeg', 0.95);
}

/**
 * Fast (< 8 ms) grayscale conversion of an already-enhanced color scan using exact Rec.601 luma
 * so B&W previews never need a second full perspective warp pass.
 */
export async function toGrayscaleDataUrl(dataUrl: string): Promise<string> {
  const img = await loadImageElement(dataUrl);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return dataUrl;
  ctx.drawImage(img, 0, 0, w, h);
  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;
  for (let i = 0; i < d.length; i += 4) {
    const bw = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] + 0.5) | 0;
    d[i] = bw;
    d[i + 1] = bw;
    d[i + 2] = bw;
  }
  ctx.putImageData(imgData, 0, 0);
  return c.toDataURL('image/jpeg', 0.95);
}

/**
 * Fast (< 2 ms) local upside-down check for a horizontally cropped NID card.
 * Detects inverted PDF417 barcode bands (back side) and inverted portrait photos (front side)
 * so the preview opens upright immediately even before AI verification completes.
 */
export async function detectNidUprightFlip180(
  croppedDataUrl: string,
  hintSide?: 'front' | 'back'
): Promise<{ flip180: boolean; detectedSide: 'front' | 'back' | null }> {
  try {
    const img = await loadImageElement(croppedDataUrl);
    const w = 320;
    const h = 200;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { flip180: false, detectedSide: null };
    ctx.drawImage(img, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;

    // 1) PDF417 barcode band check (dense dark vertical-bar transitions across full width)
    const measureBarcodeBand = (yFrac0: number, yFrac1: number): number => {
      const y0 = Math.round(h * yFrac0);
      const y1 = Math.round(h * yFrac1);
      const x0 = Math.round(w * 0.06);
      const x1 = Math.round(w * 0.94);
      let rowScores: number[] = [];
      for (let y = y0; y < y1; y++) {
        let transitions = 0;
        let darkPx = 0;
        let prevDark = false;
        const row = y * w;
        for (let x = x0; x < x1; x++) {
          const p = (row + x) * 4;
          const lum = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
          const isDark = lum < 138;
          if (isDark) darkPx++;
          if (x > x0 && isDark !== prevDark) transitions++;
          prevDark = isDark;
        }
        const span = Math.max(1, x1 - x0);
        const darkFrac = darkPx / span;
        // PDF417 barcode rows have 25-72% dark density and very frequent vertical transitions
        rowScores.push(darkFrac >= 0.22 && darkFrac <= 0.78 ? transitions : transitions * 0.15);
      }
      rowScores.sort((a, b) => b - a);
      const topK = Math.min(14, rowScores.length);
      let sum = 0;
      for (let i = 0; i < topK; i++) sum += rowScores[i];
      return topK > 0 ? sum / topK : 0;
    };

    const topBar = measureBarcodeBand(0.06, 0.28);
    const botBar = measureBarcodeBand(0.72, 0.94);
    const maxBar = Math.max(topBar, botBar);
    const minBar = Math.min(topBar, botBar);
    if (maxBar >= 44 && maxBar >= minBar * 1.75 && maxBar - minBar >= 20) {
      return { flip180: topBar > botBar, detectedSide: 'back' };
    }

    // 2) Front-side portrait photo + emblem position check (upright: portrait on left-mid/bottom; flipped: right-top)
    if (hintSide !== 'back') {
      const measurePhotoBox = (x0f: number, y0f: number, x1f: number, y1f: number): number => {
        const x0 = Math.round(w * x0f);
        const x1 = Math.round(w * x1f);
        const y0 = Math.round(h * y0f);
        const y1 = Math.round(h * y1f);
        let filled = 0;
        let total = 0;
        for (let y = y0; y < y1; y++) {
          const row = y * w;
          for (let x = x0; x < x1; x++) {
            const p = (row + x) * 4;
            const r = d[p];
            const g = d[p + 1];
            const b = d[p + 2];
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            const sat = Math.max(r, g, b) - Math.min(r, g, b);
            const isSkinOrPhoto =
              (r > g && g >= b && r - b >= 18 && lum >= 55 && lum <= 238) ||
              (lum < 192 && sat >= 26) ||
              lum < 135;
            if (isSkinOrPhoto) filled++;
            total++;
          }
        }
        return total > 0 ? filled / total : 0;
      };

      const uprightPhoto = measurePhotoBox(0.04, 0.36, 0.24, 0.72);
      const flippedPhoto = measurePhotoBox(0.76, 0.28, 0.96, 0.64);
      const maxP = Math.max(uprightPhoto, flippedPhoto);
      const minP = Math.min(uprightPhoto, flippedPhoto);
      if (maxP >= 0.24 && maxP >= minP * 1.9 && maxP - minP >= 0.14) {
        return { flip180: flippedPhoto > uprightPhoto, detectedSide: 'front' };
      }
    }
  } catch {
    // Ignore local heuristic errors
  }
  return { flip180: false, detectedSide: null };
}

/**
 * Compresses a high-resolution scan strictly within Firestore's per-field byte limit
 * when saving/syncing across devices (or sizing down cleanly for fast AI verification),
 * reducing both quality and dimensions if needed so the JPEG is never truncated.
 */
export async function compressForCloudSync(
  dataUrl: string,
  maxBytes = 320_000,
  maxDim = 1654
): Promise<string> {
  if (dataUrl.length <= maxBytes && maxDim >= 1654) return dataUrl;
  const img = await loadImageElement(dataUrl);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (dataUrl.length <= maxBytes && Math.max(w, h) <= maxDim) return dataUrl;

  let curScale = Math.min(1, maxDim / Math.max(1, w, h));
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  if (!ctx) return dataUrl;

  let out = dataUrl;
  for (let pass = 0; pass < 5; pass++) {
    c.width = Math.max(240, Math.round(w * curScale));
    c.height = Math.max(160, Math.round(h * curScale));
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, c.width, c.height);

    let q = pass === 0 ? 0.82 : 0.72;
    const minQ = pass < 2 ? 0.48 : 0.34;
    out = c.toDataURL('image/jpeg', q);
    while (out.length > maxBytes && q > minQ) {
      q = Math.max(minQ, q - 0.08);
      out = c.toDataURL('image/jpeg', q);
    }
    if (out.length <= maxBytes) return out;
    curScale *= 0.8;
  }
  return out;
}


