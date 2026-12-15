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
 * Estimates local paper white surface across uneven shadows and lighting gradients.
 */
function buildIlluminationMap(data: Uint8ClampedArray, w: number, h: number): Float32Array {
  const ds = 10;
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

  // Local max dilation picks paper surface luminance over text strokes
  const rad = 6;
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
  const sRad = 4;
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

function applySharpen(data: Uint8ClampedArray, w: number, h: number, amount = 0.42): void {
  const copy = new Uint8ClampedArray(data);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = (y * w + x) * 4;
      const top = ((y - 1) * w + x) * 4;
      const bot = ((y + 1) * w + x) * 4;
      const lft = (y * w + (x - 1)) * 4;
      const rgt = (y * w + (x + 1)) * 4;

      for (let c = 0; c < 3; c++) {
        const center = copy[i + c];
        const avg = (copy[top + c] + copy[bot + c] + copy[lft + c] + copy[rgt + c]) * 0.25;
        const val = center + (center - avg) * amount;
        data[i + c] = val < 0 ? 0 : val > 255 ? 255 : val;
      }
    }
  }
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

    // Preserve true document aspect ratio so horizontal camera scans NEVER stretch into portrait
    if (options.scanType === 'document') {
      const sz = quadPixelSize(warpQuad, srcW, srcH);
      const natRatio = Math.max(0.42, Math.min(2.4, sz.width / Math.max(1, sz.height)));
      if (natRatio >= 1.0) {
        outW = 1860;
        outH = Math.round(outW / natRatio);
      } else {
        outH = 1860;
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
      if (ratio >= 1.0) {
        outW = 1860;
        outH = Math.round(outW / ratio);
      } else {
        outH = 1860;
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
  const illum = buildIlluminationMap(data, outW, outH);

  const contrast = options.contrast ?? (options.scanType === 'document' ? 1.18 : 1.2);
  const brightness = options.brightness ?? (options.scanType === 'document' ? 2 : 6);

  for (let p = 0; p < outW * outH; p++) {
    const i = p * 4;
    const localWhite = Math.max(115, illum[p]);

    if (options.scanType === 'document') {
      // Gentle shadow-leveling keeps natural paper tone and preserves 100% of faint/gray/colored text
      const rawGain = 244 / localWhite;
      const gain = 1 + (rawGain - 1) * 0.62;
      let r = Math.min(255, data[i] * gain);
      let g = Math.min(255, data[i + 1] * gain);
      let b = Math.min(255, data[i + 2] * gain);

      if (options.colorMode === 'bw') {
        let lum = 0.299 * r + 0.587 * g + 0.114 * b;
        lum = (lum - 134) * contrast + 134 + brightness;
        const c = lum < 0 ? 0 : lum > 255 ? 255 : Math.round(lum);
        data[i] = c;
        data[i + 1] = c;
        data[i + 2] = c;
      } else {
        r = (r - 134) * contrast + 134 + brightness;
        g = (g - 134) * contrast + 134 + brightness;
        b = (b - 134) * contrast + 134 + brightness;
        data[i] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r);
        data[i + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
        data[i + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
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

  applySharpen(data, outW, outH, options.scanType === 'nid' ? 0.42 : 0.36);
  if (options.scanType === 'nid') {
    stripOuterPlasticRim(data, outW, outH, 'nid');
  }
  ctx.putImageData(imageData, 0, 0);

  // Keep full high-detail JPEG for crystal-clear A4 PDF export
  return outCanvas.toDataURL('image/jpeg', 0.93);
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

  const scale = Math.min(1, 1150 / Math.max(w, h));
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
  const outW = ratio >= 1 ? targetLongEdge : Math.max(1100, Math.round(targetLongEdge * ratio));
  const outH = ratio >= 1 ? Math.max(1100, Math.round(targetLongEdge / ratio)) : targetLongEdge;

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return cleanedDataUrl;

  ctx.fillStyle = '#f9fafb';
  ctx.fillRect(0, 0, outW, outH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, outW, outH);

  const imageData = ctx.getImageData(0, 0, outW, outH);
  const data = imageData.data;

  // Step 1: Smooth local illumination leveling that keeps paper natural & preserves all light/medium ink
  const illum = buildIlluminationMap(data, outW, outH);
  const inkBoost = Math.max(1.05, Math.min(1.55, contrast));
  const lumShift = brightness;

  for (let p = 0; p < outW * outH; p++) {
    const i = p * 4;
    const localWhite = Math.max(118, illum[p]);
    const gain = 1 + (246 / localWhite - 1) * 0.65;

    let r = Math.min(255, data[i] * gain);
    let g = Math.min(255, data[i + 1] * gain);
    let b = Math.min(255, data[i + 2] * gain);

    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
    const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
    const sat = maxC - minC;

    if (colorMode === 'bw') {
      let cLum = (lum - 136) * inkBoost + 136 + lumShift;
      if (cLum < 96) cLum = Math.max(0, cLum * 0.72);
      const val = cLum < 0 ? 0 : cLum > 255 ? 255 : Math.round(cLum);
      data[i] = val;
      data[i + 1] = val;
      data[i + 2] = val;
    } else if (sat <= 24) {
      let cLum = (lum - 136) * inkBoost + 136 + lumShift;
      if (cLum < 96) cLum = Math.max(6, cLum * 0.76);
      const val = cLum < 0 ? 0 : cLum > 255 ? 255 : Math.round(cLum);
      data[i] = val;
      data[i + 1] = val;
      data[i + 2] = val;
    } else {
      r = (r - 134) * Math.min(1.3, inkBoost) + 134 + lumShift * 0.6;
      g = (g - 134) * Math.min(1.3, inkBoost) + 134 + lumShift * 0.6;
      b = (b - 134) * Math.min(1.3, inkBoost) + 134 + lumShift * 0.6;
      const mean = (r + g + b) / 3;
      r = mean + (r - mean) * 1.1;
      g = mean + (g - mean) * 1.1;
      b = mean + (b - mean) * 1.1;
      data[i] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r);
      data[i + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
      data[i + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
    }
  }

  // Step 2: Edge-aware unsharp detail restoration (keeps pure #ffffff blank areas untouched)
  const copy = new Uint8ClampedArray(data);
  const amount = 0.48;
  for (let y = 1; y < outH - 1; y++) {
    for (let x = 1; x < outW - 1; x++) {
      const i = (y * outW + x) * 4;
      if (copy[i] >= 250 && copy[i + 1] >= 250 && copy[i + 2] >= 250) continue;
      const top = ((y - 1) * outW + x) * 4;
      const bot = ((y + 1) * outW + x) * 4;
      const lft = (y * outW + (x - 1)) * 4;
      const rgt = (y * outW + (x + 1)) * 4;
      for (let c = 0; c < 3; c++) {
        const center = copy[i + c];
        const avg = (copy[top + c] + copy[bot + c] + copy[lft + c] + copy[rgt + c]) * 0.25;
        const val = center + (center - avg) * amount;
        data[i + c] = val < 0 ? 0 : val > 255 ? 255 : Math.round(val);
      }
    }
  }

  stripOuterPlasticRim(data, outW, outH);
  ctx.putImageData(imageData, 0, 0);
  return canvas.toDataURL('image/jpeg', 0.94);
}

