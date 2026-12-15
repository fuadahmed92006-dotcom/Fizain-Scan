export type CloudVisionFeatureType =
  | 'DOCUMENT_TEXT_DETECTION'
  | 'OBJECT_LOCALIZATION'
  | 'FACE_DETECTION'
  | 'LABEL_DETECTION';

export interface NormalizedBox {
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
}

export interface VisionLocalizedObject {
  name: string;
  score: number;
  box: NormalizedBox;
}

export interface VisionFaceInfo {
  box: NormalizedBox;
  rollAngle: number;
  tiltAngle: number;
  confidence: number;
}

export interface CloudVisionSummary {
  used: boolean;
  ocrText: string;
  textRegionBox: NormalizedBox | null;
  detectedLanguage: string;
  textOrientationDegrees: 0 | 90 | 180 | 270 | null;
  textOrientationConfidence: number;
  localizedObjects: VisionLocalizedObject[];
  labels: string[];
  face: VisionFaceInfo | null;
  contextPrompt: string;
}

export function resolveCloudVisionApiKey(
  envRecord?: Record<string, string | undefined>
): string | null {
  const source = envRecord ?? (typeof process !== 'undefined' ? process.env : {});
  const key =
    source.CLOUD_VISION_API_KEY ||
    source.GOOGLE_CLOUD_VISION_API_KEY ||
    source.CLOUD_VISION_API ||
    source.VISION_API_KEY ||
    source.GOOGLE_VISION_API_KEY ||
    '';
  const trimmed = key.trim();
  return trimmed.length > 8 ? trimmed : null;
}

function clamp1000(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(1000, Math.round(val)));
}

export async function analyzeWithCloudVision(
  cleanBase64: string,
  features: CloudVisionFeatureType[],
  apiKey: string | null,
  timeoutMs = 2400
): Promise<CloudVisionSummary | null> {
  if (!apiKey || !cleanBase64) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(
      `https://vision.googleapis.com/v1/images:annotate?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requests: [
            {
              image: { content: cleanBase64 },
              features: features.map((type) => ({
                type,
                maxResults: type === 'LABEL_DETECTION' ? 10 : type === 'OBJECT_LOCALIZATION' ? 12 : 5,
              })),
            },
          ],
        }),
      }
    );

    if (!res.ok) return null;
    const json = (await res.json()) as {
      responses?: Array<{
        error?: { message?: string };
        fullTextAnnotation?: {
          text?: string;
          pages?: Array<{
            width?: number;
            height?: number;
            property?: {
              detectedLanguages?: Array<{ languageCode?: string; confidence?: number }>;
            };
            blocks?: Array<{
              boundingBox?: { vertices?: Array<{ x?: number; y?: number }> };
              paragraphs?: Array<{
                words?: Array<{
                  boundingBox?: { vertices?: Array<{ x?: number; y?: number }> };
                }>;
              }>;
            }>;
          }>;
        };
        localizedObjectAnnotations?: Array<{
          name?: string;
          score?: number;
          boundingPoly?: { normalizedVertices?: Array<{ x?: number; y?: number }> };
        }>;
        labelAnnotations?: Array<{
          description?: string;
          score?: number;
        }>;
        faceAnnotations?: Array<{
          rollAngle?: number;
          tiltAngle?: number;
          detectionConfidence?: number;
          fdBoundingPoly?: { vertices?: Array<{ x?: number; y?: number }> };
          boundingPoly?: { vertices?: Array<{ x?: number; y?: number }> };
        }>;
      }>;
    };

    const first = json.responses?.[0];
    if (!first || first.error) return null;

    const fullText = first.fullTextAnnotation?.text?.trim() ?? '';
    const page0 = first.fullTextAnnotation?.pages?.[0];
    const pageW = page0?.width || 0;
    const pageH = page0?.height || 0;

    let textRegionBox: NormalizedBox | null = null;
    const orientVotes: Record<0 | 90 | 180 | 270, number> = { 0: 0, 90: 0, 180: 0, 270: 0 };
    let orientSamples = 0;

    if (pageW > 0 && pageH > 0 && Array.isArray(page0?.blocks) && page0.blocks.length > 0) {
      let minX = 1000;
      let minY = 1000;
      let maxX = 0;
      let maxY = 0;
      let foundVerts = false;

      for (const blk of page0.blocks) {
        const verts = blk.boundingBox?.vertices;
        if (Array.isArray(verts)) {
          for (const v of verts) {
            if (typeof v.x === 'number' && typeof v.y === 'number') {
              foundVerts = true;
              const nx = clamp1000((v.x / pageW) * 1000);
              const ny = clamp1000((v.y / pageH) * 1000);
              if (nx < minX) minX = nx;
              if (nx > maxX) maxX = nx;
              if (ny < minY) minY = ny;
              if (ny > maxY) maxY = ny;
            }
          }
        }

        if (Array.isArray(blk.paragraphs)) {
          for (const para of blk.paragraphs) {
            if (!Array.isArray(para.words)) continue;
            for (const word of para.words) {
              const wv = word.boundingBox?.vertices;
              if (!Array.isArray(wv) || wv.length < 4) continue;
              const x0 = wv[0]?.x;
              const y0 = wv[0]?.y;
              const x1 = wv[1]?.x;
              const y1 = wv[1]?.y;
              const x3 = wv[3]?.x;
              const y3 = wv[3]?.y;
              if (
                typeof x0 !== 'number' ||
                typeof y0 !== 'number' ||
                typeof x1 !== 'number' ||
                typeof y1 !== 'number' ||
                typeof x3 !== 'number' ||
                typeof y3 !== 'number'
              ) {
                continue;
              }
              const dx = x1 - x0;
              const dy = y1 - y0;
              const gx = x3 - x0;
              const gy = y3 - y0;
              const wLen = Math.hypot(dx, dy);
              const hLen = Math.hypot(gx, gy);
              if (wLen < 8 || hLen < 6) continue;

              if (Math.abs(dx) > Math.abs(dy) * 1.35 && Math.abs(gy) > Math.abs(gx) * 1.35) {
                if (dx > 0 && gy > 0) {
                  orientVotes[0] += 1;
                  orientSamples += 1;
                } else if (dx < 0 && gy < 0) {
                  orientVotes[180] += 1;
                  orientSamples += 1;
                }
              } else if (Math.abs(dy) > Math.abs(dx) * 1.35 && Math.abs(gx) > Math.abs(gy) * 1.35) {
                if (dy < 0 && gx > 0) {
                  orientVotes[90] += 1;
                  orientSamples += 1;
                } else if (dy > 0 && gx < 0) {
                  orientVotes[270] += 1;
                  orientSamples += 1;
                }
              }
            }
          }
        }
      }

      if (foundVerts && maxX > minX && maxY > minY) {
        textRegionBox = { ymin: minY, xmin: minX, ymax: maxY, xmax: maxX };
      }
    }

    let textOrientationDegrees: 0 | 90 | 180 | 270 | null = null;
    let textOrientationConfidence = 0;
    if (orientSamples >= 2) {
      const entries: Array<[0 | 90 | 180 | 270, number]> = [
        [0, orientVotes[0]],
        [90, orientVotes[90]],
        [180, orientVotes[180]],
        [270, orientVotes[270]],
      ];
      entries.sort((a, b) => b[1] - a[1]);
      const [bestDeg, bestCount] = entries[0];
      const conf = bestCount / orientSamples;
      if (conf >= 0.7) {
        textOrientationDegrees = bestDeg;
        textOrientationConfidence = Number(conf.toFixed(2));
      }
    }

    const detectedLanguage =
      page0?.property?.detectedLanguages?.[0]?.languageCode?.trim() || '';

    const localizedObjects: VisionLocalizedObject[] = Array.isArray(
      first.localizedObjectAnnotations
    )
      ? first.localizedObjectAnnotations
          .map((obj) => {
            const verts = obj.boundingPoly?.normalizedVertices;
            if (!obj.name || !Array.isArray(verts) || verts.length < 3) return null;
            const xs = verts.map((v) => clamp1000((v.x ?? 0) * 1000));
            const ys = verts.map((v) => clamp1000((v.y ?? 0) * 1000));
            return {
              name: obj.name.trim(),
              score: Number((obj.score ?? 0).toFixed(2)),
              box: {
                ymin: Math.min(...ys),
                xmin: Math.min(...xs),
                ymax: Math.max(...ys),
                xmax: Math.max(...xs),
              },
            };
          })
          .filter((item): item is VisionLocalizedObject => item !== null)
      : [];

    const labels: string[] = Array.isArray(first.labelAnnotations)
      ? first.labelAnnotations
          .filter((l) => typeof l.description === 'string' && (l.score ?? 0) >= 0.55)
          .map((l) => l.description!.trim())
          .slice(0, 8)
      : [];

    let face: VisionFaceInfo | null = null;
    const face0 = first.faceAnnotations?.[0];
    if (face0) {
      const verts = face0.fdBoundingPoly?.vertices ?? face0.boundingPoly?.vertices;
      if (Array.isArray(verts) && verts.length >= 3) {
        const xs = verts.map((v) => v.x ?? 0);
        const ys = verts.map((v) => v.y ?? 0);
        const fMinX = Math.min(...xs);
        const fMaxX = Math.max(...xs);
        const fMinY = Math.min(...ys);
        const fMaxY = Math.max(...ys);
        const refW = pageW > 0 ? pageW : Math.max(1000, fMaxX * 1.35);
        const refH = pageH > 0 ? pageH : Math.max(1000, fMaxY * 1.35);
        face = {
          box: {
            ymin: clamp1000((fMinY / refH) * 1000),
            xmin: clamp1000((fMinX / refW) * 1000),
            ymax: clamp1000((fMaxY / refH) * 1000),
            xmax: clamp1000((fMaxX / refW) * 1000),
          },
          rollAngle: Number(face0.rollAngle ?? 0),
          tiltAngle: Number(face0.tiltAngle ?? 0),
          confidence: Number(face0.detectionConfidence ?? 0.9),
        };
      }
    }

    const parts: string[] = [];
    if (labels.length > 0) {
      parts.push(`Cloud Vision Labels: ${labels.join(', ')}`);
    }
    if (localizedObjects.length > 0) {
      const objStr = localizedObjects
        .map(
          (o) =>
            `${o.name} (${o.score}) @[ymin:${o.box.ymin},xmin:${o.box.xmin},ymax:${o.box.ymax},xmax:${o.box.xmax}]`
        )
        .join('; ');
      parts.push(`Cloud Vision Objects: ${objStr}`);
    }
    if (textRegionBox) {
      parts.push(
        `Cloud Vision Printed/Text Bounds (0..1000): ymin=${textRegionBox.ymin}, xmin=${textRegionBox.xmin}, ymax=${textRegionBox.ymax}, xmax=${textRegionBox.xmax}`
      );
    }
    if (fullText) {
      parts.push(
        `Cloud Vision OCR (${detectedLanguage || 'auto'}):\n"""\n${fullText.slice(0, 2200)}\n"""`
      );
    }
    if (textOrientationDegrees !== null) {
      parts.push(
        `Cloud Vision Geometric Reading Orientation: ${textOrientationDegrees}deg CW rotation needed (confidence=${textOrientationConfidence}, samples=${orientSamples})`
      );
    }
    if (face) {
      parts.push(
        `Cloud Vision Face Box: ymin=${face.box.ymin}, xmin=${face.box.xmin}, ymax=${face.box.ymax}, xmax=${face.box.xmax}, rollAngle=${face.rollAngle.toFixed(1)}deg`
      );
    }

    return {
      used: true,
      ocrText: fullText,
      textRegionBox,
      detectedLanguage,
      textOrientationDegrees,
      textOrientationConfidence,
      localizedObjects,
      labels,
      face,
      contextPrompt: parts.join('\n'),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
