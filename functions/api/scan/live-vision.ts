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
        systemInstruction: {
          parts: [
            {
              text: 'You are a fast, precise document corner detector like a mobile document scanner. Return ONLY the 4 outer physical corners of the full paper sheet or opaque ID card, never text blocks or inner content boxes.',
            },
          ],
        },
        contents: [
          {
            parts: [
              { inlineData: { mimeType, data: cleanBase64 } },
              {
                text:
                  `Detect the exact 4 outer physical boundary corners of the target in this live camera frame (mode: ${
                    mode === 'nid'
                      ? 'NID / National ID Card'
                      : mode === 'passport'
                        ? 'Passport Portrait'
                        : 'Physical Paper Sheet / Document'
                  }).\n\n` +
                  (mode === 'nid'
                    ? 'RULES:\n' +
                      '- isDocument=true ONLY if an official opaque ID/NID/smart/voter/driver/resident card is visible. Reject loose A4 paper, desks, keyboards, hands, or empty sleeves.\n' +
                      '- hasPlasticSleeve=true if the card is inside a clear, cloudy, or colored lamination plastic pouch or sleeve with an overhanging rim.\n' +
                      '- corners: Return the 4 outer corners [TL, TR, BR, BL] (0..1000) of the INNER OPAQUE WHITE ID CARD itself — follow its crisp thin printed black rectangular border and include the narrow white paper margin just outside that black border (never cut off the black border). Strictly exclude any protruding clear/colored lamination plastic rim, green/colored desk mat, table, keyboard, or fingers.\n'
                    : mode === 'passport'
                      ? 'RULES:\n' +
                        '- isDocument=true ONLY if a clear human head-and-shoulders portrait with unobstructed face/eyes is visible. Reject empty walls, paper documents without a person, or extreme blur.\n' +
                        '- hasPlasticSleeve=false.\n' +
                        '- corners: Return [].\n'
                      : 'RULES:\n' +
                        '- isDocument=true ONLY if a real physical paper sheet/document/page/receipt/certificate/book page with visible physical edges is present. Reject empty desks, keyboards, hands alone, walls, screens/monitors showing text, or extreme close-ups of text with no visible paper edges.\n' +
                        '- corners: Return the 4 OUTER PHYSICAL PAPER EDGES [TL, TR, BR, BL] (0..1000) of the entire sheet — INCLUDE ALL white margins, blank edges, headers, logos, embedded photos, charts, borders, and colored designs. Exclude the surrounding desk, table, keyboard, floor, hands outside the sheet, and cast shadows.\n' +
                        '- CRITICAL: NEVER shrink corners inward onto a paragraph, text block, heading, table, barcode, or embedded image inside the page. NEVER place corners around loose text without visible physical paper borders. Return [] if isDocument=false or if the physical paper edges cannot be seen.\n' +
                        '- hasPlasticSleeve=true only if the sheet is visibly inside a protruding clear/colored plastic sleeve.\n') +
                  (mode === 'nid'
                    ? '- orientationDegrees: Exact clockwise rotation (0, 90, 180, or 270) needed to read the NID upright. Check portrait head/emblem at TOP for front side, thick striped PDF417 barcode at BOTTOM for back side, and Bengali matra (মাত্রা) horizontal bars on TOP of characters.\n'
                    : '- orientationDegrees: Exact clockwise rotation (0, 90, 180, or 270) needed to read upright.\n') +
                  '- angleOk: true when camera angle is reasonably flat above the subject (mild tilt is fine).\n' +
                  '- placementOk: true when all 4 corners fit cleanly inside the frame.\n' +
                  '- objectType: Short 1-3 word label (e.g. "Paper document", "ID card", "Desk").\n' +
                  '- guidance: Concise 2-4 word hint (e.g. "Hold steady", "Move slightly back", "Fit all 4 corners", "Point at document").\n' +
                  'Return JSON with fields: objectType, isDocument, hasPlasticSleeve, orientationDegrees, angleOk, placementOk, guidance, corners ([{x, y}, ...] or []).',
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
              objectType: { type: 'STRING' },
              isDocument: { type: 'BOOLEAN' },
              hasPlasticSleeve: { type: 'BOOLEAN' },
              orientationDegrees: { type: 'INTEGER' },
              angleOk: { type: 'BOOLEAN' },
              placementOk: { type: 'BOOLEAN' },
              guidance: { type: 'STRING' },
              corners: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  properties: {
                    x: { type: 'INTEGER' },
                    y: { type: 'INTEGER' },
                  },
                  required: ['x', 'y'],
                },
              },
            },
            required: ['objectType', 'isDocument', 'hasPlasticSleeve', 'orientationDegrees', 'angleOk', 'placementOk', 'guidance', 'corners'],
          },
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
  const parsed = parseGeminiJson(result.candidates?.[0]?.content?.parts?.[0]?.text);

  const isDocument = Boolean(parsed.isDocument);
  let corners: Array<{ x: number; y: number }> | null = null;
  if (isDocument && Array.isArray(parsed.corners) && parsed.corners.length === 4) {
    corners = parsed.corners.map((pt) => {
      const rec = pt as Record<string, unknown>;
      return {
        x: Math.max(8, Math.min(992, Number(rec?.x ?? 500))),
        y: Math.max(8, Math.min(992, Number(rec?.y ?? 500))),
      };
    });
  }

  const rawOrient = Number(parsed.orientationDegrees ?? 0);
  const orientationDegrees = ([0, 90, 180, 270].includes(rawOrient) ? rawOrient : 0) as 0 | 90 | 180 | 270;

  return jsonResponse({
    objectType: typeof parsed.objectType === 'string' && parsed.objectType ? parsed.objectType.slice(0, 60) : 'Scanning',
    isDocument,
    hasPlasticSleeve: Boolean(parsed.hasPlasticSleeve),
    orientationDegrees,
    angleOk: parsed.angleOk !== undefined ? Boolean(parsed.angleOk) : isDocument,
    placementOk: parsed.placementOk !== undefined ? Boolean(parsed.placementOk) : isDocument,
    guidance: typeof parsed.guidance === 'string' ? parsed.guidance.trim().slice(0, 80) : '',
    corners,
  });
}
