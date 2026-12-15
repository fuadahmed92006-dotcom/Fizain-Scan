import { jsPDF } from 'jspdf';
import type { ColorMode, ExportMode, TextAlignMode } from '../types';
import { loadImageElement } from './imageProcessor';
import { PASSPORT_HEIGHT_MM, PASSPORT_WIDTH_MM } from './passportProcessor';

export interface NidPdfOptions {
  title: string;
  frontImageData: string;
  backImageData: string;
  colorMode: ColorMode;
  pickupCode: string;
  pageOrientation?: 'portrait' | 'landscape';
}

export interface PassportPdfOptions {
  title: string;
  passportImageData: string;
  copies: number;
}

export interface DocumentPdfPageInput {
  imageData: string;
  extractedText: string;
  exportMode?: ExportMode;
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
 * Generates an A4 PDF with Front & Back NID placed vertically at the EXACT same size
 * on pure white A4 paper with zero extra labels or text.
 */
export async function generateNidA4Pdf(opts: NidPdfOptions): Promise<GeneratedPdfResult> {
  const orientation = opts.pageOrientation === 'landscape' ? 'landscape' : 'portrait';
  const doc = new jsPDF({ orientation, unit: 'mm', format: 'a4' });
  const pageW = orientation === 'landscape' ? 297 : 210;
  const pageH = orientation === 'landscape' ? 210 : 297;

  doc.setFillColor(255, 255, 255);
  doc.rect(0, 0, pageW, pageH, 'F');

  // Exact standard ISO ID-1 NID size (86mm x 54.22mm, 1.586:1), centered in the middle of A4
  const cardW = 86;
  const cardH = 54.22;

  if (orientation === 'landscape') {
    const gapMm = 14;
    const totalW = cardW * 2 + gapMm;
    const frontX = (pageW - totalW) / 2;
    const backX = frontX + cardW + gapMm;
    const cardY = (pageH - cardH) / 2;

    doc.addImage(opts.frontImageData, 'JPEG', frontX, cardY, cardW, cardH);
    doc.addImage(opts.backImageData, 'JPEG', backX, cardY, cardW, cardH);
  } else {
    const gapMm = 12;
    const totalH = cardH * 2 + gapMm;
    const cardX = (pageW - cardW) / 2;
    const frontY = (pageH - totalH) / 2;
    const backY = frontY + cardH + gapMm;

    doc.addImage(opts.frontImageData, 'JPEG', cardX, frontY, cardW, cardH);
    doc.addImage(opts.backImageData, 'JPEG', cardX, backY, cardW, cardH);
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

  const addScannedPage = async (imgData: string) => {
    if (!imgData) return;
    if (pageCount > 0) doc.addPage('a4', 'portrait');
    pageCount += 1;
    doc.setFillColor(255, 255, 255);
    doc.rect(0, 0, pageW, pageH, 'F');

    const img = await loadImageElement(imgData);
    const ratio = (img.naturalWidth || 1000) / (img.naturalHeight || 1414);
    const maxW = pageW - 14;
    const maxH = pageH - 14;
    let drawW = maxW;
    let drawH = drawW / ratio;
    if (drawH > maxH) {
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
          },
        ];

  for (const page of pageInputs) {
    const requestedMode = page.exportMode ?? opts.exportMode;
    const effectiveMode: ExportMode =
      requestedMode !== 'image' && !page.extractedText.trim() && page.imageData ? 'image' : requestedMode;

    if (effectiveMode === 'image') {
      await addScannedPage(page.imageData);
    } else if (effectiveMode === 'text') {
      addTextPages(page.extractedText);
    } else {
      await addScannedPage(page.imageData);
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

/**
 * Generates an A4 PDF with exact 1.77 × 2.17 in (44.96 × 55.12 mm) passport copies,
 * light white spacing between photos, and crisp solid black borders around every photo.
 */
export async function generatePassportA4Pdf(opts: PassportPdfOptions): Promise<GeneratedPdfResult> {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageW = 210;
  const pageH = 297;

  const totalCopies = Math.max(1, Math.min(40, Math.round(opts.copies)));
  const maxPerPage = 20; // 4 cols × 5 rows of 44.96×55.12 mm
  const cols = 4;
  const pageCount = Math.ceil(totalCopies / maxPerPage);

  let remaining = totalCopies;
  for (let p = 0; p < pageCount; p++) {
    if (p > 0) doc.addPage('a4', 'portrait');

    doc.setFillColor(255, 255, 255);
    doc.rect(0, 0, pageW, pageH, 'F');

    const onThisPage = Math.min(maxPerPage, remaining);
    remaining -= onThisPage;

    const rowsUsed = Math.ceil(onThisPage / cols);
    const actualCols = Math.min(cols, onThisPage);
    const gapMm = rowsUsed >= 5 ? 3.4 : 4.6;

    const gridW = actualCols * PASSPORT_WIDTH_MM + (actualCols - 1) * gapMm;
    const gridH = rowsUsed * PASSPORT_HEIGHT_MM + (rowsUsed - 1) * gapMm;

    const startX = (pageW - gridW) / 2;
    const startY = rowsUsed >= 5 ? (pageH - gridH) / 2 : Math.max(12, (pageH - gridH) * 0.25);

    doc.setDrawColor(0, 0, 0);
    doc.setLineWidth(0.38);

    for (let i = 0; i < onThisPage; i++) {
      const row = Math.floor(i / cols);
      const col = i % cols;
      const x = startX + col * (PASSPORT_WIDTH_MM + gapMm);
      const y = startY + row * (PASSPORT_HEIGHT_MM + gapMm);

      doc.addImage(opts.passportImageData, 'JPEG', x, y, PASSPORT_WIDTH_MM, PASSPORT_HEIGHT_MM);
      doc.rect(x, y, PASSPORT_WIDTH_MM, PASSPORT_HEIGHT_MM, 'S');
    }
  }

  const blob = doc.output('blob');
  const dataUri = doc.output('datauristring');
  return {
    blob,
    filename: `${sanitizeFilename(opts.title)}_Passport_A4.pdf`,
    dataUri,
    pageCount,
  };
}
