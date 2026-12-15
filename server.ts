import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { analyzeWithCloudVision, resolveCloudVisionApiKey } from './shared/cloudVision';
import {
  buildFusedGroundingPrompt,
  extractTextWithGoogleDriveOcr,
  resolveDriveAccessTokenHeader,
} from './shared/googleDriveOcr';
import { isPushAdminConfigured, sendCrossDevicePush } from './shared/firebasePush';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_IMAGE_BASE64_LENGTH = 6_000_000;
const FIREBASE_PROJECT_ID = 'gen-lang-client-0222308995';

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function verifyBearerToken(req: express.Request, res: express.Response, next: express.NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Google sign-in is required to process scans.' });
    return;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  const segments = token.split('.');
  if (segments.length !== 3) {
    res.status(401).json({ error: 'Invalid authentication session token.' });
    return;
  }
  try {
    const payloadJson = Buffer.from(segments[1], 'base64url').toString('utf8');
    const payload = JSON.parse(payloadJson) as { aud?: string; exp?: number; sub?: string };
    if (!payload.sub || payload.aud !== FIREBASE_PROJECT_ID) {
      res.status(401).json({ error: 'Authentication token does not match this application.' });
      return;
    }
    if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now() - 60_000) {
      res.status(401).json({ error: 'Your sign-in session expired. Please refresh or sign in again.' });
      return;
    }
    res.locals.authUid = payload.sub;
    next();
  } catch {
    res.status(401).json({ error: 'Could not validate authentication session.' });
  }
}

function validateImagePayload(body: unknown): { imageBase64: string; mimeType: string } | { error: string } {
  if (!body || typeof body !== 'object') {
    return { error: 'Invalid request payload.' };
  }
  const record = body as Record<string, unknown>;
  const mimeType = typeof record.mimeType === 'string' ? record.mimeType.trim() : '';
  const rawBase64 = typeof record.imageBase64 === 'string' ? record.imageBase64.trim() : '';

  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    return { error: 'Unsupported image format. Please capture or upload JPEG, PNG, or WebP.' };
  }
  const cleanBase64 = rawBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
  if (!cleanBase64 || cleanBase64.length > MAX_IMAGE_BASE64_LENGTH) {
    return { error: 'Image size is missing or exceeds the 4.5 MB upload limit.' };
  }
  return { imageBase64: cleanBase64, mimeType };
}

function formatGeminiError(err: unknown): { status: number; message: string } {
  const rawMessage = err instanceof Error ? err.message : String(err);
  if (rawMessage.includes('GEMINI_API_KEY')) {
    return {
      status: 503,
      message: 'Gemini AI service is not configured in Settings > Secrets yet.',
    };
  }
  if (rawMessage.includes('429') || rawMessage.includes('RESOURCE_EXHAUSTED')) {
    return {
      status: 429,
      message: 'AI processing quota reached. Please wait a moment and try again.',
    };
  }
  if (rawMessage.includes('403') || rawMessage.includes('PERMISSION_DENIED') || rawMessage.includes('API_KEY_INVALID')) {
    return {
      status: 403,
      message: 'Gemini API key permission check failed. Please check Settings > Secrets.',
    };
  }
  return {
    status: 500,
    message: 'Document analysis encountered an issue. Please retry with a clearer photo.',
  };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '8mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      model: 'gemini-4-hydrogen',
      configured: Boolean(process.env.GEMINI_API_KEY),
      cloudVisionConfigured: Boolean(resolveCloudVisionApiKey()),
      driveOcrSupported: true,
    });
  });

  app.post('/api/scan/analyze-nid', verifyBearerToken, async (req, res) => {
    const validated = validateImagePayload(req.body);
    if ('error' in validated) {
      res.status(400).json({ error: validated.error });
      return;
    }

    const reqRecord = req.body as Record<string, unknown>;
    const side = reqRecord.side === 'back' ? 'back' : 'front';
    const alreadyCropped = Boolean(reqRecord.alreadyCropped);

    try {
      const ai = getGeminiClient();
      const driveToken = resolveDriveAccessTokenHeader(req.headers['x-drive-access-token']);
      const [vision, driveOcr] = await Promise.all([
        analyzeWithCloudVision(
          validated.imageBase64,
          ['DOCUMENT_TEXT_DETECTION', 'OBJECT_LOCALIZATION', 'FACE_DETECTION'],
          resolveCloudVisionApiKey(),
          2000
        ),
        extractTextWithGoogleDriveOcr(validated.imageBase64, validated.mimeType, driveToken, 2400),
      ]);
      const fusedGrounding = buildFusedGroundingPrompt(vision, driveOcr);
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: validated.mimeType,
                data: validated.imageBase64,
              },
            },
            {
              text:
                `Inspect the ${side} side of this physical ID / NID card like a careful Triple-AI human scanner pairing Gemini vision with Google Cloud Vision detections and Google Drive OCR. ` +
                fusedGrounding +
                (alreadyCropped
                  ? 'This image is pre-cropped around the card area. Look closely at all 4 borders: if ANY transparent, frosted, or glossy lamination plastic pouch rim, sealed plastic sleeve edge, shadow, or desk border is visible around the opaque printed card, set normalized (0 to 1000) ymin, xmin, ymax, xmax tightly INSIDE ONLY the clean opaque physical ID card (excluding 100% of lamination plastic edges and background, without clipping card text/photo/emblem/barcode). If the opaque card already fills the image cleanly edge-to-edge, return ymin=0, xmin=0, ymax=1000, xmax=1000. Also determine ONLY whether the card is right-side-up (0) or upside-down (180)! Never output 90 or 270. '
                  : 'The user may have held their camera at any angle (0°, 90°, 180°, or 270°). Return normalized bounding box coordinates from 0 to 1000 (ymin, xmin, ymax, xmax) tightly wrapping ONLY the inner opaque physical card edges — strictly EXCLUDE any clear/frosted/glossy lamination plastic pouch, sealed plastic sleeve border, cast shadow, or table surface around the card, without cutting off any text, photo, barcode, or MRZ. ') +
                `${
                  side === 'front'
                    ? 'Inspect the cardholder portrait photo (head/hair MUST be at the TOP and chin/shoulders below), national header/emblem (at the TOP), and text lines. For Bengali/Indic scripts, the horizontal top bar (মাত্রা / matra) ALWAYS sits at the TOP of characters with loops hanging down — if the top bar sits at the bottom, it is UPSIDE-DOWN (180).'
                    : 'Inspect the back-side notice paragraph ("এই কার্ডটি..."), address ("ঠিকানা:"), signature, blood group, and thick vertical-striped PDF417 BARCODE / QR / MRZ. CRITICAL: On a Bangladeshi / South Asian NID BACK side, notice & address sit at the TOP, signature in the middle, and the thick striped BARCODE sits at the BOTTOM! If the thick barcode sits near the TOP and text hangs inverted, it is UPSIDE-DOWN -> orientationDegrees MUST be 180! Also check Bengali top bars (মাত্রা): they sit on TOP of letters when upright, at bottom when upside-down.'
                } ` +
                `First write layoutObservation explicitly stating where the barcode/emblem/head sits (top or bottom) and whether text top-bars face up or down in THIS image. ` +
                `Then set orientationDegrees: the exact clockwise degrees (${alreadyCropped ? '0 or 180 ONLY' : '0, 90, 180, or 270'}) needed to rotate THIS image upright so it is NOT upside-down (0 = already upright, 180 = upside-down). ` +
                `Also return fine rotationDegrees (-15 to 15), a brief 1-sentence clarity note, and ` +
                `if a Name field (e.g. Name:, Full Name:, নাম:, नाम:, الاسم:, Nombre:, Nom:, etc. in any language — NOT father/mother/guardian name) is visible, extract that person's exact name into detectedName (or empty string if none).`,
            },
          ],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              layoutObservation: { type: Type.STRING, description: 'Observation of where portrait head, card header, barcode, plastic pouch rims, and text baselines sit right now' },
              ymin: { type: Type.INTEGER, description: 'Top edge of opaque card 0-1000 (excluding lamination plastic)' },
              xmin: { type: Type.INTEGER, description: 'Left edge of opaque card 0-1000 (excluding lamination plastic)' },
              ymax: { type: Type.INTEGER, description: 'Bottom edge of opaque card 0-1000 (excluding lamination plastic)' },
              xmax: { type: Type.INTEGER, description: 'Right edge of opaque card 0-1000 (excluding lamination plastic)' },
              orientationDegrees: { type: Type.INTEGER, description: 'Clockwise rotation needed (0, 90, 180, or 270) so text and face are upright' },
              rotationDegrees: { type: Type.NUMBER, description: 'Small fine rotation angle -15 to 15' },
              qualityNote: { type: Type.STRING, description: 'Short clarity assessment' },
              detectedName: { type: Type.STRING, description: 'Cardholder name found in Name field in any language, or empty string' },
            },
            required: ['layoutObservation', 'ymin', 'xmin', 'ymax', 'xmax', 'orientationDegrees', 'rotationDegrees', 'qualityNote', 'detectedName'],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim()) as {
        ymin?: number;
        xmin?: number;
        ymax?: number;
        xmax?: number;
        orientationDegrees?: number;
        rotationDegrees?: number;
        qualityNote?: string;
        detectedName?: string;
      };

      const ymin = Math.max(0, Math.min(900, Number(parsed.ymin ?? (alreadyCropped ? 0 : 60))));
      const xmin = Math.max(0, Math.min(900, Number(parsed.xmin ?? (alreadyCropped ? 0 : 60))));
      const ymax = Math.max(ymin + 50, Math.min(1000, Number(parsed.ymax ?? (alreadyCropped ? 1000 : 940))));
      const xmax = Math.max(xmin + 50, Math.min(1000, Number(parsed.xmax ?? (alreadyCropped ? 1000 : 940))));
      const rawOrient = Number(parsed.orientationDegrees ?? 0);
      let orientationDegrees = (
        alreadyCropped
          ? rawOrient === 180
            ? 180
            : 0
          : [0, 90, 180, 270].includes(rawOrient)
            ? rawOrient
            : 0
      ) as 0 | 90 | 180 | 270;

      if (alreadyCropped) {
        if (side === 'front' && vision?.face && vision.face.confidence >= 0.72) {
          if (Math.abs(vision.face.rollAngle) >= 135) orientationDegrees = 180;
          else if (Math.abs(vision.face.rollAngle) <= 40) orientationDegrees = 0;
        } else if (
          vision?.textOrientationDegrees !== null &&
          vision?.textOrientationDegrees !== undefined &&
          vision.textOrientationConfidence >= 0.86 &&
          (vision.textOrientationDegrees === 0 || vision.textOrientationDegrees === 180)
        ) {
          orientationDegrees = vision.textOrientationDegrees;
        }
      }
      const detectedName = typeof parsed.detectedName === 'string' ? parsed.detectedName.trim().slice(0, 100) : '';

      res.json({
        boundingBox: { ymin, xmin, ymax, xmax },
        orientationDegrees,
        rotationDegrees: Math.max(-15, Math.min(15, Number(parsed.rotationDegrees ?? 0))),
        qualityNote: typeof parsed.qualityNote === 'string' ? parsed.qualityNote : 'Card framing detected.',
        detectedName,
      });
    } catch (err) {
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post('/api/scan/extract-document', verifyBearerToken, async (req, res) => {
    const validated = validateImagePayload(req.body);
    if ('error' in validated) {
      res.status(400).json({ error: validated.error });
      return;
    }

    try {
      const ai = getGeminiClient();
      const driveToken = resolveDriveAccessTokenHeader(req.headers['x-drive-access-token']);
      const [vision, driveOcr] = await Promise.all([
        analyzeWithCloudVision(
          validated.imageBase64,
          ['DOCUMENT_TEXT_DETECTION'],
          resolveCloudVisionApiKey(),
          2400
        ),
        extractTextWithGoogleDriveOcr(validated.imageBase64, validated.mimeType, driveToken, 2800),
      ]);
      const fusedGrounding = buildFusedGroundingPrompt(vision, driveOcr);
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: validated.mimeType,
                data: validated.imageBase64,
              },
            },
            {
              text:
                'Transcribe EVERY visible word, number, heading, date, and line from this document image verbatim in its original language(s) (any script: Latin, Bengali, Arabic, Devanagari, CJK, etc.), even if captured sideways or upside-down. ' +
                fusedGrounding +
                'CRITICAL RULES: Do NOT translate, paraphrase, summarize, fix spelling, or alter any text. Preserve line breaks and paragraph structure faithfully. ' +
                'Inspect text baselines and headers carefully to return orientationDegrees (0, 90, 180, or 270 clockwise rotation needed to turn THIS image upright right-side-up: 0 = already upright, 90 = turn 90° CW, 180 = upside-down, 270 = turn 270° CW). ' +
                'If the document contains a Name field in ANY language (e.g. Name:, Full Name:, Applicant Name:, নাম:, नाम:, الاسم:, Nombre:, Nom:, Nama:, 姓名:, etc. — ignoring Father/Mother/Guardian fields), put that person\'s exact name in detectedName (empty string if none). ' +
                'Also return blocks (ordered array of {type: "heading" | "subheading" | "paragraph" | "bullet", text, align: "left" | "center" | "right"}) reproducing the document layout verbatim so it can be rendered onto a crisp white A4 page. ' +
                'Look closely at all 4 borders of this image: detect the EXACT opaque paper page bounding box (ymin, xmin, ymax, xmax from 0 to 1000) tightly hugging ONLY the physical paper edges — strictly EXCLUDE any clear/frosted lamination plastic pouch rim, sealed sleeve flap, cast fold shadow, finger, or dark desk sliver (return 0,0,1000,1000 ONLY if pure clean paper fills the image edge-to-edge without any background or plastic border). Identify the primary language name, and provide suggestedTitle (use detectedName if present, otherwise a short 3-6 word document title).',
            },
          ],
        },
        config: {
          systemInstruction:
            'You are a Triple-AI high-accuracy multilingual optical character recognition and document boundary engine combining Gemini Vision with Google Cloud Vision OCR and Google Drive OCR. Never alter, translate, or omit source text. Output exact verbatim transcription, layout blocks, and tight paper-only bounds excluding lamination plastic or desk background.',
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              detectedLanguage: { type: Type.STRING, description: 'Detected language(s) e.g. English, Bengali, Arabic' },
              detectedName: { type: Type.STRING, description: 'Person name from any Name field in any language, or empty string' },
              suggestedTitle: { type: Type.STRING, description: 'detectedName if present, else short 3-6 word title' },
              orientationDegrees: { type: Type.INTEGER, description: '0, 90, 180, or 270 clockwise rotation needed to read upright' },
              extractedText: { type: Type.STRING, description: 'Exact verbatim text preserving line breaks' },
              blocks: {
                type: Type.ARRAY,
                description: 'Ordered layout blocks reproducing headings, paragraphs, and bullets verbatim',
                items: {
                  type: Type.OBJECT,
                  properties: {
                    type: { type: Type.STRING, description: 'heading, subheading, paragraph, or bullet' },
                    text: { type: Type.STRING, description: 'Exact verbatim text of this block' },
                    align: { type: Type.STRING, description: 'left, center, or right' },
                  },
                  required: ['type', 'text'],
                },
              },
              ymin: { type: Type.INTEGER, description: 'Document top edge 0-1000' },
              xmin: { type: Type.INTEGER, description: 'Document left edge 0-1000' },
              ymax: { type: Type.INTEGER, description: 'Document bottom edge 0-1000' },
              xmax: { type: Type.INTEGER, description: 'Document right edge 0-1000' },
            },
            required: ['detectedLanguage', 'detectedName', 'suggestedTitle', 'orientationDegrees', 'extractedText', 'blocks', 'ymin', 'xmin', 'ymax', 'xmax'],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim()) as {
        detectedLanguage?: string;
        detectedName?: string;
        suggestedTitle?: string;
        orientationDegrees?: number;
        extractedText?: string;
        blocks?: Array<{ type?: string; text?: string; align?: string }>;
        ymin?: number;
        xmin?: number;
        ymax?: number;
        xmax?: number;
      };

      const ymin = Math.max(0, Math.min(900, Number(parsed.ymin ?? 20)));
      const xmin = Math.max(0, Math.min(900, Number(parsed.xmin ?? 20)));
      const ymax = Math.max(ymin + 50, Math.min(1000, Number(parsed.ymax ?? 980)));
      const xmax = Math.max(xmin + 50, Math.min(1000, Number(parsed.xmax ?? 980)));
      const detectedName = typeof parsed.detectedName === 'string' ? parsed.detectedName.trim().slice(0, 100) : '';
      const rawTitle = typeof parsed.suggestedTitle === 'string' ? parsed.suggestedTitle.trim() : '';

      const blocks = Array.isArray(parsed.blocks)
        ? parsed.blocks
            .filter((b) => typeof b?.text === 'string' && b.text.trim().length > 0)
            .slice(0, 120)
            .map((b) => ({
              type:
                b.type === 'heading' || b.type === 'subheading' || b.type === 'bullet'
                  ? b.type
                  : ('paragraph' as const),
              text: String(b.text).trim(),
              align:
                b.align === 'center' || b.align === 'right' ? b.align : ('left' as const),
            }))
        : [];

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
      const mergedExtractedText = geminiText || vision?.ocrText || driveOcr?.ocrText || '';
      const resolvedLanguage =
        typeof parsed.detectedLanguage === 'string' && parsed.detectedLanguage
          ? parsed.detectedLanguage
          : vision?.detectedLanguage || 'Auto-detected';

      res.json({
        detectedLanguage: resolvedLanguage,
        detectedName,
        suggestedTitle: (detectedName || rawTitle || 'Scanned Document').slice(0, 100),
        orientationDegrees,
        extractedText: mergedExtractedText,
        boundingBox: { ymin, xmin, ymax, xmax },
        blocks,
      });
    } catch (err) {
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post('/api/scan/live-vision', verifyBearerToken, async (req, res) => {
    const validated = validateImagePayload(req.body);
    if ('error' in validated) {
      res.status(400).json({ error: validated.error });
      return;
    }

    const rawMode = (req.body as Record<string, unknown>).mode;
    const mode = rawMode === 'nid' ? 'nid' : rawMode === 'passport' ? 'passport' : 'document';

    try {
      const ai = getGeminiClient();
      const driveToken =
        mode !== 'passport'
          ? resolveDriveAccessTokenHeader(req.headers['x-drive-access-token'])
          : null;
      const [vision, driveOcr] = await Promise.all([
        analyzeWithCloudVision(
          validated.imageBase64,
          mode === 'passport'
            ? ['DOCUMENT_TEXT_DETECTION', 'OBJECT_LOCALIZATION', 'FACE_DETECTION', 'LABEL_DETECTION']
            : ['DOCUMENT_TEXT_DETECTION', 'OBJECT_LOCALIZATION', 'LABEL_DETECTION'],
          resolveCloudVisionApiKey(),
          1600
        ),
        extractTextWithGoogleDriveOcr(validated.imageBase64, validated.mimeType, driveToken, 1900),
      ]);
      const fusedGrounding = buildFusedGroundingPrompt(vision, driveOcr);
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: validated.mimeType,
                data: validated.imageBase64,
              },
            },
            {
              text:
                `Analyze this live camera frame with a sharp, careful HUMAN VISUAL BRAIN (active scan mode: ${
                  mode === 'nid'
                    ? 'NID / National ID / Smart Card'
                    : mode === 'passport'
                      ? 'Passport Studio Portrait'
                      : 'Paper Document / Text Sheet'
                }).${fusedGrounding}\nThink step-by-step like a real human inspector before placing any warp mesh:\n\n` +
                `STEP 1 — SEE EVERY OBJECT IN THE SCENE:\n` +
                `• Scan the entire image top-to-bottom and list ALL distinct objects in visibleObjects (e.g., ["White NID Card Back", "Green Plastic Lamination Pouch", "Black Keyboard", "Wooden Desk", "White Table", "Barcode", "Hand"]).\n\n` +
                `STEP 2 — STRICTLY IDENTIFY WHAT TO AVOID (avoidObjects — NEVER WRAP THESE INSIDE CORNERS):\n` +
                `• PLASTIC & POLYTHENE ("POLITIN") OBJECTS: Clear lamination plastic pouches, green/blue/yellow/cloudy/frosted lamination sheets, sealed plastic borders sticking out around an ID card, polythene bags/covers, glossy cellophane, plastic sleeves, binder pockets, tape, or shiny plastic glare.\n` +
                `• ELECTRONICS & DESK CLUTTER: Keyboards, black/silver keycaps, laptops, monitors, mice, phones, cables, pens, coins, rulers.\n` +
                `• SURFACES & FURNITURE: Wooden desks, dark/colored/glass tables, blank white tables without printed document text, marble/tiles, cloth, bedsheets, walls, floors.\n` +
                `• HANDS & SHADOWS: Fingers, thumbs holding corners, cast phone/hand shadows.\n` +
                `• CRITICAL WHITE-PAPER ONLY RULE: NEVER place warp corners on any region where a genuine white paper sheet or opaque white/neutral printed ID card with text/content is NOT clearly visible!\n` +
                `• WHITE-ON-WHITE TABLE RULE: When the desk/table behind a white paper sheet is ALSO white or cream so paper outer borders fade into the table, use the printed/handwritten TEXT layout and project an accurate A4-proportioned (1:1.414 or 1.414:1) perspective rectangle centered tightly around the paper page margins — NEVER wrap the whole empty white tabletop!\n` +
                `• CRITICAL PLASTIC RULE: When a white ID card or document is sealed inside a green, colored, cloudy, or clear lamination plastic pouch or polythene cover, the outer rectangle is PLASTIC — NOT the card! Look THROUGH the plastic rim and lock ONLY onto the INNER OPAQUE WHITE PRINTED CARD / PAPER edge!\n\n` +
                `STEP 3 — FIND THE TRUE WHITE TEXT-BEARING TARGET (targetSummary & corners):\n` +
                `• Look specifically for the WHITE or light-neutral opaque paper/card area that actually contains printed or handwritten TEXT, numbers, lines, boxes, portrait photo, national emblem, signature, or barcode.\n` +
                `• If the white card/paper has a thin printed black inner border frame, hug the tight outer edge of that white printed card/paper (preserving its thin black printed frame) and EXCLUDE 100% of any green/clear/cloudy plastic border extending outside it!\n` +
                `• MODE ACCEPTANCE RULES (STRICT isDocument & guidance):\n` +
                `  - NID MODE: ACCEPT official Government National IDs, Smart NIDs, Voter IDs, Driver's Licenses, Aadhaar/PAN/Emirates/Resident ID cards (front or back showing official header/emblem, portrait, ID number, address, or barcode/MRZ). REJECT (isDocument=false) A4 letters, handwritten notes, receipts, blank sheets, desks, keyboards, hands, or plastic covers alone.\n` +
                `  - DOCUMENT MODE: ACCEPT all genuine printed or handwritten white-paper documents — letters, declarations, applications, contracts, receipts, invoices, exam papers, bills, certificates, notebook/book pages, or printed sheets lying flat (locking STRICTLY onto the inner white printed paper borders without outer desk, screen frame, or gray cast shadow). REJECT (isDocument=false) empty desks, blank paper/tables without text, bare keyboards/laptops, hands alone, or walls.\n` +
                `  - PASSPORT MODE: ACCEPT a clear real human head-and-shoulders portrait with unobstructed face/eyes ready for passport framing; REJECT (isDocument=false) empty walls, paper documents without a person, keyboards, or extreme blur.\n\n` +
                `STEP 4 — MESH SELF-CHECK, IMMEDIATE WARP READINESS & MULTILINGUAL LIVE TEXT:\n` +
                `• orientationDegrees: Exact clockwise rotation (0, 90, 180, or 270) needed so the subject text & face read upright right-side-up.\n` +
                `• angleOk: true when camera angle is reasonably flat overhead.\n` +
                `• placementOk: true when ALL 4 corners of the INNER WHITE PRINTED CARD/PAPER (ignoring any overhanging plastic sleeve!) fit inside the frame.\n` +
                `• meshVerified: Self-check — set true ONLY if you visually confirm your 4 corners align accurately on the valid white paper/card edges for this mode with 0% desk/plastic/keyboard clutter.\n` +
                `• poseReady: true IMMEDIATELY when isDocument && angleOk && placementOk && meshVerified.\n` +
                `• guidance: Concise 2-5 word actionable guidance (e.g., "Mesh aligned · Ready", "Avoid plastic — hold steady", "Not an ID card", "Move slightly back", "Hold flat above card").\n` +
                `• corners: Exact 4 corners [TL, TR, BR, BL] normalized 0..1000 hugging ONLY the inner white printed card/paper rectangle (or A4 text-anchored page rectangle on white table; 0% plastic/polythene/desk/keyboard inside corners). Return [] if isDocument=false.\n` +
                `• liveText: Immediately transcribe all clearly readable visible text verbatim in its EXACT original language and script (Bengali, Arabic, Hindi/Devanagari, English, Urdu, CJK, Cyrillic, etc.) without translating or changing anything. Also set detectedName if a Name field is visible.`,
            },
          ],
        },
        config: {
          systemInstruction:
            'You are an ultra-accurate Triple-AI human-like visual document intelligence brain pairing Gemini vision with Google Cloud Vision detections and Google Drive OCR. You understand accepted vs rejected subjects in every scan mode (NID card, Document sheet, Passport portrait), strictly exclude all lamination plastic pouches, polythene ("politin") sleeves, keyboards, desks, hands, and shadows, and lock 4 tight perspective corners exclusively onto the white opaque card or paper area containing printed/handwritten text.',
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              visibleObjects: {
                type: Type.ARRAY,
                description: 'All distinct objects seen in the camera frame (document, plastic sleeve, keyboard, desk, hand, barcode, etc.)',
                items: { type: Type.STRING },
              },
              avoidObjects: {
                type: Type.ARRAY,
                description: 'Objects in frame being strictly avoided/excluded from corners (e.g. Green Plastic Sleeve, Polythene, Keyboard, Wooden Desk)',
                items: { type: Type.STRING },
              },
              sceneReasoning: {
                type: Type.STRING,
                description: 'Brief human-eye explanation separating outer plastic/politin/desk clutter from the inner white text-bearing area and confirming mode fit',
              },
              targetSummary: {
                type: Type.STRING,
                description: 'Short label of the exact locked target area (e.g. White A4 Paper with English Text)',
              },
              objectType: { type: Type.STRING, description: 'Simple primary target object name' },
              isDocument: { type: Type.BOOLEAN, description: 'True ONLY if an accepted subject for the active scan mode with real content is clearly visible' },
              orientationDegrees: { type: Type.INTEGER, description: 'Clockwise rotation (0, 90, 180, or 270) needed so subject reads upright' },
              angleOk: { type: Type.BOOLEAN, description: 'True when camera angle is flat above the subject' },
              placementOk: { type: Type.BOOLEAN, description: 'True when all 4 corners of the inner white text area fit cleanly in frame' },
              meshVerified: { type: Type.BOOLEAN, description: 'Self-check true ONLY if corners sit accurately on valid white paper/card edges without desk/plastic clutter' },
              poseReady: { type: Type.BOOLEAN, description: 'True immediately when isDocument && angleOk && placementOk && meshVerified' },
              guidance: { type: Type.STRING, description: 'Short subtitle on camera angle and placement' },
              liveText: { type: Type.STRING, description: 'Immediate verbatim visible text in any language/script' },
              detectedName: { type: Type.STRING, description: 'Name found in Name field, or empty string' },
              corners: {
                type: Type.ARRAY,
                description: '4 corners [TL, TR, BR, BL] normalized 0-1000 hugging ONLY the inner white printed text area, avoiding all plastic/politin/desk',
                items: {
                  type: Type.OBJECT,
                  properties: {
                    x: { type: Type.INTEGER },
                    y: { type: Type.INTEGER },
                  },
                  required: ['x', 'y'],
                },
              },
            },
            required: [
              'visibleObjects',
              'avoidObjects',
              'sceneReasoning',
              'targetSummary',
              'objectType',
              'isDocument',
              'orientationDegrees',
              'angleOk',
              'placementOk',
              'meshVerified',
              'poseReady',
              'guidance',
              'liveText',
              'detectedName',
              'corners',
            ],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim()) as {
        objectType?: string;
        visibleObjects?: unknown[];
        avoidObjects?: unknown[];
        targetSummary?: string;
        isDocument?: boolean;
        orientationDegrees?: number;
        angleOk?: boolean;
        placementOk?: boolean;
        meshVerified?: boolean;
        poseReady?: boolean;
        guidance?: string;
        liveText?: string;
        detectedName?: string;
        corners?: Array<{ x?: number; y?: number }>;
      };

      let corners: Array<{ x: number; y: number }> | null = null;
      let textAnchoredA4 = false;
      if (parsed.isDocument && Array.isArray(parsed.corners) && parsed.corners.length === 4) {
        corners = parsed.corners.map((pt) => ({
          x: Math.max(10, Math.min(990, Number(pt?.x ?? 500))),
          y: Math.max(10, Math.min(990, Number(pt?.y ?? 500))),
        }));
      }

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

      const geminiVisible = Array.isArray(parsed.visibleObjects)
        ? parsed.visibleObjects
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim().slice(0, 32))
        : [];
      const visionVisible = vision?.localizedObjects.map((o) => o.name.slice(0, 32)) ?? [];
      const visibleObjects = Array.from(new Set([...geminiVisible, ...visionVisible])).slice(0, 8);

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

      res.json({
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
    } catch (err) {
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post('/api/scan/verify-document', verifyBearerToken, async (req, res) => {
    const validated = validateImagePayload(req.body);
    if ('error' in validated) {
      res.status(400).json({ error: validated.error });
      return;
    }

    try {
      const ai = getGeminiClient();
      const driveToken = resolveDriveAccessTokenHeader(req.headers['x-drive-access-token']);
      const [vision, driveOcr] = await Promise.all([
        analyzeWithCloudVision(
          validated.imageBase64,
          ['DOCUMENT_TEXT_DETECTION', 'OBJECT_LOCALIZATION'],
          resolveCloudVisionApiKey(),
          2000
        ),
        extractTextWithGoogleDriveOcr(validated.imageBase64, validated.mimeType, driveToken, 2400),
      ]);
      const fusedGrounding = buildFusedGroundingPrompt(vision, driveOcr);
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: validated.mimeType,
                data: validated.imageBase64,
              },
            },
            {
              text:
                'Inspect this generated white document page critically like a Triple-AI human print operator:\n' +
                fusedGrounding +
                '1) Check EVERY margin and white background region: are there random gray/black glitch dots, edge blotches, leftover shaded gray rectangular paper shadows/vignettes, or dark desk/plastic remnants?\n' +
                '2) Check ALL text lines, headings, dates, signatures, seals, and tables: is everything dark, crisp, upright (0°), and easily legible, or are headings faint/washed-out or tilted?\n' +
                '3) Set cleanContentBox coordinates (ymin, xmin, ymax, xmax from 0..1000) tightly enclosing ONLY the genuine text, signature, stamps, tables, and clean inner content while EXCLUDING any outer gray shadow rectangle, edge blotches, or noisy perimeter glitches (set 0,0,1000,1000 only if the entire page is spotless).\n' +
                '4) Set isClear=false if ANY glitch speckles, gray shadow box, edge blotches, faint washed-out text, or wrong orientation exist, and pick fixStrategy accordingly ("denoise_and_trim" if crop/cleanup removes the noise, "reprocess_gentle" if headings look faded/washed-out, "retake_recommended" only if severely unreadable, else "none").',
            },
          ],
        },
        config: {
          systemInstruction:
            'You are a strict Dual-AI print-shop visual quality inspector auditing a newly generated scanned document page. Detect ANY visual flaws: random gray/black glitch speckles, leftover shaded gray rectangular paper frames, dark edge blotches/smudges, faint eroded/washed-out headings, wrong rotation, or blurry unreadable text, and pinpoint the clean content bounds to repair immediately.',
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              isClear: { type: Type.BOOLEAN, description: 'True ONLY if background is clean #ffffff with zero glitch blotches/gray frames and sharp upright ink' },
              issues: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Detected flaw tags from: glitch_speckles, gray_shadow_box, edge_artifacts, blurry_or_faint_text, wrong_orientation, clipped_content',
              },
              ymin: { type: Type.INTEGER, description: 'Top edge of clean content 0-1000' },
              xmin: { type: Type.INTEGER, description: 'Left edge of clean content 0-1000' },
              ymax: { type: Type.INTEGER, description: 'Bottom edge of clean content 0-1000' },
              xmax: { type: Type.INTEGER, description: 'Right edge of clean content 0-1000' },
              orientationDegrees: { type: Type.INTEGER, description: '0, 90, 180, or 270 clockwise correction needed' },
              fixStrategy: { type: Type.STRING, description: 'none, denoise_and_trim, reprocess_gentle, or retake_recommended' },
              summary: { type: Type.STRING, description: 'Short 3-7 word inspection note' },
            },
            required: ['isClear', 'issues', 'ymin', 'xmin', 'ymax', 'xmax', 'orientationDegrees', 'fixStrategy', 'summary'],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim()) as {
        isClear?: boolean;
        issues?: unknown[];
        ymin?: number;
        xmin?: number;
        ymax?: number;
        xmax?: number;
        orientationDegrees?: number;
        fixStrategy?: string;
        summary?: string;
      };

      const ymin = Math.max(0, Math.min(900, Number(parsed.ymin ?? 0)));
      const xmin = Math.max(0, Math.min(900, Number(parsed.xmin ?? 0)));
      const ymax = Math.max(ymin + 50, Math.min(1000, Number(parsed.ymax ?? 1000)));
      const xmax = Math.max(xmin + 50, Math.min(1000, Number(parsed.xmax ?? 1000)));
      const rawOrient = Number(parsed.orientationDegrees ?? 0);
      const orientationDegrees = ([0, 90, 180, 270].includes(rawOrient) ? rawOrient : 0) as 0 | 90 | 180 | 270;
      const issues = Array.isArray(parsed.issues)
        ? parsed.issues.filter((i): i is string => typeof i === 'string').slice(0, 6)
        : [];
      const fixStrategy =
        parsed.fixStrategy === 'denoise_and_trim' ||
        parsed.fixStrategy === 'reprocess_gentle' ||
        parsed.fixStrategy === 'retake_recommended'
          ? parsed.fixStrategy
          : 'none';

      res.json({
        isClear: Boolean(parsed.isClear) && issues.length === 0,
        issues,
        cleanContentBox: { ymin, xmin, ymax, xmax },
        orientationDegrees,
        fixStrategy,
        summary: typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim().slice(0, 80) : 'Page inspected cleanly.',
      });
    } catch (err) {
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post('/api/scan/analyze-passport', verifyBearerToken, async (req, res) => {
    const validated = validateImagePayload(req.body);
    if ('error' in validated) {
      res.status(400).json({ error: validated.error });
      return;
    }

    const reqRecord = req.body as Record<string, unknown>;
    const bgPrompt = typeof reqRecord.bgPrompt === 'string' ? reqRecord.bgPrompt.trim().slice(0, 160) : '';
    const bgColor = typeof reqRecord.bgColor === 'string' ? reqRecord.bgColor.trim() : 'skyblue';

    try {
      const ai = getGeminiClient();
      const vision = await analyzeWithCloudVision(
        validated.imageBase64,
        ['FACE_DETECTION', 'OBJECT_LOCALIZATION'],
        resolveCloudVisionApiKey(),
        2000
      );
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: validated.mimeType,
                data: validated.imageBase64,
              },
            },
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
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
          responseMimeType: 'application/json',
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim()) as Record<string, unknown>;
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

      res.json({
        faceBox: { ymin, xmin, ymax, xmax },
        headTopY,
        headRollDegrees,
        subjectOutline,
        exposureDelta: Math.max(-12, Math.min(26, Number(parsed.exposureDelta ?? 8))),
        warmCast: Math.max(-14, Math.min(14, Number(parsed.warmCast ?? 0))),
        promptBg,
      });
    } catch (err) {
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.get('/api/push/status', (_req, res) => {
    res.json({
      configured: isPushAdminConfigured(),
    });
  });

  app.post('/api/push/notify', verifyBearerToken, async (req, res) => {
    const uid = typeof res.locals.authUid === 'string' ? res.locals.authUid : '';
    if (!uid) {
      res.status(401).json({ error: 'Google sign-in is required.' });
      return;
    }

    const body = req.body as Record<string, unknown> | null;
    const title = body && typeof body.title === 'string' ? body.title.trim().slice(0, 80) : '';
    const msgBody = body && typeof body.body === 'string' ? body.body.trim().slice(0, 180) : '';
    if (!title || !msgBody) {
      res.status(400).json({ error: 'Notification title and body are required.' });
      return;
    }

    const eventType =
      body?.eventType === 'printed' || body?.eventType === 'updated' ? body.eventType : 'saved';

    try {
      const result = await sendCrossDevicePush({
        uid,
        title,
        body: msgBody,
        scanId: typeof body?.scanId === 'string' ? body.scanId : undefined,
        eventType,
        pickupCode: typeof body?.pickupCode === 'string' ? body.pickupCode : undefined,
        excludeToken: typeof body?.excludeToken === 'string' ? body.excludeToken : undefined,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Push dispatch failed.',
      });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build artifacts not found.');
      }
    });
  }

  const port = Number(process.env.PORT ?? 3000);
  app.listen(port, '0.0.0.0', () => {
    console.log(`PressDesk server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
