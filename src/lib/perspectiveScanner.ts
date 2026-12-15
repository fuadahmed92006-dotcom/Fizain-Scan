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
  const remaining = pts.filter((p) => p !== tl && p !== br);
  if (remaining.length === 2) {
    // Compare cross product (br - tl) x (p - tl) to separate TR vs BL cleanly even on steep tilt
    const dx = br.x - tl.x;
    const dy = br.y - tl.y;
    const c0 = dx * (remaining[0].y - tl.y) - dy * (remaining[0].x - tl.x);
    // In screen coords (y down), right-of-diagonal (TR) has negative cross product
    if (c0 < 0) return [tl, remaining[0], br, remaining[1]];
    return [tl, remaining[1], br, remaining[0]];
  }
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

export function quadPixelSize(
  quad: QuadPoints,
  srcW: number,
  srcH: number
): { width: number; height: number } {
  const [tl, tr, br, bl] = quad;
  const topW = Math.hypot((tr.x - tl.x) * srcW, (tr.y - tl.y) * srcH);
  const botW = Math.hypot((br.x - bl.x) * srcW, (br.y - bl.y) * srcH);
  const leftH = Math.hypot((bl.x - tl.x) * srcW, (bl.y - tl.y) * srcH);
  const rightH = Math.hypot((br.x - tr.x) * srcW, (br.y - tr.y) * srcH);
  return {
    width: (topW + botW) * 0.5,
    height: (leftH + rightH) * 0.5,
  };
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

function hasValidCornerAngles(q: QuadPoints): boolean {
  for (let i = 0; i < 4; i++) {
    const prev = q[(i + 3) % 4];
    const curr = q[i];
    const next = q[(i + 1) % 4];
    const v1x = prev.x - curr.x;
    const v1y = prev.y - curr.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    if (len1 < 0.06 || len2 < 0.06) return false;
    const cosAngle = (v1x * v2x + v1y * v2y) / (len1 * len2);
    // Roughly 40° .. 140°
    if (Math.abs(cosAngle) > 0.77) return false;
  }
  return true;
}

function fitLine(pts: Array<{ x: number; y: number }>): { a: number; b: number; c: number } | null {
  if (pts.length < 5) return null;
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

function otsuThreshold(hist: Int32Array, totalCount: number): number {
  let totalSum = 0;
  for (let t = 0; t < 256; t++) totalSum += t * hist[t];

  let sumB = 0;
  let wB = 0;
  let maxVar = 0;
  let best = 128;

  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = totalCount - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (totalSum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) {
      maxVar = between;
      best = t;
    }
  }
  return best;
}

function morphClose(mask: Uint8Array, w: number, h: number, passes = 2): Uint8Array {
  let curr = mask;
  const n = w * h;

  for (let pass = 0; pass < passes; pass++) {
    const dilated = new Uint8Array(n);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const idx = row + x;
        if (
          curr[idx] ||
          curr[idx - 1] ||
          curr[idx + 1] ||
          curr[idx - w] ||
          curr[idx + w] ||
          curr[idx - w - 1] ||
          curr[idx - w + 1] ||
          curr[idx + w - 1] ||
          curr[idx + w + 1]
        ) {
          dilated[idx] = 1;
        }
      }
    }

    const eroded = new Uint8Array(n);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const idx = row + x;
        if (
          dilated[idx] &&
          dilated[idx - 1] &&
          dilated[idx + 1] &&
          dilated[idx - w] &&
          dilated[idx + w]
        ) {
          eroded[idx] = 1;
        }
      }
    }
    curr = eroded;
  }

  return curr;
}

function fillInteriorHoles(mask: Uint8Array, w: number, h: number): Uint8Array {
  const n = w * h;
  const outside = new Uint8Array(n);
  const q = new Int32Array(n);
  let head = 0;
  let tail = 0;

  const tryPush = (idx: number) => {
    if (!mask[idx] && !outside[idx]) {
      outside[idx] = 1;
      q[tail++] = idx;
    }
  };

  for (let x = 0; x < w; x++) {
    tryPush(x);
    tryPush((h - 1) * w + x);
  }
  for (let y = 1; y < h - 1; y++) {
    tryPush(y * w);
    tryPush(y * w + (w - 1));
  }

  while (head < tail) {
    const curr = q[head++];
    const cx = curr % w;
    const cy = (curr - cx) / w;
    if (cx > 0) tryPush(curr - 1);
    if (cx < w - 1) tryPush(curr + 1);
    if (cy > 0) tryPush(curr - w);
    if (cy < h - 1) tryPush(curr + w);
  }

  const filled = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    filled[i] = outside[i] ? 0 : 1;
  }
  return filled;
}

function extractQuadFromBinaryMask(
  mask: Uint8Array,
  w: number,
  h: number,
  rgba?: Uint8ClampedArray
): QuadPoints | null {
  const n = w * h;
  const closed = fillInteriorHoles(morphClose(mask, w, h, 2), w, h);

  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  const compPixels: number[] = [];
  let bestComponent: number[] = [];

  for (let gy = 0; gy < 7; gy++) {
    const py = Math.floor(h * (0.16 + gy * 0.11));
    for (let gx = 0; gx < 7; gx++) {
      const px = Math.floor(w * (0.16 + gx * 0.11));
      const seed = py * w + px;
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
  }

  const ratio = bestComponent.length / n;
  // Support compact ID cards (~5.5% of full viewport) up to full A4 sheets (~93%)
  if (ratio < 0.055 || ratio > 0.94) return null;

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

  const distToSeg = (p: Point2D, a: Point2D, b: Point2D) => {
    const vx = b.x - a.x;
    const vy = b.y - a.y;
    const len2 = vx * vx + vy * vy;
    if (len2 < 1e-6) return 1;
    const t = Math.max(0.1, Math.min(0.9, ((p.x - a.x) * vx + (p.y - a.y) * vy) / len2));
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
    if (bestD < 0.055) {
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

      // Protect thin printed black borders right outside white paper margins from getting clipped
      if (rgba) {
        const cx = (refined[0].x + refined[1].x + refined[2].x + refined[3].x) * 0.25;
        const cy = (refined[0].y + refined[1].y + refined[2].y + refined[3].y) * 0.25;
        for (let e = 0; e < 4; e++) {
          const a = refined[e];
          const b = refined[(e + 1) % 4];
          const mx = (a.x + b.x) * 0.5 - cx;
          const my = (a.y + b.y) * 0.5 - cy;
          const mLen = Math.hypot(mx, my) || 1;
          const nx = mx / mLen;
          const ny = my / mLen;

          let blackHits = 0;
          const samples = 12;
          for (let s = 1; s <= samples; s++) {
            const t = s / (samples + 1);
            const px = Math.round((a.x + (b.x - a.x) * t + nx * 0.012) * (w - 1));
            const py = Math.round((a.y + (b.y - a.y) * t + ny * 0.012) * (h - 1));
            if (px >= 0 && px < w && py >= 0 && py < h) {
              const idx = (py * w + px) * 4;
              const r = rgba[idx];
              const g = rgba[idx + 1];
              const bl = rgba[idx + 2];
              const lum = 0.299 * r + 0.587 * g + 0.114 * bl;
              const sat = Math.max(r, g, bl) - Math.min(r, g, bl);
              if (lum < 72 && sat < 28) blackHits++;
            }
          }
          if (blackHits >= 5) {
            const nudge = 0.011;
            refined[e] = clampPt({ x: a.x + nx * nudge, y: a.y + ny * nudge });
            refined[(e + 1) % 4] = clampPt({ x: b.x + nx * nudge, y: b.y + ny * nudge });
          }
        }
      }

      const area = quadArea(refined);
      if (isConvexQuad(refined) && hasValidCornerAngles(refined) && area >= 0.055 && area <= 0.94) {
        return refined;
      }
    }
  }

  const initArea = quadArea(initialQuad);
  if (hasValidCornerAngles(initialQuad) && initArea >= 0.055 && initArea <= 0.94) {
    return initialQuad;
  }
  return null;
}

export interface PerspectiveAssessment {
  ok: boolean;
  angleOk: boolean;
  placementOk: boolean;
  sizeOk: boolean;
  subtitle: string;
}

/**
 * Evaluates whether a detected 4-point quad has accurate camera angle and proper placement.
 */
export function evaluatePerspectiveQuad(
  quad: QuadPoints,
  mode: 'nid' | 'document' = 'document'
): PerspectiveAssessment {
  const area = quadArea(quad);
  const minArea = mode === 'nid' ? 0.055 : 0.14;
  const sizeOk = area >= minArea && area <= 0.94;

  const placementOk = quad.every(
    (p) => p.x >= 0.015 && p.x <= 0.985 && p.y >= 0.015 && p.y <= 0.985
  );

  // Measure side lengths and corner cosines for camera-angle flatness
  const topW = Math.hypot(quad[1].x - quad[0].x, quad[1].y - quad[0].y);
  const botW = Math.hypot(quad[2].x - quad[3].x, quad[2].y - quad[3].y);
  const leftH = Math.hypot(quad[3].x - quad[0].x, quad[3].y - quad[0].y);
  const rightH = Math.hypot(quad[2].x - quad[1].x, quad[2].y - quad[1].y);

  const widthSym = Math.min(topW, botW) / Math.max(1e-4, Math.max(topW, botW));
  const heightSym = Math.min(leftH, rightH) / Math.max(1e-4, Math.max(leftH, rightH));

  let maxCos = 0;
  for (let i = 0; i < 4; i++) {
    const prev = quad[(i + 3) % 4];
    const curr = quad[i];
    const next = quad[(i + 1) % 4];
    const v1x = prev.x - curr.x;
    const v1y = prev.y - curr.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    if (len1 < 0.04 || len2 < 0.04) {
      maxCos = 1;
      break;
    }
    const c = Math.abs((v1x * v2x + v1y * v2y) / (len1 * len2));
    if (c > maxCos) maxCos = c;
  }

  // Cosine <= 0.42 corresponds to corners within ~65°-115°; symmetry >= 0.68 means camera isn't steeply tilted
  const angleOk = maxCos <= 0.42 && widthSym >= 0.68 && heightSym >= 0.68;

  if (!placementOk) {
    return {
      ok: false,
      angleOk,
      placementOk: false,
      sizeOk,
      subtitle: 'Move back — fit all 4 edges inside frame',
    };
  }
  if (!sizeOk) {
    return {
      ok: false,
      angleOk,
      placementOk: true,
      sizeOk: false,
      subtitle: area < minArea ? 'Move closer to fill frame' : 'Move slightly back',
    };
  }
  if (!angleOk) {
    return {
      ok: false,
      angleOk: false,
      placementOk: true,
      sizeOk: true,
      subtitle: 'Hold phone flat above document',
    };
  }

  return {
    ok: true,
    angleOk: true,
    placementOk: true,
    sizeOk: true,
    subtitle: 'Angle accurate · Placed properly',
  };
}

/**
 * Multi-pass document/ID quad detector (< 10ms) designed to work across dark, colored, AND white surfaces:
 * 1) Strict neutral-white paper/card pass.
 * 2) Foreground-contrast pass (catches colored/dark ID cards or papers on bright/white surfaces).
 * 3) Sobel Edge-Barrier Flood Fill pass (detects white paper on a white surface via outer shadow/seam gradients).
 * 4) Warm/dim desk-relative white paper pass.
 */
export function detectDocumentQuad(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  mode: 'nid' | 'document' = 'document'
): QuadPoints | null {
  const n = w * h;
  const whiteScore = new Uint8Array(n);
  const chromaArr = new Uint8Array(n);
  const lumArr = new Uint8Array(n);
  const hist = new Int32Array(256);

  let borderWhiteSum = 0;
  let borderLumSum = 0;
  let borderRSum = 0;
  let borderGSum = 0;
  let borderBSum = 0;
  let borderCount = 0;
  const marginX = Math.max(2, Math.floor(w * 0.06));
  const marginY = Math.max(2, Math.floor(h * 0.06));

  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
    const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
    const chroma = maxC - minC;
    const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b);

    const score = Math.max(0, Math.min(255, Math.round(minC - 0.85 * chroma)));
    whiteScore[i] = score;
    chromaArr[i] = chroma;
    lumArr[i] = lum;
    hist[score]++;

    const x = i % w;
    const y = (i - x) / w;
    if (x < marginX || x >= w - marginX || y < marginY || y >= h - marginY) {
      borderWhiteSum += score;
      borderLumSum += lum;
      borderRSum += r;
      borderGSum += g;
      borderBSum += b;
      borderCount++;
    }
  }

  const otsu = otsuThreshold(hist, n);
  const avgBorderScore = borderCount > 0 ? borderWhiteSum / borderCount : 80;
  const avgBorderLum = borderCount > 0 ? borderLumSum / borderCount : 120;
  const avgBorderR = borderCount > 0 ? borderRSum / borderCount : 120;
  const avgBorderG = borderCount > 0 ? borderGSum / borderCount : 120;
  const avgBorderB = borderCount > 0 ? borderBSum / borderCount : 120;

  const isLightOrWhiteDesk = avgBorderLum >= 130;

  // Pass 1: Strict neutral white paper on contrasting surface (skip if the desk itself is bright white)
  if (!isLightOrWhiteDesk || avgBorderScore < 135) {
    const strictMask = new Uint8Array(n);
    const strictScoreThresh = Math.max(88, Math.min(200, otsu - 4));
    for (let i = 0; i < n; i++) {
      const maxAllowedChroma = lumArr[i] > 160 ? 60 : 48;
      strictMask[i] =
        whiteScore[i] >= strictScoreThresh && lumArr[i] >= 112 && chromaArr[i] <= maxAllowedChroma
          ? 1
          : 0;
    }

    const strictQuad = extractQuadFromBinaryMask(strictMask, w, h, rgba);
    if (strictQuad) return strictQuad;
  }

  // Pass 2: Foreground Object vs Surface Color/Luminance Delta (catches colored/printed ID cards & papers on white surfaces!)
  const fgMask = new Uint8Array(n);
  const colorDeltaThresh = mode === 'nid' ? 28 : 34;
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const dr = Math.abs(rgba[p] - avgBorderR);
    const dg = Math.abs(rgba[p + 1] - avgBorderG);
    const db = Math.abs(rgba[p + 2] - avgBorderB);
    const colorDiff = (dr + dg + db) * 0.3333;
    const lumDiff = Math.abs(lumArr[i] - avgBorderLum);
    fgMask[i] = colorDiff >= colorDeltaThresh || lumDiff >= 38 ? 1 : 0;
  }
  const fgQuad = extractQuadFromBinaryMask(fgMask, w, h, rgba);
  if (fgQuad) return fgQuad;

  // Pass 3: Sobel Edge-Barrier Flood Fill (isolates white paper / white card on a white table via subtle edge shadow seams)
  const grad = new Uint8Array(n);
  const edgeHist = new Int32Array(256);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = row + x;
      const gx =
        -lumArr[idx - w - 1] +
        lumArr[idx - w + 1] -
        2 * lumArr[idx - 1] +
        2 * lumArr[idx + 1] -
        lumArr[idx + w - 1] +
        lumArr[idx + w + 1];
      const gy =
        -lumArr[idx - w - 1] -
        2 * lumArr[idx - w] -
        lumArr[idx - w + 1] +
        lumArr[idx + w - 1] +
        2 * lumArr[idx + w] +
        lumArr[idx + w + 1];
      const mag = Math.min(255, Math.round((Math.abs(gx) + Math.abs(gy)) * 0.25));
      grad[idx] = mag;
      edgeHist[mag]++;
    }
  }

  // Adaptive gradient threshold: catch subtle shadow seams on white surfaces
  const edgeThresh = isLightOrWhiteDesk ? 16 : 22;
  const barrier = new Uint8Array(n);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = row + x;
      if (grad[idx] >= edgeThresh) {
        barrier[idx] = 1;
        barrier[idx - 1] = 1;
        barrier[idx + 1] = 1;
        barrier[idx - w] = 1;
        barrier[idx + w] = 1;
      }
    }
  }

  const outside = new Uint8Array(n);
  const bfs = new Int32Array(n);
  let head = 0;
  let tail = 0;
  const pushOutside = (idx: number) => {
    if (!outside[idx] && !barrier[idx]) {
      const p = idx * 4;
      const colorDiff =
        (Math.abs(rgba[p] - avgBorderR) +
          Math.abs(rgba[p + 1] - avgBorderG) +
          Math.abs(rgba[p + 2] - avgBorderB)) *
        0.3333;
      if (colorDiff < 32) {
        outside[idx] = 1;
        bfs[tail++] = idx;
      }
    }
  };

  for (let x = 0; x < w; x++) {
    pushOutside(x);
    pushOutside((h - 1) * w + x);
  }
  for (let y = 1; y < h - 1; y++) {
    pushOutside(y * w);
    pushOutside(y * w + (w - 1));
  }

  while (head < tail) {
    const curr = bfs[head++];
    const cx = curr % w;
    const cy = (curr - cx) / w;
    if (cx > 0) pushOutside(curr - 1);
    if (cx < w - 1) pushOutside(curr + 1);
    if (cy > 0) pushOutside(curr - w);
    if (cy < h - 1) pushOutside(curr + w);
  }

  const enclosedMask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    enclosedMask[i] = outside[i] ? 0 : 1;
  }
  const edgeQuad = extractQuadFromBinaryMask(enclosedMask, w, h, rgba);
  if (edgeQuad) return edgeQuad;

  // Pass 4: Desk-relative warm/dim white paper pass
  if (!isLightOrWhiteDesk || avgBorderScore < 140) {
    const relThresh = Math.max(66, Math.min(182, Math.max(otsu - 16, Math.round(avgBorderScore + 20))));
    const warmMask = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      warmMask[i] = whiteScore[i] >= relThresh && lumArr[i] >= 92 && chromaArr[i] <= 76 ? 1 : 0;
    }
    return extractQuadFromBinaryMask(warmMask, w, h, rgba);
  }

  return null;
}

/**
 * Fast Laplacian-energy sharpness estimator (< 1 ms) inside the active ROI or center frame.
 * Used to prevent blurry captures when camera autofocus is hunting or hand is moving.
 */
export function computeSharpnessScore(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  quad?: QuadPoints | null
): number {
  let x0 = Math.floor(w * 0.18);
  let x1 = Math.floor(w * 0.82);
  let y0 = Math.floor(h * 0.18);
  let y1 = Math.floor(h * 0.82);

  if (quad) {
    const xs = quad.map((p) => p.x);
    const ys = quad.map((p) => p.y);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    // Focus check on the inner 70% of the subject/document to avoid outer desk edges
    const padX = (maxX - minX) * 0.14;
    const padY = (maxY - minY) * 0.14;
    x0 = Math.max(2, Math.floor((minX + padX) * w));
    x1 = Math.min(w - 3, Math.ceil((maxX - padX) * w));
    y0 = Math.max(2, Math.floor((minY + padY) * h));
    y1 = Math.min(h - 3, Math.ceil((maxY - padY) * h));
  }

  if (x1 - x0 < 12 || y1 - y0 < 12) return 0;

  let sumSq = 0;
  let strongEdges = 0;
  let count = 0;

  for (let y = y0; y <= y1; y += 2) {
    for (let x = x0; x <= x1; x += 2) {
      const p = (y * w + x) * 4;
      const c = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];

      const pL = p - 4;
      const pR = p + 4;
      const pU = p - w * 4;
      const pD = p + w * 4;

      const l = 0.299 * rgba[pL] + 0.587 * rgba[pL + 1] + 0.114 * rgba[pL + 2];
      const r = 0.299 * rgba[pR] + 0.587 * rgba[pR + 1] + 0.114 * rgba[pR + 2];
      const u = 0.299 * rgba[pU] + 0.587 * rgba[pU + 1] + 0.114 * rgba[pU + 2];
      const d = 0.299 * rgba[pD] + 0.587 * rgba[pD + 1] + 0.114 * rgba[pD + 2];

      const lap = 4 * c - l - r - u - d;
      const absLap = Math.abs(lap);
      sumSq += lap * lap;
      if (absLap > 18) strongEdges++;
      count++;
    }
  }

  if (count === 0) return 0;
  const rms = Math.sqrt(sumSq / count);
  const edgeDensity = (strongEdges / count) * 100;
  return Math.min(100, rms * 1.45 + edgeDensity * 0.9);
}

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

  const A: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const u = dstPts[i].x;
    const v = dstPts[i].y;
    const x = srcPts[i].x;
    const y = srcPts[i].y;
    A.push([u, v, 1, 0, 0, 0, -x * u, -x * v, x]);
    A.push([0, 0, 0, u, v, 1, -y * u, -y * v, y]);
  }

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
      dst[outIdx] = (srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11 + 0.5) | 0;
      dst[outIdx + 1] =
        (srcData[i00 + 1] * w00 + srcData[i10 + 1] * w10 + srcData[i01 + 1] * w01 + srcData[i11 + 1] * w11 + 0.5) | 0;
      dst[outIdx + 2] =
        (srcData[i00 + 2] * w00 + srcData[i10 + 2] * w10 + srcData[i01 + 2] * w01 + srcData[i11 + 2] * w11 + 0.5) | 0;
      dst[outIdx + 3] = 255;
    }
  }

  dstCtx.putImageData(dstImgData, 0, 0);
  return dstCanvas;
}
