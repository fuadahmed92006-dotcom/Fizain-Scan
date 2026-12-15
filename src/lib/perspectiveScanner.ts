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

interface MaskCandidate {
  quad: QuadPoints;
  rectFill: number;
}

function snapQuadToPeakEdges(
  quad: QuadPoints,
  gradVec: Uint8Array,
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

  for (let e = 0; e < 4; e++) {
    const a = quad[e];
    const b = quad[(e + 1) % 4];
    const mx = (a.x + b.x) * 0.5 - cx;
    const my = (a.y + b.y) * 0.5 - cy;
    const mLen = Math.hypot(mx, my) || 1;
    const nx = mx / mLen;
    const ny = my / mLen;

    const snappedPts: Array<{ x: number; y: number }> = [];
    const samples = 24;
    for (let s = 2; s < samples - 1; s++) {
      const t = s / samples;
      const bx = a.x + (b.x - a.x) * t;
      const by = a.y + (b.y - a.y) * t;

      let bestOff = 0;
      let bestGrad = 14;
      for (let off = -3; off <= 3; off++) {
        const px = Math.round(bx * (w - 1) + nx * off);
        const py = Math.round(by * (h - 1) + ny * off);
        if (px >= 1 && px < w - 1 && py >= 1 && py < h - 1) {
          const g = gradVec[py * w + px];
          if (g > bestGrad) {
            bestGrad = g;
            bestOff = off;
          }
        }
      }
      if (bestGrad >= 18) {
        snappedPts.push({
          x: bx + (nx * bestOff) / w,
          y: by + (ny * bestOff) / h,
        });
      }
    }

    edgeLines.push(snappedPts.length >= 6 ? fitLine(snappedPts) : null);
  }

  if (edgeLines[0] && edgeLines[1] && edgeLines[2] && edgeLines[3]) {
    const cTL = intersectLines(edgeLines[3], edgeLines[0]);
    const cTR = intersectLines(edgeLines[0], edgeLines[1]);
    const cBR = intersectLines(edgeLines[1], edgeLines[2]);
    const cBL = intersectLines(edgeLines[2], edgeLines[3]);
    if (cTL && cTR && cBR && cBL) {
      const snapped: QuadPoints = [clampPt(cTL), clampPt(cTR), clampPt(cBR), clampPt(cBL)];
      if (
        isConvexQuad(snapped) &&
        hasValidCornerAngles(snapped) &&
        quadArea(snapped) >= 0.05 &&
        quadArea(snapped) <= 0.94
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
  const closed = fillInteriorHoles(morphClose(mask, w, h, 2), w, h);

  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  const components: number[][] = [];

  for (let gy = 0; gy < 7; gy++) {
    const py = Math.floor(h * (0.14 + gy * 0.12));
    for (let gx = 0; gx < 7; gx++) {
      const px = Math.floor(w * (0.14 + gx * 0.12));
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
      if (ratio >= 0.05 && ratio <= 0.94) {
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
    const maxEdgeDist = mode === 'document' ? 0.068 : 0.05;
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
          x: Math.max(0.008, Math.min(0.992, pt.x)),
          y: Math.max(0.008, Math.min(0.992, pt.y)),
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
        if (isConvexQuad(refined) && hasValidCornerAngles(refined) && area >= 0.05 && area <= 0.94) {
          finalQuad = gradVec ? snapQuadToPeakEdges(refined, gradVec, w, h) : refined;
        }
      }
    }

    if (!finalQuad) {
      const initArea = quadArea(initialQuad);
      if (hasValidCornerAngles(initialQuad) && initArea >= 0.05 && initArea <= 0.94) {
        finalQuad = gradVec ? snapQuadToPeakEdges(initialQuad, gradVec, w, h) : initialQuad;
      }
    }

    if (finalQuad) {
      const qArea = quadArea(finalQuad);
      const rectFill = ratio / Math.max(0.01, qArea);
      const minRectFill = mode === 'nid' ? 0.66 : 0.58;
      if (rectFill >= minRectFill && rectFill <= 1.24) {
        results.push({ quad: finalQuad, rectFill });
      }
    }
  }

  return results;
}

function scoreQuadCandidate(
  candidate: MaskCandidate,
  gradVec: Uint8Array,
  sR: Uint8Array,
  sG: Uint8Array,
  sB: Uint8Array,
  sLum: Uint8Array,
  chromaArr: Uint8Array,
  w: number,
  h: number,
  mode: 'nid' | 'document'
): number {
  const { quad, rectFill } = candidate;
  const area = quadArea(quad);
  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) * 0.25;
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) * 0.25;

  let supportedSamples = 0;
  let totalEdgeSamples = 0;
  let sideSupports = 0;
  let contrastJumps = 0;

  let rimSamples = 0;
  let rimNeutralWhite = 0;
  let rimTintedPlastic = 0;

  for (let e = 0; e < 4; e++) {
    const a = quad[e];
    const b = quad[(e + 1) % 4];
    const mx = (a.x + b.x) * 0.5 - cx;
    const my = (a.y + b.y) * 0.5 - cy;
    const mLen = Math.hypot(mx, my) || 1;
    const nx = mx / mLen;
    const ny = my / mLen;

    let edgeHits = 0;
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
      if (localPeak >= 13) {
        edgeHits++;
        supportedSamples++;
      }
      totalEdgeSamples++;

      // Sample 4px and 7px inside vs 4px outside to catch plastic sleeves & crooked pouches immediately
      const ix = Math.round(sx * (w - 1) - nx * 4);
      const iy = Math.round(sy * (h - 1) - ny * 4);
      const ix2 = Math.round(sx * (w - 1) - nx * 7);
      const iy2 = Math.round(sy * (h - 1) - ny * 7);
      const ox = Math.round(sx * (w - 1) + nx * 4);
      const oy = Math.round(sy * (h - 1) + ny * 4);
      if (ix >= 0 && ix < w && iy >= 0 && iy < h && ox >= 0 && ox < w && oy >= 0 && oy < h) {
        const ii = iy * w + ix;
        const oi = oy * w + ox;
        const delta =
          (Math.abs(sR[ii] - sR[oi]) + Math.abs(sG[ii] - sG[oi]) + Math.abs(sB[ii] - sB[oi])) *
          0.3333;
        if (delta >= 10) contrastJumps++;

        // Inspect perimeter band inside edge (4px and 7px inward) for plastic sleeve tint vs white card/paper
        rimSamples++;
        if (chromaArr[ii] <= 28 && sLum[ii] >= 120) {
          rimNeutralWhite++;
        } else if (chromaArr[ii] >= 22 && sLum[ii] >= 55) {
          rimTintedPlastic++;
        }

        if (ix2 >= 0 && ix2 < w && iy2 >= 0 && iy2 < h) {
          const ii2 = iy2 * w + ix2;
          rimSamples++;
          if (chromaArr[ii2] <= 28 && sLum[ii2] >= 120) {
            rimNeutralWhite++;
          } else if (chromaArr[ii2] >= 22 && sLum[ii2] >= 55) {
            rimTintedPlastic++;
          }
        }
      }
    }
    if (edgeHits >= 4) sideSupports++;
  }

  // Strictly require all 4 edges & corners to have real physical boundary support
  if (sideSupports < 4) return -1;
  const minScoreRectFill = mode === 'nid' ? 0.7 : 0.62;
  if (rectFill < minScoreRectFill) return -1;

  // Sample interior 11x11 bilinear grid inside candidate quad for white surface purity & printed text/ink density
  let interiorSamples = 0;
  let interiorNeutralWhite = 0;
  let interiorTextInk = 0;
  let interiorTinted = 0;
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
      if (chr <= 28 && lum >= 120) {
        interiorNeutralWhite++;
      } else if (chr >= 30 && lum >= 68) {
        interiorTinted++;
      }

      if (grad >= 16 || (lum < 118 && chr < 44)) {
        interiorTextInk++;
      }
    }
  }

  const whiteRatio = interiorNeutralWhite / Math.max(1, interiorSamples);
  const textInkRatio = interiorTextInk / Math.max(1, interiorSamples);
  const tintedRatio = interiorTinted / Math.max(1, interiorSamples);
  const rimWhiteRatio = rimNeutralWhite / Math.max(1, rimSamples);
  const rimPlasticRatio = rimTintedPlastic / Math.max(1, rimSamples);

  // Strict white-paper + content gate: avoid non-white desks, polythene sleeves, keyboards, or blank tables
  if (mode === 'document') {
    if (whiteRatio < 0.42 || textInkRatio < 0.025) return -1;
    if (tintedRatio > 0.36 && whiteRatio < 0.56) return -1;
  } else {
    if (whiteRatio < 0.24 && textInkRatio < 0.06) return -1;
  }
  if (tintedRatio > 0.52 && textInkRatio < 0.06 && whiteRatio < 0.32) return -1;
  // Strictly reject outer lamination sleeves / colored plastic borders even when white card fills center
  if (rimPlasticRatio >= 0.24 && rimWhiteRatio < 0.5) return -1;

  const edgeSupportScore = (supportedSamples / Math.max(1, totalEdgeSamples)) * 46;
  const contrastScore = (contrastJumps / Math.max(1, totalEdgeSamples)) * 16;
  const rectScore = Math.min(1, rectFill / 0.88) * 14;

  // Strongly favor white/neutral document surface packed with readable text/graphics
  const whitePaperScore = Math.min(1, whiteRatio / 0.58) * 22;
  const textInkScore = Math.min(1, textInkRatio / 0.14) * 16;
  const cleanRimBonus =
    rimWhiteRatio >= 0.58 && rimPlasticRatio <= 0.12 && textInkRatio >= 0.03
      ? 14
      : rimPlasticRatio >= 0.14
        ? -Math.min(55, rimPlasticRatio * 85)
        : 0;

  // Aspect ratio alignment check (supports all document shapes: A4, Letter, Receipts, Folded halves, Notebooks)
  const sz = quadPixelSize(quad, w, h);
  const longSide = Math.max(sz.width, sz.height);
  const shortSide = Math.max(1, Math.min(sz.width, sz.height));
  const aspect = longSide / shortSide;

  let aspectScore = 0;
  if (mode === 'nid') {
    const diff = Math.abs(aspect - 1.586);
    if (diff <= 0.35) aspectScore = 14 - diff * 18;
    else if (diff <= 0.7) aspectScore = 6 - diff * 6;
    else aspectScore = -12;
  } else {
    const diff = Math.abs(aspect - 1.414);
    if (aspect >= 1.0 && aspect <= 2.75) aspectScore = Math.max(6, 14 - diff * 9);
    else aspectScore = -8;
  }

  // Slight preference against false full-frame borders (>90% area)
  const giantPenalty = area > 0.9 ? -14 : 0;

  return (
    edgeSupportScore +
    contrastScore +
    rectScore +
    whitePaperScore +
    textInkScore +
    cleanRimBonus +
    aspectScore +
    giantPenalty
  );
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
  const minArea = mode === 'nid' ? 0.05 : 0.08;
  const sizeOk = area >= minArea && area <= 0.96;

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

  // Cosine <= 0.44 allows flat overhead capture even on slightly folded/bent paper edges
  const maxAllowedCos = mode === 'nid' ? 0.4 : 0.44;
  const minSym = mode === 'nid' ? 0.68 : 0.62;
  const angleOk = maxCos <= maxAllowedCos && widthSym >= minSym && heightSym >= minSym;

  if (!placementOk) {
    return {
      ok: false,
      angleOk,
      placementOk: false,
      sizeOk,
      subtitle: 'Move back — fit all 4 corners inside frame',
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

function medianOf(values: number[]): number {
  if (values.length === 0) return 128;
  values.sort((a, b) => a - b);
  return values[values.length >> 1];
}

/**
 * Multi-pass surface-normalized document/ID quad detector (< 12ms):
 * 1) Smoothed 3x3 luminance & RGB channels suppress table grain/noise while preserving crisp card/paper rims.
 * 2) Robust 4-side median + bilinear background surface model cancels uneven desk lighting & shadows.
 * 3) Vector RGB+luminance Sobel catches both isoluminant colored cards AND white-on-white paper seams.
 * 4) Evaluates all candidate components across 4 segmentation passes using edge-support, rectangularity, and aspect ratio.
 */
export function detectDocumentQuad(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  mode: 'nid' | 'document' = 'document'
): QuadPoints | null {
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

  // Robust per-side median desk color estimation (handles uneven lighting/shadows & single-edge occlusion)
  const bandX = Math.max(3, Math.floor(w * 0.06));
  const bandY = Math.max(3, Math.floor(h * 0.06));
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

  const allCandidates: MaskCandidate[] = [];
  const collect = (mask: Uint8Array) => {
    const found = extractQuadsFromBinaryMask(mask, w, h, rgba, gradVec, mode);
    for (const c of found) allCandidates.push(c);
  };

  // Strategy 1: Bilinear desk-surface subtraction (handles uneven lighting, warm shadows & colored/textured docs)
  const surfMask = new Uint8Array(n);
  const colorDeltaThresh = mode === 'nid' ? 20 : 21;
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
      const colorDiff =
        (Math.abs(sR[i] - bgR) + Math.abs(sG[i] - bgG) + Math.abs(sB[i] - bgB)) * 0.3333;
      const lumDiff = Math.abs(sLum[i] - bgL);
      surfMask[i] = colorDiff >= colorDeltaThresh || lumDiff >= 23 ? 1 : 0;
    }
  }
  collect(surfMask);

  // Strategy 2: Strictly neutral white/light document/card (rejects green/blue/colored plastic lamination sleeves)
  if (!isLightOrWhiteDesk || avgBorderScore < 138) {
    const strictMask = new Uint8Array(n);
    const strictScoreThresh = Math.max(78, Math.min(200, otsu - 6));
    for (let i = 0; i < n; i++) {
      const maxAllowedChroma = sLum[i] > 155 ? 36 : 30;
      strictMask[i] =
        whiteScore[i] >= strictScoreThresh && sLum[i] >= 112 && chromaArr[i] <= maxAllowedChroma
          ? 1
          : 0;
    }
    collect(strictMask);
  }

  // Strategy 3: Adaptive Sobel Barrier Flood-Fill (detects ANY document color/fold/pattern & white-on-white seams)
  const edgeThresh = isLightOrWhiteDesk ? 11 : 16;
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

  // Seal tiny 1-2px gaps in barrier on folded/colored paper edges using extra 8-neighbor bridge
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
    // Pixel-to-pixel continuity handles smooth table lighting gradients cleanly while stopping at edges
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

  // Strategy 4: Desk-relative bright/tinted sheet fallback (handles kraft/cream/yellow/pastel documents & dim light)
  if (!isLightOrWhiteDesk || avgBorderScore < 145) {
    const relThresh = Math.max(60, Math.min(182, Math.max(otsu - 14, Math.round(avgBorderScore + 16))));
    const warmMask = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      warmMask[i] = (whiteScore[i] >= relThresh && sLum[i] >= 88) || sLum[i] >= avgBorderLum + 26 ? 1 : 0;
    }
    collect(warmMask);
  }

  // Strategy 5: Colored / Tinted / Printed Document on neutral desk surface
  const avgBorderMaxC = Math.max(mTopR, mTopG, mTopB) - Math.min(mTopR, mTopG, mTopB);
  if (avgBorderMaxC <= 32 && mode === 'document') {
    const chromaMask = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (chromaArr[i] >= 26 || Math.abs(sLum[i] - avgBorderLum) >= 32) {
        chromaMask[i] = 1;
      }
    }
    collect(chromaMask);
  }

  // Strategy 6: Pure Neutral White + Enclosed Text/Ink Mask
  // Locks directly onto white printed cards/documents even inside wide green/clear polythene sleeves!
  const whiteTextBase = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (chromaArr[i] <= 29 && sLum[i] >= 118 && whiteScore[i] >= 78) {
      whiteTextBase[i] = 1;
    }
  }
  const whiteTextMask = new Uint8Array(whiteTextBase);
  for (let y = 3; y < h - 3; y++) {
    const row = y * w;
    for (let x = 3; x < w - 3; x++) {
      const i = row + x;
      if (whiteTextBase[i]) continue;
      // Include dark text, barcodes, stamps & inner borders nested next to neutral white paper pixels
      if (sLum[i] < 145 && chromaArr[i] < 46) {
        if (
          whiteTextBase[i - 3] ||
          whiteTextBase[i + 3] ||
          whiteTextBase[i - 3 * w] ||
          whiteTextBase[i + 3 * w]
        ) {
          whiteTextMask[i] = 1;
        }
      }
    }
  }
  collect(whiteTextMask);

  // Pick the highest-scoring candidate backed by actual physical edges, rectangularity, white area & text
  let bestQuad: QuadPoints | null = null;
  let bestScore = 44; // Strict minimum threshold prevents empty tables/plastic/keyboards from triggering corners
  for (const cand of allCandidates) {
    const s = scoreQuadCandidate(cand, gradVec, sR, sG, sB, sLum, chromaArr, w, h, mode);
    if (s > bestScore) {
      bestScore = s;
      bestQuad = cand.quad;
    }
  }

  // White-on-white table fallback: when background around white paper is ALSO white/light,
  // cluster sharp text on white background and project an accurate A4-aspect perspective quad.
  if (!bestQuad && mode === 'document' && isLightOrWhiteDesk) {
    bestQuad = detectTextAnchoredA4Quad(sLum, chromaArr, gradVec, w, h);
  }

  if (bestQuad) {
    bestQuad = trimLaminationPlasticRim(bestQuad, gradVec, sR, sG, sB, sLum, w, h, mode);
  }

  return bestQuad;
}

/**
 * Projects an A4-proportioned (1:1.414 or 1.414:1) quad cleanly around a normalized text box (0..1000).
 * Ideal when a white document lies on a white desk where outer edges blend into the table.
 */
export function projectTextAnchoredA4Quad(
  box: { ymin: number; xmin: number; ymax: number; xmax: number },
  frameAspect = 1.333
): QuadPoints {
  const bx0 = Math.max(0.02, Math.min(0.95, box.xmin / 1000));
  const by0 = Math.max(0.02, Math.min(0.95, box.ymin / 1000));
  const bx1 = Math.max(bx0 + 0.05, Math.min(0.98, box.xmax / 1000));
  const by1 = Math.max(by0 + 0.05, Math.min(0.98, box.ymax / 1000));

  const bw = bx1 - bx0;
  const bh = by1 - by0;
  const cx = (bx0 + bx1) * 0.5;
  const cy = (by0 + by1) * 0.5;

  // Estimate physical paper aspect based on visual spans & frame aspect
  const physW = bw * Math.max(0.5, frameAspect);
  const physH = bh;
  const isLandscapePage = physW > physH * 1.08;
  const targetPhysAspect = isLandscapePage ? 1.414 : 1 / 1.414;

  // Pad comfortably around detected text block for A4 page margins
  let padPhysW = physW * 1.24;
  let padPhysH = physH * 1.22;
  if (padPhysW / Math.max(0.05, padPhysH) < targetPhysAspect) {
    padPhysW = padPhysH * targetPhysAspect;
  } else {
    padPhysH = padPhysW / targetPhysAspect;
  }

  let normW = padPhysW / Math.max(0.5, frameAspect);
  let normH = padPhysH;
  if (normW > 0.92) {
    const s = 0.92 / normW;
    normW *= s;
    normH *= s;
  }
  if (normH > 0.92) {
    const s = 0.92 / normH;
    normW *= s;
    normH *= s;
  }

  const halfW = Math.max(0.16, normW * 0.5);
  const halfH = Math.max(0.16, normH * 0.5);
  const clampedCx = Math.max(halfW + 0.02, Math.min(0.98 - halfW, cx));
  const clampedCy = Math.max(halfH + 0.02, Math.min(0.98 - halfH, cy));

  return [
    { x: Math.max(0.02, clampedCx - halfW), y: Math.max(0.02, clampedCy - halfH) },
    { x: Math.min(0.98, clampedCx + halfW), y: Math.max(0.02, clampedCy - halfH) },
    { x: Math.min(0.98, clampedCx + halfW), y: Math.min(0.98, clampedCy + halfH) },
    { x: Math.max(0.02, clampedCx - halfW), y: Math.min(0.98, clampedCy + halfH) },
  ];
}

function detectTextAnchoredA4Quad(
  sLum: Uint8Array,
  chromaArr: Uint8Array,
  gradVec: Uint8Array,
  w: number,
  h: number
): QuadPoints | null {
  const gxN = 36;
  const gyN = 36;
  const cellInk = new Uint16Array(gxN * gyN);
  const cellWhite = new Uint16Array(gxN * gyN);
  const cellTotal = new Uint16Array(gxN * gyN);

  for (let y = 3; y < h - 3; y++) {
    const cy = Math.min(gyN - 1, Math.floor((y / h) * gyN));
    const row = y * w;
    for (let x = 3; x < w - 3; x++) {
      const cx = Math.min(gxN - 1, Math.floor((x / w) * gxN));
      const cIdx = cy * gxN + cx;
      const idx = row + x;
      cellTotal[cIdx]++;
      const lum = sLum[idx];
      const chr = chromaArr[idx];
      if (chr <= 28 && lum >= 132) {
        cellWhite[cIdx]++;
      }
      if (lum < 152 && gradVec[idx] >= 16 && chr <= 52) {
        cellInk[cIdx]++;
      }
    }
  }

  const activeCells = new Uint8Array(gxN * gyN);
  let activeCount = 0;
  for (let i = 0; i < gxN * gyN; i++) {
    const tot = Math.max(1, cellTotal[i]);
    if (cellInk[i] >= 2 && cellWhite[i] / tot >= 0.25) {
      activeCells[i] = 1;
      activeCount++;
    }
  }
  if (activeCount < 8) return null;

  // Keep only cells supported by neighbor text cells so isolated desk marks are ignored
  let minGx = gxN;
  let maxGx = -1;
  let minGy = gyN;
  let maxGy = -1;
  let clusteredCells = 0;

  for (let gy = 0; gy < gyN; gy++) {
    for (let gx = 0; gx < gxN; gx++) {
      if (!activeCells[gy * gxN + gx]) continue;
      let neighbors = 0;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = gx + dx;
          const ny = gy + dy;
          if (nx >= 0 && nx < gxN && ny >= 0 && ny < gyN && activeCells[ny * gxN + nx]) {
            neighbors++;
          }
        }
      }
      if (neighbors >= 2) {
        clusteredCells++;
        if (gx < minGx) minGx = gx;
        if (gx > maxGx) maxGx = gx;
        if (gy < minGy) minGy = gy;
        if (gy > maxGy) maxGy = gy;
      }
    }
  }

  if (clusteredCells < 8 || maxGx <= minGx || maxGy <= minGy) return null;
  const spanX = (maxGx - minGx + 1) / gxN;
  const spanY = (maxGy - minGy + 1) / gyN;
  if (spanX < 0.16 || spanY < 0.16) return null;

  return projectTextAnchoredA4Quad(
    {
      xmin: Math.round((minGx / gxN) * 1000),
      ymin: Math.round((minGy / gyN) * 1000),
      xmax: Math.round(((maxGx + 1) / gxN) * 1000),
      ymax: Math.round(((maxGy + 1) / gyN) * 1000),
    },
    w / Math.max(1, h)
  );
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
  mode: 'nid' | 'document' = 'document'
): QuadPoints {
  const n = w * h;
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
      const pts = [
        (ym * w + xm) * 4, (ym * w + x) * 4, (ym * w + xp) * 4,
        (y * w + xm) * 4,  i * 4,            (y * w + xp) * 4,
        (yp * w + xm) * 4, (yp * w + x) * 4, (yp * w + xp) * 4,
      ];
      const r = (rgba[pts[0]] + 2 * rgba[pts[1]] + rgba[pts[2]] + 2 * rgba[pts[3]] + 4 * rgba[pts[4]] + 2 * rgba[pts[5]] + rgba[pts[6]] + 2 * rgba[pts[7]] + rgba[pts[8]]) >> 4;
      const g = (rgba[pts[0] + 1] + 2 * rgba[pts[1] + 1] + rgba[pts[2] + 1] + 2 * rgba[pts[3] + 1] + 4 * rgba[pts[4] + 1] + 2 * rgba[pts[5] + 1] + rgba[pts[6] + 1] + 2 * rgba[pts[7] + 1] + rgba[pts[8] + 1]) >> 4;
      const b = (rgba[pts[0] + 2] + 2 * rgba[pts[1] + 2] + rgba[pts[2] + 2] + 2 * rgba[pts[3] + 2] + 4 * rgba[pts[4] + 2] + 2 * rgba[pts[5] + 2] + rgba[pts[6] + 2] + 2 * rgba[pts[7] + 2] + rgba[pts[8] + 2]) >> 4;
      sR[i] = r;
      sG[i] = g;
      sB[i] = b;
      sLum[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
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

  const snapped = snapQuadToPeakEdges(seedQuad, gradVec, w, h);
  const trimmed = trimLaminationPlasticRim(snapped, gradVec, sR, sG, sB, sLum, w, h, mode);

  // Allow full plastic pouch trim while protecting against wild outlier jumps
  for (let i = 0; i < 4; i++) {
    if (Math.hypot(trimmed[i].x - seedQuad[i].x, trimmed[i].y - seedQuad[i].y) > 0.36) {
      return seedQuad;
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
  mode: 'nid' | 'document'
): QuadPoints {
  const clampPt = (pt: Point2D): Point2D => ({
    x: Math.max(0.008, Math.min(0.992, pt.x)),
    y: Math.max(0.008, Math.min(0.992, pt.y)),
  });

  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) * 0.25;
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) * 0.25;
  const edgeLines: Array<{ a: number; b: number; c: number } | null> = [];
  let trimmedAnySide = false;

  const pixelSat = (idx: number) =>
    Math.max(sR[idx], sG[idx], sB[idx]) - Math.min(sR[idx], sG[idx], sB[idx]);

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
    const maxInwardPx = Math.max(
      8,
      Math.min(
        Math.round(Math.max(w, h) * 0.34),
        Math.round(perpSpanPx * (mode === 'nid' ? 0.32 : 0.22))
      )
    );

    const mx = midX - cx;
    const my = midY - cy;
    const mLen = Math.hypot(mx, my) || 1;
    // Outward normal (nx, ny); inward direction is (-nx, -ny)
    const nx = mx / mLen;
    const ny = my / mLen;

    const samples = 24;
    const sampleTs: number[] = [];
    for (let s = 0; s < samples; s++) {
      sampleTs.push(0.1 + (0.8 * s) / (samples - 1));
    }

    const sampleAtOffset = (t: number, inwardPx: number) => {
      const px = Math.round((a.x + (b.x - a.x) * t) * (w - 1) - nx * inwardPx);
      const py = Math.round((a.y + (b.y - a.y) * t) * (h - 1) - ny * inwardPx);
      if (px < 1 || px >= w - 1 || py < 1 || py >= h - 1) return null;
      return py * w + px;
    };

    // Baseline appearance 4px outside & 2px inside the initial quad perimeter
    const deskR: number[] = [];
    const deskG: number[] = [];
    const deskB: number[] = [];
    const deskL: number[] = [];
    const edgeSatVals: number[] = [];
    const edgeLumVals: number[] = [];

    for (const t of sampleTs) {
      const outIdx = sampleAtOffset(t, -4);
      if (outIdx !== null) {
        deskR.push(sR[outIdx]);
        deskG.push(sG[outIdx]);
        deskB.push(sB[outIdx]);
        deskL.push(sLum[outIdx]);
      }
      const in2Idx = sampleAtOffset(t, 2);
      if (in2Idx !== null) {
        edgeSatVals.push(pixelSat(in2Idx));
        edgeLumVals.push(sLum[in2Idx]);
      }
    }
    const baseDeskR = medianOf(deskR);
    const baseDeskG = medianOf(deskG);
    const baseDeskB = medianOf(deskB);
    const baseDeskL = medianOf(deskL);

    // Per-ray inner card boundary scan (handles angled green/clear pouches without trapezoid skew!)
    const rayHits: Array<{ x: number; y: number; d: number }> = [];
    for (const t of sampleTs) {
      const idx2 = sampleAtOffset(t, 2);
      if (idx2 === null) continue;
      const sat2 = pixelSat(idx2);
      const lum2 = sLum[idx2];
      const deskDiff2 =
        (Math.abs(sR[idx2] - baseDeskR) +
          Math.abs(sG[idx2] - baseDeskG) +
          Math.abs(sB[idx2] - baseDeskB)) *
        0.3333;

      const startsOnPlasticOrDesk =
        sat2 >= 22 ||
        lum2 < 118 ||
        (deskDiff2 <= 24 && Math.abs(lum2 - baseDeskL) <= 26);

      if (!startsOnPlasticOrDesk) continue;

      let hitD = -1;
      for (let d = 3; d <= maxInwardPx - 6; d++) {
        const idxD = sampleAtOffset(t, d);
        const idxPrev = sampleAtOffset(t, Math.max(0, d - 3));
        const idxInA = sampleAtOffset(t, d + 3);
        const idxInB = sampleAtOffset(t, d + 6);
        if (idxD === null || idxPrev === null || idxInA === null || idxInB === null) break;

        const inLumA = sLum[idxInA];
        const inSatA = pixelSat(idxInA);
        const inLumB = sLum[idxInB];
        const inSatB = pixelSat(idxInB);
        const prevSat = pixelSat(idxPrev);
        const prevLum = sLum[idxPrev];

        const entersNeutralPaper =
          inLumA >= 122 &&
          inLumB >= 122 &&
          inSatA <= 28 &&
          inSatB <= 28;
        if (!entersNeutralPaper) continue;

        const edgeGrad = gradVec[idxD];
        const satDrop = prevSat - Math.min(inSatA, inSatB);
        const lumRise = Math.min(inLumA, inLumB) - prevLum;
        const darkPrintedBorder = sLum[idxD] < 85 && pixelSat(idxD) <= 32;

        if (edgeGrad >= 11 || satDrop >= 10 || lumRise >= 14 || darkPrintedBorder) {
          hitD = darkPrintedBorder ? Math.max(0, d - 1) : d;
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
    if (rayHits.length >= 8) {
      const medD = medianOf(rayHits.map((r) => r.d));
      const tol = Math.max(6, Math.round(maxInwardPx * 0.25));
      const inliers = rayHits.filter((r) => Math.abs(r.d - medD) <= tol);
      if (medD >= 2.5 && inliers.length >= 6) {
        const line = fitLine(inliers);
        if (line) {
          fittedInnerLine = line;
          trimmedAnySide = true;
        }
      }
    }

    if (fittedInnerLine) {
      edgeLines.push(fittedInnerLine);
      continue;
    }

    // Fallback uniform shift check when edge transition is ultra-subtle
    let bestInwardShift = 0;
    let bestInwardScore = 0;
    for (let d = 3; d <= maxInwardPx; d++) {
      let edgeHits = 0;
      let gradSum = 0;
      let innerBlackHits = 0;
      const stripDiffs: number[] = [];
      const stripLumDiffs: number[] = [];
      const innerJumps: number[] = [];
      const midLums: number[] = [];
      const midSats: number[] = [];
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
        if (sLum[edgeIdx] < 80) innerBlackHits++;

        const deskDiff =
          (Math.abs(sR[midIdx] - baseDeskR) +
            Math.abs(sG[midIdx] - baseDeskG) +
            Math.abs(sB[midIdx] - baseDeskB)) *
          0.3333;
        stripDiffs.push(deskDiff);
        stripLumDiffs.push(Math.abs(sLum[midIdx] - baseDeskL));

        const jump =
          (Math.abs(sR[insideIdx] - sR[midIdx]) +
            Math.abs(sG[insideIdx] - sG[midIdx]) +
            Math.abs(sB[insideIdx] - sB[midIdx])) *
          0.3333;
        innerJumps.push(jump);

        midLums.push(sLum[midIdx]);
        midSats.push(pixelSat(midIdx));
        insideLums.push(sLum[insideIdx]);
        insideSats.push(pixelSat(insideIdx));
      }

      if (stripDiffs.length < 10) continue;
      const coverage = edgeHits / sampleTs.length;
      const meanGrad = gradSum / sampleTs.length;
      const medDeskDiff = medianOf(stripDiffs);
      const medLumDiff = medianOf(stripLumDiffs);
      const medInnerJump = medianOf(innerJumps);
      const midLum = medianOf(midLums);
      const midSat = medianOf(midSats);
      const insideLum = medianOf(insideLums);
      const insideSat = medianOf(insideSats);

      const isTintedPlasticToWhiteCard =
        midSat >= 22 &&
        insideSat <= 28 &&
        insideLum >= 122 &&
        (medInnerJump >= 8 || insideLum - midLum >= 8);

      const isTranslucentRim =
        (medDeskDiff <= 28 && medLumDiff <= 30 && medInnerJump >= 9) ||
        (medDeskDiff <= 18 && coverage >= 0.52 && meanGrad >= 14) ||
        (midLum >= 165 && midSat <= 32 && medInnerJump >= 11 && (insideSat >= 22 || insideLum < 120)) ||
        isTintedPlasticToWhiteCard;

      if (coverage >= 0.4 && meanGrad >= 12 && isTranslucentRim) {
        const plasticBonus = isTintedPlasticToWhiteCard ? 24 : 0;
        const score = coverage * 40 + meanGrad + medInnerJump * 0.7 - medDeskDiff * 0.3 + plasticBonus;
        if (score > bestInwardScore) {
          bestInwardScore = score;
          bestInwardShift = innerBlackHits >= 7 ? Math.max(0, d - 1) : d;
        }
      }
    }

    if (bestInwardShift >= 3) {
      trimmedAnySide = true;
    }
    const shiftX = (-nx * bestInwardShift) / Math.max(1, w - 1);
    const shiftY = (-ny * bestInwardShift) / Math.max(1, h - 1);
    const sa = { x: a.x + shiftX, y: a.y + shiftY };
    const sb = { x: b.x + shiftX, y: b.y + shiftY };
    edgeLines.push(fitLine([sa, sb]));
  }

  if (trimmedAnySide && edgeLines[0] && edgeLines[1] && edgeLines[2] && edgeLines[3]) {
    const cTL = intersectLines(edgeLines[3], edgeLines[0]);
    const cTR = intersectLines(edgeLines[0], edgeLines[1]);
    const cBR = intersectLines(edgeLines[1], edgeLines[2]);
    const cBL = intersectLines(edgeLines[2], edgeLines[3]);
    if (cTL && cTR && cBR && cBL) {
      const trimmed: QuadPoints = [clampPt(cTL), clampPt(cTR), clampPt(cBR), clampPt(cBL)];
      if (
        isConvexQuad(trimmed) &&
        hasValidCornerAngles(trimmed) &&
        quadArea(trimmed) >= 0.04 &&
        quadArea(trimmed) <= 0.94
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
 * into a straight, rectangular canvas with sharp Catmull-Rom bicubic interpolation
 * so text edges and fine strokes never get blurred.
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
  const maxX = srcW - 1;
  const maxY = srcH - 1;

  for (let y = 0; y < outH; y++) {
    const rowBaseX = h1 * y + h2;
    const rowBaseY = h4 * y + h5;
    const rowBaseW = h7 * y + h8;

    for (let x = 0; x < outW; x++) {
      const denom = h6 * x + rowBaseW;
      const sx = (h0 * x + rowBaseX) / denom;
      const sy = (h3 * x + rowBaseY) / denom;

      if (sx < 0 || sx > maxX || sy < 0 || sy > maxY) {
        const outIdx = (y * outW + x) * 4;
        dst[outIdx] = 255;
        dst[outIdx + 1] = 255;
        dst[outIdx + 2] = 255;
        dst[outIdx + 3] = 255;
        continue;
      }

      const ix = sx >= maxX ? maxX : Math.floor(sx);
      const iy = sy >= maxY ? maxY : Math.floor(sy);
      const fx = sx >= maxX ? 0 : sx - ix;
      const fy = sy >= maxY ? 0 : sy - iy;

      // Catmull-Rom bicubic weights (a = -0.5) preserve sharp character edges without blur
      const fx2 = fx * fx;
      const fx3 = fx2 * fx;
      const wx0 = -0.5 * fx3 + fx2 - 0.5 * fx;
      const wx1 = 1.5 * fx3 - 2.5 * fx2 + 1.0;
      const wx2 = -1.5 * fx3 + 2.0 * fx2 + 0.5 * fx;
      const wx3 = 0.5 * fx3 - 0.5 * fx2;

      const fy2 = fy * fy;
      const fy3 = fy2 * fy;
      const wy0 = -0.5 * fy3 + fy2 - 0.5 * fy;
      const wy1 = 1.5 * fy3 - 2.5 * fy2 + 1.0;
      const wy2 = -1.5 * fy3 + 2.0 * fy2 + 0.5 * fy;
      const wy3 = 0.5 * fy3 - 0.5 * fy2;

      const xm1 = ix > 0 ? ix - 1 : 0;
      const x0 = ix;
      const xp1 = ix + 1 <= maxX ? ix + 1 : maxX;
      const xp2 = ix + 2 <= maxX ? ix + 2 : maxX;

      const ym1 = iy > 0 ? iy - 1 : 0;
      const y0 = iy;
      const yp1 = iy + 1 <= maxY ? iy + 1 : maxY;
      const yp2 = iy + 2 <= maxY ? iy + 2 : maxY;

      const r0 = ym1 * srcW;
      const r1 = y0 * srcW;
      const r2 = yp1 * srcW;
      const r3 = yp2 * srcW;

      const p00 = (r0 + xm1) * 4, p01 = (r0 + x0) * 4, p02 = (r0 + xp1) * 4, p03 = (r0 + xp2) * 4;
      const p10 = (r1 + xm1) * 4, p11 = (r1 + x0) * 4, p12 = (r1 + xp1) * 4, p13 = (r1 + xp2) * 4;
      const p20 = (r2 + xm1) * 4, p21 = (r2 + x0) * 4, p22 = (r2 + xp1) * 4, p23 = (r2 + xp2) * 4;
      const p30 = (r3 + xm1) * 4, p31 = (r3 + x0) * 4, p32 = (r3 + xp1) * 4, p33 = (r3 + xp2) * 4;

      const rr =
        wy0 * (srcData[p00] * wx0 + srcData[p01] * wx1 + srcData[p02] * wx2 + srcData[p03] * wx3) +
        wy1 * (srcData[p10] * wx0 + srcData[p11] * wx1 + srcData[p12] * wx2 + srcData[p13] * wx3) +
        wy2 * (srcData[p20] * wx0 + srcData[p21] * wx1 + srcData[p22] * wx2 + srcData[p23] * wx3) +
        wy3 * (srcData[p30] * wx0 + srcData[p31] * wx1 + srcData[p32] * wx2 + srcData[p33] * wx3);

      const gg =
        wy0 * (srcData[p00 + 1] * wx0 + srcData[p01 + 1] * wx1 + srcData[p02 + 1] * wx2 + srcData[p03 + 1] * wx3) +
        wy1 * (srcData[p10 + 1] * wx0 + srcData[p11 + 1] * wx1 + srcData[p12 + 1] * wx2 + srcData[p13 + 1] * wx3) +
        wy2 * (srcData[p20 + 1] * wx0 + srcData[p21 + 1] * wx1 + srcData[p22 + 1] * wx2 + srcData[p23 + 1] * wx3) +
        wy3 * (srcData[p30 + 1] * wx0 + srcData[p31 + 1] * wx1 + srcData[p32 + 1] * wx2 + srcData[p33 + 1] * wx3);

      const bb =
        wy0 * (srcData[p00 + 2] * wx0 + srcData[p01 + 2] * wx1 + srcData[p02 + 2] * wx2 + srcData[p03 + 2] * wx3) +
        wy1 * (srcData[p10 + 2] * wx0 + srcData[p11 + 2] * wx1 + srcData[p12 + 2] * wx2 + srcData[p13 + 2] * wx3) +
        wy2 * (srcData[p20 + 2] * wx0 + srcData[p21 + 2] * wx1 + srcData[p22 + 2] * wx2 + srcData[p23 + 2] * wx3) +
        wy3 * (srcData[p30 + 2] * wx0 + srcData[p31 + 2] * wx1 + srcData[p32 + 2] * wx2 + srcData[p33 + 2] * wx3);

      const outIdx = (y * outW + x) * 4;
      dst[outIdx] = rr < 0 ? 0 : rr > 255 ? 255 : Math.round(rr);
      dst[outIdx + 1] = gg < 0 ? 0 : gg > 255 ? 255 : Math.round(gg);
      dst[outIdx + 2] = bb < 0 ? 0 : bb > 255 ? 255 : Math.round(bb);
      dst[outIdx + 3] = 255;
    }
  }

  dstCtx.putImageData(dstImgData, 0, 0);
  return dstCanvas;
}

export interface PerspectiveMeshLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/**
 * Generates projective perspective-foreshortened internal warp mesh lines across a detected quad
 * so the live camera viewfinder displays a true 3D-warped mesh overlay inside the outer frame.
 */
export function evaluatePerspectiveMeshLines(
  quad: QuadPoints,
  viewportW: number,
  viewportH: number,
  divisions = 4
): PerspectiveMeshLine[] {
  const pxQuad: [Point2D, Point2D, Point2D, Point2D] = [
    { x: quad[0].x * viewportW, y: quad[0].y * viewportH },
    { x: quad[1].x * viewportW, y: quad[1].y * viewportH },
    { x: quad[2].x * viewportW, y: quad[2].y * viewportH },
    { x: quad[3].x * viewportW, y: quad[3].y * viewportH },
  ];
  const H = solveHomographyInverse(1, 1, pxQuad);
  const project = (u: number, v: number): Point2D => {
    const denom = H[6] * u + H[7] * v + H[8];
    const safeDenom = Math.abs(denom) < 1e-5 ? 1e-5 : denom;
    return {
      x: (H[0] * u + H[1] * v + H[2]) / safeDenom,
      y: (H[3] * u + H[4] * v + H[5]) / safeDenom,
    };
  };

  const lines: PerspectiveMeshLine[] = [];
  for (let i = 1; i < divisions; i++) {
    const t = i / divisions;
    const vStart = project(t, 0);
    const vEnd = project(t, 1);
    lines.push({ x1: vStart.x, y1: vStart.y, x2: vEnd.x, y2: vEnd.y });

    const hStart = project(0, t);
    const hEnd = project(1, t);
    lines.push({ x1: hStart.x, y1: hStart.y, x2: hEnd.x, y2: hEnd.y });
  }
  return lines;
}

