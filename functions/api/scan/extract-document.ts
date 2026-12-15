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

  const geminiRes = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: {
          parts: [
            {
              text: 'You are a high-accuracy multilingual OCR engine. Never alter, translate, or omit source text. Output exact verbatim transcription.',
            },
          ],
        },
        contents: [
          {
            parts: [
              { inlineData: { mimeType, data: cleanBase64 } },
              {
                text:
                  'Transcribe EVERY visible word, number, heading, and line verbatim in its original language(s) even if the photo is sideways or upside-down, without altering text. If there is a Name field in ANY language (e.g. Name:, Full Name:, নাম:, नाम:, الاسم:, Nombre:, Nom:, etc. — excluding Father/Mother/Guardian fields), put that person name in detectedName (empty string if none). Return JSON with fields: detectedLanguage, detectedName, suggestedTitle (use detectedName if present, else short 3-6 word title), documentTopEdge ("top", "right", "bottom", or "left": edge of THIS image the top of page/letters points to), orientationDegrees (0 if top, 90 if left, 180 if bottom, 270 if right), extractedText, blocks (array of {type: "heading"|"subheading"|"paragraph"|"bullet", text, align: "left"|"center"|"right"}), ymin, xmin, ymax, xmax (0-1000).',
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

  const topEdge = typeof parsed.documentTopEdge === 'string' ? parsed.documentTopEdge.trim().toLowerCase() : '';
  const edgeToDeg: Record<string, 0 | 90 | 180 | 270> = {
    top: 0,
    left: 90,
    bottom: 180,
    right: 270,
  };
  const rawOrient = Number(parsed.orientationDegrees ?? 0);
  const orientationDegrees: 0 | 90 | 180 | 270 =
    topEdge in edgeToDeg
      ? edgeToDeg[topEdge]
      : (([0, 90, 180, 270].includes(rawOrient) ? rawOrient : 0) as 0 | 90 | 180 | 270);

  return jsonResponse({
    detectedLanguage: typeof parsed.detectedLanguage === 'string' && parsed.detectedLanguage ? parsed.detectedLanguage : 'Auto-detected',
    detectedName,
    suggestedTitle: (detectedName || rawTitle || 'Scanned Document').slice(0, 100),
    orientationDegrees,
    extractedText: typeof parsed.extractedText === 'string' ? parsed.extractedText : '',
    boundingBox: { ymin, xmin, ymax, xmax },
    blocks,
  });
}
