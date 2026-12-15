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

  const visionKey = resolveCloudVisionApiKey(context.env);
  const driveToken = resolveDriveAccessTokenHeader(context.request.headers.get('X-Drive-Access-Token'));
  const [vision, driveOcr] = await Promise.all([
    analyzeWithCloudVision(
      cleanBase64,
      ['DOCUMENT_TEXT_DETECTION'],
      visionKey,
      2400
    ),
    extractTextWithGoogleDriveOcr(cleanBase64, mimeType, driveToken, 2800),
  ]);
  const fusedGrounding = buildFusedGroundingPrompt(vision, driveOcr);

  const geminiRes = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: {
          parts: [
            {
              text: 'You are a high-accuracy Triple-AI multilingual OCR engine pairing Gemini with Google Cloud Vision OCR and Google Drive Document OCR. Never alter, translate, or omit source text. Output exact verbatim transcription.',
            },
          ],
        },
        contents: [
          {
            parts: [
              { inlineData: { mimeType, data: cleanBase64 } },
              {
                text:
                  'Transcribe EVERY visible word, number, heading, and line verbatim in its original language(s) (Latin, Bengali, Arabic, Devanagari, CJK, etc.) even if the photo is sideways or upside-down, without altering text.' +
                  (fusedGrounding || ' ') +
                  'If there is a Name field in ANY language (e.g. Name:, Full Name:, নাম:, नाम:, الاسم:, Nombre:, Nom:, etc. — excluding Father/Mother/Guardian fields), put that person name in detectedName (empty string if none). Look closely at all 4 borders and set ymin, xmin, ymax, xmax (0-1000) tightly hugging ONLY the opaque physical paper sheet — strictly EXCLUDE any remaining desk background, cast shadow, finger, or lamination plastic rim (0,0,1000,1000 only if clean paper fills 100% edge-to-edge). Return JSON with fields: detectedLanguage, detectedName, suggestedTitle (use detectedName if present, else short 3-6 word title), orientationDegrees (exact clockwise rotation 0, 90, 180, or 270 needed to turn THIS image upright right-side-up), extractedText, blocks (array of {type: "heading"|"subheading"|"paragraph"|"bullet", text, align: "left"|"center"|"right"}), ymin, xmin, ymax, xmax (0-1000).',
              },
            ],
          },
        ],
        generationConfig: {
          responseMimeType: 'application/json',
          thinkingConfig: { thinkingLevel: 'LOW' },
        },
      }),
    }
  );

  if (!geminiRes.ok) {
    return jsonResponse({ error: 'Gemini document extraction failed.' }, geminiRes.status);
  }

  const result = (await geminiRes.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = result.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}';
  const parsed = JSON.parse(text) as Record<string, unknown>;

  const ymin = Math.max(0, Math.min(900, Number(parsed.ymin ?? 20)));
  const xmin = Math.max(0, Math.min(900, Number(parsed.xmin ?? 20)));
  const ymax = Math.max(ymin + 50, Math.min(1000, Number(parsed.ymax ?? 980)));
  const xmax = Math.max(xmin + 50, Math.min(1000, Number(parsed.xmax ?? 980)));
  const detectedName = typeof parsed.detectedName === 'string' ? parsed.detectedName.trim().slice(0, 100) : '';
  const rawTitle = typeof parsed.suggestedTitle === 'string' ? parsed.suggestedTitle.trim() : '';

  const rawBlocks = Array.isArray(parsed.blocks) ? parsed.blocks : [];
  const blocks = rawBlocks
    .map((b) => b as Record<string, unknown>)
    .filter((b) => typeof b?.text === 'string' && b.text.trim().length > 0)
    .slice(0, 120)
    .map((b) => ({
      type:
        b.type === 'heading' || b.type === 'subheading' || b.type === 'bullet'
          ? b.type
          : ('paragraph' as const),
      text: String(b.text).trim(),
      align: b.align === 'center' || b.align === 'right' ? b.align : ('left' as const),
    }));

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
    extractedText: geminiText || vision?.ocrText || driveOcr?.ocrText || '',
    boundingBox: { ymin, xmin, ymax, xmax },
    blocks,
  });
}
