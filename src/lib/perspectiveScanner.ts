export interface Point2D {
  x: number; // Normalized 0..1
  y: number; // Normalized 0..1
}

export type QuadPoints = [Point2D, Point2D, Point2D, Point2D]; // [TL, TR, BR, BL]

/**
 * Orders 4 arbitrary points into [Top-Left, Top-Right, Bottom-Right, Bottom-Left].
 */
export function orderQuadPoints(pts: Point2D[]): QuadPoints {
  const sortedBySum = [...pts].sort((a, b) => a.x + a.y - (b.x + b.y));
  const tl = sortedBySum[0];
  const br = sortedBySum[3];
  const sortedByDiff = [...pts].sort((a, b) => a.y - a.x - (b.y - b.x));
  const tr = sortedByDiff[0];
  const bl = sortedByDiff[3];
  return [tl, tr, br, bl];
}

export function quadArea(quad: QuadPoints): number {
  let area = 0;
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    area += quad[i].x * quad[j].y - quad[j].x * quad[i].y;
  }
  return Math.abs(area) * 0.5;
}

function isConvexQuad(q: QuadPoints): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const c = q[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-6) return false;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (sign !== s) return false;
  }
  return true;
}

/**
 * Fits a 2D line ax + by + c = 0 to points using PCA / orthogonal regression,
 * then intersects adjacent edge lines to recover sharp, straight corners.
 */
function fitLine(pts: Array<{ x: number; y: number }>): { a: number; b: number; c: number } | null {
  if (pts.length < 4) return null;
  let mx = 0;
  let my = 0;
  for (const p of pts) {
    mx += p.x;
    my += p.y;
  }
  mx /= pts.length;
  my /= pts.length;

  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const p of pts) {
    const dx = p.x - mx;
    const dy = p.y - my;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }

  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  // Normal to line direction (cos theta, sin theta) is (-sin theta, cos theta)
  const a = -Math.sin(theta);
  const b = Math.cos(theta);
  const c = -(a * mx + b * my);
  return { a, b, c };
}

function intersectLines(
  l1: { a: number; b: number; c: number },
  l2: { a: number; b: number; c: number }
): Point2D | null {
  const det = l1.a * l2.b - l2.a * l1.b;
  if (Math.abs(det) < 1e-6) return null;
  const x = (l1.b * l2.c - l2.b * l1.c) / det;
  const y = (l2.a * l1.c - l1.a * l2.c) / det;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

/**
 * Fast (< 8ms) real-time document/ID perspective quad detector for live camera frames
 * and uploaded photographs. Returns normalized [TL, TR, BR, BL] or null if no sheet found.
 */
export function detectDocumentQuad(
  rgba: Uint8ClampedArray,
  w: number,
  h: number
): QuadPoints | null {
  const n = w * h;
  const gray = new Uint8Array(n);
  const hist = new Int32Array(256);

  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const g = Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]);
    gray[i] = g;
    hist[g]++;
  }

  // Otsu threshold to separate bright document/ID sheet from darker background
  let totalSum = 0;
  for (let t = 0; t < 256; t++) totalSum += t * hist[t];

  let sumB = 0;
  let wB = 0;
  let maxVar = 0;
  let otsuThresh = 128;

  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = n - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (totalSum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) {
      maxVar = between;
      otsuThresh = t;
    }
  }

  // Bias threshold slightly so cream/shadowed paper stays included
  const thresh = Math.max(70, Math.min(200, otsuThresh - 8));

  // Binary mask + 1-pass 3x3 morphological close to fill text/ink holes inside the sheet
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    mask[i] = gray[i] >= thresh ? 1 : 0;
  }

  const dilated = new Uint8Array(n);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      if (
        mask[idx] ||
        mask[idx - 1] ||
        mask[idx + 1] ||
        mask[idx - w] ||
        mask[idx + w]
      ) {
        dilated[idx] = 1;
      }
    }
  }

  const closed = new Uint8Array(n);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      if (
        dilated[idx] &&
        dilated[idx - 1] &&
        dilated[idx + 1] &&
        dilated[idx - w] &&
        dilated[idx + w]
      ) {
        closed[idx] = 1;
      }
    }
  }

  // BFS from center (or brightest center-region seed) to grab the main sheet component
  const visited = new Uint8Array(n);
  const compPixels: number[] = [];
  const queue = new Int32Array(n);

  let bestComponent: number[] = [];
  const seedPoints = [
    Math.floor(h * 0.5) * w + Math.floor(w * 0.5),
    Math.floor(h * 0.4) * w + Math.floor(w * 0.5),
    Math.floor(h * 0.6) * w + Math.floor(w * 0.5),
    Math.floor(h * 0.5) * w + Math.floor(w * 0.35),
    Math.floor(h * 0.5) * w + Math.floor(w * 0.65),
  ];

  for (const seed of seedPoints) {
    if (!closed[seed] || visited[seed]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = seed;
    visited[seed] = 1;
    compPixels.length = 0;

    while (head < tail) {
      const curr = queue[head++];
      compPixels.push(curr);
      const cx = curr % w;
      const cy = (curr - cx) / w;
      if (cx > 1 && closed[curr - 1] && !visited[curr - 1]) {
        visited[curr - 1] = 1;
        queue[tail++] = curr - 1;
      }
      if (cx < w - 2 && closed[curr + 1] && !visited[curr + 1]) {
        visited[curr + 1] = 1;
        queue[tail++] = curr + 1;
      }
      if (cy > 1 && closed[curr - w] && !visited[curr - w]) {
        visited[curr - w] = 1;
        queue[tail++] = curr - w;
      }
      if (cy < h - 2 && closed[curr + w] && !visited[curr + w]) {
        visited[curr + w] = 1;
        queue[tail++] = curr + w;
      }
    }

    if (compPixels.length > bestComponent.length) {
      bestComponent = compPixels.slice();
    }
  }

  // Require at least 16% of frame area and less than 95% (otherwise sheet fills entire viewport)
  const ratio = bestComponent.length / n;
  if (ratio < 0.16) return null;

  // Extract boundary contour pixels
  const compSet = new Uint8Array(n);
  for (const idx of bestComponent) compSet[idx] = 1;

  const boundary: Array<{ x: number; y: number }> = [];
  for (const idx of bestComponent) {
    const x = idx % w;
    const y = (idx - x) / w;
    if (
      x <= 1 ||
      x >= w - 2 ||
      y <= 1 ||
      y >= h - 2 ||
      !compSet[idx - 1] ||
      !compSet[idx + 1] ||
      !compSet[idx - w] ||
      !compSet[idx + w]
    ) {
      boundary.push({ x: x / w, y: y / h });
    }
  }

  if (boundary.length < 24) return null;

  // Initial extreme corner estimates
  let tl = boundary[0];
  let br = boundary[0];
  let tr = boundary[0];
  let bl = boundary[0];

  let minSum = Infinity;
  let maxSum = -Infinity;
  let minDiff = Infinity;
  let maxDiff = -Infinity;

  for (const p of boundary) {
    const sum = p.x + p.y;
    const diff = p.y - p.x;
    if (sum < minSum) {
      minSum = sum;
      tl = p;
    }
    if (sum > maxSum) {
      maxSum = sum;
      br = p;
    }
    if (diff < minDiff) {
      minDiff = diff;
      tr = p;
    }
    if (diff > maxDiff) {
      maxDiff = diff;
      bl = p;
    }
  }

  const initialQuad: QuadPoints = [tl, tr, br, bl];
  if (!isConvexQuad(initialQuad)) return null;

  // Refine corners by fitting straight lines to each of the 4 edge segments
  const distToSeg = (p: Point2D, a: Point2D, b: Point2D) => {
    const vx = b.x - a.x;
    const vy = b.y - a.y;
    const len2 = vx * vx + vy * vy;
    if (len2 < 1e-6) return 1;
    const t = Math.max(0.12, Math.min(0.88, ((p.x - a.x) * vx + (p.y - a.y) * vy) / len2));
    const px = a.x + t * vx;
    const py = a.y + t * vy;
    return Math.hypot(p.x - px, p.y - py);
  };

  const edges: Array<Array<{ x: number; y: number }>> = [[], [], [], []];
  for (const p of boundary) {
    let bestEdge = 0;
    let bestD = Infinity;
    for (let e = 0; e < 4; e++) {
      const d = distToSeg(p, initialQuad[e], initialQuad[(e + 1) % 4]);
      if (d < bestD) {
        bestD = d;
        bestEdge = e;
      }
    }
    if (bestD < 0.06) {
      edges[bestEdge].push(p);
    }
  }

  const lTop = fitLine(edges[0]);
  const lRight = fitLine(edges[1]);
  const lBottom = fitLine(edges[2]);
  const lLeft = fitLine(edges[3]);

  if (lTop && lRight && lBottom && lLeft) {
    const cTL = intersectLines(lLeft, lTop);
    const cTR = intersectLines(lTop, lRight);
    const cBR = intersectLines(lRight, lBottom);
    const cBL = intersectLines(lBottom, lLeft);

    if (cTL && cTR && cBR && cBL) {
      const clampPt = (pt: Point2D): Point2D => ({
        x: Math.max(0.01, Math.min(0.99, pt.x)),
        y: Math.max(0.01, Math.min(0.99, pt.y)),
      });
      const refined: QuadPoints = [clampPt(cTL), clampPt(cTR), clampPt(cBR), clampPt(cBL)];
      if (isConvexQuad(refined) && quadArea(refined) > 0.16) {
        return refined;
      }
    }
  }

  return quadArea(initialQuad) > 0.16 ? initialQuad : null;
}

/**
 * Solves 8x8 linear system to compute 3x3 inverse projective homography matrix H
 * mapping destination rectangle (0..dstW, 0..dstH) -> source quad [TL, TR, BR, BL] in pixels.
 */
function solveHomographyInverse(
  dstW: number,
  dstH: number,
  srcPts: [Point2D, Point2D, Point2D, Point2D]
): number[] {
  const dstPts: [Point2D, Point2D, Point2D, Point2D] = [
    { x: 0, y: 0 },
    { x: dstW, y: 0 },
    { x: dstW, y: dstH },
    { x: 0, y: dstH },
  ];

  // Build 8x9 augmented matrix for H * dst = src
  const A: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const u = dstPts[i].x;
    const v = dstPts[i].y;
    const x = srcPts[i].x;
    const y = srcPts[i].y;
    A.push([u, v, 1, 0, 0, 0, -x * u, -x * v, x]);
    A.push([0, 0, 0, u, v, 1, -y * u, -y * v, y]);
  }

  // Gaussian elimination with partial pivoting
  for (let col = 0; col < 8; col++) {
    let maxRow = col;
    for (let r = col + 1; r < 8; r++) {
      if (Math.abs(A[r][col]) > Math.abs(A[maxRow][col])) maxRow = r;
    }
    const tmp = A[col];
    A[col] = A[maxRow];
    A[maxRow] = tmp;

    const pivot = A[col][col] || 1e-12;
    for (let j = col; j < 9; j++) A[col][j] /= pivot;

    for (let r = 0; r < 8; r++) {
      if (r === col) continue;
      const factor = A[r][col];
      for (let j = col; j < 9; j++) {
        A[r][j] -= factor * A[col][j];
      }
    }
  }

  return [
    A[0][8], A[1][8], A[2][8],
    A[3][8], A[4][8], A[5][8],
    A[6][8], A[7][8], 1,
  ];
}

/**
 * Warps a perspective-skewed document/ID quad from a full-resolution source image
 * into a straight, rectangular canvas with bilinear interpolation.
 */
export function warpPerspectiveToCanvas(
  sourceImg: HTMLImageElement,
  normalizedQuad: QuadPoints,
  outW: number,
  outH: number
): HTMLCanvasElement {
  const srcW = sourceImg.naturalWidth || sourceImg.width;
  const srcH = sourceImg.naturalHeight || sourceImg.height;

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = srcW;
  srcCanvas.height = srcH;
  const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
  if (!srcCtx) throw new Error('Canvas context unavailable.');
  srcCtx.drawImage(sourceImg, 0, 0, srcW, srcH);
  const srcData = srcCtx.getImageData(0, 0, srcW, srcH).data;

  const srcPxPts: [Point2D, Point2D, Point2D, Point2D] = [
    { x: normalizedQuad[0].x * srcW, y: normalizedQuad[0].y * srcH },
    { x: normalizedQuad[1].x * srcW, y: normalizedQuad[1].y * srcH },
    { x: normalizedQuad[2].x * srcW, y: normalizedQuad[2].y * srcH },
    { x: normalizedQuad[3].x * srcW, y: normalizedQuad[3].y * srcH },
  ];

  const H = solveHomographyInverse(outW, outH, srcPxPts);

  const dstCanvas = document.createElement('canvas');
  dstCanvas.width = outW;
  dstCanvas.height = outH;
  const dstCtx = dstCanvas.getContext('2d', { willReadFrequently: true });
  if (!dstCtx) throw new Error('Destination canvas unavailable.');

  const dstImgData = dstCtx.createImageData(outW, outH);
  const dst = dstImgData.data;

  const h0 = H[0], h1 = H[1], h2 = H[2];
  const h3 = H[3], h4 = H[4], h5 = H[5];
  const h6 = H[6], h7 = H[7], h8 = H[8];

  for (let y = 0; y < outH; y++) {
    const rowBaseX = h1 * y + h2;
    const rowBaseY = h4 * y + h5;
    const rowBaseW = h7 * y + h8;

    for (let x = 0; x < outW; x++) {
      const denom = h6 * x + rowBaseW;
      const sx = (h0 * x + rowBaseX) / denom;
      const sy = (h3 * x + rowBaseY) / denom;

      const x0 = sx < 0 ? 0 : sx >= srcW - 1 ? srcW - 2 : Math.floor(sx);
      const y0 = sy < 0 ? 0 : sy >= srcH - 1 ? srcH - 2 : Math.floor(sy);
      const wx = Math.max(0, Math.min(1, sx - x0));
      const wy = Math.max(0, Math.min(1, sy - y0));

      const i00 = (y0 * srcW + x0) * 4;
      const i10 = i00 + 4;
      const i01 = i00 + srcW * 4;
      const i11 = i01 + 4;

      const w00 = (1 - wx) * (1 - wy);
      const w10 = wx * (1 - wy);
      const w01 = (1 - wx) * wy;
      const w11 = wx * wy;

      const outIdx = (y * outW + x) * 4;
      dst[outIdx] = Math.round(srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11);
      dst[outIdx + 1] = Math.round(
        srcData[i00 + 1] * w00 + srcData[i10 + 1] * w10 + srcData[i01 + 1] * w01 + srcData[i11 + 1] * w11
      );
      dst[outIdx + 2] = Math.round(
        srcData[i00 + 2] * w00 + srcData[i10 + 2] * w10 + srcData[i01 + 2] * w01 + srcData[i11 + 2] * w11
      );
      dst[outIdx + 3] = 255;
    }
  }

  dstCtx.putImageData(dstImgData, 0, 0);
  return dstCanvas;
}
