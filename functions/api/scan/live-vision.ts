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
                  `Analyze this live camera frame with a sharp, careful HUMAN VISUAL BRAIN pairing your eyes with Google Cloud Vision & Google Drive OCR (active scan mode: ${
                    mode === 'nid'
                      ? 'NID / National ID / Smart Card'
                      : mode === 'passport'
                        ? 'Passport Studio Portrait'
                        : 'Paper Document / Text Sheet'
                  }).${fusedGrounding}\nThink step-by-step like a real human inspector before placing any warp mesh:\n\n` +
                  `1) visibleObjects: Array of ALL distinct objects seen in the frame (e.g., ["White NID Card Back", "Green Plastic Lamination Pouch", "Black Keyboard", "Wooden Desk", "White Table", "Barcode", "Hand"]).\n` +
                  `2) avoidObjects: Array of objects in the scene to STRICTLY AVOID and NEVER include inside the 4 warp corners:\n` +
                  `   - ALL PLASTIC & POLYTHENE ("POLITIN") OBJECTS: Clear lamination plastic pouches, green/blue/yellow/cloudy/frosted lamination sleeves, sealed plastic rims sticking out around a card, polythene bags/covers, cellophane wrap, binder pockets, tape, shiny plastic glare.\n` +
                  `   - NON-PAPER SURFACES & CLUTTER: Black/silver keyboards, laptops, monitors, mice, phones, cables, pens, wooden desks, dark/colored surfaces, blank walls, tiles, cloth, fingers, thumbs, cast shadows.\n` +
                  `   - CRITICAL WHITE-PAPER ONLY RULE: NEVER place warp corners on any region where a genuine white paper sheet or opaque white/neutral printed ID card with real text/content is NOT clearly visible!\n` +
                  `   - WHITE-ON-WHITE TABLE RULE: When the desk/table behind a white document is ALSO white or pale cream so the paper outer edges are subtle, look directly at the printed/handwritten TEXT blocks and project an accurate A4-proportioned (1:1.414 or 1.414:1) perspective rectangle centered tightly around that document page's margins — NEVER grab the whole empty white table!\n` +
                  `   - CRITICAL PLASTIC RULE: When a white ID card or document is sealed inside a green, colored, cloudy, or clear lamination plastic pouch or polythene cover, the outer border is PLASTIC! Look INSIDE the plastic rim and snap corners ONLY onto the INNER OPAQUE WHITE PRINTED CARD / PAPER edge.\n` +
                  `3) sceneReasoning: Brief human-eye explanation distinguishing the inner white text-bearing card/paper from any surrounding plastic/politin/keyboard/white-table and confirming active mode fit.\n` +
                  `4) targetSummary: Short label of the locked white text area (e.g. "White A4 Sheet with English Text").\n` +
                  `5) objectType: Simple 1-3 word primary target label.\n` +
                  `6) isDocument: ${
                    mode === 'nid'
                      ? 'ACCEPT official Government ID/NID/Smart/Voter/Driver/Resident cards with visible opaque card + real header, portrait, ID number, address, or barcode/MRZ; REJECT (false) A4 letters, handwritten notes, receipts, blank sheets, desks, keyboards, hands, or plastic alone.'
                      : mode === 'passport'
                        ? 'ACCEPT a clear human head-and-shoulders portrait with unobstructed face/eyes ready for passport framing; REJECT (false) empty walls, paper documents without a person, keyboards, or extreme blur.'
                        : 'ACCEPT any real printed or handwritten white-paper document (letters, declarations, forms, contracts, receipts, invoices, exam papers, certificates, bills, notebook pages, or printed sheets — locking strictly onto the inner white printed paper edges without desk/bezel/shadow); REJECT (false) blank unprinted paper, bare white tables without text, empty desks, keyboards, hands alone, or walls.'
                  }\n` +
                  `7) orientationDegrees: Exact clockwise rotation (0, 90, 180, or 270) needed so text & face read upright right-side-up.\n` +
                  `8) angleOk: true when camera angle is flat above the subject.\n` +
                  `9) placementOk: true when all 4 corners of the INNER WHITE PRINTED CARD/PAPER (ignoring overhanging plastic/politin!) fit cleanly inside the frame.\n` +
                  `10) meshVerified: Self-check — set true ONLY if you visually verify the 4 corners below sit accurately on the right white paper/card edges for this mode with 0% desk/plastic/keyboard clutter.\n` +
                  `11) poseReady: true IMMEDIATELY when isDocument && angleOk && placementOk && meshVerified.\n` +
                  `12) guidance: Short 2-5 word camera subtitle.\n` +
                  `13) liveText: Immediately transcribe all clearly readable visible text verbatim in its EXACT original language and script (Bengali, Arabic, Hindi/Devanagari, English, Urdu, CJK, Cyrillic, etc.) without translating or altering.\n` +
                  `14) detectedName: Person name from Name field in any language, or "".\n` +
                  `15) corners: Exact 4 corners [TL, TR, BR, BL] normalized 0..1000 hugging ONLY the inner white printed card/paper area with text (or crisp A4 text-anchored page rectangle when table is also white; 0% plastic, 0% polythene, 0% keyboard, 0% empty desk). Return [] if isDocument=false.`,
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
  let textAnchoredA4 = false;
  if (parsed.isDocument && Array.isArray(parsed.corners) && parsed.corners.length === 4) {
    corners = parsed.corners.map((pt) => {
      const rec = pt as Record<string, unknown>;
      return {
        x: Math.max(10, Math.min(990, Number(rec?.x ?? 500))),
        y: Math.max(10, Math.min(990, Number(rec?.y ?? 500))),
      };
    });
  }

  // White-on-white safeguard: if Cloud Vision found a crisp text box in document mode while Gemini
  // either returned no corners or wrapped >93% of a white table, anchor an accurate A4 box around the text.
  if (parsed.isDocument && mode === 'document' && vision?.textRegionBox) {
    const tb = vision.textRegionBox;
    const tbW = Math.max(10, tb.xmax - tb.xmin);
    const tbH = Math.max(10, tb.ymax - tb.ymin);
    const cornersOversized = corners
      ? Math.max(...corners.map((c) => c.x)) - Math.min(...corners.map((c) => c.x)) > 930 &&
        Math.max(...corners.map((c) => c.y)) - Math.min(...corners.map((c) => c.y)) > 930 &&
        tbW < 820 &&
        tbH < 820
      : false;
    if (!corners || cornersOversized) {
      const cx = (tb.xmin + tb.xmax) * 0.5;
      const cy = (tb.ymin + tb.ymax) * 0.5;
      const isLandscapeText = tbW > tbH * 1.1;
      const a4Ratio = isLandscapeText ? 1.414 : 1 / 1.414;
      let wSpan = Math.max(tbW * 1.24, tbH * 1.22 * a4Ratio);
      let hSpan = wSpan / a4Ratio;
      if (hSpan < tbH * 1.22) {
        hSpan = tbH * 1.22;
        wSpan = hSpan * a4Ratio;
      }
      if (wSpan > 920) {
        const s = 920 / wSpan;
        wSpan *= s;
        hSpan *= s;
      }
      if (hSpan > 920) {
        const s = 920 / hSpan;
        wSpan *= s;
        hSpan *= s;
      }
      const x0 = Math.round(Math.max(20, Math.min(980 - wSpan, cx - wSpan * 0.5)));
      const y0 = Math.round(Math.max(20, Math.min(980 - hSpan, cy - hSpan * 0.5)));
      const x1 = Math.round(Math.min(980, x0 + wSpan));
      const y1 = Math.round(Math.min(980, y0 + hSpan));
      corners = [
        { x: x0, y: y0 },
        { x: x1, y: y0 },
        { x: x1, y: y1 },
        { x: x0, y: y1 },
      ];
      textAnchoredA4 = true;
    }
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
  const angleOk = parsed.angleOk !== undefined ? Boolean(parsed.angleOk) : Boolean(parsed.poseReady);
  const placementOk = parsed.placementOk !== undefined ? Boolean(parsed.placementOk) : Boolean(parsed.poseReady);
  const meshVerified = Boolean(
    parsed.isDocument &&
      angleOk &&
      placementOk &&
      (parsed.meshVerified !== undefined ? Boolean(parsed.meshVerified) : true) &&
      (mode === 'passport' || (corners && corners.length === 4))
  );

  return jsonResponse({
    objectType: typeof parsed.objectType === 'string' && parsed.objectType ? parsed.objectType.slice(0, 60) : 'Scanning...',
    visibleObjects,
    avoidObjects,
    targetSummary: typeof parsed.targetSummary === 'string' ? parsed.targetSummary.trim().slice(0, 80) : '',
    isDocument: Boolean(parsed.isDocument),
    orientationDegrees,
    angleOk,
    placementOk,
    meshVerified,
    textAnchoredA4,
    poseReady: Boolean(parsed.poseReady) && meshVerified,
    guidance: typeof parsed.guidance === 'string' ? parsed.guidance.slice(0, 80) : '',
    liveText: mergedLiveText.slice(0, 2000),
    detectedName: typeof parsed.detectedName === 'string' ? parsed.detectedName.trim().slice(0, 100) : '',
    corners,
  });
}
