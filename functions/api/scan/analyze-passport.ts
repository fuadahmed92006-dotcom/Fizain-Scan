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

  const bgPrompt = typeof body.bgPrompt === 'string' ? body.bgPrompt.trim().slice(0, 160) : '';
  const bgColor = typeof body.bgColor === 'string' ? body.bgColor.trim() : 'skyblue';
  const visionKey = resolveCloudVisionApiKey(context.env);
  const vision = await analyzeWithCloudVision(
    cleanBase64,
    ['FACE_DETECTION', 'OBJECT_LOCALIZATION'],
    visionKey,
    2000
  );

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
                  'Analyze THIS single portrait photo ONLY using Dual-AI (Gemini + Cloud Vision Face Detection; never output collages or multiple copies) for precision passport segmentation, upright pose leveling, headroom framing, dark-spot & shadow cleanup, and uniform solid studio backdrop replacement while keeping 100% of the person facial identity unchanged. ' +
                  (vision?.contextPrompt
                    ? `\n\nSECOND-AI GROUNDING (Google Cloud Vision Face & Object Detection):\n${vision.contextPrompt}\n\n`
                    : '') +
                  `User Studio Instruction: "${bgPrompt || `Make me appear in ${bgColor} color background removing current full background and making me pose properly and shot in 4K HD in studio lighting removing dark spots and adding more details in the image properly`}". ` +
                  'Return JSON with normalized 0..1000: headTopY (topmost hair crown), headRollDegrees (-15 to +15 clockwise degrees to level head/eyes), ymin, xmin, ymax, xmax (face box forehead to chin), exposureDelta (-12 to 26), warmCast (-14 to 14), subjectOutline (44-58 {x, y} clockwise points tightly tracing hair, ears, neck, and shoulders down to bottom edge), plus uniform solid studio background RGB matching instruction: bgLabel, centerR, centerG, centerB, edgeR, edgeG, edgeB (0..255).',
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
    return jsonResponse({ error: 'Gemini passport analysis failed.' }, geminiRes.status);
  }

  const result = (await geminiRes.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = result.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}';
  const parsed = JSON.parse(text) as Record<string, unknown>;

  const ymin = Math.max(20, Math.min(700, Number(parsed.ymin ?? vision?.face?.box.ymin ?? 110)));
  const xmin = Math.max(80, Math.min(700, Number(parsed.xmin ?? vision?.face?.box.xmin ?? 260)));
  const ymax = Math.max(ymin + 120, Math.min(920, Number(parsed.ymax ?? vision?.face?.box.ymax ?? 660)));
  const xmax = Math.max(xmin + 100, Math.min(920, Number(parsed.xmax ?? vision?.face?.box.xmax ?? 740)));
  const headTopY = Math.max(10, Math.min(ymin, Number(parsed.headTopY ?? Math.max(15, ymin - 40))));
  const rawRoll = parsed.headRollDegrees !== undefined ? Number(parsed.headRollDegrees) : -(vision?.face?.rollAngle ?? 0);
  const headRollDegrees = Math.max(-15, Math.min(15, rawRoll));

  const subjectOutline = Array.isArray(parsed.subjectOutline)
    ? (parsed.subjectOutline as Array<Record<string, unknown>>).slice(0, 64).map((pt) => ({
        x: Math.max(0, Math.min(1000, Number(pt?.x ?? 500))),
        y: Math.max(0, Math.min(1000, Number(pt?.y ?? 500))),
      }))
    : [];

  const clampByte = (v: unknown, def: number) => Math.max(0, Math.min(255, Math.round(Number(v ?? def))));
  const solidR = clampByte(parsed.centerR, 125);
  const solidG = clampByte(parsed.centerG, 206);
  const solidB = clampByte(parsed.centerB, 245);
  const promptBg =
    bgPrompt.length > 0 && parsed.centerR !== undefined
      ? {
          label: typeof parsed.bgLabel === 'string' && parsed.bgLabel ? parsed.bgLabel.slice(0, 40) : 'Custom Studio',
          centerRgb: [solidR, solidG, solidB],
          edgeRgb: [solidR, solidG, solidB],
        }
      : undefined;

  return jsonResponse({
    faceBox: { ymin, xmin, ymax, xmax },
    headTopY,
    headRollDegrees,
    subjectOutline,
    exposureDelta: Math.max(-12, Math.min(26, Number(parsed.exposureDelta ?? 8))),
    warmCast: Math.max(-14, Math.min(14, Number(parsed.warmCast ?? 0))),
    promptBg,
  });
}
