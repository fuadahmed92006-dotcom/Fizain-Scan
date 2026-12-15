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
                `Inspect the ${side} side of this physical ID / NID card like a careful human scanner. ` +
                (alreadyCropped
                  ? 'This image is pre-cropped around the card area. Look closely at all 4 borders: if ANY transparent, frosted, or glossy lamination plastic pouch rim, sealed plastic sleeve edge, shadow, or desk border is visible around the opaque printed card, set normalized (0 to 1000) ymin, xmin, ymax, xmax tightly INSIDE ONLY the clean opaque physical ID card (excluding 100% of lamination plastic edges and background, without clipping card text/photo/emblem/barcode). If the opaque card already fills the image cleanly edge-to-edge, return ymin=0, xmin=0, ymax=1000, xmax=1000. Also determine ONLY whether the card is right-side-up (0) or upside-down (180)! Never output 90 or 270. '
                  : 'The user may have held their camera at any angle (0°, 90°, 180°, or 270°). Return normalized bounding box coordinates from 0 to 1000 (ymin, xmin, ymax, xmax) tightly wrapping ONLY the inner opaque physical card edges — strictly EXCLUDE any clear/frosted/glossy lamination plastic pouch, sealed plastic sleeve border, cast shadow, or table surface around the card, without cutting off any text, photo, barcode, or MRZ. ') +
                `${
                  side === 'front'
                    ? 'Inspect the cardholder portrait photo (head/hair MUST be at the TOP and chin/shoulders below), national header/emblem (at the TOP), and text lines (MUST read upright left-to-right, NOT upside-down).'
                    : 'Inspect the back-side address/instructions/signature/blood-group text lines (MUST read upright left-to-right, NOT upside-down) and barcode/QR/MRZ (usually at the bottom).'
                } ` +
                `First write layoutObservation describing where the text top/bottom, header, portrait head (or barcode), and any outer lamination plastic rim appear in THIS image. ` +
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
                'Transcribe EVERY visible word, number, heading, date, and line from this document image verbatim in its original language(s) (any script: Latin, Bengali, Arabic, Devanagari, CJK, etc.), even if captured sideways or upside-down. ' +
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
            'You are a high-accuracy multilingual optical character recognition and document boundary engine. Never alter, translate, or omit source text. Output exact verbatim transcription, layout blocks, and tight paper-only bounds excluding lamination plastic or desk background.',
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
    const mode = rawMode === 'nid' ? 'nid' : 'document';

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
                `Look at this camera frame WITH HUMAN VISUAL PRECISION (mode: ${mode === 'nid' ? 'NID / ID Card' : 'Any Paper Document'}). ` +
                `Understand the scene just like a human would:\n` +
                `• Distinguish the true physical ${mode === 'nid' ? 'inner opaque printed ID card' : 'paper document sheet (white or colored paper, handwritten page, printed sheet, receipt, folded document, notebook, certificate, or form)'} from EVERYTHING around it (white table, wooden desk, cloth, hand/fingers holding an edge, cast shadows, glare, or keyboard).\n` +
                `• CRITICAL FOR LAMINATION / PLASTIC SLEEVES: If the ${mode === 'nid' ? 'ID card' : 'document'} is inside a clear, cloudy, frosted, or glossy lamination plastic pouch/sleeve, DO NOT place corners on the outer plastic flap! Trace ONLY the 4 true corners of the INNER OPAQUE ${mode === 'nid' ? 'printed ID card' : 'paper sheet'} inside the plastic.\n` +
                `1) visibleObjects: 1-4 simple object names (e.g. ["ID Card", "Plastic Sleeve", "Desk"] or ["Paper Document", "Table"]).\n` +
                `2) objectType: Primary object name (1-3 words).\n` +
                `3) STRICT isDocument: ${
                  mode === 'nid'
                    ? 'true ONLY IF a physical ID/NID/driver/smart card is genuinely visible; false for plain notebooks, blank white paper, tables, hands, or screens.'
                    : 'true ONLY IF ANY real document/paper/page/receipt/notebook/form/certificate (including white-on-white or folded sheets) is genuinely visible; false for empty tables, desks, keyboards, walls, or hands.'
                }\n` +
                `4) orientationDegrees: Exact clockwise rotation (0, 90, 180, or 270) needed so the document/card text & portrait face read upright right-side-up (0 = already upright, 90 = turn CW 90°, 180 = upside-down, 270 = turn CCW 90°).\n` +
                `5) angleOk: true when camera angle is reasonably flat above the subject.\n` +
                `6) placementOk: true when all 4 corners of the opaque card/paper are visible inside the frame.\n` +
                `7) poseReady: true ONLY IF isDocument && angleOk && placementOk.\n` +
                `8) guidance: Short 2-5 word camera angle & placement subtitle.\n` +
                `9) corners: Exact 4 corners [TL, TR, BR, BL] normalized 0..1000 hugging ONLY the physical ${mode === 'nid' ? 'inner opaque printed ID card' : '4 true paper corners'} (strictly EXCLUDE clear/frosted lamination plastic borders, sealed plastic rims, fingers, shadows, and desk background). Return [] if isDocument=false.\n` +
                `10) liveText: Whenever ANY text is visible on a document/card/page in ANY language or script (Latin, Bengali, Arabic, Devanagari, Urdu, CJK, Cyrillic, etc.), IMMEDIATELY transcribe all clearly readable visible lines/words verbatim in their original script (do NOT translate or alter), even while the camera is still positioning; return empty string only when no text is visible. Also extract detectedName if a Name field is visible.`,
            },
          ],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              objectType: { type: Type.STRING, description: 'Simple primary object name' },
              visibleObjects: {
                type: Type.ARRAY,
                description: 'Simple 1-2 word names of visible objects',
                items: { type: Type.STRING },
              },
              isDocument: { type: Type.BOOLEAN, description: 'Strict match for NID card or document in current mode' },
              orientationDegrees: { type: Type.INTEGER, description: 'Clockwise rotation (0, 90, 180, or 270) needed so subject reads upright' },
              angleOk: { type: Type.BOOLEAN, description: 'True when camera angle is flat above the subject' },
              placementOk: { type: Type.BOOLEAN, description: 'True when all 4 corners fit cleanly in frame' },
              poseReady: { type: Type.BOOLEAN, description: 'True when strict match, angle, placement, and clarity are ready' },
              guidance: { type: Type.STRING, description: 'Short subtitle on camera angle and placement' },
              liveText: { type: Type.STRING, description: 'Immediate verbatim visible text in any language/script' },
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
            required: ['objectType', 'visibleObjects', 'isDocument', 'orientationDegrees', 'angleOk', 'placementOk', 'poseReady', 'guidance', 'liveText', 'detectedName', 'corners'],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim()) as {
        objectType?: string;
        visibleObjects?: unknown[];
        isDocument?: boolean;
        orientationDegrees?: number;
        angleOk?: boolean;
        placementOk?: boolean;
        poseReady?: boolean;
        guidance?: string;
        liveText?: string;
        detectedName?: string;
        corners?: Array<{ x?: number; y?: number }>;
      };

      let corners: Array<{ x: number; y: number }> | null = null;
      if (parsed.isDocument && Array.isArray(parsed.corners) && parsed.corners.length === 4) {
        corners = parsed.corners.map((pt) => ({
          x: Math.max(10, Math.min(990, Number(pt?.x ?? 500))),
          y: Math.max(10, Math.min(990, Number(pt?.y ?? 500))),
        }));
      }

      const visibleObjects = Array.isArray(parsed.visibleObjects)
        ? parsed.visibleObjects
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim().slice(0, 28))
            .slice(0, 5)
        : [];

      const rawOrient = Number(parsed.orientationDegrees ?? 0);
      const orientationDegrees = ([0, 90, 180, 270].includes(rawOrient) ? rawOrient : 0) as 0 | 90 | 180 | 270;

      res.json({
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
