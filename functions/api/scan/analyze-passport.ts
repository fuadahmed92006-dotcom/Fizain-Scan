interface PagesContext {
  request: Request;
  env: {
    GEMINI_API_KEY?: string;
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
                  `Analyze this portrait photo for pro-studio passport background removal & backdrop replacement without changing the face. Return JSON with normalized 0..1000: ymin, xmin, ymax, xmax (head/face box from top of hair to chin), exposureDelta (-15 to 30), warmCast (-18 to 18), subjectOutline (32-44 {x, y} clockwise points tightly tracing hair, ears, neck, and shoulders down to bottom edge), plus studio background RGB for prompt "${bgPrompt || bgColor}": bgLabel, centerR, centerG, centerB, edgeR, edgeG, edgeB (0..255).`,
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

  const ymin = Math.max(20, Math.min(700, Number(parsed.ymin ?? 110)));
  const xmin = Math.max(80, Math.min(700, Number(parsed.xmin ?? 260)));
  const ymax = Math.max(ymin + 120, Math.min(920, Number(parsed.ymax ?? 660)));
  const xmax = Math.max(xmin + 100, Math.min(920, Number(parsed.xmax ?? 740)));

  const subjectOutline = Array.isArray(parsed.subjectOutline)
    ? (parsed.subjectOutline as Array<Record<string, unknown>>).slice(0, 48).map((pt) => ({
        x: Math.max(0, Math.min(1000, Number(pt?.x ?? 500))),
        y: Math.max(0, Math.min(1000, Number(pt?.y ?? 500))),
      }))
    : [];

  const clampByte = (v: unknown, def: number) => Math.max(0, Math.min(255, Math.round(Number(v ?? def))));
  const promptBg =
    bgPrompt.length > 0 && parsed.centerR !== undefined
      ? {
          label: typeof parsed.bgLabel === 'string' && parsed.bgLabel ? parsed.bgLabel.slice(0, 40) : 'Custom Studio',
          centerRgb: [
            clampByte(parsed.centerR, 116),
            clampByte(parsed.centerG, 198),
            clampByte(parsed.centerB, 240),
          ],
          edgeRgb: [
            clampByte(parsed.edgeR, 88),
            clampByte(parsed.edgeG, 174),
            clampByte(parsed.edgeB, 224),
          ],
        }
      : undefined;

  return jsonResponse({
    faceBox: { ymin, xmin, ymax, xmax },
    subjectOutline,
    exposureDelta: Math.max(-15, Math.min(30, Number(parsed.exposureDelta ?? 8))),
    warmCast: Math.max(-18, Math.min(18, Number(parsed.warmCast ?? 0))),
    promptBg,
  });
}
