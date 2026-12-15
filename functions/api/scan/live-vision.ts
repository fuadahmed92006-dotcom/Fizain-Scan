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
  if (!apiKey) return jsonResponse({ error: 'GEMINI_API_KEY is not configured.' }, 503);

  const body = (await context.request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return jsonResponse({ error: 'Invalid JSON body.' }, 400);

  const mimeType = typeof body.mimeType === 'string' ? body.mimeType.trim() : '';
  const rawBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64.trim() : '';
  const cleanBase64 = rawBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');

  if (!ALLOWED_MIME_TYPES.has(mimeType) || !cleanBase64 || cleanBase64.length > 6_000_000) {
    return jsonResponse({ error: 'Invalid image.' }, 400);
  }

  const mode = body.mode === 'nid' ? 'nid' : body.mode === 'passport' ? 'passport' : 'document';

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
                  mode === 'passport'
                    ? 'Act as a careful human portrait photographer inspecting a live camera frame for a 1.77x2.17 passport photo. Return JSON with: objectType, isDocument (true ONLY if single person is centered facing straight forward, upright, eyes open, sharp/not blurred), poseReady (boolean), guidance (short 2-5 word cue like "Perfect pose — hold steady", "Look straight forward", "Hold still — focusing"), liveText (empty string), detectedName (empty string), corners (4 objects {x, y} in 0..1000 framing a tight 1.77:2.17 portrait around head & upper shoulders, or []).'
                    : `Act as an intelligent human scanner inspecting this live camera frame (${mode === 'nid' ? 'looking for an ID / NID card in ANY rotation — 0°, 90°, 180°, or 270° as user rotates their phone' : 'looking for a document or white sheet in any orientation'}). ` +
                      `Return JSON with: objectType (recognized object label or "No Document" regardless of orientation), isDocument (true ONLY if an actual physical card or paper sheet is clearly visible), poseReady (true when crisp/in-focus and all 4 corners clear), guidance (short 2-5 word cue), liveText (verbatim visible text in original language regardless of orientation), ` +
                      `detectedName (name from any Name field or empty string), corners (array of 4 objects {x, y} in 0..1000 tracing tight paper/card edges [Top-Left, Top-Right, Bottom-Right, Bottom-Left] in image coordinates INCLUDING any printed black card/document border while EXCLUDING clear plastic pouches or desk shadows, or [] if none).`,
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
    return jsonResponse({ error: 'Live vision failed.' }, geminiRes.status);
  }

  const result = (await geminiRes.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = result.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}';
  const parsed = JSON.parse(text) as Record<string, unknown>;

  let corners: Array<{ x: number; y: number }> | null = null;
  if (Array.isArray(parsed.corners) && parsed.corners.length === 4) {
    corners = parsed.corners.map((pt) => {
      const rec = pt as Record<string, unknown>;
      return {
        x: Math.max(10, Math.min(990, Number(rec?.x ?? 500))),
        y: Math.max(10, Math.min(990, Number(rec?.y ?? 500))),
      };
    });
  }

  return jsonResponse({
    objectType: typeof parsed.objectType === 'string' && parsed.objectType ? parsed.objectType.slice(0, 60) : 'Scanning...',
    isDocument: Boolean(parsed.isDocument),
    poseReady: Boolean(parsed.poseReady),
    guidance: typeof parsed.guidance === 'string' ? parsed.guidance.slice(0, 60) : '',
    liveText: typeof parsed.liveText === 'string' ? parsed.liveText.slice(0, 2000) : '',
    detectedName: typeof parsed.detectedName === 'string' ? parsed.detectedName.trim().slice(0, 100) : '',
    corners,
  });
}
