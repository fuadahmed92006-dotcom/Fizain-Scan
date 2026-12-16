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

/**
 * Recovers the true 3D width/height aspect ratio of a flat rectangle from its 4 projected
 * normalized corners [TL, TR, BR, BL] using pinhole camera projective depth recovery
 * (Zhang / Whitehouse). Prevents tilted or sideways captures from narrowing text.
 */
export function estimatePerspectiveAspectRatio(
  quad: QuadPoints,
  srcW: number,
  srcH: number
): number {
  const sz = quadPixelSize(quad, srcW, srcH);
  const naive = Math.max(0.25, Math.min(4.0, sz.width / Math.max(1, sz.height)));
  const cx = srcW * 0.5;
  const cy = srcH * 0.5;
  const maxDim = Math.max(1, srcW, srcH);

  // m1=TL, m2=TR, m3=BL, m4=BR (3D parallelogram: M1 + M4 = M2 + M3)
  const m1x = quad[0].x * srcW - cx, m1y = quad[0].y * srcH - cy;
  const m2x = quad[1].x * srcW - cx, m2y = quad[1].y * srcH - cy;
  const m3x = quad[3].x * srcW - cx, m3y = quad[3].y * srcH - cy;
  const m4x = quad[2].x * srcW - cx, m4y = quad[2].y * srcH - cy;

  const det3 = (
    ax: number, ay: number,
    bx: number, by: number,
    px: number, py: number
  ) => (ay - by) * px + (bx - ax) * py + (ax * by - ay * bx);

  const num2 = det3(m1x, m1y, m4x, m4y, m3x, m3y);
  const den2 = det3(m2x, m2y, m4x, m4y, m3x, m3y);
  const num3 = det3(m1x, m1y, m4x, m4y, m2x, m2y);
  const den3 = det3(m3x, m3y, m4x, m4y, m2x, m2y);
  if (Math.abs(den2) < 1e-6 || Math.abs(den3) < 1e-6) return naive;

  const k2 = num2 / den2;
  const k3 = num3 / den3;
  if (!Number.isFinite(k2) || !Number.isFinite(k3) || k2 <= 0.15 || k3 <= 0.15 || k2 > 6.5 || k3 > 6.5) {
    return naive;
  }

  const n2x = k2 * m2x - m1x, n2y = k2 * m2y - m1y, n2z = k2 - 1;
  const n3x = k3 * m3x - m1x, n3y = k3 * m3y - m1y, n3z = k3 - 1;

  // Typical smartphone wide lens (~26mm eq -> f ≈ 0.9 * maxDim)
  let f = 0.9 * maxDim;
  const zz = n2z * n3z;
  const tiltStrength = Math.min(Math.abs(n2z), Math.abs(n3z));
  if (tiltStrength > 0.045 && Math.abs(zz) > 1e-4) {
    const f2 = -(n2x * n3x + n2y * n3y) / zz;
    if (f2 > 0) {
      const fEst = Math.max(0.68 * maxDim, Math.min(1.8 * maxDim, Math.sqrt(f2)));
      const weight = Math.min(1, (tiltStrength - 0.045) / 0.08);
      f = f + (fEst - f) * weight;
    }
  }

  const w3d = Math.hypot(n2x, n2y, f * n2z);
  const h3d = Math.hypot(n3x, n3y, f * n3z);
  if (h3d < 1e-5 || !Number.isFinite(w3d) || !Number.isFinite(h3d)) return naive;

  const est = w3d / h3d;
  return Math.max(naive * 0.72, Math.min(naive * 1.48, est));
}

function pixelEdgeOutwardNormal(
  a: Point2D,
  b: Point2D,
  cx: number,
  cy: number,
  w: number,
  h: number
): { nx: number; ny: number } {
  const edx = (b.x - a.x) * w;
  const edy = (b.y - a.y) * h;
  let nx = -edy;
  let ny = edx;
  const midX = (a.x + b.x) * 0.5;
  const midY = (a.y + b.y) * 0.5;
  if (nx * ((midX - cx) * w) + ny * ((midY - cy) * h) < 0) {
    nx = -nx;
    ny = -ny;
  }
  const len = Math.hypot(nx, ny) || 1;
  return { nx: nx / len, ny: ny / len };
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

function hasValidCornerAngles(q: QuadPoints, w = 1, h = 1): boolean {
  const minDim = Math.max(1e-4, Math.min(w, h));
  for (let i = 0; i < 4; i++) {
    const prev = q[(i + 3) % 4];
    const curr = q[i];
    const next = q[(i + 1) % 4];
    const v1x = (prev.x - curr.x) * w;
    const v1y = (prev.y - curr.y) * h;
    const v2x = (next.x - curr.x) * w;
    const v2y = (next.y - curr.y) * h;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    if (len1 / minDim < 0.055 || len2 / minDim < 0.055) return false;
    const cosAngle = (v1x * v2x + v1y * v2y) / (len1 * len2);
    // Roughly 38° .. 142°
    if (Math.abs(cosAngle) > 0.79) return false;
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

function lineFromTwoPoints(p1: Point2D, p2: Point2D): { a: number; b: number; c: number } | null {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return null;
  const a = -dy / len;
  const b = dx / len;
  const c = -(a * p1.x + b * p1.y);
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

function morphOpen(mask: Uint8Array, w: number, h: number): Uint8Array {
  const n = w * h;
  const eroded = new Uint8Array(n);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = row + x;
      if (mask[idx] && mask[idx - 1] && mask[idx + 1] && mask[idx - w] && mask[idx + w]) {
        eroded[idx] = 1;
      }
    }
  }
  const dilated = new Uint8Array(n);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = row + x;
      if (eroded[idx] || eroded[idx - 1] || eroded[idx + 1] || eroded[idx - w] || eroded[idx + w]) {
        dilated[idx] = 1;
      }
    }
  }
  return dilated;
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

interface MaskCandidate {
  quad: QuadPoints;
  rectFill: number;
}

function snapQuadToPeakEdges(
  quad: QuadPoints,
  gradVec: Uint8Array,
  w: number,
  h: number,
  maxOffset = 3
): QuadPoints {
  const clampPt = (pt: Point2D): Point2D => ({
    x: Math.max(0.008, Math.min(0.992, pt.x)),
    y: Math.max(0.008, Math.min(0.992, pt.y)),
  });

  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) * 0.25;
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) * 0.25;
  const edgeLines: Array<{ a: number; b: number; c: number } | null> = [];
  let snappedSides = 0;

  for (let e = 0; e < 4; e++) {
    const a = quad[e];
    const b = quad[(e + 1) % 4];
    const { nx, ny } = pixelEdgeOutwardNormal(a, b, cx, cy, w, h);

    const snappedPts: Array<{ x: number; y: number; off: number }> = [];
    const samples = 24;
    for (let s = 2; s < samples - 1; s++) {
      const t = s / samples;
      const bx = a.x + (b.x - a.x) * t;
      const by = a.y + (b.y - a.y) * t;

      let bestOff = 0;
      let bestGrad = 13;
      // Scan from outermost to innermost so an inner printed border never pulls corners inside the paper
      for (let off = maxOffset; off >= -maxOffset; off--) {
        const px = Math.round(bx * (w - 1) + nx * off);
        const py = Math.round(by * (h - 1) + ny * off);
        if (px >= 1 && px < w - 1 && py >= 1 && py < h - 1) {
          const g = gradVec[py * w + px];
          const isInwardFromStrongOuter = off < bestOff - 1 && bestGrad >= 22;
          if (isInwardFromStrongOuter ? g > bestGrad * 1.45 : g > bestGrad) {
            bestGrad = g;
            bestOff = off;
          }
        }
      }
      if (bestGrad >= 18) {
        snappedPts.push({
          x: bx + (nx * bestOff) / w,
          y: by + (ny * bestOff) / h,
          off: bestOff,
        });
      }
    }

    let fitted: { a: number; b: number; c: number } | null = null;
    if (snappedPts.length >= 6) {
      const sortedOffs = snappedPts.map((p) => p.off).sort((u, v) => u - v);
      const medOff = sortedOffs[sortedOffs.length >> 1];
      const inliers = snappedPts.filter((p) => Math.abs(p.off - medOff) <= 2.5);
      if (inliers.length >= 6) {
        fitted = fitLine(inliers);
      }
    }
    if (fitted) {
      snappedSides++;
      edgeLines.push(fitted);
    } else {
      edgeLines.push(lineFromTwoPoints(a, b));
    }
  }

  if (snappedSides >= 2 && edgeLines[0] && edgeLines[1] && edgeLines[2] && edgeLines[3]) {
    const cTL = intersectLines(edgeLines[3], edgeLines[0]);
    const cTR = intersectLines(edgeLines[0], edgeLines[1]);
    const cBR = intersectLines(edgeLines[1], edgeLines[2]);
    const cBL = intersectLines(edgeLines[2], edgeLines[3]);
    if (cTL && cTR && cBR && cBL) {
      const snapped: QuadPoints = [clampPt(cTL), clampPt(cTR), clampPt(cBR), clampPt(cBL)];
      const maxJump = Math.max(0.035, (maxOffset * 2.5) / Math.max(1, Math.min(w, h)));
      const withinBounds = snapped.every(
        (pt, i) => Math.hypot(pt.x - quad[i].x, pt.y - quad[i].y) <= maxJump
      );
      if (
        withinBounds &&
        isConvexQuad(snapped) &&
        hasValidCornerAngles(snapped, w, h) &&
        quadArea(snapped) >= 0.04 &&
        quadArea(snapped) <= 0.96
      ) {
        return snapped;
      }
    }
  }
  return quad;
}

function extractQuadsFromBinaryMask(
  mask: Uint8Array,
  w: number,
  h: number,
  rgba?: Uint8ClampedArray,
  gradVec?: Uint8Array,
  mode: 'nid' | 'document' = 'document'
): MaskCandidate[] {
  const n = w * h;
  const separated = mode === 'document' ? morphOpen(mask, w, h) : mask;
  const closed = fillInteriorHoles(morphClose(separated, w, h, 1), w, h);

  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  const components: number[][] = [];

  for (let gy = 0; gy < 8; gy++) {
    const py = Math.floor(h * (0.08 + gy * 0.12));
    for (let gx = 0; gx < 8; gx++) {
      const px = Math.floor(w * (0.08 + gx * 0.12));
      const seed = py * w + px;
      if (!closed[seed] || visited[seed]) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = seed;
      visited[seed] = 1;
      const compPixels: number[] = [];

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

      const ratio = compPixels.length / n;
      if (ratio >= 0.05 && ratio <= 0.97) {
        components.push(compPixels);
      }
    }
  }

  components.sort((a, b) => b.length - a.length);
  const results: MaskCandidate[] = [];

  for (const compPixels of components.slice(0, 3)) {
    const ratio = compPixels.length / n;
    const compSet = new Uint8Array(n);
    for (const idx of compPixels) compSet[idx] = 1;

    const boundary: Array<{ x: number; y: number }> = [];
    for (const idx of compPixels) {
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

    if (boundary.length < 22) continue;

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
    if (!isConvexQuad(initialQuad)) continue;

    const distToSeg = (p: Point2D, a: Point2D, b: Point2D) => {
      const vx = b.x - a.x;
      const vy = b.y - a.y;
      const len2 = vx * vx + vy * vy;
      if (len2 < 1e-6) return 1;
      const t = Math.max(0.08, Math.min(0.92, ((p.x - a.x) * vx + (p.y - a.y) * vy) / len2));
      const px = a.x + t * vx;
      const py = a.y + t * vy;
      return Math.hypot(p.x - px, p.y - py);
    };

    const edges: Array<Array<{ x: number; y: number }>> = [[], [], [], []];
    const maxEdgeDist = mode === 'document' ? 0.08 : 0.055;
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
      if (bestD < maxEdgeDist) {
        edges[bestEdge].push(p);
      }
    }

    const lTop = fitLine(edges[0]);
    const lRight = fitLine(edges[1]);
    const lBottom = fitLine(edges[2]);
    const lLeft = fitLine(edges[3]);

    let finalQuad: QuadPoints | null = null;

    if (lTop && lRight && lBottom && lLeft) {
      const cTL = intersectLines(lLeft, lTop);
      const cTR = intersectLines(lTop, lRight);
      const cBR = intersectLines(lRight, lBottom);
      const cBL = intersectLines(lBottom, lLeft);

      if (cTL && cTR && cBR && cBL) {
        const clampPt = (pt: Point2D): Point2D => ({
          x: Math.max(0.005, Math.min(0.995, pt.x)),
          y: Math.max(0.005, Math.min(0.995, pt.y)),
        });
        const refined: QuadPoints = [clampPt(cTL), clampPt(cTR), clampPt(cBR), clampPt(cBL)];

        // Protect thin printed borders (black, dark gray, or colored) right outside white paper margins from getting clipped
        let expandedBorderSides = false;
        if (rgba) {
          const cx = (refined[0].x + refined[1].x + refined[2].x + refined[3].x) * 0.25;
          const cy = (refined[0].y + refined[1].y + refined[2].y + refined[3].y) * 0.25;
          for (let e = 0; e < 4; e++) {
            const a = refined[e];
            const b = refined[(e + 1) % 4];
            const { nx, ny } = pixelEdgeOutwardNormal(a, b, cx, cy, w, h);

            let framedLineHits = 0;
            const samples = 16;
            const darkMax = mode === 'nid' ? 150 : 132;
            const satMax = mode === 'nid' ? 42 : 48;
            let bestOutPx = 3;
            for (let s = 1; s <= samples; s++) {
              const t = s / (samples + 1);
              const bx0 = (a.x + (b.x - a.x) * t) * (w - 1);
              const by0 = (a.y + (b.y - a.y) * t) * (h - 1);
              let hitBorder = false;
              const maxStep = mode === 'nid' ? 6 : 4;
              for (let step = 1; step <= maxStep; step++) {
                const px = Math.round(bx0 + nx * step);
                const py = Math.round(by0 + ny * step);
                if (px < 0 || px >= w || py < 0 || py >= h) break;
                const idx = (py * w + px) * 4;
                const r = rgba[idx], g = rgba[idx + 1], bl = rgba[idx + 2];
                const lum = 0.299 * r + 0.587 * g + 0.114 * bl;
                const sat = Math.max(r, g, bl) - Math.min(r, g, bl);
                const isNeutralDark = lum < darkMax && sat <= satMax;
                const isColoredDocBorder = mode === 'document' && lum < 152 && sat > satMax && sat <= 96;
                if (isNeutralDark || isColoredDocBorder) {
                  if (mode === 'nid') {
                    hitBorder = true;
                    if (step + 2 > bestOutPx) bestOutPx = Math.min(7, step + 2);
                    break;
                  }
                  const ox = Math.round(bx0 + nx * (step + 3));
                  const oy = Math.round(by0 + ny * (step + 3));
                  const fx = Math.round(bx0 + nx * (step + 6));
                  const fy = Math.round(by0 + ny * (step + 6));
                  if (ox >= 0 && ox < w && oy >= 0 && oy < h) {
                    const bIdx = (oy * w + ox) * 4;
                    const br = rgba[bIdx], bg = rgba[bIdx + 1], bb = rgba[bIdx + 2];
                    const bLum = 0.299 * br + 0.587 * bg + 0.114 * bb;
                    const bSat = Math.max(br, bg, bb) - Math.min(br, bg, bb);
                    const bMaxC = Math.max(br, bg, bb, 1);
                    const hasWhiteBeyond = bLum >= 134 && bSat / bMaxC <= 0.24 && bLum - lum >= 30;
                    let hasDistinctDeskBeyond = false;
                    if (!hasWhiteBeyond && isNeutralDark && lum < 74 && sat <= 20 && fx >= 0 && fx < w && fy >= 0 && fy < h) {
                      const fIdx = (fy * w + fx) * 4;
                      const fr = rgba[fIdx], fg = rgba[fIdx + 1], fb = rgba[fIdx + 2];
                      const fLum = 0.299 * fr + 0.587 * fg + 0.114 * fb;
                      const fSat = Math.max(fr, fg, fb) - Math.min(fr, fg, fb);
                      hasDistinctDeskBeyond =
                        (fLum - lum >= 24 && Math.abs(fr - r) + Math.abs(fg - g) + Math.abs(fb - bl) >= 48) ||
                        (fSat - sat >= 28 && fLum >= lum + 16);
                    }
                    if (hasWhiteBeyond || hasDistinctDeskBeyond) {
                      hitBorder = true;
                      const padOut = hasWhiteBeyond ? 2 : 1.5;
                      bestOutPx = Math.min(6, Math.max(bestOutPx, step + padOut));
                      break;
                    }
                  }
                }
              }
              if (hitBorder) framedLineHits++;
            }
            if (framedLineHits >= 8) {
              const dxN = (nx * bestOutPx) / Math.max(1, w - 1);
              const dyN = (ny * bestOutPx) / Math.max(1, h - 1);
              refined[e] = clampPt({ x: a.x + dxN, y: a.y + dyN });
              refined[(e + 1) % 4] = clampPt({ x: b.x + dxN, y: b.y + dyN });
              expandedBorderSides = true;
            }
          }
        }

        const area = quadArea(refined);
        if (isConvexQuad(refined) && hasValidCornerAngles(refined, w, h) && area >= 0.04 && area <= 0.975) {
          finalQuad = gradVec && !expandedBorderSides ? snapQuadToPeakEdges(refined, gradVec, w, h) : refined;
        }
      }
    }

    if (!finalQuad) {
      const initArea = quadArea(initialQuad);
      if (hasValidCornerAngles(initialQuad, w, h) && initArea >= 0.04 && initArea <= 0.96) {
        finalQuad = gradVec ? snapQuadToPeakEdges(initialQuad, gradVec, w, h) : initialQuad;
      }
    }

    if (finalQuad) {
      const qArea = quadArea(finalQuad);
      const rectFill = ratio / Math.max(0.01, qArea);
      const minRectFill = mode === 'nid' ? 0.68 : 0.66;
      if (rectFill >= minRectFill && rectFill <= 1.22) {
        results.push({ quad: finalQuad, rectFill });
      }
    }
  }

  return results;
}

interface QuadScoreResult {
  score: number;
  hasBlackBorder: boolean;
}

/**
 * Checks whether any edge of a candidate document quad stopped early on an interior dark/colored
 * printed header, footer, or side banner (e.g., a blue top CV design) instead of reaching the
 * true physical outer sharp corners of the white paper sheet. Extrapolates the adjacent straight
 * side lines outward and locks onto the physical paper boundary against the desk.
 */
function expandQuadAcrossPrintedBands(
  quad: QuadPoints,
  gradVec: Uint8Array,
  sR: Uint8Array,
  sG: Uint8Array,
  sB: Uint8Array,
  sLum: Uint8Array,
  chromaArr: Uint8Array,
  w: number,
  h: number
): QuadPoints {
  const clampPt = (pt: Point2D): Point2D => ({
    x: Math.max(0.006, Math.min(0.994, pt.x)),
    y: Math.max(0.006, Math.min(0.994, pt.y)),
  });

  // Estimate interior white/cream paper color from the center grid of the candidate quad
  const paperRs: number[] = [];
  const paperGs: number[] = [];
  const paperBs: number[] = [];
  const paperLs: number[] = [];
  for (let vi = 0; vi < 7; vi++) {
    const v = 0.2 + (0.6 * vi) / 6;
    const lx = quad[0].x + (quad[3].x - quad[0].x) * v;
    const ly = quad[0].y + (quad[3].y - quad[0].y) * v;
    const rx = quad[1].x + (quad[2].x - quad[1].x) * v;
    const ry = quad[1].y + (quad[2].y - quad[1].y) * v;
    for (let ui = 0; ui < 7; ui++) {
      const u = 0.2 + (0.6 * ui) / 6;
      const px = Math.max(0, Math.min(w - 1, Math.round((lx + (rx - lx) * u) * (w - 1))));
      const py = Math.max(0, Math.min(h - 1, Math.round((ly + (ry - ly) * u) * (h - 1))));
      const idx = py * w + px;
      const lum = sLum[idx];
      const chr = chromaArr[idx];
      const maxC = Math.max(sR[idx], sG[idx], sB[idx], 1);
      const hsvSat = chr / maxC;
      const isWarmAged =
        lum >= 118 &&
        hsvSat <= 0.28 &&
        chr <= 54 &&
        sB[idx] >= sR[idx] * 0.66 &&
        sR[idx] >= sG[idx] - 2 &&
        sG[idx] >= sB[idx] - 5 &&
        sR[idx] - sG[idx] <= 28;
      if (lum >= 112 && ((hsvSat <= 0.22 && chr <= 42) || isWarmAged)) {
        paperRs.push(sR[idx]);
        paperGs.push(sG[idx]);
        paperBs.push(sB[idx]);
        paperLs.push(lum);
      }
    }
  }
  if (paperLs.length < 5) return quad;
  const pR = medianOf(paperRs);
  const pG = medianOf(paperGs);
  const pB = medianOf(paperBs);
  const pL = medianOf(paperLs);

  const isPaperColor = (idx: number) => {
    const l = sLum[idx];
    const c = chromaArr[idx];
    const maxC = Math.max(sR[idx], sG[idx], sB[idx], 1);
    const rgbDiff = (Math.abs(sR[idx] - pR) + Math.abs(sG[idx] - pG) + Math.abs(sB[idx] - pB)) * 0.3333;
    return l >= Math.max(108, pL - 36) && c / maxC <= 0.24 && c <= 42 && rgbDiff <= 34;
  };

  const sxScale = Math.max(1, w - 1);
  const syScale = Math.max(1, h - 1);
  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) * 0.25;
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) * 0.25;

  const updatedEdges: Array<{ p1: Point2D; p2: Point2D }> = [];
  let expandedAny = false;

  for (let e = 0; e < 4; e++) {
    const a = quad[e];
    const b = quad[(e + 1) % 4];
    const prevA = quad[(e + 3) % 4];
    const nextB = quad[(e + 2) % 4];
    updatedEdges.push({ p1: a, p2: b });

    const { nx, ny } = pixelEdgeOutwardNormal(a, b, cx, cy, w, h);

    // Adjacent side unit direction vectors extending outward beyond corners a and b in pixel coords
    let dax = (a.x - prevA.x) * sxScale;
    let day = (a.y - prevA.y) * syScale;
    const daProj = dax * nx + day * ny;
    if (daProj <= 0.15) continue;
    // Normalize per 1px outward along edge normal (nx, ny)
    dax /= daProj;
    day /= daProj;

    let dbx = (b.x - nextB.x) * sxScale;
    let dby = (b.y - nextB.y) * syScale;
    const dbProj = dbx * nx + dby * ny;
    if (dbProj <= 0.15) continue;
    dbx /= dbProj;
    dby /= dbProj;

    const axPx = a.x * sxScale;
    const ayPx = a.y * syScale;
    const bxPx = b.x * sxScale;
    const byPx = b.y * syScale;
    const oppSpanPx = Math.hypot(
      ((prevA.x + nextB.x) * 0.5 - (a.x + b.x) * 0.5) * sxScale,
      ((prevA.y + nextB.y) * 0.5 - (a.y + b.y) * 0.5) * syScale
    );
    const maxOutPx = Math.max(16, Math.min(Math.round(Math.max(w, h) * 0.26), Math.round(oppSpanPx * 0.34)));

    const probeRow = (d: number) => {
      const lx = axPx + dax * d;
      const ly = ayPx + day * d;
      const rx = bxPx + dbx * d;
      const ry = byPx + dby * d;
      if (
        lx < 1 ||
        lx > w - 2 ||
        ly < 1 ||
        ly > h - 2 ||
        rx < 1 ||
        rx > w - 2 ||
        ry < 1 ||
        ry > h - 2
      ) {
        return null;
      }

      const spanX = rx - lx;
      const spanY = ry - ly;
      const spanLen = Math.hypot(spanX, spanY) || 1;
      const tx = spanX / spanLen;
      const ty = spanY / spanLen;

      // Sample interior across the extrapolated side boundaries, plus flanking desk pixels left/right of corners
      let paperHits = 0;
      let totalIn = 0;
      let edgePeakHits = 0;
      const inRs: number[] = [];
      const inGs: number[] = [];
      const inBs: number[] = [];
      const inLs: number[] = [];
      const inChs: number[] = [];
      const ts = 11;
      for (let i = 0; i < ts; i++) {
        const t = 0.08 + (0.84 * i) / (ts - 1);
        const px = Math.round(lx + spanX * t);
        const py = Math.round(ly + spanY * t);
        if (px < 1 || px >= w - 1 || py < 1 || py >= h - 1) continue;
        const idx = py * w + px;
        totalIn++;
        if (isPaperColor(idx)) paperHits++;
        if (gradVec[idx] >= 9) edgePeakHits++;
        inRs.push(sR[idx]);
        inGs.push(sG[idx]);
        inBs.push(sB[idx]);
        inLs.push(sLum[idx]);
        inChs.push(chromaArr[idx]);
      }
      if (totalIn < 6) return null;

      const flankRs: number[] = [];
      const flankGs: number[] = [];
      const flankBs: number[] = [];
      const flankLs: number[] = [];
      for (const off of [5, 9, 13]) {
        const flx = Math.round(lx - tx * off);
        const fly = Math.round(ly - ty * off);
        if (flx >= 0 && flx < w && fly >= 0 && fly < h) {
          const fi = fly * w + flx;
          flankRs.push(sR[fi]);
          flankGs.push(sG[fi]);
          flankBs.push(sB[fi]);
          flankLs.push(sLum[fi]);
        }
        const frx = Math.round(rx + tx * off);
        const fry = Math.round(ry + ty * off);
        if (frx >= 0 && frx < w && fry >= 0 && fry < h) {
          const fi = fry * w + frx;
          flankRs.push(sR[fi]);
          flankGs.push(sG[fi]);
          flankBs.push(sB[fi]);
          flankLs.push(sLum[fi]);
        }
      }

      // Check whether the straight left & right physical side borders continue along d
      let sideBorderPresent = 0;
      for (const sidePt of [
        { x: lx, y: ly },
        { x: rx, y: ry },
      ]) {
        let maxSideG = 0;
        for (let so = -2; so <= 2; so++) {
          const sx = Math.round(sidePt.x + tx * so);
          const sy = Math.round(sidePt.y + ty * so);
          if (sx >= 1 && sx < w - 1 && sy >= 1 && sy < h - 1) {
            const g = gradVec[sy * w + sx];
            if (g > maxSideG) maxSideG = g;
          }
        }
        if (maxSideG >= 8) sideBorderPresent++;
      }

      const medInR = medianOf(inRs);
      const medInG = medianOf(inGs);
      const medInB = medianOf(inBs);
      const medInL = medianOf(inLs);
      const medInCh = medianOf(inChs);

      const hasFlank = flankLs.length >= 2;
      const medFlR = hasFlank ? medianOf(flankRs) : 0;
      const medFlG = hasFlank ? medianOf(flankGs) : 0;
      const medFlB = hasFlank ? medianOf(flankBs) : 0;
      const medFlL = hasFlank ? medianOf(flankLs) : 0;

      const flankRgbDiff = hasFlank
        ? (Math.abs(medInR - medFlR) + Math.abs(medInG - medFlG) + Math.abs(medInB - medFlB)) * 0.3333
        : 0;
      const flankChromaDiff = hasFlank
        ? (Math.abs(medInR - medInG - (medFlR - medFlG)) +
            Math.abs(medInG - medInB - (medFlG - medFlB)) +
            Math.abs(medInB - medInR - (medFlB - medFlR))) *
          0.3333
        : 0;
      const flankLumDiff = hasFlank ? Math.abs(medInL - medFlL) : 0;

      const paperFrac = paperHits / totalIn;
      const edgeFrac = edgePeakHits / totalIn;

      const isWhitePaperRow = paperFrac >= 0.56 || (paperFrac >= 0.42 && sideBorderPresent === 2 && flankRgbDiff >= 18);
      const isPrintedBandRow =
        !isWhitePaperRow &&
        sideBorderPresent === 2 &&
        hasFlank &&
        flankRgbDiff >= 22 &&
        (flankChromaDiff >= 12 || medInL < pL - 28 || medInCh >= 22);

      return {
        lx,
        ly,
        rx,
        ry,
        medInR,
        medInG,
        medInB,
        medInL,
        flankRgbDiff,
        isWhitePaperRow,
        isPrintedBandRow,
        paperFrac,
        edgeFrac,
        sideBorderPresent,
      };
    };

    const rows: Array<NonNullable<ReturnType<typeof probeRow>>> = [];
    let deskRun = 0;
    for (let d = 1; d <= maxOutPx; d++) {
      const r = probeRow(d);
      if (!r) break;
      rows.push(r);
      if (!r.isWhitePaperRow && !r.isPrintedBandRow) {
        deskRun++;
        if (deskRun >= 6 && rows.length >= 8) break;
      } else {
        deskRun = 0;
      }
    }
    if (rows.length < 5) continue;

    // Require that just outside d=0 (rows[1..4]) is a real printed band or paper, NOT already matching the desk
    let nearBandOrPaper = 0;
    for (let i = 1; i < Math.min(6, rows.length); i++) {
      if (rows[i].isWhitePaperRow || rows[i].isPrintedBandRow) nearBandOrPaper++;
    }
    if (nearBandOrPaper < 3) continue;

    // Walk outward across the header/footer banner (and any white paper margin beyond it!) until reaching the outer paper edge
    let lastPaperIdx = -1;
    let lastBandIdx = -1;
    let nonPaperStreak = 0;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.isWhitePaperRow) {
        lastPaperIdx = i;
        nonPaperStreak = 0;
      } else if (r.isPrintedBandRow) {
        lastBandIdx = i;
        nonPaperStreak = 0;
      } else {
        nonPaperStreak++;
        if (nonPaperStreak >= 4) break;
      }
    }

    // Also allow bridging a thin ~2-4px header shadow gap if clean white paper margin immediately follows it
    if (lastPaperIdx >= 4) {
      lastBandIdx = Math.max(lastBandIdx, lastPaperIdx);
    }
    const candidateEnd = lastPaperIdx >= 0 && lastPaperIdx >= lastBandIdx - 2 ? lastPaperIdx : lastBandIdx;
    if (candidateEnd < 4) continue;

    // Validate the final outer boundary row: crisp gradient or color step between inside(candidateEnd - 2) and outside(candidateEnd + 3..5)
    let bestDIdx = candidateEnd;
    let bestBoundaryScore = -1;
    const searchLo = Math.max(3, candidateEnd - 3);
    const searchHi = Math.min(rows.length - 1, candidateEnd + 2);
    for (let i = searchLo; i <= searchHi; i++) {
      const rIn = rows[Math.max(0, i - 1)];
      const rOut = rows[Math.min(rows.length - 1, i + 3)];
      const outDiff =
        i + 2 < rows.length
          ? (Math.abs(rIn.medInR - rOut.medInR) + Math.abs(rIn.medInG - rOut.medInG) + Math.abs(rIn.medInB - rOut.medInB)) * 0.3333
          : rIn.flankRgbDiff;
      const whiteBonus = rIn.isWhitePaperRow ? 14 : 0;
      const stepScore = rows[i].edgeFrac * 30 + Math.min(35, outDiff) + whiteBonus + rows[i].sideBorderPresent * 6;
      if (outDiff >= 12 || rows[i].edgeFrac >= 0.35 || rIn.isWhitePaperRow) {
        if (stepScore > bestBoundaryScore) {
          bestBoundaryScore = stepScore;
          bestDIdx = i;
        }
      }
    }

    if (bestDIdx >= 4 && bestBoundaryScore >= 24) {
      const targetRow = rows[bestDIdx];
      // Re-verify the pixels strictly inside the expanded band differ meaningfully from the outer desk beyond bestDIdx
      const outerRef = bestDIdx + 4 < rows.length ? rows[bestDIdx + 4] : null;
      const innerRef = rows[Math.max(1, Math.min(bestDIdx - 1, Math.floor(bestDIdx * 0.65)))];
      const avgDiffFromOut = outerRef
        ? (Math.abs(innerRef.medInR - outerRef.medInR) +
            Math.abs(innerRef.medInG - outerRef.medInG) +
            Math.abs(innerRef.medInB - outerRef.medInB)) *
          0.3333
        : innerRef.flankRgbDiff;
      if (lastPaperIdx >= 1 || avgDiffFromOut >= 11 || (candidateEnd >= 4 && rows[candidateEnd].edgeFrac >= 0.28)) {
        updatedEdges[e] = {
          p1: { x: targetRow.lx / sxScale, y: targetRow.ly / syScale },
          p2: { x: targetRow.rx / sxScale, y: targetRow.ry / syScale },
        };
        expandedAny = true;
      }
    }
  }

  if (!expandedAny) return quad;

  const lines = updatedEdges.map((edge) => lineFromTwoPoints(edge.p1, edge.p2));
  if (lines[0] && lines[1] && lines[2] && lines[3]) {
    const cTL = intersectLines(lines[3], lines[0]);
    const cTR = intersectLines(lines[0], lines[1]);
    const cBR = intersectLines(lines[1], lines[2]);
    const cBL = intersectLines(lines[2], lines[3]);
    if (cTL && cTR && cBR && cBL) {
      const next: QuadPoints = [clampPt(cTL), clampPt(cTR), clampPt(cBR), clampPt(cBL)];
      const nextArea = quadArea(next);
      if (
        isConvexQuad(next) &&
        hasValidCornerAngles(next, w, h) &&
        nextArea >= quadArea(quad) * 0.96 &&
        nextArea <= 0.975
      ) {
        return next;
      }
    }
  }
  return quad;
}

function scoreQuadCandidate(
  candidate: MaskCandidate,
  gradVec: Uint8Array,
  sR: Uint8Array,
  sG: Uint8Array,
  sB: Uint8Array,
  sLum: Uint8Array,
  lumRaw: Uint8Array,
  chromaArr: Uint8Array,
  w: number,
  h: number,
  mode: 'nid' | 'document'
): QuadScoreResult {
  const { quad, rectFill } = candidate;
  const area = quadArea(quad);
  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) * 0.25;
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) * 0.25;

  let supportedSamples = 0;
  let faintEdgeSamples = 0;
  let totalEdgeSamples = 0;
  let sideSupports = 0;
  let faintSideSupports = 0;
  let contrastJumps = 0;

  let rimSamples = 0;
  let rimNeutralWhite = 0;
  let rimTintedPlastic = 0;
  let insideLumSum = 0;
  let outsideLumSum = 0;
  let outsideWhiteHits = 0;
  let ioSamples = 0;
  let blackBorderSides = 0;
  let blackBorderHitsTotal = 0;

  const isDoc = mode === 'document';
  const paperMaxChroma = isDoc ? 40 : 32;
  const paperMinLum = isDoc ? 110 : 114;
  const peakMin = 10;
  // Strict physical white/ivory paper classifier (rejects brown/amber wood, colored desks, and surfaces)
  const isTruePaperPixel = (idx: number) => {
    const lum = sLum[idx];
    const chr = chromaArr[idx];
    const maxC = Math.max(sR[idx], sG[idx], sB[idx], 1);
    const hsvSat = chr / maxC;
    if (!isDoc) {
      return chr <= paperMaxChroma && lum >= paperMinLum && hsvSat <= 0.24;
    }
    if (lum >= paperMinLum && chr <= paperMaxChroma && hsvSat <= 0.22) return true;
    return (
      lum >= 118 &&
      chr <= 52 &&
      hsvSat <= 0.28 &&
      sB[idx] >= sR[idx] * 0.66 &&
      sR[idx] >= sG[idx] - 2 &&
      sG[idx] >= sB[idx] - 5 &&
      sR[idx] - sG[idx] <= 26
    );
  };

  for (let e = 0; e < 4; e++) {
    const a = quad[e];
    const b = quad[(e + 1) % 4];
    const { nx, ny } = pixelEdgeOutwardNormal(a, b, cx, cy, w, h);

    let edgeHits = 0;
    let faintHits = 0;
    let sideBlackHits = 0;
    const samples = 18;
    for (let s = 2; s < samples - 1; s++) {
      const t = s / samples;
      const sx = a.x + (b.x - a.x) * t;
      const sy = a.y + (b.y - a.y) * t;

      let localPeak = 0;
      for (let off = -2; off <= 2; off++) {
        const px = Math.round(sx * (w - 1) + nx * off);
        const py = Math.round(sy * (h - 1) + ny * off);
        if (px >= 1 && px < w - 1 && py >= 1 && py < h - 1) {
          const g = gradVec[py * w + px];
          if (g > localPeak) localPeak = g;
        }
      }
      if (localPeak >= peakMin) {
        edgeHits++;
        supportedSamples++;
      }
      if (localPeak >= 5) {
        faintHits++;
        faintEdgeSamples++;
      }
      totalEdgeSamples++;

      // For NID cards, detect a thin continuous printed black border -2..10px around the white card edge
      let hitBlackBorderHere = false;
      if (!isDoc) {
        for (let d = -2; d <= 10; d++) {
          const bx = Math.round(sx * (w - 1) - nx * d);
          const by = Math.round(sy * (h - 1) - ny * d);
          if (bx < 1 || bx >= w - 1 || by < 1 || by >= h - 1) continue;
          const bi = by * w + bx;
          if (lumRaw[bi] <= 156 && chromaArr[bi] <= 44) {
            let bestIn = 0;
            for (const step of [2, 3]) {
              const jx = Math.round(sx * (w - 1) - nx * (d + step));
              const jy = Math.round(sy * (h - 1) - ny * (d + step));
              if (jx >= 0 && jx < w && jy >= 0 && jy < h) {
                const ji = jy * w + jx;
                if (chromaArr[ji] <= 38 && sG[ji] - Math.max(sR[ji], sB[ji]) < 12 && lumRaw[ji] > bestIn) {
                  bestIn = lumRaw[ji];
                }
              }
            }
            if (bestIn >= 126 && bestIn - lumRaw[bi] >= 26) {
              hitBlackBorderHere = true;
              sideBlackHits++;
              blackBorderHitsTotal++;
              break;
            }
          }
        }
      }

      // Sample inside vs outside each edge to distinguish physical paper edges from text blocks/photos inside paper
      const ix = Math.round(sx * (w - 1) - nx * (isDoc ? 5 : 4));
      const iy = Math.round(sy * (h - 1) - ny * (isDoc ? 5 : 4));
      const ix2 = Math.round(sx * (w - 1) - nx * 8);
      const iy2 = Math.round(sy * (h - 1) - ny * 8);
      const ox = Math.round(sx * (w - 1) + nx * (isDoc ? 6 : 4));
      const oy = Math.round(sy * (h - 1) + ny * (isDoc ? 6 : 4));
      if (ix >= 0 && ix < w && iy >= 0 && iy < h && ox >= 0 && ox < w && oy >= 0 && oy < h) {
        const ii = iy * w + ix;
        const oi = oy * w + ox;
        const delta =
          (Math.abs(sR[ii] - sR[oi]) + Math.abs(sG[ii] - sG[oi]) + Math.abs(sB[ii] - sB[oi])) *
          0.3333;
        if (delta >= 9) contrastJumps++;

        insideLumSum += sLum[ii];
        outsideLumSum += sLum[oi];
        if (isTruePaperPixel(oi)) {
          outsideWhiteHits++;
        }
        ioSamples++;

        const isGreenTint = (idx: number) =>
          !isDoc && sG[idx] - Math.max(sR[idx], sB[idx]) >= 10;

        rimSamples++;
        if (
          (isTruePaperPixel(ii) && !isGreenTint(ii)) ||
          (hitBlackBorderHere && lumRaw[ii] <= 156 && chromaArr[ii] <= 44)
        ) {
          rimNeutralWhite++;
        } else if ((chromaArr[ii] >= 24 && sLum[ii] >= 55 && !isTruePaperPixel(ii)) || isGreenTint(ii)) {
          rimTintedPlastic++;
        }

        if (ix2 >= 0 && ix2 < w && iy2 >= 0 && iy2 < h) {
          const ii2 = iy2 * w + ix2;
          rimSamples++;
          if (isTruePaperPixel(ii2) && !isGreenTint(ii2)) {
            rimNeutralWhite++;
          } else if ((chromaArr[ii2] >= 24 && sLum[ii2] >= 55 && !isTruePaperPixel(ii2)) || isGreenTint(ii2)) {
            rimTintedPlastic++;
          }
        }
      }
    }
    if (edgeHits >= 4 || (!isDoc && sideBlackHits >= 5)) sideSupports++;
    if (faintHits >= 6) faintSideSupports++;
    if (!isDoc && sideBlackHits >= 6) blackBorderSides++;
  }

  const edgeSupportRatio = supportedSamples / Math.max(1, totalEdgeSamples);
  const faintSupportRatio = faintEdgeSamples / Math.max(1, totalEdgeSamples);
  const insideMeanLum = ioSamples > 0 ? insideLumSum / ioSamples : 128;
  const outsideMeanLum = ioSamples > 0 ? outsideLumSum / ioSamples : 128;
  const outsideWhiteRatio = ioSamples > 0 ? outsideWhiteHits / ioSamples : 0;
  const rimWhiteRatio = rimNeutralWhite / Math.max(1, rimSamples);
  const rimPlasticRatio = rimTintedPlastic / Math.max(1, rimSamples);

  const isWhiteOnWhiteCandidate =
    isDoc &&
    outsideWhiteRatio >= 0.45 &&
    insideMeanLum >= outsideMeanLum - 10 &&
    faintSideSupports >= 4 &&
    faintSupportRatio >= 0.56;

  const hasStrongAndFaintSupport =
    isDoc && sideSupports >= 3 && faintSideSupports >= 4 && faintSupportRatio >= 0.48;

  // Require real physical boundary support on all 4 sides (3 strong + 4 faint allowed for shaded/white-on-white seams)
  if (sideSupports < 4 && !isWhiteOnWhiteCandidate && !hasStrongAndFaintSupport) {
    return { score: -1, hasBlackBorder: false };
  }
  const minScoreRectFill = isDoc ? 0.58 : 0.7;
  if (rectFill < minScoreRectFill) return { score: -1, hasBlackBorder: false };

  // Reject darker regions surrounded by bright white paper (text blocks, paragraphs, tables, embedded photos)
  if (isDoc && outsideWhiteRatio >= 0.45) {
    if (insideMeanLum < outsideMeanLum - 12 && rimWhiteRatio < 0.78) return { score: -1, hasBlackBorder: false };
    if (insideMeanLum < outsideMeanLum - 22) return { score: -1, hasBlackBorder: false };
    // White-on-white seams require continuous straight shape & edge support (strong OR faint seam)
    if (
      outsideWhiteRatio >= 0.55 &&
      rectFill < 0.7 &&
      edgeSupportRatio < 0.56 &&
      faintSupportRatio < 0.66
    ) {
      return { score: -1, hasBlackBorder: false };
    }
  }

  // Sample interior 11x11 bilinear grid inside candidate quad
  let interiorSamples = 0;
  let interiorNeutralWhite = 0;
  let interiorTextInk = 0;
  let interiorSharpDarkInk = 0;
  let interiorTinted = 0;
  let interiorWoodOrWarmSurface = 0;
  let interiorLumSum = 0;
  const gridN = 11;
  for (let gy = 0; gy < gridN; gy++) {
    const v = 0.1 + (0.8 * gy) / (gridN - 1);
    const leftX = quad[0].x + (quad[3].x - quad[0].x) * v;
    const leftY = quad[0].y + (quad[3].y - quad[0].y) * v;
    const rightX = quad[1].x + (quad[2].x - quad[1].x) * v;
    const rightY = quad[1].y + (quad[2].y - quad[1].y) * v;

    for (let gx = 0; gx < gridN; gx++) {
      const u = 0.1 + (0.8 * gx) / (gridN - 1);
      const px = Math.max(1, Math.min(w - 2, Math.round((leftX + (rightX - leftX) * u) * (w - 1))));
      const py = Math.max(1, Math.min(h - 2, Math.round((leftY + (rightY - leftY) * u) * (h - 1))));
      const idx = py * w + px;
      const lum = sLum[idx];
      const chr = chromaArr[idx];
      const grad = gradVec[idx];

      interiorSamples++;
      interiorLumSum += lum;
      const maxC = Math.max(sR[idx], sG[idx], sB[idx], 1);
      const hsvSat = chr / maxC;
      if (isTruePaperPixel(idx)) {
        interiorNeutralWhite++;
      } else if (hsvSat >= (isDoc ? 0.28 : 0.24) && lum >= 58) {
        interiorTinted++;
      }
      if ((hsvSat >= 0.3 && sR[idx] > sG[idx] + 6 && sB[idx] < sR[idx] * 0.66) || hsvSat >= 0.34) {
        interiorWoodOrWarmSurface++;
      }

      if (lum < 112 && chr <= 42) {
        interiorSharpDarkInk++;
        interiorTextInk++;
      } else if (grad >= 18) {
        interiorTextInk++;
      }
    }
  }

  const whiteRatio = interiorNeutralWhite / Math.max(1, interiorSamples);
  const textInkRatio = interiorTextInk / Math.max(1, interiorSamples);
  const darkInkRatio = interiorSharpDarkInk / Math.max(1, interiorSamples);
  const tintedRatio = interiorTinted / Math.max(1, interiorSamples);
  const woodRatio = interiorWoodOrWarmSurface / Math.max(1, interiorSamples);
  const interiorMeanLum = interiorLumSum / Math.max(1, interiorSamples);

  const contrastRatio = contrastJumps / Math.max(1, totalEdgeSamples);

  if (isDoc) {
    // Reject printed boxes/photos surrounded by brighter white margins
    if (outsideWhiteRatio >= 0.45 && interiorMeanLum < outsideMeanLum - 18) {
      return { score: -1, hasBlackBorder: false };
    }
    // Reject glossy wood desks, colored surfaces, carpets, tabletops & non-paper glare
    if (woodRatio >= 0.22 && whiteRatio < 0.45) {
      return { score: -1, hasBlackBorder: false };
    }
    if (tintedRatio >= 0.38 && whiteRatio < 0.48) {
      return { score: -1, hasBlackBorder: false };
    }
    // Strict white-paper requirement: genuine documents contain neutral white paper surface (not blank/colored backgrounds)
    if (
      whiteRatio < 0.32 &&
      !(whiteRatio >= 0.22 && darkInkRatio >= 0.04 && rimWhiteRatio >= 0.36)
    ) {
      return { score: -1, hasBlackBorder: false };
    }
    // Reject empty desks, blank walls, and lens vignetting when there is no physical paper contrast or printed content
    if (Math.abs(insideMeanLum - outsideMeanLum) < 5 && contrastRatio < 0.24 && textInkRatio < 0.02) {
      return { score: -1, hasBlackBorder: false };
    }
    if (contrastRatio < 0.14 && edgeSupportRatio < 0.42 && !isWhiteOnWhiteCandidate) {
      return { score: -1, hasBlackBorder: false };
    }
    // Reject quads whose outer perimeter is mostly colored desk/mat instead of white paper edge
    if (rimPlasticRatio >= 0.34 && rimWhiteRatio < 0.42) {
      return { score: -1, hasBlackBorder: false };
    }
  } else {
    if (whiteRatio < 0.24 && textInkRatio < 0.06) return { score: -1, hasBlackBorder: false };
    if (tintedRatio > 0.46 && textInkRatio < 0.06 && whiteRatio < 0.32) {
      return { score: -1, hasBlackBorder: false };
    }
    // Strictly reject outer lamination sleeves / green mats / colored plastic borders on NID cards
    if (rimPlasticRatio >= 0.22 && rimWhiteRatio < 0.52 && blackBorderSides < 3) {
      return { score: -1, hasBlackBorder: false };
    }
  }

  const effectiveEdgeRatio = isWhiteOnWhiteCandidate
    ? Math.max(edgeSupportRatio, faintSupportRatio * 0.85)
    : edgeSupportRatio;
  const edgeSupportScore = effectiveEdgeRatio * 46;
  const contrastScore = contrastRatio * 16;
  const rectScore = Math.min(1, rectFill / 0.88) * 14;
  const whitePaperScore = Math.min(1, whiteRatio / 0.58) * (isDoc ? 20 : 24);
  const hasBlackBorder =
    !isDoc &&
    blackBorderSides >= 3 &&
    blackBorderHitsTotal >= 18 &&
    rimPlasticRatio < 0.28 &&
    whiteRatio >= 0.24;

  // Empty surfaces or blank desk patches without an ID border or printed ID details must not lock as an NID card
  if (!isDoc && !hasBlackBorder && (textInkRatio < 0.035 || whiteRatio < 0.28 || contrastRatio < 0.2)) {
    return { score: -1, hasBlackBorder: false };
  }

  let surfaceBonus = 0;
  let cleanRimBonus = 0;
  if (isDoc) {
    // Reward crisp sharp physical paper corners where both meeting edges show gradient peaks against outer surface
    let sharpCornerHits = 0;
    for (let i = 0; i < 4; i++) {
      const curr = quad[i];
      const prev = quad[(i + 3) % 4];
      const next = quad[(i + 1) % 4];
      const checkLeg = (other: Point2D) => {
        let bestLegG = 0;
        for (const t of [0.06, 0.14, 0.22]) {
          const lx = Math.round((curr.x + (other.x - curr.x) * t) * (w - 1));
          const ly = Math.round((curr.y + (other.y - curr.y) * t) * (h - 1));
          for (let oy = -1; oy <= 1; oy++) {
            for (let ox = -1; ox <= 1; ox++) {
              const px = lx + ox;
              const py = ly + oy;
              if (px >= 1 && px < w - 1 && py >= 1 && py < h - 1) {
                const g = gradVec[py * w + px];
                if (g > bestLegG) bestLegG = g;
              }
            }
          }
        }
        return bestLegG >= 10;
      };
      if (checkLeg(prev) && checkLeg(next)) sharpCornerHits++;
    }

    // Penalize quads whose edge stops early on an interior dark/colored banner while paper/design continues outward
    let clippedBannerPenalty = 0;
    for (let e = 0; e < 4; e++) {
      const a = quad[e];
      const b = quad[(e + 1) % 4];
      const prevA = quad[(e + 3) % 4];
      const nextB = quad[(e + 2) % 4];
      const { nx, ny } = pixelEdgeOutwardNormal(a, b, cx, cy, w, h);
      const dax = (a.x - prevA.x) * (w - 1);
      const day = (a.y - prevA.y) * (h - 1);
      const dbx = (b.x - nextB.x) * (w - 1);
      const dby = (b.y - nextB.y) * (h - 1);
      const daP = dax * nx + day * ny;
      const dbP = dbx * nx + dby * ny;
      if (daP <= 0.2 || dbP <= 0.2) continue;

      let midBandDistinct = 0;
      let sawPrintedBand = false;
      let farWhiteAfterBand = false;
      for (const distOut of [5, 10, 16, 22]) {
        const lx = a.x * (w - 1) + (dax / daP) * distOut;
        const ly = a.y * (h - 1) + (day / daP) * distOut;
        const rx = b.x * (w - 1) + (dbx / dbP) * distOut;
        const ry = b.y * (h - 1) + (dby / dbP) * distOut;
        if (lx < 2 || lx > w - 3 || ly < 2 || ly > h - 3 || rx < 2 || rx > w - 3 || ry < 2 || ry > h - 3) continue;
        const spanLen = Math.hypot(rx - lx, ry - ly) || 1;
        const tx = (rx - lx) / spanLen;
        const ty = (ry - ly) / spanLen;
        const mx = Math.round((lx + rx) * 0.5);
        const my = Math.round((ly + ry) * 0.5);
        const flx = Math.max(0, Math.min(w - 1, Math.round(lx - tx * 7)));
        const fly = Math.max(0, Math.min(h - 1, Math.round(ly - ty * 7)));
        const frx = Math.max(0, Math.min(w - 1, Math.round(rx + tx * 7)));
        const fry = Math.max(0, Math.min(h - 1, Math.round(ry + ty * 7)));
        const mi = my * w + mx;
        const fli = fly * w + flx;
        const fri = fry * w + frx;
        const avgFlR = (sR[fli] + sR[fri]) * 0.5;
        const avgFlG = (sG[fli] + sG[fri]) * 0.5;
        const avgFlB = (sB[fli] + sB[fri]) * 0.5;
        const diff =
          (Math.abs(sR[mi] - avgFlR) + Math.abs(sG[mi] - avgFlG) + Math.abs(sB[mi] - avgFlB)) * 0.3333;
        if (diff >= 15 && (sLum[mi] < Math.max(126, interiorMeanLum - 30) || chromaArr[mi] >= 18)) {
          midBandDistinct++;
          sawPrintedBand = true;
        }
        if (sawPrintedBand && distOut >= 10 && chromaArr[mi] <= 26 && sLum[mi] >= Math.max(132, interiorMeanLum - 22)) {
          farWhiteAfterBand = true;
        }
      }
      if (farWhiteAfterBand || midBandDistinct >= 2) {
        clippedBannerPenalty -= 34;
      }
    }

    // Favor the full outer paper sheet (larger area, encloses text cleanly, sharp outer corners) over clipped sub-regions
    const areaScore = Math.min(1, area / 0.62) * 26;
    const brighterBonus = Math.max(-14, Math.min(14, (insideMeanLum - outsideMeanLum) * 0.32));
    const textPresenceBonus = textInkRatio >= 0.015 ? Math.min(10, textInkRatio * 80) : 0;
    const innerBoxPenalty = outsideWhiteRatio >= 0.55 && insideMeanLum < outsideMeanLum + 2 ? -8 : 0;
    const cornerBonus = sharpCornerHits * 3.5;
    const rimBgPenalty = rimPlasticRatio >= 0.12 ? -Math.min(36, rimPlasticRatio * 68) : 0;
    surfaceBonus = areaScore + brighterBonus + textPresenceBonus + innerBoxPenalty + cornerBonus + clippedBannerPenalty + rimBgPenalty;
    cleanRimBonus = rimWhiteRatio >= 0.56 && rimPlasticRatio <= 0.08 ? 16 : rimWhiteRatio >= 0.42 ? 8 : 0;
  } else {
    const textInkScore = Math.min(1, textInkRatio / 0.14) * 16;
    const borderBonus = hasBlackBorder ? (blackBorderSides === 4 ? 38 : 22) : 0;
    surfaceBonus = textInkScore + borderBonus;
    cleanRimBonus =
      rimWhiteRatio >= 0.54 && rimPlasticRatio <= 0.14 && (textInkRatio >= 0.03 || hasBlackBorder)
        ? 16
        : rimPlasticRatio >= 0.14
          ? -Math.min(60, rimPlasticRatio * 95)
          : 0;
  }

  // Aspect ratio alignment check (supports A4, Letter, Receipts, Folded halves, Notebooks)
  const sz = quadPixelSize(quad, w, h);
  const longSide = Math.max(sz.width, sz.height);
  const shortSide = Math.max(1, Math.min(sz.width, sz.height));
  const aspect = longSide / shortSide;

  let aspectScore = 0;
  if (!isDoc) {
    const diff = Math.abs(aspect - 1.586);
    if (diff <= 0.35) aspectScore = 14 - diff * 18;
    else if (diff <= 0.7) aspectScore = 6 - diff * 6;
    else aspectScore = -12;
  } else {
    const diff = Math.abs(aspect - 1.414);
    if (aspect >= 1.0 && aspect <= 2.75) aspectScore = Math.max(6, 14 - diff * 9);
    else aspectScore = -8;
  }

  const giantPenalty = area > 0.965 ? -10 : 0;

  return {
    score:
      edgeSupportScore +
      contrastScore +
      rectScore +
      whitePaperScore +
      surfaceBonus +
      cleanRimBonus +
      aspectScore +
      giantPenalty,
    hasBlackBorder,
  };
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
  mode: 'nid' | 'document' = 'document',
  frameW = 1,
  frameH = 1
): PerspectiveAssessment {
  const area = quadArea(quad);
  const minArea = mode === 'nid' ? 0.05 : 0.08;
  const maxArea = mode === 'nid' ? 0.96 : 0.97;
  const sizeOk = area >= minArea && area <= maxArea;

  // Allow close-range full pages right near frame borders while still catching genuinely cut-off edges
  const edgeMargin = mode === 'nid' ? 0.01 : 0.008;
  const placementOk = quad.every(
    (p) => p.x >= edgeMargin && p.x <= 1 - edgeMargin && p.y >= edgeMargin && p.y <= 1 - edgeMargin
  );

  // Measure side lengths and corner cosines in true frame pixel aspect ratio
  const fw = Math.max(1e-4, frameW);
  const fh = Math.max(1e-4, frameH);
  const minDim = Math.min(fw, fh);
  const topW = Math.hypot((quad[1].x - quad[0].x) * fw, (quad[1].y - quad[0].y) * fh);
  const botW = Math.hypot((quad[2].x - quad[3].x) * fw, (quad[2].y - quad[3].y) * fh);
  const leftH = Math.hypot((quad[3].x - quad[0].x) * fw, (quad[3].y - quad[0].y) * fh);
  const rightH = Math.hypot((quad[2].x - quad[1].x) * fw, (quad[2].y - quad[1].y) * fh);

  const widthSym = Math.min(topW, botW) / Math.max(1e-4, Math.max(topW, botW));
  const heightSym = Math.min(leftH, rightH) / Math.max(1e-4, Math.max(leftH, rightH));

  let maxCos = 0;
  for (let i = 0; i < 4; i++) {
    const prev = quad[(i + 3) % 4];
    const curr = quad[i];
    const next = quad[(i + 1) % 4];
    const v1x = (prev.x - curr.x) * fw;
    const v1y = (prev.y - curr.y) * fh;
    const v2x = (next.x - curr.x) * fw;
    const v2y = (next.y - curr.y) * fh;
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    if (len1 / minDim < 0.04 || len2 / minDim < 0.04) {
      maxCos = 1;
      break;
    }
    const c = Math.abs((v1x * v2x + v1y * v2y) / (len1 * len2));
    if (c > maxCos) maxCos = c;
  }

  const maxAllowedCos = mode === 'nid' ? 0.44 : 0.54;
  const minSym = mode === 'nid' ? 0.62 : 0.5;
  const angleOk = maxCos <= maxAllowedCos && widthSym >= minSym && heightSym >= minSym;

  if (!placementOk) {
    return {
      ok: false,
      angleOk,
      placementOk: false,
      sizeOk,
      subtitle: mode === 'nid' ? 'Move back — show full card' : 'Move back — show full page',
    };
  }
  if (!sizeOk) {
    return {
      ok: false,
      angleOk,
      placementOk: true,
      sizeOk: false,
      subtitle:
        area < minArea
          ? mode === 'nid'
            ? 'Move closer to the card'
            : 'Move closer to the page'
          : mode === 'nid'
            ? 'Move slightly back — show full card'
            : 'Move slightly back — show full page',
    };
  }
  if (!angleOk) {
    return {
      ok: false,
      angleOk: false,
      placementOk: true,
      sizeOk: true,
      subtitle: mode === 'nid' ? 'Hold camera flatter above card' : 'Hold camera flatter above page',
    };
  }

  return {
    ok: true,
    angleOk: true,
    placementOk: true,
    sizeOk: true,
    subtitle: 'Hold steady...',
  };
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 128;
  values.sort((a, b) => a - b);
  return values[values.length >> 1];
}

export interface DetectedQuadResult {
  quad: QuadPoints;
  score: number;
  hasBlackBorder: boolean;
}

function expandNidQuadToWhiteMargin(
  quad: QuadPoints,
  sR: Uint8Array,
  sG: Uint8Array,
  sB: Uint8Array,
  sLum: Uint8Array,
  chromaArr: Uint8Array,
  w: number,
  h: number
): QuadPoints {
  const clampPt = (pt: Point2D): Point2D => ({
    x: Math.max(0.008, Math.min(0.992, pt.x)),
    y: Math.max(0.008, Math.min(0.992, pt.y)),
  });
  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) * 0.25;
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) * 0.25;
  const lines: Array<{ a: number; b: number; c: number } | null> = [];
  const maxOut = Math.max(6, Math.min(14, Math.round(Math.min(w, h) * 0.04)));

  for (let e = 0; e < 4; e++) {
    const a = quad[e];
    const b = quad[(e + 1) % 4];
    const { nx, ny } = pixelEdgeOutwardNormal(a, b, cx, cy, w, h);
    const shifts: number[] = [];
    const samples = 16;
    for (let s = 1; s <= samples; s++) {
      const t = 0.08 + (0.84 * (s - 1)) / (samples - 1);
      const bx0 = (a.x + (b.x - a.x) * t) * (w - 1);
      const by0 = (a.y + (b.y - a.y) * t) * (h - 1);
      // Anchor on opaque white card paper just inside the border so frosted/milky gray plastic is never included
      let refLum = 0;
      let refChroma = 32;
      for (const inD of [2, 3, 4]) {
        const ix = Math.round(bx0 - nx * inD);
        const iy = Math.round(by0 - ny * inD);
        if (ix >= 0 && ix < w && iy >= 0 && iy < h) {
          const ii = iy * w + ix;
          if (chromaArr[ii] <= 38 && sLum[ii] > refLum) {
            refLum = sLum[ii];
            refChroma = chromaArr[ii];
          }
        }
      }
      const minMarginLum = Math.max(122, refLum > 140 ? refLum - 26 : 122);
      const maxMarginChroma = Math.min(30, refLum > 140 ? refChroma + 14 : 30);
      let whiteReach = 2.2;
      for (let d = 1; d <= maxOut; d++) {
        const px = Math.round(bx0 + nx * d);
        const py = Math.round(by0 + ny * d);
        if (px < 1 || px >= w - 1 || py < 1 || py >= h - 1) break;
        const idx = py * w + px;
        const greenTint = sG[idx] - Math.max(sR[idx], sB[idx]) >= 9;
        const isNeutralWhite = sLum[idx] >= minMarginLum && chromaArr[idx] <= maxMarginChroma && !greenTint;
        if (isNeutralWhite) {
          whiteReach = d;
        } else if (d >= 3) {
          break;
        }
      }
      shifts.push(whiteReach);
    }
    const shift = Math.max(2.2, Math.min(maxOut - 1, medianOf(shifts)));
    const dxN = (nx * shift) / Math.max(1, w - 1);
    const dyN = (ny * shift) / Math.max(1, h - 1);
    lines.push(lineFromTwoPoints({ x: a.x + dxN, y: a.y + dyN }, { x: b.x + dxN, y: b.y + dyN }));
  }

  if (lines[0] && lines[1] && lines[2] && lines[3]) {
    const cTL = intersectLines(lines[3], lines[0]);
    const cTR = intersectLines(lines[0], lines[1]);
    const cBR = intersectLines(lines[1], lines[2]);
    const cBL = intersectLines(lines[2], lines[3]);
    if (cTL && cTR && cBR && cBL) {
      const expanded: QuadPoints = [clampPt(cTL), clampPt(cTR), clampPt(cBR), clampPt(cBL)];
      if (isConvexQuad(expanded) && hasValidCornerAngles(expanded, w, h) && quadArea(expanded) <= 0.96) {
        return expanded;
      }
    }
  }
  return quad;
}

function tightenNidQuadAroundBlackBorder(
  quad: QuadPoints,
  rgba: Uint8ClampedArray,
  lumRaw: Uint8Array,
  w: number,
  h: number
): QuadPoints {
  const clampPt = (pt: Point2D): Point2D => ({
    x: Math.max(0.008, Math.min(0.992, pt.x)),
    y: Math.max(0.008, Math.min(0.992, pt.y)),
  });
  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) * 0.25;
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) * 0.25;
  const edgeLines: Array<{ a: number; b: number; c: number } | null> = [];
  let borderSides = 0;
  const sxScale = Math.max(1, w - 1);
  const syScale = Math.max(1, h - 1);

  const rawSatAndGreen = (idx: number) => {
    const p4 = idx * 4;
    const r = rgba[p4];
    const g = rgba[p4 + 1];
    const b = rgba[p4 + 2];
    return {
      sat: Math.max(r, g, b) - Math.min(r, g, b),
      green: g - Math.max(r, b),
    };
  };

  for (let e = 0; e < 4; e++) {
    const a = quad[e];
    const b = quad[(e + 1) % 4];
    const oppA = quad[(e + 2) % 4];
    const oppB = quad[(e + 3) % 4];
    const spanPx = Math.hypot(
      ((oppA.x + oppB.x) * 0.5 - (a.x + b.x) * 0.5) * w,
      ((oppA.y + oppB.y) * 0.5 - (a.y + b.y) * 0.5) * h
    );
    const startD = -Math.max(5, Math.min(12, Math.round(spanPx * 0.08)));
    const maxScan = Math.max(10, Math.min(22, Math.round(spanPx * 0.095)));
    const maxOutMargin = Math.max(5, Math.min(14, Math.round(spanPx * 0.048)));
    const { nx, ny } = pixelEdgeOutwardNormal(a, b, cx, cy, w, h);

    // Collect outermost thin printed black-border pixels along each perpendicular ray (in pixel space)
    const hits: Array<{ px: number; py: number; d: number; s: number }> = [];
    const samples = 28;
    for (let s = 0; s < samples; s++) {
      const t = 0.07 + (0.86 * s) / (samples - 1);
      const bx0 = (a.x + (b.x - a.x) * t) * sxScale;
      const by0 = (a.y + (b.y - a.y) * t) * syScale;

      // Stop once we have walked well inside opaque white card paper so inner dividers/barcodes never win
      let neutralWhiteSeen = 0;
      const maxWhiteDepth = Math.max(6, Math.round(spanPx * 0.045));
      for (let d = startD; d <= maxScan; d++) {
        const px = Math.round(bx0 - nx * d);
        const py = Math.round(by0 - ny * d);
        if (px < 1 || px >= w - 1 || py < 1 || py >= h - 1) continue;
        const idx = py * w + px;
        let lr = lumRaw[idx];
        const sg = rawSatAndGreen(idx);
        if (lr >= 136 && sg.sat <= 34 && sg.green < 11) {
          // Only count opaque white pixels strictly inside the quad (d >= 0) so frosted gray pouches outside never abort the scan
          if (d >= 0) {
            neutralWhiteSeen++;
            if (neutralWhiteSeen >= maxWhiteDepth) break;
          }
          continue;
        }
        if (lr > 158) continue;
        if (sg.sat > 44 || sg.green >= 14) continue;

        // Center on the darkest pixel if the anti-aliased line spans 2 pixels
        let bestD = d;
        const nxPx = Math.round(bx0 - nx * (d + 1));
        const nxPy = Math.round(by0 - ny * (d + 1));
        if (nxPx >= 1 && nxPx < w - 1 && nxPy >= 1 && nxPy < h - 1) {
          const nIdx = nxPy * w + nxPx;
          if (lumRaw[nIdx] < lr - 4) {
            const nSg = rawSatAndGreen(nIdx);
            if (nSg.sat <= 44 && nSg.green < 14) {
              bestD = d + 1;
              lr = lumRaw[nIdx];
            }
          }
        }

        // Verify bright neutral white paper sits 1..3px inward (prevents latching onto dark desks/keyboards)
        let bestInLum = 0;
        for (const step of [1, 2, 3]) {
          const ix = Math.round(bx0 - nx * (bestD + step));
          const iy = Math.round(by0 - ny * (bestD + step));
          if (ix < 0 || ix >= w || iy < 0 || iy >= h) break;
          const ii = iy * w + ix;
          const iSg = rawSatAndGreen(ii);
          if (iSg.sat <= 40 && iSg.green < 12 && lumRaw[ii] > bestInLum) {
            bestInLum = lumRaw[ii];
          }
        }
        if (bestInLum < 126 || bestInLum - lr < 28) continue;

        // Verify the border is a thin dip (brighter narrow white margin outside, or flush-cut edge on dark desk)
        let bestOutLum = 0;
        for (const step of [1, 2, 3]) {
          const ox = Math.round(bx0 - nx * (bestD - step));
          const oy = Math.round(by0 - ny * (bestD - step));
          if (ox < 0 || ox >= w || oy < 0 || oy >= h) break;
          const oi = oy * w + ox;
          if (lumRaw[oi] > bestOutLum) bestOutLum = lumRaw[oi];
        }
        const isThinLine = bestOutLum >= 105 && bestOutLum - lr >= 14;
        const isFlushDarkEdge = lr < 95 && bestInLum - lr >= 60 && bestOutLum < 115;
        if (!isThinLine && !isFlushDarkEdge) continue;

        hits.push({
          px: bx0 - nx * bestD,
          py: by0 - ny * bestD,
          d: bestD,
          s,
        });
        break;
      }
    }

    // 2-point RANSAC in pixel space so a few missed rays/text hits cannot tilt the fitted border line
    let fitted: { a: number; b: number; c: number } | null = null;
    if (hits.length >= 9) {
      const tolPx = Math.max(1.8, Math.min(2.6, Math.min(w, h) * 0.008));
      let bestInliers: typeof hits = [];
      let bestScore = -Infinity;

      for (let i = 0; i < hits.length; i++) {
        for (let j = i + 1; j < hits.length; j++) {
          if (hits[j].s - hits[i].s < 4) continue;
          const dx = hits[j].px - hits[i].px;
          const dy = hits[j].py - hits[i].py;
          const len = Math.hypot(dx, dy);
          if (len < 12) continue;
          // Unit normal of candidate line in pixel space
          const la = -dy / len;
          const lb = dx / len;
          // Must stay within ~20 deg of the initial edge orientation
          if (Math.abs(la * nx + lb * ny) < 0.94) continue;
          const lc = -(la * hits[i].px + lb * hits[i].py);

          const inliers: typeof hits = [];
          let dSum = 0;
          for (let k = 0; k < hits.length; k++) {
            const dist = Math.abs(la * hits[k].px + lb * hits[k].py + lc);
            if (dist <= tolPx) {
              inliers.push(hits[k]);
              dSum += hits[k].d;
            }
          }
          if (inliers.length < 8) continue;
          // Prefer most inliers; break ties toward outermost (smallest d) so true border beats inner barcode
          const meanD = dSum / inliers.length;
          const candScore = inliers.length * 10 - meanD * 0.35;
          if (candScore > bestScore) {
            bestScore = candScore;
            bestInliers = inliers;
          }
        }
      }

      if (bestInliers.length >= 9) {
        const pxLine = fitLine(bestInliers.map((pt) => ({ x: pt.px, y: pt.py })));
        if (pxLine) {
          // Ensure pxLine normal points outward (same direction as nx, ny)
          let la = pxLine.a;
          let lb = pxLine.b;
          let lc = pxLine.c;
          if (la * nx + lb * ny < 0) {
            la = -la;
            lb = -lb;
            lc = -lc;
          }

          // Walk outward from the exact border across the narrow white card margin, stopping before frosted plastic/mat/desk
          const keepOuts: number[] = [];
          for (const pt of bestInliers) {
            let innerLum = 0;
            for (const id of [2, 3, 4]) {
              const ix = Math.round(pt.px - la * id);
              const iy = Math.round(pt.py - lb * id);
              if (ix >= 0 && ix < w && iy >= 0 && iy < h) {
                const ii = iy * w + ix;
                const iSg = rawSatAndGreen(ii);
                if (iSg.sat <= 38 && iSg.green < 11 && lumRaw[ii] > innerLum) innerLum = lumRaw[ii];
              }
            }
            const minOutLum = Math.max(128, innerLum > 148 ? innerLum - 24 : 128);
            let keepOut = 2.0;
            for (let od = 1; od <= maxOutMargin; od++) {
              const ox = Math.round(pt.px + la * od);
              const oy = Math.round(pt.py + lb * od);
              if (ox < 1 || ox >= w - 1 || oy < 1 || oy >= h - 1) break;
              const oi = oy * w + ox;
              const oSg = rawSatAndGreen(oi);
              if (lumRaw[oi] >= minOutLum && oSg.sat <= 30 && oSg.green < 9) {
                keepOut = od + 0.5;
              } else if (od >= 2) {
                break;
              }
            }
            keepOuts.push(Math.min(maxOutMargin, keepOut));
          }
          const shiftPx = Math.max(3.5, Math.min(maxOutMargin, medianOf(keepOuts) + 1.0));
          // Shift outward: la*(x + la*shift) + lb*(y + lb*shift) + lc' = 0 => lc' = lc - shift
          const shiftedC = lc - shiftPx;
          fitted = { a: la * sxScale, b: lb * syScale, c: shiftedC };
          borderSides++;
        }
      }
    }
    edgeLines.push(fitted ?? lineFromTwoPoints(a, b));
  }

  if (borderSides >= 2 && edgeLines[0] && edgeLines[1] && edgeLines[2] && edgeLines[3]) {
    const cTL = intersectLines(edgeLines[3], edgeLines[0]);
    const cTR = intersectLines(edgeLines[0], edgeLines[1]);
    const cBR = intersectLines(edgeLines[1], edgeLines[2]);
    const cBL = intersectLines(edgeLines[2], edgeLines[3]);
    if (cTL && cTR && cBR && cBL) {
      const next: QuadPoints = [clampPt(cTL), clampPt(cTR), clampPt(cBR), clampPt(cBL)];
      const origArea = quadArea(quad);
      const nextArea = quadArea(next);
      if (
        isConvexQuad(next) &&
        hasValidCornerAngles(next, w, h) &&
        nextArea >= origArea * 0.62 &&
        nextArea <= Math.min(0.96, origArea * 1.24)
      ) {
        return next;
      }
    }
  }
  return quad;
}

/**
 * Multi-pass surface-normalized document/ID quad detector with fast white-paper-first early exit
 * and dedicated thin-black-border detection for laminated ID cards.
 */
export function detectDocumentQuad(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  mode: 'nid' | 'document' = 'document'
): QuadPoints | null {
  return detectDocumentQuadDetailed(rgba, w, h, mode)?.quad ?? null;
}

export function detectDocumentQuadDetailed(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  mode: 'nid' | 'document' = 'document'
): DetectedQuadResult | null {
  const n = w * h;
  const rRaw = new Uint8Array(n);
  const gRaw = new Uint8Array(n);
  const bRaw = new Uint8Array(n);
  const lumRaw = new Uint8Array(n);
  const whiteScore = new Uint8Array(n);
  const chromaArr = new Uint8Array(n);
  const hist = new Int32Array(256);

  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    rRaw[i] = r;
    gRaw[i] = g;
    bRaw[i] = b;
    const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
    const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
    const chroma = maxC - minC;
    const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    lumRaw[i] = lum;
    chromaArr[i] = chroma;
    const ws = Math.max(0, Math.min(255, Math.round(minC - 0.85 * chroma)));
    whiteScore[i] = ws;
    hist[ws]++;
  }

  // Pass 0: Light 3x3 Gaussian denoise for clean table textures & crisp edges
  const sR = new Uint8Array(n);
  const sG = new Uint8Array(n);
  const sB = new Uint8Array(n);
  const sLum = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    const ym = y > 0 ? y - 1 : 0;
    const yp = y < h - 1 ? y + 1 : h - 1;
    for (let x = 0; x < w; x++) {
      const xm = x > 0 ? x - 1 : 0;
      const xp = x < w - 1 ? x + 1 : w - 1;
      const i = y * w + x;
      const i00 = ym * w + xm, i10 = ym * w + x, i20 = ym * w + xp;
      const i01 = y * w + xm,  i11 = i,          i21 = y * w + xp;
      const i02 = yp * w + xm, i12 = yp * w + x, i22 = yp * w + xp;

      sR[i] = (rRaw[i00] + 2 * rRaw[i10] + rRaw[i20] + 2 * rRaw[i01] + 4 * rRaw[i11] + 2 * rRaw[i21] + rRaw[i02] + 2 * rRaw[i12] + rRaw[i22]) >> 4;
      sG[i] = (gRaw[i00] + 2 * gRaw[i10] + gRaw[i20] + 2 * gRaw[i01] + 4 * gRaw[i11] + 2 * gRaw[i21] + gRaw[i02] + 2 * gRaw[i12] + gRaw[i22]) >> 4;
      sB[i] = (bRaw[i00] + 2 * bRaw[i10] + bRaw[i20] + 2 * bRaw[i01] + 4 * bRaw[i11] + 2 * bRaw[i21] + bRaw[i02] + 2 * bRaw[i12] + bRaw[i22]) >> 4;
      sLum[i] = (lumRaw[i00] + 2 * lumRaw[i10] + lumRaw[i20] + 2 * lumRaw[i01] + 4 * lumRaw[i11] + 2 * lumRaw[i21] + lumRaw[i02] + 2 * lumRaw[i12] + lumRaw[i22]) >> 4;
    }
  }

  // Vector Sobel gradient on smoothed RGB + Luma (catches both bright/white seams and isoluminant colored borders)
  const gradVec = new Uint8Array(n);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      const tl = i - w - 1, t = i - w, tr = i - w + 1;
      const l = i - 1,                 r = i + 1;
      const bl = i + w - 1, b = i + w, br = i + w + 1;

      const gxR = Math.abs(-sR[tl] + sR[tr] - 2 * sR[l] + 2 * sR[r] - sR[bl] + sR[br]);
      const gyR = Math.abs(-sR[tl] - 2 * sR[t] - sR[tr] + sR[bl] + 2 * sR[b] + sR[br]);
      const gxG = Math.abs(-sG[tl] + sG[tr] - 2 * sG[l] + 2 * sG[r] - sG[bl] + sG[br]);
      const gyG = Math.abs(-sG[tl] - 2 * sG[t] - sG[tr] + sG[bl] + 2 * sG[b] + sG[br]);
      const gxB = Math.abs(-sB[tl] + sB[tr] - 2 * sB[l] + 2 * sB[r] - sB[bl] + sB[br]);
      const gyB = Math.abs(-sB[tl] - 2 * sB[t] - sB[tr] + sB[bl] + 2 * sB[b] + sB[br]);

      const mag = Math.max(gxR + gyR, gxG + gyG, gxB + gyB) * 0.25;
      gradVec[i] = mag > 255 ? 255 : Math.round(mag);
    }
  }

  // Sample outermost 2% frame rim for desk color so close-range paper filling 92-96% stays cleanly separated
  const bandX = Math.max(2, Math.floor(w * 0.025));
  const bandY = Math.max(2, Math.floor(h * 0.025));
  const topR: number[] = [], topG: number[] = [], topB: number[] = [], topL: number[] = [];
  const botR: number[] = [], botG: number[] = [], botB: number[] = [], botL: number[] = [];
  const lftR: number[] = [], lftG: number[] = [], lftB: number[] = [], lftL: number[] = [];
  const rgtR: number[] = [], rgtG: number[] = [], rgtB: number[] = [], rgtL: number[] = [];
  const allBorderScores: number[] = [];

  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      const i = y * w + x;
      if (y < bandY) {
        topR.push(sR[i]); topG.push(sG[i]); topB.push(sB[i]); topL.push(sLum[i]);
        allBorderScores.push(whiteScore[i]);
      } else if (y >= h - bandY) {
        botR.push(sR[i]); botG.push(sG[i]); botB.push(sB[i]); botL.push(sLum[i]);
        allBorderScores.push(whiteScore[i]);
      } else if (x < bandX) {
        lftR.push(sR[i]); lftG.push(sG[i]); lftB.push(sB[i]); lftL.push(sLum[i]);
        allBorderScores.push(whiteScore[i]);
      } else if (x >= w - bandX) {
        rgtR.push(sR[i]); rgtG.push(sG[i]); rgtB.push(sB[i]); rgtL.push(sLum[i]);
        allBorderScores.push(whiteScore[i]);
      }
    }
  }

  const mTopR = medianOf(topR), mTopG = medianOf(topG), mTopB = medianOf(topB), mTopL = medianOf(topL);
  const mBotR = medianOf(botR), mBotG = medianOf(botG), mBotB = medianOf(botB), mBotL = medianOf(botL);
  const mLftR = medianOf(lftR), mLftG = medianOf(lftG), mLftB = medianOf(lftB), mLftL = medianOf(lftL);
  const mRgtR = medianOf(rgtR), mRgtG = medianOf(rgtG), mRgtB = medianOf(rgtB), mRgtL = medianOf(rgtL);

  const avgBorderLum = (mTopL + mBotL + mLftL + mRgtL) * 0.25;
  const avgBorderScore = medianOf(allBorderScores);
  const isLightOrWhiteDesk = avgBorderLum >= 135;
  const otsu = otsuThreshold(hist, n);

  let bestQuad: QuadPoints | null = null;
  let bestScore = mode === 'nid' ? 60 : 66; // Strict minimum ensures empty desks/walls/colored objects never lock
  let bestHasBlackBorder = false;

  const evaluateCandidates = (found: MaskCandidate[], expandNid = false) => {
    for (const rawCand of found) {
      const variants: MaskCandidate[] = [];
      if (expandNid) {
        variants.push({
          quad: expandNidQuadToWhiteMargin(rawCand.quad, sR, sG, sB, sLum, chromaArr, w, h),
          rectFill: rawCand.rectFill,
        });
      } else {
        variants.push(rawCand);
        if (mode === 'document') {
          const expanded = expandQuadAcrossPrintedBands(
            rawCand.quad,
            gradVec,
            sR,
            sG,
            sB,
            sLum,
            chromaArr,
            w,
            h
          );
          if (expanded !== rawCand.quad) {
            const alignedExpanded = gradVec ? snapQuadToPeakEdges(expanded, gradVec, w, h, 2) : expanded;
            variants.push({ quad: alignedExpanded, rectFill: Math.max(rawCand.rectFill, 0.8) });
          }
        }
      }
      for (const cand of variants) {
        const res = scoreQuadCandidate(cand, gradVec, sR, sG, sB, sLum, lumRaw, chromaArr, w, h, mode);
        if (res.score > bestScore) {
          bestScore = res.score;
          bestQuad = cand.quad;
          bestHasBlackBorder = res.hasBlackBorder;
        }
      }
    }
  };

  const collect = (mask: Uint8Array, expandNid = false) => {
    evaluateCandidates(extractQuadsFromBinaryMask(mask, w, h, rgba, gradVec, mode), expandNid);
  };

  const runWhitePaperPass = () => {
    const whiteTextBase = new Uint8Array(n);
    const maxChroma = mode === 'nid' ? 36 : 42;
    const minLum = mode === 'nid' ? 108 : 108;
    const avgDeskR = (mTopR + mBotR + mLftR + mRgtR) * 0.25;
    const avgDeskG = (mTopG + mBotG + mLftG + mRgtG) * 0.25;
    const avgDeskB = (mTopB + mBotB + mLftB + mRgtB) * 0.25;
    const relPaperLum = isLightOrWhiteDesk ? 999 : Math.max(104, Math.round(avgBorderLum + 22));
    for (let i = 0; i < n; i++) {
      const maxC = Math.max(sR[i], sG[i], sB[i], 1);
      const hsvSat = chromaArr[i] / maxC;
      const greenTint = mode === 'nid' && sG[i] - Math.max(sR[i], sB[i]) >= 10;
      if (greenTint) continue;

      const isPureNeutralWhite = sLum[i] >= minLum && chromaArr[i] <= maxChroma && hsvSat <= 0.22;
      const isWarmWhitePaper =
        mode === 'document' &&
        sLum[i] >= 118 &&
        hsvSat <= 0.28 &&
        chromaArr[i] <= 52 &&
        sB[i] >= sR[i] * 0.66 &&
        sR[i] >= sG[i] - 2 &&
        sG[i] >= sB[i] - 5 &&
        sR[i] - sG[i] <= 26;
      const isPaperColor = isPureNeutralWhite || isWarmWhitePaper;
      if (!isPaperColor) continue;

      if (isLightOrWhiteDesk) {
        if (whiteScore[i] >= 62 && sLum[i] >= 122) whiteTextBase[i] = 1;
      } else {
        const deskDiff =
          (Math.abs(sR[i] - avgDeskR) + Math.abs(sG[i] - avgDeskG) + Math.abs(sB[i] - avgDeskB)) * 0.3333;
        if (sLum[i] >= relPaperLum || deskDiff >= 26) {
          whiteTextBase[i] = 1;
        }
      }
    }
    const whiteTextMask = new Uint8Array(whiteTextBase);
    for (let y = 4; y < h - 4; y++) {
      const row = y * w;
      for (let x = 4; x < w - 4; x++) {
        const i = row + x;
        if (whiteTextBase[i]) continue;
        // Bridge dark printed text, headings, and borders enclosed between neutral paper regions
        if (sLum[i] < 156 && chromaArr[i] <= 46) {
          if (
            (whiteTextBase[i - 2] && whiteTextBase[i + 2]) ||
            (whiteTextBase[i - 4] && whiteTextBase[i + 4]) ||
            (whiteTextBase[i - 2 * w] && whiteTextBase[i + 2 * w]) ||
            (whiteTextBase[i - 4 * w] && whiteTextBase[i + 4 * w])
          ) {
            whiteTextMask[i] = 1;
          }
        }
      }
    }
    collect(whiteTextMask);
  };

  const runSurfaceSubtractionPass = () => {
    const surfMask = new Uint8Array(n);
    const colorDeltaThresh = mode === 'nid' ? 20 : 22;
    for (let y = 0; y < h; y++) {
      const ty = y / Math.max(1, h - 1);
      const vR = mTopR + (mBotR - mTopR) * ty;
      const vG = mTopG + (mBotG - mTopG) * ty;
      const vB = mTopB + (mBotB - mTopB) * ty;
      const vL = mTopL + (mBotL - mTopL) * ty;
      for (let x = 0; x < w; x++) {
        const tx = x / Math.max(1, w - 1);
        const hR = mLftR + (mRgtR - mLftR) * tx;
        const hG = mLftG + (mRgtG - mLftG) * tx;
        const hB = mLftB + (mRgtB - mLftB) * tx;
        const hL = mLftL + (mRgtL - mLftL) * tx;

        const bgR = (vR + hR) * 0.5;
        const bgG = (vG + hG) * 0.5;
        const bgB = (vB + hB) * 0.5;
        const bgL = (vL + hL) * 0.5;

        const i = y * w + x;
        const maxC = Math.max(sR[i], sG[i], sB[i], 1);
        const hsvSat = chromaArr[i] / maxC;
        const isPaperOrInk = (hsvSat <= 0.28 && sLum[i] >= 104) || (sLum[i] < 140 && hsvSat <= 0.25);
        if (!isPaperOrInk) continue;
        const colorDiff =
          (Math.abs(sR[i] - bgR) + Math.abs(sG[i] - bgG) + Math.abs(sB[i] - bgB)) * 0.3333;
        const lumDiff = sLum[i] - bgL;
        if (colorDiff >= colorDeltaThresh || lumDiff >= 22) {
          surfMask[i] = 1;
        }
      }
    }
    collect(surfMask);
  };

  const runNidBlackBorderPass = () => {
    const darkBarrier = new Uint8Array(n);
    for (let y = 2; y < h - 2; y++) {
      const row = y * w;
      for (let x = 2; x < w - 2; x++) {
        const i = row + x;
        const lr = lumRaw[i];
        if (lr <= 152 && chromaArr[i] <= 42) {
          const nbMax = Math.max(
            lumRaw[i - 1], lumRaw[i + 1], lumRaw[i - w], lumRaw[i + w],
            lumRaw[i - 2], lumRaw[i + 2], lumRaw[i - 2 * w], lumRaw[i + 2 * w]
          );
          if (nbMax >= 130 && nbMax - lr >= 26) {
            darkBarrier[i] = 1;
            darkBarrier[i - 1] = 1;
            darkBarrier[i + 1] = 1;
            darkBarrier[i - w] = 1;
            darkBarrier[i + w] = 1;
          }
        }
      }
    }
    const ext = new Uint8Array(n);
    const q = new Int32Array(n);
    let hd = 0;
    let tl = 0;
    const push = (idx: number) => {
      if (!ext[idx] && !darkBarrier[idx]) {
        ext[idx] = 1;
        q[tl++] = idx;
      }
    };
    for (let x = 0; x < w; x++) {
      push(x);
      push((h - 1) * w + x);
    }
    for (let y = 1; y < h - 1; y++) {
      push(y * w);
      push(y * w + (w - 1));
    }
    while (hd < tl) {
      const curr = q[hd++];
      const cx = curr % w;
      const cy = (curr - cx) / w;
      if (cx > 0) push(curr - 1);
      if (cx < w - 1) push(curr + 1);
      if (cy > 0) push(curr - w);
      if (cy < h - 1) push(curr + w);
    }
    const enclosed = new Uint8Array(n);
    for (let i = 0; i < n; i++) enclosed[i] = ext[i] ? 0 : 1;
    collect(enclosed, true);
  };

  // Fast white-paper-first path for < 1s locking
  if (mode === 'nid') {
    runWhitePaperPass();
    if (!(bestHasBlackBorder && bestScore >= 90)) {
      runNidBlackBorderPass();
    }
  } else {
    runWhitePaperPass();
    if (bestScore < (isLightOrWhiteDesk ? 92 : 84)) {
      runSurfaceSubtractionPass();
    }
  }

  const fastLocked =
    mode === 'nid'
      ? (bestHasBlackBorder && bestScore >= 84) || bestScore >= 90
      : bestScore >= (isLightOrWhiteDesk ? 92 : 84);

  if (!fastLocked) {
    if (mode === 'nid') {
      runSurfaceSubtractionPass();
    } else if (isLightOrWhiteDesk || bestScore < 78) {
      // Catch documents framed by a printed border (even on a white/light desk)
      runNidBlackBorderPass();
    }

    // Strategy 2: Strictly neutral bright paper pass (rejects wood/colored desks/tabletops)
    if (!isLightOrWhiteDesk || avgBorderScore < 138) {
      const strictMask = new Uint8Array(n);
      const strictScoreThresh = Math.max(82, Math.min(200, otsu - 6));
      for (let i = 0; i < n; i++) {
        const maxC = Math.max(sR[i], sG[i], sB[i], 1);
        const hsvSat = chromaArr[i] / maxC;
        const greenTint = mode === 'nid' && sG[i] - Math.max(sR[i], sB[i]) >= 11;
        strictMask[i] =
          !greenTint && whiteScore[i] >= strictScoreThresh && sLum[i] >= 116 && hsvSat <= 0.22 && chromaArr[i] <= 38
            ? 1
            : 0;
      }
      collect(strictMask);
    }

    const skipHeavy =
      mode === 'nid'
        ? bestHasBlackBorder && bestScore >= 86
        : bestScore >= (isLightOrWhiteDesk ? 104 : 88);

    if (!skipHeavy) {
      // Strategy 3: Adaptive Sobel Barrier Flood-Fill (detects ANY document color/fold/pattern & white-on-white seams)
      const edgeThresh = isLightOrWhiteDesk ? 10 : 15;
      const barrier = new Uint8Array(n);
      for (let y = 1; y < h - 1; y++) {
        const row = y * w;
        for (let x = 1; x < w - 1; x++) {
          const i = row + x;
          if (gradVec[i] >= edgeThresh) {
            barrier[i] = 1;
            barrier[i - 1] = 1;
            barrier[i + 1] = 1;
            barrier[i - w] = 1;
            barrier[i + w] = 1;
          }
        }
      }

      const sealedBarrier = new Uint8Array(n);
      for (let y = 1; y < h - 1; y++) {
        const row = y * w;
        for (let x = 1; x < w - 1; x++) {
          const i = row + x;
          if (
            barrier[i] ||
            (barrier[i - 1] && barrier[i + 1]) ||
            (barrier[i - w] && barrier[i + w]) ||
            (barrier[i - w - 1] && barrier[i + w + 1]) ||
            (barrier[i - w + 1] && barrier[i + w - 1])
          ) {
            sealedBarrier[i] = 1;
          }
        }
      }

      const outside = new Uint8Array(n);
      const bfs = new Int32Array(n);
      let head = 0;
      let tail = 0;
      const tryStep = (fromIdx: number, nextIdx: number) => {
        if (outside[nextIdx] || sealedBarrier[nextIdx]) return;
        const stepLumDiff = Math.abs(sLum[nextIdx] - sLum[fromIdx]);
        const stepColorDiff =
          Math.abs(sR[nextIdx] - sR[fromIdx]) +
          Math.abs(sG[nextIdx] - sG[fromIdx]) +
          Math.abs(sB[nextIdx] - sB[fromIdx]);
        if (stepLumDiff <= 13 && stepColorDiff <= 28) {
          outside[nextIdx] = 1;
          bfs[tail++] = nextIdx;
        }
      };

      for (let x = 0; x < w; x++) {
        if (!sealedBarrier[x] && !outside[x]) { outside[x] = 1; bfs[tail++] = x; }
        const bi = (h - 1) * w + x;
        if (!sealedBarrier[bi] && !outside[bi]) { outside[bi] = 1; bfs[tail++] = bi; }
      }
      for (let y = 1; y < h - 1; y++) {
        const li = y * w;
        if (!sealedBarrier[li] && !outside[li]) { outside[li] = 1; bfs[tail++] = li; }
        const ri = y * w + (w - 1);
        if (!sealedBarrier[ri] && !outside[ri]) { outside[ri] = 1; bfs[tail++] = ri; }
      }

      while (head < tail) {
        const curr = bfs[head++];
        const cx = curr % w;
        const cy = (curr - cx) / w;
        if (cx > 0) tryStep(curr, curr - 1);
        if (cx < w - 1) tryStep(curr, curr + 1);
        if (cy > 0) tryStep(curr, curr - w);
        if (cy < h - 1) tryStep(curr, curr + w);
      }

      const enclosedMask = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        enclosedMask[i] = outside[i] ? 0 : 1;
      }
      collect(enclosedMask);

      // Strategy 4: Desk-relative neutral white sheet fallback (excludes colored surfaces & wood grain)
      if (!isLightOrWhiteDesk || avgBorderScore < 145) {
        const relThresh = Math.max(68, Math.min(182, Math.max(otsu - 10, Math.round(avgBorderScore + 18))));
        const warmMask = new Uint8Array(n);
        for (let i = 0; i < n; i++) {
          const maxC = Math.max(sR[i], sG[i], sB[i], 1);
          const hsvSat = chromaArr[i] / maxC;
          if (hsvSat <= 0.25 && chromaArr[i] <= 48 && ((whiteScore[i] >= relThresh && sLum[i] >= 104) || sLum[i] >= avgBorderLum + 26)) {
            warmMask[i] = 1;
          }
        }
        collect(warmMask);
      }

      // Strategy 6: White-on-White Paper Object & Text-Enclosed Rectangular Seam Detector
      if ((isLightOrWhiteDesk || bestScore < 88) && mode === 'document') {
        // 6A. Locate interior printed text/content cluster (works down to close-range full-frame sheets)
        const inkXs: number[] = [];
        const inkYs: number[] = [];
        const padX = Math.max(3, Math.round(w * 0.025));
        const padY = Math.max(3, Math.round(h * 0.025));
        for (let y = padY; y < h - padY; y += 2) {
          const row = y * w;
          for (let x = padX; x < w - padX; x += 2) {
            const i = row + x;
            if ((sLum[i] < 134 && chromaArr[i] < 48) || (gradVec[i] >= 18 && sLum[i] >= 80)) {
              inkXs.push(x);
              inkYs.push(y);
            }
          }
        }

        let hasTextBox = false;
        let tx0 = Math.round(w * 0.2);
        let ty0 = Math.round(h * 0.2);
        let tx1 = Math.round(w * 0.8);
        let ty1 = Math.round(h * 0.8);
        if (inkXs.length >= 18) {
          inkXs.sort((a, b) => a - b);
          inkYs.sort((a, b) => a - b);
          const qLo = Math.floor(inkXs.length * 0.03);
          const qHi = Math.min(inkXs.length - 1, Math.floor(inkXs.length * 0.97));
          tx0 = inkXs[qLo];
          tx1 = inkXs[qHi];
          ty0 = inkYs[qLo];
          ty1 = inkYs[qHi];
          if (tx1 - tx0 >= w * 0.08 && ty1 - ty0 >= h * 0.08) {
            hasTextBox = true;
          }
        }

        // 6B. Fine seam + color-temperature contrast flood-fill anchored around text cluster
        const fineEdge = new Uint8Array(n);
        for (let y = 2; y < h - 2; y++) {
          const row = y * w;
          for (let x = 2; x < w - 2; x++) {
            const i = row + x;
            const lumStepH = Math.abs(sLum[i + 2] - sLum[i - 2]);
            const lumStepV = Math.abs(sLum[i + 2 * w] - sLum[i - 2 * w]);
            const tintH = Math.abs((sR[i + 2] - sB[i + 2]) - (sR[i - 2] - sB[i - 2]));
            const tintV = Math.abs((sR[i + 2 * w] - sB[i + 2 * w]) - (sR[i - 2 * w] - sB[i - 2 * w]));
            const val = Math.max(gradVec[i], Math.round(Math.max(lumStepH, lumStepV) * 0.9 + Math.max(tintH, tintV) * 0.7));
            fineEdge[i] = val > 255 ? 255 : val;
          }
        }

        const fineBarrier = new Uint8Array(n);
        for (let y = 2; y < h - 2; y++) {
          const row = y * w;
          for (let x = 2; x < w - 2; x++) {
            const i = row + x;
            if (fineEdge[i] >= 7) {
              fineBarrier[i] = 1;
            }
          }
        }
        // Bridge 1-2px gaps along straight white-paper seams
        const bridged = new Uint8Array(fineBarrier);
        for (let y = 2; y < h - 2; y++) {
          const row = y * w;
          for (let x = 2; x < w - 2; x++) {
            const i = row + x;
            if (bridged[i]) continue;
            if (
              (fineBarrier[i - 1] && (fineBarrier[i + 1] || fineBarrier[i + 2])) ||
              (fineBarrier[i - w] && (fineBarrier[i + w] || fineBarrier[i + 2 * w])) ||
              (fineBarrier[i - w - 1] && fineBarrier[i + w + 1]) ||
              (fineBarrier[i - w + 1] && fineBarrier[i + w - 1])
            ) {
              bridged[i] = 1;
            }
          }
        }

        const extW = new Uint8Array(n);
        const wQueue = new Int32Array(n);
        let wHead = 0;
        let wTail = 0;
        const canStepWhite = (fromIdx: number, nextIdx: number) => {
          if (extW[nextIdx] || bridged[nextIdx]) return;
          const nx = nextIdx % w;
          const ny = (nextIdx - nx) / w;
          // Do not flood straight through the printed text interior
          if (hasTextBox && nx >= tx0 + 2 && nx <= tx1 - 2 && ny >= ty0 + 2 && ny <= ty1 - 2) {
            return;
          }
          const dLum = Math.abs(sLum[nextIdx] - sLum[fromIdx]);
          const dTint = Math.abs((sR[nextIdx] - sB[nextIdx]) - (sR[fromIdx] - sB[fromIdx]));
          if (dLum <= 7 && dTint <= 6) {
            extW[nextIdx] = 1;
            wQueue[wTail++] = nextIdx;
          }
        };

        for (let x = 0; x < w; x++) {
          if (!bridged[x] && !extW[x]) { extW[x] = 1; wQueue[wTail++] = x; }
          const bi = (h - 1) * w + x;
          if (!bridged[bi] && !extW[bi]) { extW[bi] = 1; wQueue[wTail++] = bi; }
        }
        for (let y = 1; y < h - 1; y++) {
          const li = y * w;
          if (!bridged[li] && !extW[li]) { extW[li] = 1; wQueue[wTail++] = li; }
          const ri = y * w + (w - 1);
          if (!bridged[ri] && !extW[ri]) { extW[ri] = 1; wQueue[wTail++] = ri; }
        }
        while (wHead < wTail) {
          const curr = wQueue[wHead++];
          const cx = curr % w;
          const cy = (curr - cx) / w;
          if (cx > 0) canStepWhite(curr, curr - 1);
          if (cx < w - 1) canStepWhite(curr, curr + 1);
          if (cy > 0) canStepWhite(curr, curr - w);
          if (cy < h - 1) canStepWhite(curr, curr + w);
        }

        const whiteObjMask = new Uint8Array(n);
        for (let i = 0; i < n; i++) whiteObjMask[i] = extW[i] ? 0 : 1;
        collect(whiteObjMask);

        // 6C. Text-guided outward ray-projection RANSAC seam finder
        if (hasTextBox) {
          const fitOuterEdgeFromText = (
            side: 'top' | 'bottom' | 'left' | 'right'
          ): { a: number; b: number; c: number } | null => {
            const pts: Array<{ x: number; y: number; weight: number }> = [];
            const numRays = 20;
            const spanStart = side === 'top' || side === 'bottom' ? Math.max(3, tx0) : Math.max(3, ty0);
            const spanEnd =
              side === 'top' || side === 'bottom'
                ? Math.min(w - 4, tx1)
                : Math.min(h - 4, ty1);
            if (spanEnd - spanStart < 12) return null;

            for (let r = 0; r < numRays; r++) {
              const coord = Math.round(spanStart + ((spanEnd - spanStart) * r) / (numRays - 1));
              let bestPos = -1;
              let bestVal = 7;
              if (side === 'top') {
                const startY = Math.max(2, ty0 - 2);
                const endY = Math.max(1, Math.round(h * 0.006));
                for (let y = startY; y >= endY; y--) {
                  const v = fineEdge[y * w + coord];
                  if (v > bestVal) {
                    bestVal = v;
                    bestPos = y;
                  }
                }
                if (bestPos >= 0) pts.push({ x: coord / w, y: bestPos / h, weight: bestVal });
              } else if (side === 'bottom') {
                const startY = Math.min(h - 3, ty1 + 2);
                const endY = Math.min(h - 2, Math.round(h * 0.994));
                for (let y = startY; y <= endY; y++) {
                  const v = fineEdge[y * w + coord];
                  if (v > bestVal) {
                    bestVal = v;
                    bestPos = y;
                  }
                }
                if (bestPos >= 0) pts.push({ x: coord / w, y: bestPos / h, weight: bestVal });
              } else if (side === 'left') {
                const startX = Math.max(2, tx0 - 2);
                const endX = Math.max(1, Math.round(w * 0.006));
                for (let x = startX; x >= endX; x--) {
                  const v = fineEdge[coord * w + x];
                  if (v > bestVal) {
                    bestVal = v;
                    bestPos = x;
                  }
                }
                if (bestPos >= 0) pts.push({ x: bestPos / w, y: coord / h, weight: bestVal });
              } else {
                const startX = Math.min(w - 3, tx1 + 2);
                const endX = Math.min(w - 2, Math.round(w * 0.994));
                for (let x = startX; x <= endX; x++) {
                  const v = fineEdge[coord * w + x];
                  if (v > bestVal) {
                    bestVal = v;
                    bestPos = x;
                  }
                }
                if (bestPos >= 0) pts.push({ x: bestPos / w, y: coord / h, weight: bestVal });
              }
            }

            if (pts.length < 8) return null;
            const tol = 0.022;
            let bestInliers: typeof pts = [];
            for (let i = 0; i < pts.length; i++) {
              for (let j = i + 1; j < pts.length; j++) {
                const dx = pts[j].x - pts[i].x;
                const dy = pts[j].y - pts[i].y;
                const len = Math.hypot(dx, dy);
                if (len < 0.08) continue;
                const a = -dy / len;
                const b = dx / len;
                // Keep fitted side aligned with expected horizontal/vertical edge (within ~25°)
                if ((side === 'top' || side === 'bottom') && Math.abs(b) < 0.9) continue;
                if ((side === 'left' || side === 'right') && Math.abs(a) < 0.9) continue;
                const c = -(a * pts[i].x + b * pts[i].y);
                const inliers = pts.filter((p) => Math.abs(a * p.x + b * p.y + c) <= tol);
                if (inliers.length > bestInliers.length) {
                  bestInliers = inliers;
                }
              }
            }
            if (bestInliers.length < 8) return null;
            return fitLine(bestInliers);
          };

          const lT = fitOuterEdgeFromText('top');
          const lB = fitOuterEdgeFromText('bottom');
          const lL = fitOuterEdgeFromText('left');
          const lR = fitOuterEdgeFromText('right');
          if (lT && lB && lL && lR) {
            const cTL = intersectLines(lL, lT);
            const cTR = intersectLines(lT, lR);
            const cBR = intersectLines(lR, lB);
            const cBL = intersectLines(lB, lL);
            if (cTL && cTR && cBR && cBL) {
              const clampPt = (pt: Point2D): Point2D => ({
                x: Math.max(0.005, Math.min(0.995, pt.x)),
                y: Math.max(0.005, Math.min(0.995, pt.y)),
              });
              const candQuad: QuadPoints = [clampPt(cTL), clampPt(cTR), clampPt(cBR), clampPt(cBL)];
              const candArea = quadArea(candQuad);
              if (
                isConvexQuad(candQuad) &&
                hasValidCornerAngles(candQuad, w, h) &&
                candArea >= 0.08 &&
                candArea <= 0.97
              ) {
                evaluateCandidates([{ quad: candQuad, rectFill: 0.94 }]);
              }
            }
          }
        }
      }
    }
  }

  if (!bestQuad) return null;
  let finalQuad = trimLaminationPlasticRim(bestQuad, gradVec, sR, sG, sB, sLum, w, h, mode);
  if (mode === 'nid') {
    finalQuad = tightenNidQuadAroundBlackBorder(finalQuad, rgba, lumRaw, w, h);
  } else {
    finalQuad = ensureDocumentOuterBorderIncluded(finalQuad, rgba, lumRaw, w, h);
  }
  return { quad: finalQuad, score: bestScore, hasBlackBorder: bestHasBlackBorder };
}

/**
 * Ensures a document quad that sits flush against (or 1-4px inside) a thin printed outer border
 * expands just outside that border without pulling in the surrounding desk or plastic sleeve.
 */
function ensureDocumentOuterBorderIncluded(
  quad: QuadPoints,
  rgba: Uint8ClampedArray,
  lumRaw: Uint8Array,
  w: number,
  h: number
): QuadPoints {
  const clampPt = (pt: Point2D): Point2D => ({
    x: Math.max(0.008, Math.min(0.992, pt.x)),
    y: Math.max(0.008, Math.min(0.992, pt.y)),
  });
  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) * 0.25;
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) * 0.25;
  const edgeLines: Array<{ a: number; b: number; c: number } | null> = [];
  let expandedAny = false;
  const sxScale = Math.max(1, w - 1);
  const syScale = Math.max(1, h - 1);

  for (let e = 0; e < 4; e++) {
    const a = quad[e];
    const b = quad[(e + 1) % 4];
    const { nx, ny } = pixelEdgeOutwardNormal(a, b, cx, cy, w, h);
    const outShifts: number[] = [];
    const samples = 24;
    for (let s = 0; s < samples; s++) {
      const t = 0.08 + (0.84 * s) / (samples - 1);
      const bx0 = (a.x + (b.x - a.x) * t) * sxScale;
      const by0 = (a.y + (b.y - a.y) * t) * syScale;
      // Check white/light paper just inside the edge
      let inLum = 0;
      for (const id of [1, 2, 3, 4]) {
        const ix = Math.round(bx0 - nx * id);
        const iy = Math.round(by0 - ny * id);
        if (ix >= 0 && ix < w && iy >= 0 && iy < h) {
          const l = lumRaw[iy * w + ix];
          if (l > inLum) inLum = l;
        }
      }
      if (inLum < 112) continue;

      for (let od = 0; od <= 6; od++) {
        const ox = Math.round(bx0 + nx * od);
        const oy = Math.round(by0 + ny * od);
        if (ox < 1 || ox >= w - 1 || oy < 1 || oy >= h - 1) break;
        const op = (oy * w + ox) * 4;
        const r = rgba[op], g = rgba[op + 1], bl = rgba[op + 2];
        const l = lumRaw[oy * w + ox];
        const sat = Math.max(r, g, bl) - Math.min(r, g, bl);
        const isDarkOrColoredBorder = (l <= 118 && sat <= 42 && inLum - l >= 32) || (sat >= 22 && sat <= 88 && l <= 148 && inLum - l >= 24);
        if (!isDarkOrColoredBorder) continue;
        // Must be a printed border (brighter white paper margin OR crisp uniform ink rule with distinct desk beyond — never cast shadows!)
        let borderShift = 0;
        for (const fd of [2, 3, 5]) {
          const fx = Math.round(bx0 + nx * (od + fd));
          const fy = Math.round(by0 + ny * (od + fd));
          if (fx < 0 || fx >= w || fy < 0 || fy >= h) break;
          const fp = (fy * w + fx) * 4;
          const fr = rgba[fp], fg = rgba[fp + 1], fb = rgba[fp + 2];
          const fl = lumRaw[fy * w + fx];
          const fSat = Math.max(fr, fg, fb) - Math.min(fr, fg, fb);
          const fMaxC = Math.max(fr, fg, fb, 1);
          const isWhiteBeyond = fl >= 128 && fSat / fMaxC <= 0.24 && fl - l >= 24;
          const isDistinctInkBorder =
            l <= 72 && sat <= 24 && inLum - l >= 48 && fl >= l + 16 && Math.abs(fr - r) + Math.abs(fg - g) + Math.abs(fb - bl) >= 34;
          if (isWhiteBeyond || isDistinctInkBorder) {
            borderShift = od + (isWhiteBeyond ? 2.5 : 1.5);
            break;
          }
        }
        if (borderShift > 0) {
          outShifts.push(borderShift);
          break;
        }
      }
    }
    if (outShifts.length >= 8) {
      const shift = Math.min(15, medianOf(outShifts));
      const dxN = (nx * shift) / sxScale;
      const dyN = (ny * shift) / syScale;
      edgeLines.push(lineFromTwoPoints({ x: a.x + dxN, y: a.y + dyN }, { x: b.x + dxN, y: b.y + dyN }));
      expandedAny = true;
    } else {
      edgeLines.push(lineFromTwoPoints(a, b));
    }
  }

  if (expandedAny && edgeLines[0] && edgeLines[1] && edgeLines[2] && edgeLines[3]) {
    const cTL = intersectLines(edgeLines[3], edgeLines[0]);
    const cTR = intersectLines(edgeLines[0], edgeLines[1]);
    const cBR = intersectLines(edgeLines[1], edgeLines[2]);
    const cBL = intersectLines(edgeLines[2], edgeLines[3]);
    if (cTL && cTR && cBR && cBL) {
      const next: QuadPoints = [clampPt(cTL), clampPt(cTR), clampPt(cBR), clampPt(cBL)];
      if (
        isConvexQuad(next) &&
        hasValidCornerAngles(next, w, h) &&
        quadArea(next) <= Math.min(0.96, quadArea(quad) * 1.18)
      ) {
        return next;
      }
    }
  }
  return quad;
}

/**
 * Refines an existing quad (e.g. from live preview or Gemini) against a high-res photo's
 * physical edge gradients and strips any outer lamination plastic sleeve or desk sliver.
 */
export function snapQuadToDocumentEdges(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  seedQuad: QuadPoints,
  mode: 'nid' | 'document' = 'document',
  preserveColoredBorders = false
): QuadPoints {
  const n = w * h;
  const sR = new Uint8Array(n);
  const sG = new Uint8Array(n);
  const sB = new Uint8Array(n);
  const sLum = new Uint8Array(n);
  const lumRaw = new Uint8Array(n);
  const chromaArr = new Uint8Array(n);

  for (let y = 0; y < h; y++) {
    const ym = y > 0 ? y - 1 : 0;
    const yp = y < h - 1 ? y + 1 : h - 1;
    for (let x = 0; x < w; x++) {
      const xm = x > 0 ? x - 1 : 0;
      const xp = x < w - 1 ? x + 1 : w - 1;
      const i = y * w + x;
      const p4 = i * 4;
      lumRaw[i] = Math.round(0.299 * rgba[p4] + 0.587 * rgba[p4 + 1] + 0.114 * rgba[p4 + 2]);
      const pts = [
        (ym * w + xm) * 4, (ym * w + x) * 4, (ym * w + xp) * 4,
        (y * w + xm) * 4,  p4,               (y * w + xp) * 4,
        (yp * w + xm) * 4, (yp * w + x) * 4, (yp * w + xp) * 4,
      ];
      const r = (rgba[pts[0]] + 2 * rgba[pts[1]] + rgba[pts[2]] + 2 * rgba[pts[3]] + 4 * rgba[pts[4]] + 2 * rgba[pts[5]] + rgba[pts[6]] + 2 * rgba[pts[7]] + rgba[pts[8]]) >> 4;
      const g = (rgba[pts[0] + 1] + 2 * rgba[pts[1] + 1] + rgba[pts[2] + 1] + 2 * rgba[pts[3] + 1] + 4 * rgba[pts[4] + 1] + 2 * rgba[pts[5] + 1] + rgba[pts[6] + 1] + 2 * rgba[pts[7] + 1] + rgba[pts[8] + 1]) >> 4;
      const b = (rgba[pts[0] + 2] + 2 * rgba[pts[1] + 2] + rgba[pts[2] + 2] + 2 * rgba[pts[3] + 2] + 4 * rgba[pts[4] + 2] + 2 * rgba[pts[5] + 2] + rgba[pts[6] + 2] + 2 * rgba[pts[7] + 2] + rgba[pts[8] + 2]) >> 4;
      sR[i] = r;
      sG[i] = g;
      sB[i] = b;
      sLum[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      chromaArr[i] = Math.max(r, g, b) - Math.min(r, g, b);
    }
  }

  const gradVec = new Uint8Array(n);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      const tl = i - w - 1, t = i - w, tr = i - w + 1;
      const l = i - 1,                 r = i + 1;
      const bl = i + w - 1, b = i + w, br = i + w + 1;
      const gxR = Math.abs(-sR[tl] + sR[tr] - 2 * sR[l] + 2 * sR[r] - sR[bl] + sR[br]);
      const gyR = Math.abs(-sR[tl] - 2 * sR[t] - sR[tr] + sR[bl] + 2 * sR[b] + sR[br]);
      const gxG = Math.abs(-sG[tl] + sG[tr] - 2 * sG[l] + 2 * sG[r] - sG[bl] + sG[br]);
      const gyG = Math.abs(-sG[tl] - 2 * sG[t] - sG[tr] + sG[bl] + 2 * sG[b] + sG[br]);
      const gxB = Math.abs(-sB[tl] + sB[tr] - 2 * sB[l] + 2 * sB[r] - sB[bl] + sB[br]);
      const gyB = Math.abs(-sB[tl] - 2 * sB[t] - sB[tr] + sB[bl] + 2 * sB[b] + sB[br]);
      const mag = Math.max(gxR + gyR, gxG + gyG, gxB + gyB) * 0.25;
      gradVec[i] = mag > 255 ? 255 : Math.round(mag);
    }
  }

  const expandedSeed =
    mode === 'document'
      ? expandQuadAcrossPrintedBands(seedQuad, gradVec, sR, sG, sB, sLum, chromaArr, w, h)
      : seedQuad;
  const snapped = snapQuadToPeakEdges(expandedSeed, gradVec, w, h, mode === 'nid' ? 3 : 4);
  const rawTrimmed = trimLaminationPlasticRim(
    snapped,
    gradVec,
    sR,
    sG,
    sB,
    sLum,
    w,
    h,
    mode,
    preserveColoredBorders
  );
  const trimmed =
    mode === 'nid'
      ? tightenNidQuadAroundBlackBorder(rawTrimmed, rgba, lumRaw, w, h)
      : ensureDocumentOuterBorderIncluded(rawTrimmed, rgba, lumRaw, w, h);
  const maxJump = mode === 'document' ? 0.28 : 0.3;

  for (let i = 0; i < 4; i++) {
    if (Math.hypot(trimmed[i].x - seedQuad[i].x, trimmed[i].y - seedQuad[i].y) > maxJump) {
      return snapped;
    }
  }
  return trimmed;
}

/**
 * Strips transparent, frosted, or green/tinted lamination plastic pouches and polythene sleeves
 * protruding outside the opaque white physical ID card or paper sheet edges.
 * Fits independent true straight inner lines per side (so angled pouches produce level card crops).
 */
function trimLaminationPlasticRim(
  quad: QuadPoints,
  gradVec: Uint8Array,
  sR: Uint8Array,
  sG: Uint8Array,
  sB: Uint8Array,
  sLum: Uint8Array,
  w: number,
  h: number,
  mode: 'nid' | 'document',
  preserveColoredBorders = false
): QuadPoints {
  const clampPt = (pt: Point2D): Point2D => ({
    x: Math.max(0.008, Math.min(0.992, pt.x)),
    y: Math.max(0.008, Math.min(0.992, pt.y)),
  });

  const origArea = quadArea(quad);
  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) * 0.25;
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) * 0.25;
  const edgeLines: Array<{ a: number; b: number; c: number } | null> = [];
  let trimmedAnySide = false;

  const pixelSat = (idx: number) =>
    Math.max(sR[idx], sG[idx], sB[idx]) - Math.min(sR[idx], sG[idx], sB[idx]);

  // Estimate interior paper RGB so warm indoor lighting stays accurate while green mats/wood/desks stand out
  const innerPaperPts: Array<{ lum: number; r: number; g: number; b: number }> = [];
  for (let vi = 0; vi < 12; vi++) {
    const v = 0.2 + (0.6 * vi) / 11;
    for (let ui = 0; ui < 12; ui++) {
      const u = 0.2 + (0.6 * ui) / 11;
      const topX = quad[0].x + (quad[1].x - quad[0].x) * u;
      const topY = quad[0].y + (quad[1].y - quad[0].y) * u;
      const botX = quad[3].x + (quad[2].x - quad[3].x) * u;
      const botY = quad[3].y + (quad[2].y - quad[3].y) * u;
      const px = Math.max(0, Math.min(w - 1, Math.round((topX + (botX - topX) * v) * (w - 1))));
      const py = Math.max(0, Math.min(h - 1, Math.round((topY + (botY - topY) * v) * (h - 1))));
      const idx = py * w + px;
      const lum = sLum[idx];
      const sat = pixelSat(idx);
      const maxC = Math.max(sR[idx], sG[idx], sB[idx], 1);
      const hsvSat = sat / maxC;
      const isWarmAged =
        mode === 'document' &&
        lum >= 118 &&
        hsvSat <= 0.28 &&
        sat <= 52 &&
        sB[idx] >= sR[idx] * 0.66 &&
        sR[idx] >= sG[idx] - 2 &&
        sG[idx] >= sB[idx] - 5 &&
        sR[idx] - sG[idx] <= 26;
      if (lum >= 108 && ((hsvSat <= 0.22 && sat <= 40) || isWarmAged)) {
        innerPaperPts.push({ lum, r: sR[idx], g: sG[idx], b: sB[idx] });
      }
    }
  }
  innerPaperPts.sort((p, q) => p.lum - q.lum);
  const pPick =
    innerPaperPts.length >= 6
      ? innerPaperPts[Math.floor(innerPaperPts.length * 0.65)]
      : { lum: 205, r: 205, g: 205, b: 205 };
  const paperR = pPick.r;
  const paperG = pPick.g;
  const paperB = pPick.b;
  const paperLum = pPick.lum;

  const chromaDist = (r1: number, g1: number, b1: number, r2: number, g2: number, b2: number) =>
    (Math.abs(r1 - g1 - (r2 - g2)) +
      Math.abs(g1 - b1 - (g2 - b2)) +
      Math.abs(b1 - r1 - (b2 - r2))) *
    0.3333;

  for (let e = 0; e < 4; e++) {
    const a = quad[e];
    const b = quad[(e + 1) % 4];
    const oppA = quad[(e + 2) % 4];
    const oppB = quad[(e + 3) % 4];

    const midX = (a.x + b.x) * 0.5;
    const midY = (a.y + b.y) * 0.5;
    const oppMidX = (oppA.x + oppB.x) * 0.5;
    const oppMidY = (oppA.y + oppB.y) * 0.5;

    const perpSpanPx = Math.hypot((oppMidX - midX) * w, (oppMidY - midY) * h);
    const maxInwardPx =
      mode === 'document'
        ? Math.max(8, Math.min(26, Math.round(Math.max(w, h) * 0.065), Math.round(perpSpanPx * 0.065)))
        : Math.max(8, Math.min(Math.round(Math.max(w, h) * 0.3), Math.round(perpSpanPx * 0.24)));

    // True pixel-space outward unit normal perpendicular to edge (a -> b)
    const edx = (b.x - a.x) * w;
    const edy = (b.y - a.y) * h;
    let nx = -edy;
    let ny = edx;
    if (nx * ((midX - cx) * w) + ny * ((midY - cy) * h) < 0) {
      nx = -nx;
      ny = -ny;
    }
    const nLen = Math.hypot(nx, ny) || 1;
    nx /= nLen;
    ny /= nLen;

    const samples = 26;
    const sampleTs: number[] = [];
    for (let s = 0; s < samples; s++) {
      sampleTs.push(0.08 + (0.84 * s) / (samples - 1));
    }

    const sampleAtOffset = (t: number, inwardPx: number) => {
      const px = Math.round((a.x + (b.x - a.x) * t) * (w - 1) - nx * inwardPx);
      const py = Math.round((a.y + (b.y - a.y) * t) * (h - 1) - ny * inwardPx);
      if (px < 1 || px >= w - 1 || py < 1 || py >= h - 1) return null;
      return py * w + px;
    };

    // Baseline appearance outside the initial quad perimeter (multiple offsets for textured desks)
    const deskR: number[] = [];
    const deskG: number[] = [];
    const deskB: number[] = [];
    const deskL: number[] = [];

    for (const t of sampleTs) {
      for (const outOff of [-4, -9, -14]) {
        const outIdx = sampleAtOffset(t, outOff);
        if (outIdx !== null) {
          deskR.push(sR[outIdx]);
          deskG.push(sG[outIdx]);
          deskB.push(sB[outIdx]);
          deskL.push(sLum[outIdx]);
        }
      }
    }
    const hasDeskSamples = deskR.length >= 6;
    const baseDeskR = hasDeskSamples ? medianOf(deskR) : 0;
    const baseDeskG = hasDeskSamples ? medianOf(deskG) : 0;
    const baseDeskB = hasDeskSamples ? medianOf(deskB) : 0;
    const baseDeskL = hasDeskSamples ? medianOf(deskL) : 0;

    // Per-ray inner paper/card boundary scan (handles angled green mats, wood, dark desks & sleeves)
    const rayHits: Array<{ x: number; y: number; d: number }> = [];
    for (const t of sampleTs) {
      const idx2 = sampleAtOffset(t, 2);
      if (idx2 === null) continue;
      const r2 = sR[idx2];
      const g2 = sG[idx2];
      const b2 = sB[idx2];
      const sat2 = pixelSat(idx2);
      const lum2 = sLum[idx2];
      const pChroma2 = chromaDist(r2, g2, b2, paperR, paperG, paperB);
      const pRgb2 = (Math.abs(r2 - paperR) + Math.abs(g2 - paperG) + Math.abs(b2 - paperB)) * 0.3333;
      const deskDiff2 = hasDeskSamples
        ? (Math.abs(r2 - baseDeskR) + Math.abs(g2 - baseDeskG) + Math.abs(b2 - baseDeskB)) * 0.3333
        : 999;
      const deskChroma2 = hasDeskSamples
        ? chromaDist(r2, g2, b2, baseDeskR, baseDeskG, baseDeskB)
        : 999;

      const isAgedVignetteRim =
        mode === 'document' &&
        lum2 >= 104 &&
        sat2 <= 96 &&
        r2 >= g2 - 2 &&
        g2 >= b2 - 8 &&
        r2 - g2 <= 50 &&
        pChroma2 <= 16 &&
        paperLum - lum2 < 28 &&
        (!hasDeskSamples || lum2 >= baseDeskL + 42);
      const isGreenPlastic2 = g2 - Math.max(r2, b2) >= 10;
      const isBlackBorderDipAt = (lum: number, sat: number, isGreen: boolean, offset: number) => {
        if (isGreen || sat > 40 || lum >= 152) return false;
        const inIdx = sampleAtOffset(t, offset + 3);
        if (inIdx === null) return false;
        const inL = sLum[inIdx];
        return (
          inL >= Math.max(132, paperLum - 30) &&
          pixelSat(inIdx) <= 34 &&
          sG[inIdx] - Math.max(sR[inIdx], sB[inIdx]) < 10 &&
          inL - lum >= 32 &&
          (!hasDeskSamples || lum <= baseDeskL - 10 || lum < 110)
        );
      };
      const isBlackBorderAt2 = mode === 'nid' && isBlackBorderDipAt(lum2, sat2, isGreenPlastic2, 2);
      const isFrostedNidPlastic = (lum: number, sat: number, isGreen: boolean, offset: number) => {
        if (isGreen) return true;
        if (isBlackBorderDipAt(lum, sat, isGreen, offset)) return false;
        if (sat >= 26 && (chromaDist(r2, g2, b2, paperR, paperG, paperB) >= 16 || deskChroma2 <= 22 || !hasDeskSamples)) {
          return true;
        }
        // Catch translucent/frosted/milky gray lamination pouches sitting between desk luminance and opaque white card
        const looksMilkyGray =
          lum >= 92 &&
          lum < paperLum - 26 &&
          (!hasDeskSamples || (baseDeskL < paperLum - 24 && lum <= baseDeskL + (paperLum - baseDeskL) * 0.74));
        if (looksMilkyGray) return true;
        return lum < 118;
      };
      // Also probe d=5 AND d=8/9 in case a bright white specular glare seam sits at d=2 on the outer plastic tip.
      // Requiring both depths to stay plastic prevents a thin 1-3px printed border (followed by white paper at d=8/9)
      // from being mistaken for a frosted plastic pouch.
      let glareHidesPlastic = false;
      const idx5 = sampleAtOffset(t, 5);
      const idxDeep = sampleAtOffset(t, mode === 'nid' ? 8 : 9);
      if (idx5 !== null && idxDeep !== null && lum2 >= 158) {
        const looksPlasticAt = (idxP: number) => {
          const rp = sR[idxP], gp = sG[idxP], bp = sB[idxP];
          const lp = sLum[idxP], sp = pixelSat(idxP);
          const grp = gp - Math.max(rp, bp) >= 10;
          const pcp = chromaDist(rp, gp, bp, paperR, paperG, paperB);
          if (mode === 'nid') {
            return (
              grp ||
              (sp >= 24 && pcp >= 16) ||
              (lp >= 95 && lp < paperLum - 28 && (!hasDeskSamples || baseDeskL < paperLum - 24))
            );
          }
          return (
            (pcp >= 18 && lp < paperLum - 12) ||
            (lp >= 95 && lp < paperLum - 32 && hasDeskSamples && baseDeskL < paperLum - 28)
          );
        };
        glareHidesPlastic = looksPlasticAt(idx5) && looksPlasticAt(idxDeep);
      }
      // Never trim printed borders/headers on documents even if dark or colored
      const isPrintedBorderAt2 =
        mode === 'document' &&
        hasDeskSamples &&
        deskDiff2 >= 18 &&
        ((lum2 < Math.max(135, paperLum - 26) && lum2 < baseDeskL + 30) || sat2 >= 20) &&
        (() => {
          const in5 = sampleAtOffset(t, 6);
          if (in5 === null) return false;
          return sLum[in5] >= Math.max(115, paperLum - 36) && chromaDist(sR[in5], sG[in5], sB[in5], paperR, paperG, paperB) <= 22;
        })();
      const isPrintedBannerAt2 =
        mode === 'document' &&
        (preserveColoredBorders
          ? sat2 >= 16 || lum2 < paperLum - 26
          : hasDeskSamples &&
            (deskDiff2 >= 15 || Math.abs(lum2 - baseDeskL) >= 12 || (gradVec[idx2] >= 12 && (lum2 < paperLum - 32 || sat2 >= 20))) &&
            ((sat2 >= 18 && deskChroma2 >= 10) || lum2 < Math.min(baseDeskL - 6, paperLum - 28)));
      const isShadedWhitePaperAt2 =
        mode === 'document' && pChroma2 <= 18 && lum2 >= Math.max(82, baseDeskL + 14);
      const docMatchesDeskRim = hasDeskSamples
        ? deskDiff2 <= 22 && Math.abs(lum2 - baseDeskL) <= 22 && (pRgb2 >= 28 || pChroma2 >= 14)
        : !preserveColoredBorders && sat2 < 24 && pChroma2 >= 18;
      const startsOnPlasticOrDesk =
        mode === 'document'
          ? (!isAgedVignetteRim &&
              !isPrintedBorderAt2 &&
              !isPrintedBannerAt2 &&
              !isShadedWhitePaperAt2 &&
              docMatchesDeskRim) ||
            (!preserveColoredBorders &&
              !isPrintedBorderAt2 &&
              !isPrintedBannerAt2 &&
              !isShadedWhitePaperAt2 &&
              hasDeskSamples &&
              deskDiff2 <= 28 &&
              glareHidesPlastic)
          : !isBlackBorderAt2 &&
            (isFrostedNidPlastic(lum2, sat2, isGreenPlastic2, 2) ||
              glareHidesPlastic ||
              (deskDiff2 <= 24 && Math.abs(lum2 - baseDeskL) <= 26));

      if (!startsOnPlasticOrDesk) continue;

      let hitD = -1;
      for (let d = 3; d <= maxInwardPx - 5; d++) {
        const idxD = sampleAtOffset(t, d);
        const idxPrev = sampleAtOffset(t, Math.max(0, d - 3));
        const idxInA = sampleAtOffset(t, d + 3);
        const idxInB = sampleAtOffset(t, d + 6);
        if (idxD === null || idxPrev === null || idxInA === null || idxInB === null) break;

        const inLumA = sLum[idxInA];
        const inLumB = sLum[idxInB];
        const inChromaA = chromaDist(sR[idxInA], sG[idxInA], sB[idxInA], paperR, paperG, paperB);
        const inChromaB = chromaDist(sR[idxInB], sG[idxInB], sB[idxInB], paperR, paperG, paperB);
        const inSatA = pixelSat(idxInA);
        const inSatB = pixelSat(idxInB);
        const prevSat = pixelSat(idxPrev);
        const prevLum = sLum[idxPrev];
        const prevChroma = chromaDist(sR[idxPrev], sG[idxPrev], sB[idxPrev], paperR, paperG, paperB);

        const minPaperLum = mode === 'document' ? Math.max(98, paperLum - 38) : Math.max(118, paperLum - 36);
        const inGreenA = sG[idxInA] - Math.max(sR[idxInA], sB[idxInA]);
        const inGreenB = sG[idxInB] - Math.max(sR[idxInB], sB[idxInB]);
        const entersNeutralPaper =
          mode === 'document'
            ? inLumA >= minPaperLum && inLumB >= minPaperLum && inChromaA <= 17 && inChromaB <= 17
            : inLumA >= minPaperLum &&
              inLumB >= minPaperLum &&
              inSatA <= 38 &&
              inSatB <= 38 &&
              inGreenA < 11 &&
              inGreenB < 11;
        if (!entersNeutralPaper) continue;

        const edgeGrad = gradVec[idxD];
        const satDrop = prevSat - Math.min(inSatA, inSatB);
        const chromaDrop = prevChroma - Math.min(inChromaA, inChromaB);
        const lumRise = Math.min(inLumA, inLumB) - prevLum;
        const dLum = sLum[idxD];
        const dSat = pixelSat(idxD);
        const darkPrintedBorder =
          mode === 'nid'
            ? dLum < 148 && dLum < Math.min(inLumA, inLumB) - 34 && dSat <= 38
            : dLum < 126 &&
              dLum < Math.min(inLumA, inLumB) - 34 &&
              (dSat <= 44 || (dSat > 44 && prevLum - dLum >= 16));

        if (edgeGrad >= 10 || satDrop >= 10 || chromaDrop >= 10 || lumRise >= 12 || darkPrintedBorder) {
          hitD = darkPrintedBorder ? Math.max(0, d - 1.5) : d + (mode === 'document' ? 1 : 0);
          break;
        }
      }

      if (hitD >= 2) {
        rayHits.push({
          x: a.x + (b.x - a.x) * t - (nx * hitD) / Math.max(1, w - 1),
          y: a.y + (b.y - a.y) * t - (ny * hitD) / Math.max(1, h - 1),
          d: hitD,
        });
      }
    }

    let fittedInnerLine: { a: number; b: number; c: number } | null = null;
    if (rayHits.length >= 7) {
      const medD = medianOf(rayHits.map((r) => r.d));
      const tol = Math.max(6, Math.round(maxInwardPx * 0.25));
      const inliers = rayHits.filter((r) => Math.abs(r.d - medD) <= tol);
      if (medD >= 2 && inliers.length >= 6) {
        const line = fitLine(inliers);
        if (line) {
          fittedInnerLine = line;
          trimmedAnySide = true;
        }
      }
    }

    // Check if the outer rim (d = 3..6) already matches clean interior paper (distinct from desk)
    // so we never push inward onto printed headers, rules, or NID divider lines.
    let rimPaperHits = 0;
    let rimChecks = 0;
    for (const t of sampleTs) {
      for (const rd of mode === 'nid' ? [2, 8] : [3, 5]) {
        const rIdx = sampleAtOffset(t, rd);
        if (rIdx === null) continue;
        rimChecks++;
        const rr = sR[rIdx];
        const rg = sG[rIdx];
        const rb = sB[rIdx];
        const rl = sLum[rIdx];
        const rDesk = hasDeskSamples
          ? (Math.abs(rr - baseDeskR) + Math.abs(rg - baseDeskG) + Math.abs(rb - baseDeskB)) * 0.3333
          : 999;
        if (mode === 'document') {
          const rChroma = chromaDist(rr, rg, rb, paperR, paperG, paperB);
          if (rChroma <= 18 && rl >= Math.max(96, paperLum - 46) && rDesk >= 34) {
            rimPaperHits++;
          }
        } else {
          const rSat = pixelSat(rIdx);
          if (rSat <= 36 && rg - Math.max(rr, rb) < 11 && rl >= Math.max(122, paperLum - 34) && rDesk >= 34) {
            rimPaperHits++;
          }
        }
      }
    }
    const outerRimIsCleanPaper = rimChecks >= 16 && rimPaperHits / rimChecks >= 0.62;

    if (fittedInnerLine && !outerRimIsCleanPaper) {
      edgeLines.push(fittedInnerLine);
      continue;
    }

    if (outerRimIsCleanPaper) {
      edgeLines.push(lineFromTwoPoints(a, b));
      continue;
    }

    // Fallback uniform shift check when edge transition is ultra-subtle
    const deskGreen = baseDeskG - Math.max(baseDeskR, baseDeskB);
    const deskSat =
      Math.max(baseDeskR, baseDeskG, baseDeskB) - Math.min(baseDeskR, baseDeskG, baseDeskB);
    let bestInwardShift = 0;
    let bestInwardScore = 0;
    let neutralPaperRowsSeen = 0;
    for (let d = 2; d <= maxInwardPx; d++) {
      let edgeHits = 0;
      let gradSum = 0;
      let innerBlackHits = 0;
      let nidDarkLineHits = 0;
      let edgeNeutralPaperHits = 0;
      const stripDiffs: number[] = [];
      const stripPaperDiffs: number[] = [];
      const stripDeskChromas: number[] = [];
      const stripLumDiffs: number[] = [];
      const innerJumps: number[] = [];
      const midLums: number[] = [];
      const midSats: number[] = [];
      const midGreens: number[] = [];
      const insideLums: number[] = [];
      const insideSats: number[] = [];

      const midStripD = Math.max(1, Math.floor(d * 0.5));
      for (const t of sampleTs) {
        const edgeIdx = sampleAtOffset(t, d);
        const midIdx = sampleAtOffset(t, midStripD);
        const insideIdx = sampleAtOffset(t, d + 2);
        if (edgeIdx === null || midIdx === null || insideIdx === null) continue;

        const g = gradVec[edgeIdx];
        gradSum += g;
        if (g >= 15) edgeHits++;
        const eLum = sLum[edgeIdx];
        const eSat = pixelSat(edgeIdx);
        const eGreen = sG[edgeIdx] - Math.max(sR[edgeIdx], sB[edgeIdx]);
        if (eLum < 80) innerBlackHits++;
        if (mode === 'nid' && eLum < 138 && eSat <= 36 && eGreen < 10 && g >= 12) {
          nidDarkLineHits++;
        }
        if (mode === 'nid' && eLum >= 132 && eSat <= 30 && eGreen < 8) {
          const ePaperD =
            (Math.abs(sR[edgeIdx] - paperR) +
              Math.abs(sG[edgeIdx] - paperG) +
              Math.abs(sB[edgeIdx] - paperB)) *
            0.3333;
          const eDeskD = hasDeskSamples
            ? (Math.abs(sR[edgeIdx] - baseDeskR) +
                Math.abs(sG[edgeIdx] - baseDeskG) +
                Math.abs(sB[edgeIdx] - baseDeskB)) *
              0.3333
            : 999;
          const eDeskC = hasDeskSamples
            ? chromaDist(sR[edgeIdx], sG[edgeIdx], sB[edgeIdx], baseDeskR, baseDeskG, baseDeskB)
            : 999;
          if (!hasDeskSamples || ePaperD + 4 < eDeskD || eDeskC >= 16) {
            edgeNeutralPaperHits++;
          }
        }

        const deskDiff =
          (Math.abs(sR[midIdx] - baseDeskR) +
            Math.abs(sG[midIdx] - baseDeskG) +
            Math.abs(sB[midIdx] - baseDeskB)) *
          0.3333;
        const paperDiff =
          (Math.abs(sR[midIdx] - paperR) +
            Math.abs(sG[midIdx] - paperG) +
            Math.abs(sB[midIdx] - paperB)) *
          0.3333;
        stripDiffs.push(deskDiff);
        stripPaperDiffs.push(paperDiff);
        stripDeskChromas.push(
          chromaDist(sR[midIdx], sG[midIdx], sB[midIdx], baseDeskR, baseDeskG, baseDeskB)
        );
        stripLumDiffs.push(Math.abs(sLum[midIdx] - baseDeskL));

        const jump =
          (Math.abs(sR[insideIdx] - sR[midIdx]) +
            Math.abs(sG[insideIdx] - sG[midIdx]) +
            Math.abs(sB[insideIdx] - sB[midIdx])) *
          0.3333;
        innerJumps.push(jump);

        midLums.push(sLum[midIdx]);
        midSats.push(pixelSat(midIdx));
        midGreens.push(sG[midIdx] - Math.max(sR[midIdx], sB[midIdx]));
        insideLums.push(sLum[insideIdx]);
        insideSats.push(pixelSat(insideIdx));
      }

      if (stripDiffs.length < 10) continue;
      const coverage = edgeHits / sampleTs.length;
      const meanGrad = gradSum / sampleTs.length;
      const medDeskDiff = medianOf(stripDiffs);
      const medPaperDiff = medianOf(stripPaperDiffs);
      const medDeskChroma = medianOf(stripDeskChromas);
      const medLumDiff = medianOf(stripLumDiffs);
      const medInnerJump = medianOf(innerJumps);
      const midLum = medianOf(midLums);
      const midSat = medianOf(midSats);
      const midGreen = medianOf(midGreens);
      const insideLum = medianOf(insideLums);
      const insideSat = medianOf(insideSats);

      if (mode === 'nid') {
        const hitOuterBlackBorder =
          nidDarkLineHits / sampleTs.length >= 0.42 &&
          coverage >= 0.32 &&
          insideLum >= 126 &&
          insideSat <= 32;
        if (edgeNeutralPaperHits / sampleTs.length >= 0.56) {
          neutralPaperRowsSeen++;
        } else if (d <= 6 && !hitOuterBlackBorder) {
          neutralPaperRowsSeen = 0;
        }
        if (hitOuterBlackBorder && d <= 2) {
          break;
        }
        if (d < 3) continue;
        // Stop once we have walked cleanly inside opaque neutral white card paper
        if (neutralPaperRowsSeen >= 6 && !hitOuterBlackBorder) {
          break;
        }
      } else if (d < 3) {
        continue;
      }

      const midMatchesDeskTint =
        !hasDeskSamples ||
        mode !== 'nid' ||
        (deskGreen >= 8
          ? midGreen >= 4 || medDeskChroma <= 16
          : deskSat >= 24
            ? midSat >= 12 || medDeskChroma <= 18
            : true);
      const midLooksLikeDesk =
        hasDeskSamples &&
        midMatchesDeskTint &&
        (mode !== 'nid' || medDeskDiff <= medPaperDiff + 2);

      const isTintedPlasticToWhiteCard =
        (mode === 'nid' || (midLooksLikeDesk && medDeskDiff <= 24)) &&
        midSat >= 22 &&
        insideSat <= 32 &&
        (mode === 'nid' || midSat - insideSat >= 8) &&
        insideLum >= Math.max(106, paperLum - 38) &&
        (medInnerJump >= 8 || insideLum - midLum >= 8);

      const isTranslucentRim =
        (midLooksLikeDesk &&
          medDeskDiff <= (mode === 'document' ? 22 : 28) &&
          medLumDiff <= (mode === 'document' ? 24 : 30) &&
          medInnerJump >= 8) ||
        (midLooksLikeDesk && medDeskDiff <= 20 && coverage >= 0.48 && meanGrad >= 13) ||
        (mode === 'nid' &&
          d <= 10 &&
          midLum >= 165 &&
          midSat <= 32 &&
          medInnerJump >= 11 &&
          innerBlackHits >= 7 &&
          (insideSat >= 22 || insideLum < 120)) ||
        isTintedPlasticToWhiteCard;

      const isNidOuterBorderLine =
        mode === 'nid' &&
        nidDarkLineHits / sampleTs.length >= 0.42 &&
        coverage >= 0.34 &&
        insideLum >= 126 &&
        insideSat <= 32;
      const isDocOuterBorderLine =
        mode === 'document' &&
        innerBlackHits / sampleTs.length >= 0.48 &&
        coverage >= 0.4 &&
        insideLum >= Math.max(122, paperLum - 32) &&
        insideLum - midLum <= 42 &&
        midLum >= Math.max(118, paperLum - 42);

      if (coverage >= 0.36 && meanGrad >= 11 && isTranslucentRim) {
        const plasticBonus = isTintedPlasticToWhiteCard ? 24 : 0;
        const score = coverage * 40 + meanGrad + medInnerJump * 0.7 - medDeskDiff * 0.25 + plasticBonus;
        if (score > bestInwardScore) {
          bestInwardScore = score;
          bestInwardShift =
            innerBlackHits >= 7 || isNidOuterBorderLine || isDocOuterBorderLine
              ? Math.max(0, d - 1.5)
              : d + (mode === 'document' ? 1 : 0);
        }
        // Stop at the outermost validated rim/border so interior text/barcodes/borders cannot be crossed
        if (isTintedPlasticToWhiteCard || innerBlackHits >= 7 || isNidOuterBorderLine || isDocOuterBorderLine) {
          break;
        }
      } else if (isNidOuterBorderLine || isDocOuterBorderLine) {
        // Crossed the outermost printed border without finding a tinted/desk rim outside it
        break;
      }
    }

    if (bestInwardShift >= 2.5) {
      trimmedAnySide = true;
    }
    const shiftX = (-nx * bestInwardShift) / Math.max(1, w - 1);
    const shiftY = (-ny * bestInwardShift) / Math.max(1, h - 1);
    const sa = { x: a.x + shiftX, y: a.y + shiftY };
    const sb = { x: b.x + shiftX, y: b.y + shiftY };
    edgeLines.push(lineFromTwoPoints(sa, sb));
  }

  if (trimmedAnySide && edgeLines[0] && edgeLines[1] && edgeLines[2] && edgeLines[3]) {
    const cTL = intersectLines(edgeLines[3], edgeLines[0]);
    const cTR = intersectLines(edgeLines[0], edgeLines[1]);
    const cBR = intersectLines(edgeLines[1], edgeLines[2]);
    const cBL = intersectLines(edgeLines[2], edgeLines[3]);
    if (cTL && cTR && cBR && cBL) {
      const trimmed: QuadPoints = [clampPt(cTL), clampPt(cTR), clampPt(cBR), clampPt(cBL)];
      const trimmedArea = quadArea(trimmed);
      const minRetainedArea = Math.max(0.04, origArea * (mode === 'document' ? 0.68 : 0.45));
      if (
        isConvexQuad(trimmed) &&
        hasValidCornerAngles(trimmed, w, h) &&
        trimmedArea >= minRetainedArea &&
        trimmedArea <= 0.96
      ) {
        return trimmed;
      }
    }
  }

  return quad;
}

/**
 * Maps a normalized (0..1000) inner bounding box detected on a warped/oriented scan
 * cleanly back into the source image's perspective QuadPoints without losing orientation.
 */
export function refineQuadWithBoundingBox(
  quad: QuadPoints,
  box: { ymin: number; xmin: number; ymax: number; xmax: number },
  uprightRotation: 0 | 90 | 180 | 270 = 0,
  autoRotatedQuarter = false
): QuadPoints {
  const shiftCount = ((autoRotatedQuarter ? 1 : 0) + Math.round(uprightRotation / 90)) % 4;
  const oriented: QuadPoints = [
    quad[(0 - shiftCount + 4) % 4],
    quad[(1 - shiftCount + 4) % 4],
    quad[(2 - shiftCount + 4) % 4],
    quad[(3 - shiftCount + 4) % 4],
  ];

  const u0 = Math.max(0, Math.min(0.35, box.xmin / 1000));
  const u1 = Math.max(u0 + 0.45, Math.min(1, box.xmax / 1000));
  const v0 = Math.max(0, Math.min(0.35, box.ymin / 1000));
  const v1 = Math.max(v0 + 0.45, Math.min(1, box.ymax / 1000));

  const sampleQuad = (u: number, v: number): Point2D => {
    const topX = oriented[0].x + (oriented[1].x - oriented[0].x) * u;
    const topY = oriented[0].y + (oriented[1].y - oriented[0].y) * u;
    const botX = oriented[3].x + (oriented[2].x - oriented[3].x) * u;
    const botY = oriented[3].y + (oriented[2].y - oriented[3].y) * u;
    return {
      x: Math.max(0.005, Math.min(0.995, topX + (botX - topX) * v)),
      y: Math.max(0.005, Math.min(0.995, topY + (botY - topY) * v)),
    };
  };

  const trimmedOriented: QuadPoints = [
    sampleQuad(u0, v0),
    sampleQuad(u1, v0),
    sampleQuad(u1, v1),
    sampleQuad(u0, v1),
  ];

  return [
    trimmedOriented[(0 + shiftCount) % 4],
    trimmedOriented[(1 + shiftCount) % 4],
    trimmedOriented[(2 + shiftCount) % 4],
    trimmedOriented[(3 + shiftCount) % 4],
  ];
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

/**
 * Edge-normalized optical sharpness estimator meant to run on a small 1:1 native-resolution
 * patch cropped straight from the live camera frame (where lens defocus blur is not hidden by
 * downscaling). Because it measures steepness on detected edges rather than whole-page average,
 * it catches blurry focus immediately without blocking sparse/mostly-white documents.
 */
export function computeNativeSharpnessScore(
  rgba: Uint8ClampedArray,
  w: number,
  h: number
): { score: number; edgeCount: number } {
  if (w < 16 || h < 16) return { score: 0, edgeCount: 0 };
  const stride = w * 4;
  let lapSum = 0;
  let edgeCount = 0;
  let ratioSum = 0;
  const step = w * h > 50000 ? 2 : 1;

  for (let y = 2; y < h - 2; y += step) {
    const row = y * stride;
    for (let x = 2; x < w - 2; x += step) {
      const p = row + x * 4;
      const c = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
      const l = 0.299 * rgba[p - 4] + 0.587 * rgba[p - 3] + 0.114 * rgba[p - 2];
      const r = 0.299 * rgba[p + 4] + 0.587 * rgba[p + 5] + 0.114 * rgba[p + 6];
      const u = 0.299 * rgba[p - stride] + 0.587 * rgba[p - stride + 1] + 0.114 * rgba[p - stride + 2];
      const d = 0.299 * rgba[p + stride] + 0.587 * rgba[p + stride + 1] + 0.114 * rgba[p + stride + 2];

      const l2 = 0.299 * rgba[p - 8] + 0.587 * rgba[p - 7] + 0.114 * rgba[p - 6];
      const r2 = 0.299 * rgba[p + 8] + 0.587 * rgba[p + 9] + 0.114 * rgba[p + 10];
      const u2 = 0.299 * rgba[p - stride * 2] + 0.587 * rgba[p - stride * 2 + 1] + 0.114 * rgba[p - stride * 2 + 2];
      const d2 = 0.299 * rgba[p + stride * 2] + 0.587 * rgba[p + stride * 2 + 1] + 0.114 * rgba[p + stride * 2 + 2];

      // Compare 1px high-frequency step vs 2px wider slope: sharp edges peak at 1px; defocused edges flatten out
      const gWide = Math.max(Math.abs(r2 - l2), Math.abs(d2 - u2));
      if (gWide < 24) continue;
      const gTight = Math.max(Math.abs(r - l), Math.abs(d - u));
      const absLap = Math.abs(4 * c - l - r - u - d);
      ratioSum += gTight / Math.max(16, gWide);
      lapSum += absLap;
      edgeCount++;
    }
  }

  if (edgeCount === 0) return { score: 0, edgeCount: 0 };
  const meanRatio = ratioSum / edgeCount; // ~0.45-0.65 blurry, ~0.82-1.15 tack sharp
  const meanLap = lapSum / edgeCount;
  const score = Math.min(100, Math.max(0, (meanRatio - 0.35) * 42 + meanLap * 0.28));
  return { score, edgeCount };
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
 * Warps a perspective-skewed document/ID quad from a source image into a straight,
 * rectangular canvas using ROI-cropped fast bilinear sampling (paired with downstream
 * edge-thresholded sharpening for crisp text at a fraction of bicubic latency).
 */
export function warpPerspectiveToCanvas(
  sourceImg: HTMLImageElement,
  normalizedQuad: QuadPoints,
  outW: number,
  outH: number
): HTMLCanvasElement {
  const fullW = sourceImg.naturalWidth || sourceImg.width;
  const fullH = sourceImg.naturalHeight || sourceImg.height;

  // Read only the tight bounding box around the quad (+4px) to avoid copying 12MP phone frames
  let minQx = 1;
  let minQy = 1;
  let maxQx = 0;
  let maxQy = 0;
  for (let i = 0; i < 4; i++) {
    const pt = normalizedQuad[i];
    if (pt.x < minQx) minQx = pt.x;
    if (pt.y < minQy) minQy = pt.y;
    if (pt.x > maxQx) maxQx = pt.x;
    if (pt.y > maxQy) maxQy = pt.y;
  }
  const cropX = Math.max(0, Math.floor(minQx * fullW) - 4);
  const cropY = Math.max(0, Math.floor(minQy * fullH) - 4);
  const cropX2 = Math.min(fullW, Math.ceil(maxQx * fullW) + 4);
  const cropY2 = Math.min(fullH, Math.ceil(maxQy * fullH) + 4);
  const cropW = Math.max(16, cropX2 - cropX);
  const cropH = Math.max(16, cropY2 - cropY);

  // Cap oversized ROI regions to ~1.5x the output long edge while keeping full quality
  const maxRoiDim = Math.round(Math.max(outW, outH) * 1.5);
  const roiScale = Math.min(1, maxRoiDim / Math.max(cropW, cropH));
  const srcW = Math.max(16, Math.round(cropW * roiScale));
  const srcH = Math.max(16, Math.round(cropH * roiScale));
  const scaleX = srcW / cropW;
  const scaleY = srcH / cropH;

  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = srcW;
  srcCanvas.height = srcH;
  const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
  if (!srcCtx) throw new Error('Canvas context unavailable.');
  if (roiScale < 0.999) {
    srcCtx.imageSmoothingEnabled = true;
    srcCtx.imageSmoothingQuality = 'high';
  }
  srcCtx.drawImage(sourceImg, cropX, cropY, cropW, cropH, 0, 0, srcW, srcH);
  const srcData = srcCtx.getImageData(0, 0, srcW, srcH).data;

  const srcPxPts: [Point2D, Point2D, Point2D, Point2D] = [
    { x: (normalizedQuad[0].x * fullW - cropX) * scaleX, y: (normalizedQuad[0].y * fullH - cropY) * scaleY },
    { x: (normalizedQuad[1].x * fullW - cropX) * scaleX, y: (normalizedQuad[1].y * fullH - cropY) * scaleY },
    { x: (normalizedQuad[2].x * fullW - cropX) * scaleX, y: (normalizedQuad[2].y * fullH - cropY) * scaleY },
    { x: (normalizedQuad[3].x * fullW - cropX) * scaleX, y: (normalizedQuad[3].y * fullH - cropY) * scaleY },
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
  const maxX = srcW - 1;
  const maxY = srcH - 1;
  const stride = srcW * 4;
  let outIdx = 0;

  for (let y = 0; y < outH; y++) {
    const rowBaseX = h1 * y + h2;
    const rowBaseY = h4 * y + h5;
    const rowBaseW = h7 * y + h8;

    for (let x = 0; x < outW; x++, outIdx += 4) {
      const invDenom = 1 / (h6 * x + rowBaseW);
      const sx = (h0 * x + rowBaseX) * invDenom;
      const sy = (h3 * x + rowBaseY) * invDenom;

      if (sx < 0 || sx > maxX || sy < 0 || sy > maxY) {
        dst[outIdx] = 255;
        dst[outIdx + 1] = 255;
        dst[outIdx + 2] = 255;
        dst[outIdx + 3] = 255;
        continue;
      }

      const ix = sx >= maxX ? maxX : sx | 0;
      const iy = sy >= maxY ? maxY : sy | 0;
      const fx = sx >= maxX ? 0 : sx - ix;
      const fy = sy >= maxY ? 0 : sy - iy;
      const invFx = 1 - fx;
      const invFy = 1 - fy;

      const xStep = ix < maxX ? 4 : 0;
      const yStep = iy < maxY ? stride : 0;
      const p00 = iy * stride + ix * 4;
      const p10 = p00 + xStep;
      const p01 = p00 + yStep;
      const p11 = p01 + xStep;

      const w00 = invFx * invFy;
      const w10 = fx * invFy;
      const w01 = invFx * fy;
      const w11 = fx * fy;

      dst[outIdx] = (srcData[p00] * w00 + srcData[p10] * w10 + srcData[p01] * w01 + srcData[p11] * w11 + 0.5) | 0;
      dst[outIdx + 1] = (srcData[p00 + 1] * w00 + srcData[p10 + 1] * w10 + srcData[p01 + 1] * w01 + srcData[p11 + 1] * w11 + 0.5) | 0;
      dst[outIdx + 2] = (srcData[p00 + 2] * w00 + srcData[p10 + 2] * w10 + srcData[p01 + 2] * w01 + srcData[p11 + 2] * w11 + 0.5) | 0;
      dst[outIdx + 3] = 255;
    }
  }

  dstCtx.putImageData(dstImgData, 0, 0);
  return dstCanvas;
}

