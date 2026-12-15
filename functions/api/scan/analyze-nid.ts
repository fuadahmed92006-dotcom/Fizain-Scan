import { analyzeWithCloudVision, resolveCloudVisionApiKey } from '../../../shared/cloudVision';
import {
  buildFusedGroundingPrompt,
  extractTextWithGoogleDriveOcr,
  resolveDriveAccessTokenHeader,
} from '../../../shared/googleDriveOcr';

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

  const side = body.side === 'back' ? 'back' : 'front';
  const alreadyCropped = Boolean(body.alreadyCropped);
  const visionKey = resolveCloudVisionApiKey(context.env);
  const driveToken = resolveDriveAccessTokenHeader(context.request.headers.get('X-Drive-Access-Token'));
  const [vision, driveOcr] = await Promise.all([
    analyzeWithCloudVision(
      cleanBase64,
      ['DOCUMENT_TEXT_DETECTION', 'OBJECT_LOCALIZATION', 'FACE_DETECTION'],
      visionKey,
      2000
    ),
    extractTextWithGoogleDriveOcr(cleanBase64, mimeType, driveToken, 2400),
  ]);
  const fusedGrounding = buildFusedGroundingPrompt(vision, driveOcr);

  const geminiRes = await fetch(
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
                  `Locate and verify the orientation of the ${side} side of this physical ID / NID card.${fusedGrounding}\n` +
                  (alreadyCropped
                    ? 'This image is ALREADY cropped horizontally to the card. Determine ONLY whether it is right-side-up (0) or upside-down (180). Never output 90 or 270. '
                    : 'The user may rotate phone to 0°, 90°, 180°, or 270°. Return bounding box (ymin, xmin, ymax, xmax) tightly wrapping ONLY the inner opaque card edges — strictly EXCLUDE any clear lamination plastic sleeve, glare rim, or desk around it. ') +
                  `${
                    side === 'front'
                      ? 'Inspect the cardholder portrait photo (head/hair MUST be at top, chin below), header/emblem (at top), and text direction.'
                      : 'Inspect the back-side text lines (must read upright left-to-right, NOT upside-down), signature, and barcode/QR.'
                  } First observe layoutObservation (where top header/portrait head and text orientation are right now), then set orientationDegrees (${alreadyCropped ? '0 or 180 ONLY' : '0, 90, 180, or 270'}) to turn THIS image upright. Return JSON: layoutObservation, ymin, xmin, ymax, xmax, orientationDegrees, rotationDegrees (-15 to 15), qualityNote, detectedName.`,
              },
            ],
          },
        ],
        generationConfig: {
          responseMimeType: 'application/json',
          thinkingConfig: { thinkingLevel: 'MEDIUM' },
        },
      }),
    }
  );

  if (!geminiRes.ok) {
    return jsonResponse({ error: 'Gemini analysis request failed.' }, geminiRes.status);
  }

  const result = (await geminiRes.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = result.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}';
  const parsed = JSON.parse(text) as Record<string, unknown>;

  const ymin = Math.max(0, Math.min(900, Number(parsed.ymin ?? 60)));
  const xmin = Math.max(0, Math.min(900, Number(parsed.xmin ?? 60)));
  const ymax = Math.max(ymin + 50, Math.min(1000, Number(parsed.ymax ?? 940)));
  const xmax = Math.max(xmin + 50, Math.min(1000, Number(parsed.xmax ?? 940)));
  const rawOrient = Number(parsed.orientationDegrees ?? 0);
  const orientationDegrees = (
    alreadyCropped
      ? rawOrient === 180
        ? 180
        : 0
      : [0, 90, 180, 270].includes(rawOrient)
        ? rawOrient
        : 0
  ) as 0 | 90 | 180 | 270;
  const detectedName = typeof parsed.detectedName === 'string' ? parsed.detectedName.trim().slice(0, 100) : '';

  return jsonResponse({
    boundingBox: { ymin, xmin, ymax, xmax },
    orientationDegrees,
    rotationDegrees: Math.max(-15, Math.min(15, Number(parsed.rotationDegrees ?? 0))),
    qualityNote: typeof parsed.qualityNote === 'string' ? parsed.qualityNote : 'Card framing detected.',
    detectedName,
  });
}
