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

  const metaOnly = Boolean(body.metaOnly);
  const visionKey = resolveCloudVisionApiKey(context.env);
  const [vision, geminiRes] = await Promise.all([
    analyzeWithCloudVision(
      cleanBase64,
      ['DOCUMENT_TEXT_DETECTION'],
      visionKey,
      1000
    ),
    fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: {
            parts: [
              {
                text: metaOnly
                  ? 'You are a fast document metadata & orientation detector. Return accurate orientationDegrees, detectedName, suggestedTitle, detectedLanguage, and physical paper bounds without transcribing full body text.'
                  : 'You are a high-accuracy multilingual OCR engine. Never alter, translate, or omit source text. Output exact verbatim transcription.',
              },
            ],
          },
          contents: [
            {
              parts: [
                { inlineData: { mimeType, data: cleanBase64 } },
                {
                  text: metaOnly
                    ? 'Quickly inspect this scanned document page (even if sideways or upside-down). Do NOT transcribe the full body text — return extractedText as an empty string. Return JSON with fields: detectedLanguage, detectedName (from any Name field ignoring Father/Mother/Guardian, else empty string), suggestedTitle (use detectedName if present, else short 3-6 word title), orientationDegrees (exact clockwise rotation 0, 90, 180, or 270 needed to turn THIS image upright right-side-up), extractedText (""), ymin, xmin, ymax, xmax (0-1000 full physical paper sheet excluding only outer desk background, fingers, or lamination plastic rim; 0,0,1000,1000 if clean paper fills edge-to-edge).'
                    : 'Transcribe EVERY visible word, number, heading, and line verbatim in its original language(s) (Latin, Bengali, Arabic, Devanagari, CJK, etc.) even if the photo is sideways or upside-down, without altering text. If there is a Name field in ANY language (e.g. Name:, Full Name:, নাম:, नाम:, الاسم:, Nombre:, Nom:, etc. — excluding Father/Mother/Guardian fields), put that person name in detectedName (empty string if none). Look closely at all 4 borders and set ymin, xmin, ymax, xmax (0-1000) to the full physical paper sheet INCLUDING all white margins, headers, images, and printed designs — exclude only remaining outer desk background, fingers, or lamination plastic rim (return 0,0,1000,1000 if clean paper already fills the image edge-to-edge). Return JSON with fields: detectedLanguage, detectedName, suggestedTitle (use detectedName if present, else short 3-6 word title), orientationDegrees (exact clockwise rotation 0, 90, 180, or 270 needed to turn THIS image upright right-side-up), extractedText, ymin, xmin, ymax, xmax (0-1000).',
                },
              ],
            },
          ],
          generationConfig: {
            responseMimeType: 'application/json',
            thinkingConfig: { thinkingLevel: 'LOW' },
            ...(metaOnly ? { maxOutputTokens: 280 } : {}),
          },
        }),
      }
    ),
  ]);

  if (!geminiRes.ok) {
    return jsonResponse({ error: 'Gemini document extraction failed.' }, geminiRes.status);
  }

  const result = (await geminiRes.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const parsed = parseGeminiJson(result.candidates?.[0]?.content?.parts?.[0]?.text);

  const ymin = Math.max(0, Math.min(900, Number(parsed.ymin ?? 0)));
  const xmin = Math.max(0, Math.min(900, Number(parsed.xmin ?? 0)));
  const ymax = Math.max(ymin + 50, Math.min(1000, Number(parsed.ymax ?? 1000)));
  const xmax = Math.max(xmin + 50, Math.min(1000, Number(parsed.xmax ?? 1000)));
  const detectedName = typeof parsed.detectedName === 'string' ? parsed.detectedName.trim().slice(0, 100) : '';
  const rawTitle = typeof parsed.suggestedTitle === 'string' ? parsed.suggestedTitle.trim() : '';

  const rawOrient = Number(parsed.orientationDegrees ?? 0);
  let orientationDegrees = ([0, 90, 180, 270].includes(rawOrient) ? rawOrient : 0) as 0 | 90 | 180 | 270;
  if (
    orientationDegrees === 0 &&
    vision?.textOrientationDegrees !== null &&
    vision?.textOrientationDegrees !== undefined &&
    vision.textOrientationConfidence >= 0.88
  ) {
    orientationDegrees = vision.textOrientationDegrees;
  }

  const geminiText = typeof parsed.extractedText === 'string' ? parsed.extractedText.trim() : '';
  return jsonResponse({
    detectedLanguage: typeof parsed.detectedLanguage === 'string' && parsed.detectedLanguage ? parsed.detectedLanguage : (vision?.detectedLanguage || 'Auto-detected'),
    detectedName,
    suggestedTitle: (detectedName || rawTitle || 'Scanned Document').slice(0, 100),
    orientationDegrees,
    extractedText: metaOnly ? '' : geminiText || vision?.ocrText || '',
    boundingBox: { ymin, xmin, ymax, xmax },
  });
}
