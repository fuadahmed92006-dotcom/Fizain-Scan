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

  const mode = body.mode === 'nid' ? 'nid' : 'document';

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
                  `You are a strict live scanner vision brain inspecting this camera frame (mode: ${mode === 'nid' ? 'NID / National ID Card' : 'Paper Document'}). ` +
                  `Separate the physical ${mode === 'nid' ? 'inner opaque ID card edge' : 'inner paper sheet edge'} accurately from ANY surface underneath (white table, wood desk, patterned cloth, shadows, or glare) AND strictly ignore any transparent/glossy lamination plastic pouch, clear sleeve rim, or sealed plastic border sticking out around it. ` +
                  `Return JSON with: ` +
                  `visibleObjects (array of 1-5 simple 1-2 word object names visible, e.g. ["ID Card", "White Table"] or ["Paper Sheet", "Hand"]), ` +
                  `objectType (simple 1-3 word primary object label), ` +
                  `isDocument (${mode === 'nid' ? 'true ONLY IF an actual physical ID/NID card is clearly visible; false for plain paper, tables, hands, screens' : 'true ONLY IF an actual physical paper document/page/receipt is clearly visible; false for empty white/dark tables, walls, hands, keyboards'}), ` +
                  `orientationDegrees (exact clockwise rotation 0, 90, 180, or 270 needed so text & face read upright right-side-up), ` +
                  `angleOk (true ONLY IF camera is held flat above the subject), ` +
                  `placementOk (true ONLY IF all 4 corners fit inside the frame cleanly), ` +
                  `poseReady (true ONLY IF isDocument && angleOk && placementOk and details look sharp), ` +
                  `guidance (short 2-5 word camera angle & placement subtitle, e.g. "Angle accurate · Placed properly", "Hold camera flat above", "Fit all 4 corners inside", "${mode === 'nid' ? 'Show NID card in view' : 'Place a document in view'}"), ` +
                  `liveText (whenever ANY text is visible in ANY language/script — Latin, Bengali, Arabic, Devanagari, Urdu, CJK, Cyrillic, etc. — immediately transcribe clearly visible lines/words verbatim in their exact original language without translating or altering, else ""), detectedName (person name from Name field or ""), ` +
                  `corners (4 tight edges [TL, TR, BR, BL] in 0..1000 hugging ONLY the inner physical card/paper boundary — strictly EXCLUDE clear lamination plastic sleeves, glossy pouches, shadows, and desk surface, only when isDocument is true, else []).`,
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
  if (parsed.isDocument && Array.isArray(parsed.corners) && parsed.corners.length === 4) {
    corners = parsed.corners.map((pt) => {
      const rec = pt as Record<string, unknown>;
      return {
        x: Math.max(10, Math.min(990, Number(rec?.x ?? 500))),
        y: Math.max(10, Math.min(990, Number(rec?.y ?? 500))),
      };
    });
  }

  const visibleObjects = Array.isArray(parsed.visibleObjects)
    ? parsed.visibleObjects
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim().slice(0, 28))
        .slice(0, 5)
    : [];

  const rawOrient = Number(parsed.orientationDegrees ?? 0);
  const orientationDegrees = ([0, 90, 180, 270].includes(rawOrient) ? rawOrient : 0) as 0 | 90 | 180 | 270;

  return jsonResponse({
    objectType: typeof parsed.objectType === 'string' && parsed.objectType ? parsed.objectType.slice(0, 60) : 'Scanning...',
    visibleObjects,
    isDocument: Boolean(parsed.isDocument),
    orientationDegrees,
    angleOk: parsed.angleOk !== undefined ? Boolean(parsed.angleOk) : Boolean(parsed.poseReady),
    placementOk: parsed.placementOk !== undefined ? Boolean(parsed.placementOk) : Boolean(parsed.poseReady),
    poseReady: Boolean(parsed.poseReady),
    guidance: typeof parsed.guidance === 'string' ? parsed.guidance.slice(0, 80) : '',
    liveText: typeof parsed.liveText === 'string' ? parsed.liveText.slice(0, 2000) : '',
    detectedName: typeof parsed.detectedName === 'string' ? parsed.detectedName.trim().slice(0, 100) : '',
    corners,
  });
}
