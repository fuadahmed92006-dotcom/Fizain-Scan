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
  const visionKey = resolveCloudVisionApiKey(context.env);
  const driveToken =
    mode !== 'passport'
      ? resolveDriveAccessTokenHeader(context.request.headers.get('X-Drive-Access-Token'))
      : null;
  const [vision, driveOcr] = await Promise.all([
    analyzeWithCloudVision(
      cleanBase64,
      mode === 'passport'
        ? ['DOCUMENT_TEXT_DETECTION', 'OBJECT_LOCALIZATION', 'FACE_DETECTION', 'LABEL_DETECTION']
        : ['DOCUMENT_TEXT_DETECTION', 'OBJECT_LOCALIZATION', 'LABEL_DETECTION'],
      visionKey,
      1600
    ),
    extractTextWithGoogleDriveOcr(cleanBase64, mimeType, driveToken, 1900),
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
              text:
                'You are an ultra-accurate Triple-AI human-like visual document intelligence brain pairing Gemini vision with Google Cloud Vision detections and Google Drive OCR. You understand accepted vs rejected subjects in every scan mode (NID card, Document sheet, Passport portrait), strictly exclude all lamination plastic pouches, polythene ("politin") sleeves, keyboards, desks, hands, and shadows, and lock 4 tight perspective corners exclusively onto the white opaque card or paper area containing printed/handwritten text.',
            },
          ],
        },
        contents: [
          {
            parts: [
              { inlineData: { mimeType, data: cleanBase64 } },
              {
                text:
                  `Analyze this live camera frame with a sharp, careful HUMAN VISUAL BRAIN (active scan mode: ${
                    mode === 'nid'
                      ? 'NID / National ID / Smart Card'
                      : mode === 'passport'
                        ? 'Passport Studio Portrait'
                        : 'Paper Document / Text Sheet'
                  }).${fusedGrounding}\nThink step-by-step like a real human inspector before placing any corners:\n\n` +
                  `1) visibleObjects: Array of ALL distinct objects seen in the frame (e.g., ["White NID Card Back", "Green Plastic Lamination Pouch", "Black Keyboard", "Wooden Desk", "Barcode", "Hand"]).\n` +
                  `2) avoidObjects: Array of objects in the scene to STRICTLY AVOID and NEVER include inside the 4 warp corners:\n` +
                  `   - ALL PLASTIC & POLYTHENE ("POLITIN") OBJECTS: Clear lamination plastic pouches, green/blue/yellow/cloudy/frosted lamination sleeves, sealed plastic rims sticking out around a card, polythene bags/covers, cellophane wrap, binder pockets, tape, shiny plastic glare.\n` +
                  `   - ELECTRONICS & CLUTTER: Keyboards, keycaps, laptops, monitors, mice, phones, cables, pens, coins.\n` +
                  `   - SURFACES & BODY PARTS: Wooden desks, white/gray/glass tables (do NOT mistake a blank white table for white paper), marble, tiles, cloth, fingers, thumbs, cast shadows.\n` +
                  `   - CRITICAL RULE: When a white ID card or document is sealed inside a green, colored, cloudy, or clear lamination plastic pouch or polythene cover, the outer border is PLASTIC! Look INSIDE the plastic rim and snap corners ONLY onto the INNER OPAQUE WHITE PRINTED CARD / PAPER edge.\n` +
                  `3) sceneReasoning: Brief human-eye explanation distinguishing the inner white text-bearing card/paper from any surrounding plastic/politin/keyboard/desk and confirming active mode fit.\n` +
                  `4) targetSummary: Short label of the locked white text area (e.g. "White NID Back with Bengali Text").\n` +
                  `5) objectType: Simple 1-3 word primary target label.\n` +
                  `6) isDocument: ${
                    mode === 'nid'
                      ? 'ACCEPT official Government ID/NID/Smart/Voter/Driver/Resident cards with real header, portrait, ID number, address, or barcode/MRZ; REJECT (false) A4 letters, handwritten notes, receipts, blank sheets, desks, keyboards, hands, or plastic alone.'
                      : mode === 'passport'
                        ? 'ACCEPT a clear human head-and-shoulders portrait with unobstructed face/eyes ready for passport framing; REJECT (false) empty walls, paper documents without a person, keyboards, or extreme blur.'
                        : 'ACCEPT any real printed or handwritten document (letters, declarations, forms, contracts, receipts, invoices, exam papers, certificates, bills, notebook pages, or printed sheets lying flat — locking strictly onto the inner white printed paper edges without desk/bezel/shadow); REJECT (false) blank unprinted paper, empty desks, keyboards, hands alone, or walls.'
                  }\n` +
                  `7) orientationDegrees: Exact clockwise rotation (0, 90, 180, or 270) needed so text & face read upright right-side-up.\n` +
                  `8) angleOk: true when camera angle is flat above the subject.\n` +
                  `9) placementOk: true when all 4 corners of the INNER WHITE PRINTED CARD/PAPER (ignoring overhanging plastic/politin!) fit cleanly inside the frame.\n` +
                  `10) poseReady: true IMMEDIATELY when isDocument && angleOk && placementOk.\n` +
                  `11) guidance: Short 2-5 word camera subtitle.\n` +
                  `12) liveText: Immediately transcribe all clearly readable visible text verbatim in its EXACT original language and script (Bengali, Arabic, Hindi/Devanagari, English, Urdu, CJK, Cyrillic, etc.) without translating or altering.\n` +
                  `13) detectedName: Person name from Name field in any language, or "".\n` +
                  `14) corners: Exact 4 corners [TL, TR, BR, BL] normalized 0..1000 hugging ONLY the inner white printed card/paper area with text (0% plastic, 0% polythene, 0% keyboard, 0% desk). Return [] if isDocument=false.`,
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
        .map((item) => item.trim().slice(0, 32))
        .slice(0, 8)
    : [];

  const avoidObjects = Array.isArray(parsed.avoidObjects)
    ? parsed.avoidObjects
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim().slice(0, 32))
        .slice(0, 6)
    : [];

  const rawOrient = Number(parsed.orientationDegrees ?? 0);
  const orientationDegrees = ([0, 90, 180, 270].includes(rawOrient) ? rawOrient : 0) as 0 | 90 | 180 | 270;

  const geminiLiveText = typeof parsed.liveText === 'string' ? parsed.liveText.trim() : '';
  const mergedLiveText = geminiLiveText || vision?.ocrText || driveOcr?.ocrText || '';

  return jsonResponse({
    objectType: typeof parsed.objectType === 'string' && parsed.objectType ? parsed.objectType.slice(0, 60) : 'Scanning...',
    visibleObjects,
    avoidObjects,
    targetSummary: typeof parsed.targetSummary === 'string' ? parsed.targetSummary.trim().slice(0, 80) : '',
    isDocument: Boolean(parsed.isDocument),
    orientationDegrees,
    angleOk: parsed.angleOk !== undefined ? Boolean(parsed.angleOk) : Boolean(parsed.poseReady),
    placementOk: parsed.placementOk !== undefined ? Boolean(parsed.placementOk) : Boolean(parsed.poseReady),
    poseReady: Boolean(parsed.poseReady),
    guidance: typeof parsed.guidance === 'string' ? parsed.guidance.slice(0, 80) : '',
    liveText: mergedLiveText.slice(0, 2000),
    detectedName: typeof parsed.detectedName === 'string' ? parsed.detectedName.trim().slice(0, 100) : '',
    corners,
  });
}
