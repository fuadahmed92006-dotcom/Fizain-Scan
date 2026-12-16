import { analyzeWithCloudVision, resolveCloudVisionApiKey } from '../../../shared/cloudVision';

interface PagesContext {
  request: Request;
  env: {
    GEMINI_API_KEY?: string;
    CLOUD_VISION_API_KEY?: string;
    GOOGLE_CLOUD_VISION_API_KEY?: string;
    CLOUD_VISION_API?: string;
    VISION_API_KEY?: string;
    GOOGLE_VISION_API_KEY?: string;
  };
}

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const FIREBASE_PROJECT_ID = 'gen-lang-client-0222308995';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function parseGeminiJson(raw: string | undefined): Record<string, unknown> {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return {};
  const cleaned = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(cleaned.slice(start, end + 1));
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
      } catch {
        return {};
      }
    }
    return {};
  }
}

function verifyBearer(authHeader: string | null): string | null {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return 'Sign-in is required.';
  const token = authHeader.slice('Bearer '.length).trim();
  const segments = token.split('.');
  if (segments.length !== 3) return 'Invalid session token.';
  try {
    const b64 = segments[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(b64)) as { aud?: string; exp?: number; sub?: string };
    if (!payload.sub || payload.aud !== FIREBASE_PROJECT_ID) return 'Invalid token project.';
    if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now() - 60_000) return 'Session expired.';
    return null;
  } catch {
    return 'Unable to verify session token.';
  }
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  const authErr = verifyBearer(context.request.headers.get('Authorization'));
  if (authErr) return jsonResponse({ error: authErr }, 401);

  const apiKey = context.env.GEMINI_API_KEY;
  if (!apiKey) return jsonResponse({ error: 'GEMINI_API_KEY is not configured in Cloudflare Pages environment.' }, 503);

  const body = (await context.request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return jsonResponse({ error: 'Invalid JSON body.' }, 400);

  const mimeType = typeof body.mimeType === 'string' ? body.mimeType.trim() : '';
  const rawBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64.trim() : '';
  const cleanBase64 = rawBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');

  if (!ALLOWED_MIME_TYPES.has(mimeType) || !cleanBase64 || cleanBase64.length > 6_000_000) {
    return jsonResponse({ error: 'Invalid or oversized image.' }, 400);
  }

  const sideHint = body.side === 'back' ? 'back' : 'front';
  const alreadyCropped = Boolean(body.alreadyCropped);
  const visionKey = resolveCloudVisionApiKey(context.env);

  const [vision, geminiRes] = await Promise.all([
    analyzeWithCloudVision(
      cleanBase64,
      ['DOCUMENT_TEXT_DETECTION', 'FACE_DETECTION'],
      visionKey,
      1000
    ),
    fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { inlineData: { mimeType, data: cleanBase64 } },
                {
                  text:
                    `Inspect this physical ID / NID card carefully (caller slot hint: "${sideHint}", but trust what you actually see in the image!). ` +
                    `STEP 1 — Classify detectedSide ("front" or "back") from visual evidence: ` +
                    `"front" contains a cardholder portrait photo, national emblem/government header, Name / নাম, Father/Mother, Date of Birth, or ID No; ` +
                    `"back" contains the return notice paragraph ("এই কার্ডটি..."), Address / ঠিকানা, Blood Group, signature, issue date, and/or a thick striped PDF417 barcode / QR / MRZ. ` +
                    `STEP 2 — Check exact orientation using ALL visual cues (do NOT assume it is upright): ` +
                    `• If FRONT: portrait head/hair MUST be at the TOP and chin/shoulders below; national emblem/header MUST be at the TOP. ` +
                    `• If BACK: return notice & address sit at the TOP, signature in the middle, and the thick striped PDF417 BARCODE / MRZ sits at the BOTTOM! If the thick barcode is near the TOP, it is UPSIDE-DOWN (180). ` +
                    `• For Bengali/Indic scripts: the horizontal top bar (মাত্রা / matra) ALWAYS sits on TOP of characters with loops hanging down — if the horizontal bars sit at the bottom, it is UPSIDE-DOWN (180). For Latin/digits/Arabic, check ascenders and reading direction. ` +
                    `First write layoutObservation explicitly stating which side this is, where the portrait head/emblem or barcode sits (top/bottom/left/right), and which way text top-bars face. ` +
                    `Then set orientationDegrees: the exact clockwise rotation (${alreadyCropped ? '0 or 180 ONLY' : '0, 90, 180, or 270'}) needed to rotate THIS image upright (0 = already upright, 180 = upside-down). ` +
                    `STEP 3 — Normalized bounding box (ymin, xmin, ymax, xmax from 0 to 1000): ` +
                    (alreadyCropped
                      ? 'This image is already cropped to the card. CRITICAL: KEEP the thin printed black rectangular border AND the narrow white paper margin just outside that black border — NEVER trim inside or onto the printed black border! Return ymin=0, xmin=0, ymax=1000, xmax=1000 unless obvious protruding desk, colored mat, clear lamination plastic pouch rim, or fingers remain outside the card border.'
                      : 'Wrap the inner opaque white card including its thin printed black rectangular border and narrow white margin outside it (never clip the black border or text/photo/barcode). Exclude protruding lamination plastic rims, desk, mat, or fingers.') +
                    ` Also return fine rotationDegrees (-15 to 15), a brief 1-sentence qualityNote, and ` +
                    `detectedName: the cardholder's exact name from a Name/নাম field (NOT father/mother/guardian), or empty string if none.`,
                },
              ],
            },
          ],
          generationConfig: {
            responseMimeType: 'application/json',
            thinkingConfig: { thinkingLevel: 'LOW' },
            responseSchema: {
              type: 'OBJECT',
              properties: {
                layoutObservation: { type: 'STRING' },
                detectedSide: { type: 'STRING', enum: ['front', 'back'] },
                ymin: { type: 'INTEGER' },
                xmin: { type: 'INTEGER' },
                ymax: { type: 'INTEGER' },
                xmax: { type: 'INTEGER' },
                orientationDegrees: { type: 'INTEGER' },
                rotationDegrees: { type: 'NUMBER' },
                qualityNote: { type: 'STRING' },
                detectedName: { type: 'STRING' },
              },
              required: ['layoutObservation', 'detectedSide', 'ymin', 'xmin', 'ymax', 'xmax', 'orientationDegrees', 'rotationDegrees', 'qualityNote', 'detectedName'],
            },
          },
        }),
      }
    ),
  ]);

  if (!geminiRes.ok) {
    return jsonResponse({ error: 'Gemini analysis request failed.' }, geminiRes.status);
  }

  const result = (await geminiRes.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const parsed = parseGeminiJson(result.candidates?.[0]?.content?.parts?.[0]?.text);

  const detectedSide: 'front' | 'back' =
    parsed.detectedSide === 'back' || parsed.detectedSide === 'front'
      ? parsed.detectedSide
      : sideHint;
  const ymin = Math.max(0, Math.min(900, Number(parsed.ymin ?? (alreadyCropped ? 0 : 60))));
  const xmin = Math.max(0, Math.min(900, Number(parsed.xmin ?? (alreadyCropped ? 0 : 60))));
  const ymax = Math.max(ymin + 50, Math.min(1000, Number(parsed.ymax ?? (alreadyCropped ? 1000 : 940))));
  const xmax = Math.max(xmin + 50, Math.min(1000, Number(parsed.xmax ?? (alreadyCropped ? 1000 : 940))));
  const rawOrient = Number(parsed.orientationDegrees ?? 0);
  let orientationDegrees = (
    alreadyCropped
      ? rawOrient === 180
        ? 180
        : 0
      : [0, 90, 180, 270].includes(rawOrient)
        ? rawOrient
        : 0
  ) as 0 | 90 | 180 | 270;

  if (alreadyCropped) {
    if (detectedSide === 'front' && vision?.face && vision.face.confidence >= 0.72) {
      if (Math.abs(vision.face.rollAngle) >= 135) orientationDegrees = 180;
      else if (Math.abs(vision.face.rollAngle) <= 40) orientationDegrees = 0;
    } else if (
      vision?.textOrientationDegrees !== null &&
      vision?.textOrientationDegrees !== undefined &&
      vision.textOrientationConfidence >= 0.86 &&
      (vision.textOrientationDegrees === 0 || vision.textOrientationDegrees === 180)
    ) {
      orientationDegrees = vision.textOrientationDegrees;
    }
  }
  const detectedName = typeof parsed.detectedName === 'string' ? parsed.detectedName.trim().slice(0, 100) : '';

  return jsonResponse({
    detectedSide,
    boundingBox: { ymin, xmin, ymax, xmax },
    orientationDegrees,
    rotationDegrees: Math.max(-15, Math.min(15, Number(parsed.rotationDegrees ?? 0))),
    qualityNote: typeof parsed.qualityNote === 'string' ? parsed.qualityNote : 'Card framing detected.',
    detectedName,
  });
}
