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
  contrast?: number; // 0.8 to 1.8
  brightness?: number; // -40 to +50
  maxDimension?: number;
  maxDataUrlBytes?: number;
}

/**
 * Crops, levels, removes uneven background shading, boosts text legibility,
 * and applies Color or Black & White photostat enhancement.
 */
export async function processAndEnhanceScan(sourceDataUrl: string, options: EnhanceOptions): Promise<string> {
  const img = await loadImageElement(sourceDataUrl);
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;

  // Step 1: Level rotation if detected
  const rotRad = ((options.rotationDegrees ?? 0) * Math.PI) / 180;
  const leveledCanvas = document.createElement('canvas');
  leveledCanvas.width = srcW;
  leveledCanvas.height = srcH;
  const leveledCtx = leveledCanvas.getContext('2d');
  if (!leveledCtx) throw new Error('Canvas 2D context unavailable.');

  leveledCtx.fillStyle = '#ffffff';
  leveledCtx.fillRect(0, 0, srcW, srcH);
  leveledCtx.translate(srcW / 2, srcH / 2);
  leveledCtx.rotate(rotRad);
  leveledCtx.drawImage(img, -srcW / 2, -srcH / 2, srcW, srcH);

  // Step 2: Crop to bounding box with slight safety margin
  const box = options.boundingBox ?? { ymin: 20, xmin: 20, ymax: 980, xmax: 980 };
  const padY = Math.round((box.ymax - box.ymin) * 0.02);
  const padX = Math.round((box.xmax - box.xmin) * 0.02);
  const ymin = Math.max(0, box.ymin - padY);
  const xmin = Math.max(0, box.xmin - padX);
  const ymax = Math.min(1000, box.ymax + padY);
  const xmax = Math.min(1000, box.xmax + padX);

  const cropX = Math.round((xmin / 1000) * srcW);
  const cropY = Math.round((ymin / 1000) * srcH);
  const cropW = Math.max(64, Math.round(((xmax - xmin) / 1000) * srcW));
  const cropH = Math.max(64, Math.round(((ymax - ymin) / 1000) * srcH));

  const maxDim = options.maxDimension ?? (options.scanType === 'nid' ? 1050 : 1280);
  const scale = Math.min(1, maxDim / Math.max(cropW, cropH));
  const outW = Math.max(64, Math.round(cropW * scale));
  const outH = Math.max(64, Math.round(cropH * scale));

  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;
  const ctx = outCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D context unavailable.');

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(leveledCanvas, cropX, cropY, cropW, cropH, 0, 0, outW, outH);

  // Step 3: Photostat enhancement (background white-lift + contrast + B&W or Color)
  const imageData = ctx.getImageData(0, 0, outW, outH);
  const data = imageData.data;

  // Estimate paper white percentile using a fast stride sample
  const lumSamples: number[] = [];
  const stride = Math.max(4, Math.floor((data.length / 4) / 2500)) * 4;
  for (let i = 0; i < data.length; i += stride) {
    const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    lumSamples.push(lum);
  }
  lumSamples.sort((a, b) => a - b);
  const blackFloor = lumSamples[Math.floor(lumSamples.length * 0.04)] ?? 15;
  const whitePoint = Math.max(150, lumSamples[Math.floor(lumSamples.length * 0.92)] ?? 235);

  const contrast = options.contrast ?? (options.scanType === 'document' ? 1.32 : 1.18);
  const brightness = options.brightness ?? (options.scanType === 'document' ? 14 : 8);
  const range = Math.max(60, whitePoint - blackFloor);

  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];

    if (options.colorMode === 'bw') {
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      // Normalize against detected paper background
      let norm = ((lum - blackFloor) / range) * 255;
      // S-curve + contrast boost for crisp ink & clean white paper
      norm = (norm - 128) * contrast + 128 + brightness;
      if (options.scanType === 'document') {
        if (norm > 205) norm = 255;
        else if (norm < 58) norm = Math.max(0, norm * 0.72);
      }
      const clamped = Math.max(0, Math.min(255, Math.round(norm)));
      data[i] = clamped;
      data[i + 1] = clamped;
      data[i + 2] = clamped;
    } else {
      // Color mode: lift paper background toward clean white while preserving ink & photo saturation
      const nr = ((r - blackFloor * 0.7) / (whitePoint - blackFloor * 0.7)) * 255;
      const ng = ((g - blackFloor * 0.7) / (whitePoint - blackFloor * 0.7)) * 255;
      const nb = ((b - blackFloor * 0.7) / (whitePoint - blackFloor * 0.7)) * 255;

      const er = (nr - 128) * contrast + 128 + brightness;
      const eg = (ng - 128) * contrast + 128 + brightness;
      const eb = (nb - 128) * contrast + 128 + brightness;

      data[i] = Math.max(0, Math.min(255, Math.round(er)));
      data[i + 1] = Math.max(0, Math.min(255, Math.round(eg)));
      data[i + 2] = Math.max(0, Math.min(255, Math.round(eb)));
    }
  }

  ctx.putImageData(imageData, 0, 0);

  // Step 4: Compress within Firestore field budget (default 310KB)
  const maxBytes = options.maxDataUrlBytes ?? 310_000;
  let quality = 0.86;
  let result = outCanvas.toDataURL('image/jpeg', quality);
  while (result.length > maxBytes && quality > 0.45) {
    quality -= 0.08;
    result = outCanvas.toDataURL('image/jpeg', quality);
  }

  // If still slightly above budget, downscale gently
  if (result.length > maxBytes) {
    const downCanvas = document.createElement('canvas');
    const ratio = Math.sqrt(maxBytes / result.length) * 0.92;
    downCanvas.width = Math.max(320, Math.round(outW * ratio));
    downCanvas.height = Math.max(240, Math.round(outH * ratio));
    const downCtx = downCanvas.getContext('2d');
    if (downCtx) {
      downCtx.drawImage(outCanvas, 0, 0, downCanvas.width, downCanvas.height);
      result = downCanvas.toDataURL('image/jpeg', 0.72);
    }
  }

  return result;
}
