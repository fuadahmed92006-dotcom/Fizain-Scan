import type { BoundingBox, ColorMode, ScanType } from '../types';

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
  boundingBox?: BoundingBox;
  rotationDegrees?: number;
  colorMode: ColorMode;
  scanType: ScanType;
  contrast?: number;
  brightness?: number;
  maxDimension?: number;
  maxDataUrlBytes?: number;
}

/**
 * Fast O(N) local max/percentile background surface estimator on a downsampled grid.
 * Eliminates uneven desk shadows and paper tint so paper background turns pure white.
 */
function buildIlluminationMap(
  data: Uint8ClampedArray,
  w: number,
  h: number
): Float32Array {
  const ds = 8; // 8x downsample for < 8ms execution
  const gw = Math.max(8, Math.ceil(w / ds));
  const gh = Math.max(8, Math.ceil(h / ds));
  const grid = new Float32Array(gw * gh);

  for (let gy = 0; gy < gh; gy++) {
    const sy = Math.min(h - 1, gy * ds);
    for (let gx = 0; gx < gw; gx++) {
      const sx = Math.min(w - 1, gx * ds);
      const idx = (sy * w + sx) * 4;
      const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      grid[gy * gw + gx] = lum;
    }
  }

  // Local max dilation pass (radius 5 grid cells = ~40px) picks paper brightness over dark ink
  const rad = 5;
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
      dilated[gy * gw + gx] = Math.max(95, maxVal);
    }
  }

  // Smooth box average pass on dilated map so transitions have zero halos
  const smoothed = new Float32Array(gw * gh);
  const sRad = 3;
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

  // Bilinearly upsample back to full width x height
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

/**
 * Unsharp-mask sharpening pass for crisp small text, portraits, and barcodes.
 */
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
 * Crops, levels, removes uneven background/shadows to pure white, sharpens text/barcodes,
 * and enforces exact uniform ID-1 dimensions for NID cards.
 */
export async function processAndEnhanceScan(sourceDataUrl: string, options: EnhanceOptions): Promise<string> {
  const img = await loadImageElement(sourceDataUrl);
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;

  const box = options.boundingBox ?? { ymin: 0, xmin: 0, ymax: 1000, xmax: 1000 };
  const cropX = Math.max(0, Math.round((box.xmin / 1000) * srcW));
  const cropY = Math.max(0, Math.round((box.ymin / 1000) * srcH));
  const cropW = Math.max(64, Math.min(srcW - cropX, Math.round(((box.xmax - box.xmin) / 1000) * srcW)));
  const cropH = Math.max(64, Math.min(srcH - cropY, Math.round(((box.ymax - box.ymin) / 1000) * srcH)));

  let outW: number;
  let outH: number;

  if (options.scanType === 'nid') {
    // Enforce exact identical ISO ID-1 dimensions (1.586:1) for both Front and Back
    outW = 1260;
    outH = 795;
  } else {
    const maxDim = options.maxDimension ?? 1500;
    const scale = Math.min(1, maxDim / Math.max(cropW, cropH));
    outW = Math.max(64, Math.round(cropW * scale));
    outH = Math.max(64, Math.round(cropH * scale));
  }

  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;
  const ctx = outCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D context unavailable.');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outW, outH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const rotRad = ((options.rotationDegrees ?? 0) * Math.PI) / 180;
  if (Math.abs(rotRad) > 0.002) {
    ctx.save();
    ctx.translate(outW / 2, outH / 2);
    ctx.rotate(rotRad);
    ctx.drawImage(img, cropX, cropY, cropW, cropH, -outW / 2, -outH / 2, outW, outH);
    ctx.restore();
  } else {
    ctx.drawImage(img, cropX, cropY, cropW, cropH, 0, 0, outW, outH);
  }

  // Illumination normalization + pure white background removal
  const imageData = ctx.getImageData(0, 0, outW, outH);
  const data = imageData.data;
  const illum = buildIlluminationMap(data, outW, outH);

  const contrast = options.contrast ?? (options.scanType === 'document' ? 1.38 : 1.18);
  const brightness = options.brightness ?? (options.scanType === 'document' ? 12 : 6);

  for (let p = 0; p < outW * outH; p++) {
    const i = p * 4;
    const localWhite = illum[p];
    const gain = 255 / localWhite;

    // Normalize paper illumination so shadows vanish cleanly
    let r = Math.min(255, data[i] * gain);
    let g = Math.min(255, data[i + 1] * gain);
    let b = Math.min(255, data[i + 2] * gain);

    if (options.colorMode === 'bw') {
      let lum = 0.299 * r + 0.587 * g + 0.114 * b;
      lum = (lum - 128) * contrast + 128 + brightness;
      if (options.scanType === 'document') {
        // Pure white paper background, crisp dark ink
        if (lum > 192) lum = 255;
        else if (lum < 75) lum = Math.max(0, lum * 0.65);
      } else {
        if (lum > 224) lum = 255;
      }
      const c = lum < 0 ? 0 : lum > 255 ? 255 : Math.round(lum);
      data[i] = c;
      data[i + 1] = c;
      data[i + 2] = c;
    } else {
      // Color mode: remove gray paper cast while keeping vivid text, seals & photos
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);

      if (options.scanType === 'document' && lum > 196 && sat < 28) {
        data[i] = 255;
        data[i + 1] = 255;
        data[i + 2] = 255;
      } else {
        r = (r - 128) * contrast + 128 + brightness;
        g = (g - 128) * contrast + 128 + brightness;
        b = (b - 128) * contrast + 128 + brightness;
        if (options.scanType === 'nid' && lum > 228 && sat < 22) {
          r = 255;
          g = 255;
          b = 255;
        }
        data[i] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r);
        data[i + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
        data[i + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
      }
    }
  }

  applySharpen(data, outW, outH, options.scanType === 'nid' ? 0.45 : 0.35);
  ctx.putImageData(imageData, 0, 0);

  // Add a clean 1px framing hairline on NID cards like physical photostat output
  if (options.scanType === 'nid') {
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, outW - 2, outH - 2);
  }

  const maxBytes = options.maxDataUrlBytes ?? 335_000;
  let quality = 0.9;
  let result = outCanvas.toDataURL('image/jpeg', quality);
  while (result.length > maxBytes && quality > 0.52) {
    quality -= 0.06;
    result = outCanvas.toDataURL('image/jpeg', quality);
  }

  if (result.length > maxBytes) {
    const downCanvas = document.createElement('canvas');
    const ratio = Math.sqrt(maxBytes / result.length) * 0.93;
    downCanvas.width = Math.max(480, Math.round(outW * ratio));
    downCanvas.height = Math.max(320, Math.round(outH * ratio));
    const downCtx = downCanvas.getContext('2d');
    if (downCtx) {
      downCtx.drawImage(outCanvas, 0, 0, downCanvas.width, downCanvas.height);
      result = downCanvas.toDataURL('image/jpeg', 0.78);
    }
  }

  return result;
}
