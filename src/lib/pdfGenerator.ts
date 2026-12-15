import { jsPDF } from 'jspdf';
import type { ColorMode, ExportMode, TextAlignMode } from '../types';
import { loadImageElement } from './imageProcessor';

export interface NidPdfOptions {
  title: string;
  frontImageData: string;
  backImageData: string;
  colorMode: ColorMode;
  pickupCode: string;
  pageOrientation?: 'portrait' | 'landscape';
}

export interface DocumentPdfPageInput {
  imageData: string;
  extractedText: string;
  exportMode?: ExportMode;
  pageScale?: number; // 50..100, default 100 (large full-page A4)
}

export interface DocumentPdfOptions {
  title: string;
  imageData?: string;
  extractedText?: string;
  pages?: DocumentPdfPageInput[];
  exportMode: ExportMode;
  fontSize: number;
  lineHeight: number;
  textAlign: TextAlignMode;
  colorMode: ColorMode;
  pickupCode: string;
  pageScale?: number;
}

export interface GeneratedPdfResult {
  blob: Blob;
  filename: string;
  dataUri: string;
  pageCount: number;
}

function sanitizeFilename(name: string): string {
  return (
    name
      .trim()
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
      .replace(/\s+/g, '_')
      .slice(0, 80) || 'Fizain_Scan_A4'
  );
}

/**
 * Generates an A4 PDF with Front & Back NID placed cleanly inside an exact 1296x1366 px
 * (at 300 DPI) centered NID region on pure white A4 paper with zero background or text.
 */
export async function generateNidA4Pdf(opts: NidPdfOptions): Promise<GeneratedPdfResult> {
  const orientation = opts.pageOrientation === 'landscape' ? 'landscape' : 'portrait';
  const doc = new jsPDF({ orientation, unit: 'mm', format: 'a4' });
  const pageW = orientation === 'landscape' ? 297 : 210;
  const pageH = orientation === 'landscape' ? 210 : 297;

  doc.setFillColor(255, 255, 255);
  doc.rect(0, 0, pageW, pageH, 'F');

  // 300 DPI conversion: 1296 px wide x 1366 px tall combined Back & Front NID block on A4 (2480 x 3508 px)
  const pxToMm = 25.4 / 300;
  const nidBoxW = 1296 * pxToMm; // 109.728 mm
  const nidBoxH = 1366 * pxToMm; // 115.655 mm
  const slotGapMm = 60 * pxToMm; // 5.08 mm
  const slotH = (nidBoxH - slotGapMm) / 2; // 653 px = 55.287 mm per side

  const placeCleanCard = async (
    imgData: string,
    slotX: number,
    slotY: number,
    maxW: number,
    maxH: number
  ) => {
    const img = await loadImageElement(imgData);
    const ratio = (img.naturalWidth || 1296) / Math.max(1, img.naturalHeight || 817);
    let drawH = maxH;
    let drawW = drawH * ratio;
    if (drawW > maxW) {
      drawW = maxW;
      drawH = drawW / ratio;
    }
    const dx = slotX + (maxW - drawW) / 2;
    const dy = slotY + (maxH - drawH) / 2;
    doc.addImage(imgData, 'JPEG', dx, dy, drawW, drawH);
  };

  if (orientation === 'landscape') {
    const landscapeSlotW = slotH * 1.586; // Identical physical NID card scale (87.69 x 55.29 mm)
    const landscapeGap = 14;
    const totalW = landscapeSlotW * 2 + landscapeGap;
    const frontX = (pageW - totalW) / 2;
    const backX = frontX + landscapeSlotW + landscapeGap;
    const cardY = (pageH - slotH) / 2;

    if (opts.frontImageData) {
      await placeCleanCard(opts.frontImageData, frontX, cardY, landscapeSlotW, slotH);
    }
    if (opts.backImageData) {
      await placeCleanCard(opts.backImageData, backX, cardY, landscapeSlotW, slotH);
    }
  } else {
    const boxX = (pageW - nidBoxW) / 2;
    const frontY = (pageH - nidBoxH) / 2;
    const backY = frontY + slotH + slotGapMm;

    if (opts.frontImageData) {
      await placeCleanCard(opts.frontImageData, boxX, frontY, nidBoxW, slotH);
    }
    if (opts.backImageData) {
      await placeCleanCard(opts.backImageData, boxX, backY, nidBoxW, slotH);
    }
  }

  const blob = doc.output('blob');
  const dataUri = doc.output('datauristring');
  return {
    blob,
    filename: `${sanitizeFilename(opts.title)}_NID_A4.pdf`,
    dataUri,
    pageCount: 1,
  };
}

/**
 * Renders multilingual text onto high-DPI (200 DPI) A4 canvas pages so any script
 * exports faithfully to A4 PDF with zero extra watermarks.
 */
function renderMultilingualTextToA4Canvases(
  text: string,
  fontSizePt: number,
  lineHeightMult: number,
  align: TextAlignMode
): string[] {
  const W = 1654;
  const H = 2339;
  const marginX = 140;
  const marginY = 140;
  const contentW = W - marginX * 2;
  const maxY = H - marginY;

  const fontPx = Math.round(fontSizePt * 2.78);
  const linePx = Math.round(fontPx * lineHeightMult);

  const pages: string[] = [];
  let canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  let ctx = canvas.getContext('2d')!;

  const initPage = () => {
    canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#0f172a';
    ctx.font = `${fontPx}px "DM Sans", "Noto Sans", "Noto Sans Bengali", "Noto Sans Arabic", system-ui, sans-serif`;
    ctx.textBaseline = 'top';
  };

  initPage();
  let cursorY = marginY;

  const paragraphs = (text || '').split(/\r?\n/);

  for (const para of paragraphs) {
    if (!para.trim()) {
      cursorY += Math.round(linePx * 0.65);
      if (cursorY + linePx > maxY) {
        pages.push(canvas.toDataURL('image/jpeg', 0.92));
        initPage();
        cursorY = marginY;
      }
      continue;
    }

    const words = para.split(/\s+/);
    const wrappedLines: string[] = [];
    let currentLine = '';

    for (const word of words) {
      const candidate = currentLine ? `${currentLine} ${word}` : word;
      if (ctx.measureText(candidate).width <= contentW) {
        currentLine = candidate;
      } else {
        if (currentLine) {
          wrappedLines.push(currentLine);
          currentLine = word;
        } else {
          let chunk = '';
          for (const ch of word) {
            if (ctx.measureText(chunk + ch).width > contentW) {
              wrappedLines.push(chunk);
              chunk = ch;
            } else {
              chunk += ch;
            }
          }
          currentLine = chunk;
        }
      }
    }
    if (currentLine) wrappedLines.push(currentLine);

    for (let idx = 0; idx < wrappedLines.length; idx++) {
      if (cursorY + linePx > maxY) {
        pages.push(canvas.toDataURL('image/jpeg', 0.92));
        initPage();
        cursorY = marginY;
      }
      const line = wrappedLines[idx];
      const isLastLineOfPara = idx === wrappedLines.length - 1;

      if (align === 'center') {
        const lw = ctx.measureText(line).width;
        ctx.fillText(line, marginX + (contentW - lw) / 2, cursorY);
      } else if (align === 'justify' && !isLastLineOfPara && line.includes(' ')) {
        const lineWords = line.split(' ');
        const wordsW = lineWords.reduce((sum, w) => sum + ctx.measureText(w).width, 0);
        const spaceGap = (contentW - wordsW) / (lineWords.length - 1);
        let x = marginX;
        for (const w of lineWords) {
          ctx.fillText(w, x, cursorY);
          x += ctx.measureText(w).width + spaceGap;
        }
      } else {
        ctx.fillText(line, marginX, cursorY);
      }
      cursorY += linePx;
    }
  }

  pages.push(canvas.toDataURL('image/jpeg', 0.92));
  return pages;
}

/**
 * Generates clean A4 PDF for documents with zero extra labels or footers.
 */
export async function generateDocumentA4Pdf(opts: DocumentPdfOptions): Promise<GeneratedPdfResult> {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageW = 210;
  const pageH = 297;
  let pageCount = 0;

  const addScannedPage = async (imgData: string, scalePercent = 100) => {
    if (!imgData) return;
    if (pageCount > 0) doc.addPage('a4', 'portrait');
    pageCount += 1;
    doc.setFillColor(255, 255, 255);
    doc.rect(0, 0, pageW, pageH, 'F');

    const img = await loadImageElement(imgData);
    const ratio = (img.naturalWidth || 1000) / (img.naturalHeight || 1414);
    // 0mm space on all 4 sides at Full (100%); user can scale smaller (50%..100%) if desired
    const scaleFactor = Math.max(45, Math.min(100, Number(scalePercent) || 100)) / 100;
    const maxW = pageW * scaleFactor;
    const maxH = pageH * scaleFactor;
    const a4Ratio = pageW / pageH;

    let drawW = maxW;
    let drawH = drawW / ratio;
    if (scaleFactor >= 0.999 && Math.abs(ratio - a4Ratio) <= 0.04) {
      drawW = pageW;
      drawH = pageH;
    } else if (drawH > maxH) {
      drawH = maxH;
      drawW = drawH * ratio;
    }
    const x = (pageW - drawW) / 2;
    const y = (pageH - drawH) / 2;
    doc.addImage(imgData, 'JPEG', x, y, drawW, drawH);
  };

  const addTextPages = (text: string) => {
    const renderedPages = renderMultilingualTextToA4Canvases(
      text,
      opts.fontSize,
      opts.lineHeight,
      opts.textAlign
    );
    for (const pageImg of renderedPages) {
      if (pageCount > 0) doc.addPage('a4', 'portrait');
      pageCount += 1;
      doc.addImage(pageImg, 'JPEG', 0, 0, pageW, pageH);
    }
  };

  const pageInputs: DocumentPdfPageInput[] =
    opts.pages && opts.pages.length > 0
      ? opts.pages
      : [
          {
            imageData: opts.imageData || '',
            extractedText: opts.extractedText || '',
            exportMode: opts.exportMode,
            pageScale: opts.pageScale,
          },
        ];

  for (const page of pageInputs) {
    const requestedMode = page.exportMode ?? opts.exportMode;
    const effectiveMode: ExportMode =
      requestedMode !== 'image' && !page.extractedText.trim() && page.imageData ? 'image' : requestedMode;
    const scalePct = page.pageScale ?? opts.pageScale ?? 100;

    if (effectiveMode === 'image') {
      await addScannedPage(page.imageData, scalePct);
    } else if (effectiveMode === 'text') {
      addTextPages(page.extractedText);
    } else {
      await addScannedPage(page.imageData, scalePct);
      if (page.extractedText.trim()) {
        addTextPages(page.extractedText);
      }
    }
  }

  const blob = doc.output('blob');
  const dataUri = doc.output('datauristring');
  return {
    blob,
    filename: `${sanitizeFilename(opts.title)}_A4.pdf`,
    dataUri,
    pageCount,
  };
}
