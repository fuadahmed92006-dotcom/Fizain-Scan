import { jsPDF } from 'jspdf';
import type { ColorMode, ExportMode, TextAlignMode } from '../types';
import { loadImageElement } from './imageProcessor';

export interface NidPdfOptions {
  title: string;
  frontImageData: string;
  backImageData: string;
  colorMode: ColorMode;
  pickupCode: string;
}

export interface DocumentPdfOptions {
  title: string;
  imageData: string;
  extractedText: string;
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
      .replace(/[^a-zA-Z0-9_\-\s]/g, '')
      .replace(/\s+/g, '_')
      .slice(0, 60) || 'PressDesk_A4'
  );
}

/**
 * Generates an A4 PDF with Front & Back NID placed vertically side-by-side
 * with balanced print margins and clean alignment.
 */
export async function generateNidA4Pdf(opts: NidPdfOptions): Promise<GeneratedPdfResult> {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageW = 210;
  const pageH = 297;

  // Crisp white A4 sheet
  doc.setFillColor(255, 255, 255);
  doc.rect(0, 0, pageW, pageH, 'F');

  const frontImg = await loadImageElement(opts.frontImageData);
  const backImg = await loadImageElement(opts.backImageData);

  // Target crisp ID presentation width (~108mm so both vertical cards fit comfortably with breathing room)
  const targetMaxW = 112;
  const targetMaxH = 84;

  const fitBox = (img: HTMLImageElement) => {
    const ratio = (img.naturalWidth || 856) / (img.naturalHeight || 540);
    let w = targetMaxW;
    let h = w / ratio;
    if (h > targetMaxH) {
      h = targetMaxH;
      w = h * ratio;
    }
    return { w, h };
  };

  const frontBox = fitBox(frontImg);
  const backBox = fitBox(backImg);
  const gapMm = 18;
  const totalBlockH = frontBox.h + gapMm + backBox.h;
  const startY = Math.max(26, (pageH - totalBlockH) / 2);

  // Front Card (Top)
  const frontX = (pageW - frontBox.w) / 2;
  const frontY = startY;
  doc.setDrawColor(215, 220, 228);
  doc.setLineWidth(0.3);
  doc.rect(frontX - 0.5, frontY - 0.5, frontBox.w + 1, frontBox.h + 1);
  doc.addImage(opts.frontImageData, 'JPEG', frontX, frontY, frontBox.w, frontBox.h);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(120, 128, 140);
  doc.text('FRONT SIDE', pageW / 2, frontY - 3, { align: 'center' });

  // Back Card (Vertically below Front)
  const backX = (pageW - backBox.w) / 2;
  const backY = frontY + frontBox.h + gapMm;
  doc.rect(backX - 0.5, backY - 0.5, backBox.w + 1, backBox.h + 1);
  doc.addImage(opts.backImageData, 'JPEG', backX, backY, backBox.w, backBox.h);
  doc.text('BACK SIDE', pageW / 2, backY - 3, { align: 'center' });

  // Subtle print reference footer
  doc.setFontSize(7.5);
  doc.setTextColor(150, 158, 170);
  doc.text(
    `A4 Photostat Sheet  |  ${opts.colorMode === 'bw' ? 'Black & White' : 'Color'}  |  Ref ${opts.pickupCode}`,
    pageW / 2,
    pageH - 10,
    { align: 'center' }
  );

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
 * (Bangla, Arabic, Hindi, English, CJK, etc.) exports faithfully to A4 PDF.
 */
function renderMultilingualTextToA4Canvases(
  text: string,
  fontSizePt: number,
  lineHeightMult: number,
  align: TextAlignMode
): string[] {
  // 200 DPI A4: 210mm x 297mm -> 1654 x 2339 px
  const W = 1654;
  const H = 2339;
  const marginX = 140; // ~17.8mm
  const marginY = 140;
  const contentW = W - marginX * 2;
  const maxY = H - marginY;

  // Convert pt to 200 DPI px (1pt = 1/72 in -> * 200/72 = 2.778)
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
        pages.push(canvas.toDataURL('image/jpeg', 0.9));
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
          // Break ultra-long token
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
        pages.push(canvas.toDataURL('image/jpeg', 0.9));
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

  pages.push(canvas.toDataURL('image/jpeg', 0.9));
  return pages;
}

export async function generateDocumentA4Pdf(opts: DocumentPdfOptions): Promise<GeneratedPdfResult> {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageW = 210;
  const pageH = 297;
  let pageCount = 0;

  const addScannedPage = async () => {
    if (pageCount > 0) doc.addPage('a4', 'portrait');
    pageCount += 1;
    doc.setFillColor(255, 255, 255);
    doc.rect(0, 0, pageW, pageH, 'F');

    const img = await loadImageElement(opts.imageData);
    const ratio = (img.naturalWidth || 1000) / (img.naturalHeight || 1414);
    const maxW = pageW - 16; // 8mm print margin
    const maxH = pageH - 22;
    let drawW = maxW;
    let drawH = drawW / ratio;
    if (drawH > maxH) {
      drawH = maxH;
      drawW = drawH * ratio;
    }
    const x = (pageW - drawW) / 2;
    const y = (pageH - drawH) / 2;
    doc.addImage(opts.imageData, 'JPEG', x, y, drawW, drawH);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(150, 158, 170);
    doc.text(
      `${opts.colorMode === 'bw' ? 'Black & White' : 'Color'} Scan  |  Ref ${opts.pickupCode}`,
      pageW / 2,
      pageH - 6,
      { align: 'center' }
    );
  };

  const addTextPages = () => {
    const renderedPages = renderMultilingualTextToA4Canvases(
      opts.extractedText,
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

  if (opts.exportMode === 'image') {
    await addScannedPage();
  } else if (opts.exportMode === 'text') {
    addTextPages();
  } else {
    await addScannedPage();
    addTextPages();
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
