import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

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
                `Locate and verify the orientation of the ${side} side of this physical ID / NID card. ` +
                (alreadyCropped
                  ? 'This image is ALREADY tightly cropped horizontally to the card rectangle. Determine ONLY whether it is right-side-up (0) or upside-down (180)! Never output 90 or 270. '
                  : 'The user may have rotated their phone or camera to any angle (0°, 90°, 180°, or 270°). Return normalized bounding box coordinates from 0 to 1000 (ymin, xmin, ymax, xmax) tightly wrapping the card edges without cutting off any text, photo, barcode, or MRZ. ') +
                `${
                  side === 'front'
                    ? 'Inspect the cardholder portrait photo (head/hair MUST be at the TOP and chin/shoulders below), national header/emblem (at the TOP), and text lines (MUST read upright left-to-right, NOT upside-down).'
                    : 'Inspect the back-side address/instructions/signature/blood-group text lines (MUST read upright left-to-right, NOT upside-down) and barcode/QR/MRZ (usually at the bottom).'
                } ` +
                `First write layoutObservation describing where the text top/bottom, header, portrait head (or barcode) currently appear in THIS image and whether the text is right-side-up or upside-down. ` +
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
              layoutObservation: { type: Type.STRING, description: 'Observation of where portrait head, card header, barcode, and text baselines sit right now' },
              ymin: { type: Type.INTEGER, description: 'Top edge 0-1000' },
              xmin: { type: Type.INTEGER, description: 'Left edge 0-1000' },
              ymax: { type: Type.INTEGER, description: 'Bottom edge 0-1000' },
              xmax: { type: Type.INTEGER, description: 'Right edge 0-1000' },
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

      const ymin = Math.max(0, Math.min(900, Number(parsed.ymin ?? 60)));
      const xmin = Math.max(0, Math.min(900, Number(parsed.xmin ?? 60)));
      const ymax = Math.max(ymin + 50, Math.min(1000, Number(parsed.ymax ?? 940)));
      const xmax = Math.max(xmin + 50, Math.min(1000, Number(parsed.xmax ?? 940)));
      const rawOrient = Number(parsed.orientationDegrees ?? 0);
      const orientationDegrees = (
        alreadyCropped
          ? rawOrient === 180
            ? 180
            : 0
          : [0, 90, 180, 270].includes(rawOrient)
            ? rawOrient
            : 0
      ) as 0 | 90 | 180 | 270;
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
                'Transcribe EVERY visible word, number, heading, date, and line from this document image verbatim in its original language(s), even if the phone/camera captured it sideways or upside-down. ' +
                'CRITICAL RULES: Do NOT translate, paraphrase, summarize, fix spelling, or alter any text. Preserve line breaks and paragraph structure faithfully. ' +
                'Inspect text baselines and headers carefully to return orientationDegrees (0, 90, 180, or 270 clockwise rotation needed to turn THIS image upright right-side-up: 0 = already upright, 90 = turn 90° CW, 180 = upside-down, 270 = turn 270° CW). ' +
                'If the document contains a Name field in ANY language (e.g. Name:, Full Name:, Applicant Name:, নাম:, नाम:, الاسم:, Nombre:, Nom:, Nama:, 姓名:, etc. — ignoring Father/Mother/Guardian fields), put that person\'s exact name in detectedName (empty string if none). ' +
                'Also return blocks (ordered array of {type: "heading" | "subheading" | "paragraph" | "bullet", text, align: "left" | "center" | "right"}) reproducing the document layout verbatim so it can be rendered onto a crisp white A4 page. ' +
                'Detect the paper page bounding box (0 to 1000), identify the primary language name, and provide suggestedTitle (use detectedName if present, otherwise a short 3-6 word document title).',
            },
          ],
        },
        config: {
          systemInstruction:
            'You are a high-accuracy multilingual optical character recognition engine. Never alter, translate, or omit source text. Output exact verbatim transcription and layout blocks.',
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
      const orientationDegrees = ([0, 90, 180, 270].includes(rawOrient) ? rawOrient : 0) as 0 | 90 | 180 | 270;

      res.json({
        detectedLanguage: typeof parsed.detectedLanguage === 'string' && parsed.detectedLanguage ? parsed.detectedLanguage : 'Auto-detected',
        detectedName,
        suggestedTitle: (detectedName || rawTitle || 'Scanned Document').slice(0, 100),
        orientationDegrees,
        extractedText: typeof parsed.extractedText === 'string' ? parsed.extractedText : '',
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
                mode === 'passport'
                  ? 'Act as a careful human portrait photographer inspecting a live camera frame for a 1.77x2.17 passport photo. ' +
                    '1) Set objectType ("Perfect Pose", "Look Straight", "Center Face", "Camera Blurred", or "No Face"). ' +
                    '2) Set poseReady=true AND isDocument=true ONLY if a single person is clearly centered facing straight forward, head upright (not tilted), eyes open, head+shoulders well framed, and image is sharp/in-focus (NOT motion-blurred). ' +
                    '3) Write a short 2-5 word guidance message (e.g. "Perfect pose — hold steady", "Look straight at camera", "Hold still — focusing", "Move back slightly"). ' +
                    '4) Return 4 corners [Top-Left, Top-Right, Bottom-Right, Bottom-Left] in 0..1000 framing a tight 1.77:2.17 crop around head and upper shoulders (or [] if no person). ' +
                    '5) Return empty string for liveText and detectedName.'
                  : `Act as an intelligent human scanner inspecting this live camera frame (${mode === 'nid' ? 'looking for an ID / NID card in ANY rotation — 0°, 90°, 180°, or 270° as user turns their phone' : 'looking for a document or white paper sheet in any orientation'}). ` +
                    `1) Recognize the exact primary object in view regardless of rotation (e.g. "National ID Card", "Printed Document", "Handwritten Paper", "Receipt", or "No Document"). ` +
                    `2) Set isDocument=true ONLY if an actual physical card or paper sheet is clearly visible (false for empty desk, hand, keyboard, wall). Set poseReady=true only when the document is crisp/in-focus and all 4 corners are clear. ` +
                    `3) Return a short 2-5 word guidance note (e.g. "Sharp & aligned", "Hold still — blurred", "Show all 4 corners"). ` +
                    `4) Return its 4 tight paper/card corners in corners as [Top-Left, Top-Right, Bottom-Right, Bottom-Left] in image coordinates using 0..1000. IMPORTANT: Include any printed black border line on the paper/card itself, while excluding clear plastic lamination pouches or desk shadows! Return [] if no card/sheet is visible. ` +
                    `5) Read visible live text verbatim in original language(s) into liveText regardless of orientation, and detectedName if a Name field is visible.`,
            },
          ],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              objectType: { type: Type.STRING, description: 'Recognized object or pose status label' },
              isDocument: { type: Type.BOOLEAN, description: 'True if valid document/card or ready portrait is visible' },
              poseReady: { type: Type.BOOLEAN, description: 'True when framing, pose, and focus crispness are ready for auto-capture' },
              guidance: { type: Type.STRING, description: 'Short 2-5 word guidance for the user' },
              liveText: { type: Type.STRING, description: 'Visible text seen verbatim in original language' },
              detectedName: { type: Type.STRING, description: 'Name found in Name field, or empty string' },
              corners: {
                type: Type.ARRAY,
                description: '4 corners [TL, TR, BR, BL] normalized 0-1000, or empty array if not visible',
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
            required: ['objectType', 'isDocument', 'poseReady', 'guidance', 'liveText', 'detectedName', 'corners'],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim()) as {
        objectType?: string;
        isDocument?: boolean;
        poseReady?: boolean;
        guidance?: string;
        liveText?: string;
        detectedName?: string;
        corners?: Array<{ x?: number; y?: number }>;
      };

      let corners: Array<{ x: number; y: number }> | null = null;
      if (Array.isArray(parsed.corners) && parsed.corners.length === 4) {
        corners = parsed.corners.map((pt) => ({
          x: Math.max(10, Math.min(990, Number(pt?.x ?? 500))),
          y: Math.max(10, Math.min(990, Number(pt?.y ?? 500))),
        }));
      }

      res.json({
        objectType: typeof parsed.objectType === 'string' && parsed.objectType ? parsed.objectType.slice(0, 60) : 'Scanning...',
        isDocument: Boolean(parsed.isDocument),
        poseReady: Boolean(parsed.poseReady),
        guidance: typeof parsed.guidance === 'string' ? parsed.guidance.slice(0, 60) : '',
        liveText: typeof parsed.liveText === 'string' ? parsed.liveText.slice(0, 2000) : '',
        detectedName: typeof parsed.detectedName === 'string' ? parsed.detectedName.trim().slice(0, 100) : '',
        corners,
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

    const record = req.body as Record<string, unknown>;
    const bgPrompt = typeof record.bgPrompt === 'string' ? record.bgPrompt.trim().slice(0, 160) : '';
    const bgColor = typeof record.bgColor === 'string' ? record.bgColor.trim() : 'skyblue';

    try {
      const ai = getGeminiClient();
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
                'Analyze THIS single portrait photo ONLY using Free Gemini (never output collages or multiple copies) for precision passport segmentation, upright pose leveling, headroom framing, dark-spot & shadow cleanup, and uniform solid studio backdrop replacement while keeping 100% of the person facial identity unchanged. ' +
                `User Studio Instruction: "${bgPrompt || `Make me appear in ${bgColor} color background removing current full background and making me pose properly and shot in 4K HD in studio lighting removing dark spots and adding more details in the image properly`}". ` +
                '1) Return normalized 0..1000 faceBox (ymin forehead/hairline, xmin left ear/cheek, ymax bottom of chin, xmax right ear/cheek) and headTopY (exact topmost pixel of hair crown in 0..1000). ' +
                '2) Estimate headRollDegrees (-15 to +15): clockwise angle in degrees needed to level the eyes/shoulders horizontally so the person poses straight. ' +
                '3) Return subjectOutline: 44 to 58 {x, y} points (0..1000) ordered clockwise tracing tightly around the exact outer boundary of hair crown & hair volume -> right ear/hair -> right neck -> right shoulder & sleeve -> bottom edge -> left sleeve & shoulder -> left neck/ear/hair -> hair crown, excluding ALL wall/room/chair background gaps. ' +
                '4) Estimate exposureDelta (-12 to 26) and warmCast (-14 to 14) for bright, shadow-free 4K HD studio softbox lighting removing dark spots while keeping natural skin tone. ' +
                `5) Choose a smooth uniform solid studio background RGB matching "${bgPrompt || bgColor}" (presets: skyblue=[125,206,245], blue=[32,86,204], white=[255,255,255], lightgray=[226,232,240], or custom color description): return bgLabel (short studio name), and identical uniform solid RGB centerR/G/B and edgeR/G/B (0..255).`,
            },
          ],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              headTopY: { type: Type.INTEGER },
              headRollDegrees: { type: Type.NUMBER },
              ymin: { type: Type.INTEGER },
              xmin: { type: Type.INTEGER },
              ymax: { type: Type.INTEGER },
              xmax: { type: Type.INTEGER },
              exposureDelta: { type: Type.INTEGER },
              warmCast: { type: Type.INTEGER },
              bgLabel: { type: Type.STRING },
              centerR: { type: Type.INTEGER },
              centerG: { type: Type.INTEGER },
              centerB: { type: Type.INTEGER },
              edgeR: { type: Type.INTEGER },
              edgeG: { type: Type.INTEGER },
              edgeB: { type: Type.INTEGER },
              subjectOutline: {
                type: Type.ARRAY,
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
              'headTopY',
              'headRollDegrees',
              'ymin',
              'xmin',
              'ymax',
              'xmax',
              'exposureDelta',
              'warmCast',
              'bgLabel',
              'centerR',
              'centerG',
              'centerB',
              'edgeR',
              'edgeG',
              'edgeB',
              'subjectOutline',
            ],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim()) as {
        headTopY?: number;
        headRollDegrees?: number;
        ymin?: number;
        xmin?: number;
        ymax?: number;
        xmax?: number;
        exposureDelta?: number;
        warmCast?: number;
        bgLabel?: string;
        centerR?: number;
        centerG?: number;
        centerB?: number;
        edgeR?: number;
        edgeG?: number;
        edgeB?: number;
        subjectOutline?: Array<{ x?: number; y?: number }>;
      };

      const ymin = Math.max(20, Math.min(700, Number(parsed.ymin ?? 110)));
      const xmin = Math.max(80, Math.min(700, Number(parsed.xmin ?? 260)));
      const ymax = Math.max(ymin + 120, Math.min(920, Number(parsed.ymax ?? 660)));
      const xmax = Math.max(xmin + 100, Math.min(920, Number(parsed.xmax ?? 740)));
      const headTopY = Math.max(10, Math.min(ymin, Number(parsed.headTopY ?? Math.max(15, ymin - 40))));
      const headRollDegrees = Math.max(-15, Math.min(15, Number(parsed.headRollDegrees ?? 0)));

      const subjectOutline = Array.isArray(parsed.subjectOutline)
        ? parsed.subjectOutline
            .slice(0, 64)
            .map((pt) => ({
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
              centerRgb: [solidR, solidG, solidB] as [number, number, number],
              edgeRgb: [solidR, solidG, solidB] as [number, number, number],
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
