import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { analyzeWithCloudVision, resolveCloudVisionApiKey } from './shared/cloudVision';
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

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '8mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      serverTimeMs: Date.now(),
      model: 'gemini-4-hydrogen',
      configured: Boolean(process.env.GEMINI_API_KEY),
      cloudVisionConfigured: Boolean(resolveCloudVisionApiKey()),
    });
  });

  app.post('/api/scan/analyze-nid', verifyBearerToken, async (req, res) => {
    const validated = validateImagePayload(req.body);
    if ('error' in validated) {
      res.status(400).json({ error: validated.error });
      return;
    }

    const reqRecord = req.body as Record<string, unknown>;
    const sideHint = reqRecord.side === 'back' ? 'back' : 'front';
    const alreadyCropped = Boolean(reqRecord.alreadyCropped);

    try {
      const ai = getGeminiClient();
      const [vision, response] = await Promise.all([
        analyzeWithCloudVision(
          validated.imageBase64,
          ['DOCUMENT_TEXT_DETECTION', 'FACE_DETECTION'],
          resolveCloudVisionApiKey(),
          1000
        ),
        ai.models.generateContent({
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
                  `Inspect this physical ID / NID card carefully (caller slot hint: "${sideHint}", but trust what you actually see in the image!). ` +
                  `STEP 1 — Classify detectedSide ("front" or "back") from visual evidence: ` +
                  `"front" contains a cardholder portrait photo, national emblem/government header, Name / নাম, Father/Mother, Date of Birth, or ID No; ` +
                  `"back" contains the return notice paragraph ("এই কার্ডটি..."), Address / ঠিকানা, Blood Group, signature, issue date, and/or a thick striped PDF417 barcode / QR / MRZ. ` +
                  `STEP 2 — Check exact orientation using ALL visual cues (do NOT assume it is upright): ` +
                  `• If FRONT: portrait head/hair MUST be at the TOP and chin/shoulders below; national emblem/header MUST be at the TOP. ` +
                  `• If BACK: return notice & address sit at the TOP, signature in the middle, and the thick striped PDF417 BARCODE / MRZ sits at the BOTTOM! If the thick barcode is near the TOP, it is UPSIDE-DOWN (180). ` +
                  `• For Bengali/Indic scripts: the horizontal top bar (মাত্রা / matra) ALWAYS sits on TOP of characters with loops hanging down — if the horizontal bars sit at the bottom, it is UPSIDE-DOWN (180). For Latin/digits/Arabic, check ascenders and reading direction. ` +
                  `First write layoutObservation explicitly stating which side this is, where the portrait head/emblem or barcode sits (top/bottom/left/right), and which way text top-bars face. ` +
                  `Then set orientationDegrees: the exact clockwise rotation (${alreadyCropped ? '0 or 180 ONLY' : '0, 90, 180, or 270'}) needed to rotate THIS image upright (0 = already upright, 180 = upside-down). ` +
                  `STEP 3 — Normalized bounding box (ymin, xmin, ymax, xmax from 0 to 1000): ` +
                  (alreadyCropped
                    ? 'This image is already cropped to the card. CRITICAL: KEEP the thin printed black rectangular border AND the narrow white paper margin just outside that black border — NEVER trim inside or onto the printed black border! Return ymin=0, xmin=0, ymax=1000, xmax=1000 unless obvious protruding desk, colored mat, clear lamination plastic pouch rim, or fingers remain outside the card border.'
                    : 'Wrap the inner opaque white card including its thin printed black rectangular border and narrow white margin outside it (never clip the black border or text/photo/barcode). Exclude protruding lamination plastic rims, desk, mat, or fingers.') +
                  ` Also return fine rotationDegrees (-15 to 15), a brief 1-sentence qualityNote, and ` +
                  `detectedName: the cardholder's exact name from a Name/নাম field (NOT father/mother/guardian), or empty string if none.`,
              },
            ],
          },
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                layoutObservation: { type: Type.STRING, description: 'Side seen, where portrait head/emblem or barcode sits, and which way text top-bars face' },
                detectedSide: { type: Type.STRING, enum: ['front', 'back'], description: 'Actual visible side of the NID card: front or back' },
                ymin: { type: Type.INTEGER, description: 'Top edge 0-1000 keeping black border and narrow white margin' },
                xmin: { type: Type.INTEGER, description: 'Left edge 0-1000 keeping black border and narrow white margin' },
                ymax: { type: Type.INTEGER, description: 'Bottom edge 0-1000 keeping black border and narrow white margin' },
                xmax: { type: Type.INTEGER, description: 'Right edge 0-1000 keeping black border and narrow white margin' },
                orientationDegrees: { type: Type.INTEGER, description: 'Clockwise rotation needed (0, 90, 180, or 270) so text and face/barcode are upright' },
                rotationDegrees: { type: Type.NUMBER, description: 'Small fine rotation angle -15 to 15' },
                qualityNote: { type: Type.STRING, description: 'Short clarity assessment' },
                detectedName: { type: Type.STRING, description: 'Cardholder name found in Name field in any language, or empty string' },
              },
              required: ['layoutObservation', 'detectedSide', 'ymin', 'xmin', 'ymax', 'xmax', 'orientationDegrees', 'rotationDegrees', 'qualityNote', 'detectedName'],
            },
          },
        }),
      ]);

      const parsed = parseGeminiJson(response.text) as {
        detectedSide?: string;
        ymin?: number;
        xmin?: number;
        ymax?: number;
        xmax?: number;
        orientationDegrees?: number;
        rotationDegrees?: number;
        qualityNote?: string;
        detectedName?: string;
      };

      const detectedSide: 'front' | 'back' =
        parsed.detectedSide === 'back' || parsed.detectedSide === 'front'
          ? parsed.detectedSide
          : sideHint;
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
        if (detectedSide === 'front' && vision?.face && vision.face.confidence >= 0.72) {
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
        detectedSide,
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

    const metaOnly = Boolean((req.body as Record<string, unknown>).metaOnly);

    try {
      const ai = getGeminiClient();
      const [vision, response] = await Promise.all([
        analyzeWithCloudVision(
          validated.imageBase64,
          ['DOCUMENT_TEXT_DETECTION'],
          resolveCloudVisionApiKey(),
          1000
        ),
        ai.models.generateContent({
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
                  (metaOnly
                    ? 'Act like an observant human assistant reviewing this scanned document page (even if sideways or upside-down). Do NOT transcribe the full body text — return extractedText as an empty string.\n'
                    : 'Act like an observant human assistant AND high-precision multilingual OCR engine reviewing this scanned document page (even if sideways or upside-down).\n' +
                      'Transcribe EVERY visible word, number, heading, date, and line verbatim in its original language(s) (Latin, Bengali, Arabic, Devanagari, CJK, etc.) into extractedText. Do NOT translate, paraphrase, summarize, or alter extractedText — preserve line breaks faithfully.\n') +
                  'Also extract structured human-like document understanding strictly from what is visible on the page (never invent missing facts):\n' +
                  '1. documentType: Identify the exact document kind cleanly (e.g. "CV / Resume", "Formal Letter", "Application", "Official Notice", "Invoice / Receipt", "Certificate", "Form", "Handwritten Note", "Printed Paper", etc.).\n' +
                  '2. documentSummary: Write 1 clear, natural human sentence explaining what this document is and who/what it concerns (in plain English).\n' +
                  '3. keyDetails: Extract up to 8 key human-useful fields as { label, value } pairs tailored to the document type — e.g., for CV/Resume: Name, Role/Headline, Phone, Email, Education, Experience; for Letter/Application: From/Sender, To/Recipient, Subject, Date, Reference; for Invoice/Receipt: Vendor, Customer, Invoice #, Date, Total; for Normal Paper/Forms/Certificates: Heading/Topic, Person/Organization, Date, Key ID/Number, Address, etc. Omit fields not visibly present.\n' +
                  '4. detectedName: Primary person/applicant/recipient name in ANY language (ignoring Father/Mother/Guardian), or empty string.\n' +
                  '5. suggestedTitle: Human-friendly 2-6 word document title (e.g. "CV - Arif Hossain", "Leave Letter - Sarah", "Electricity Bill Oct", or person/topic).\n' +
                  '6. detectedLanguage: Primary language(s) visible (e.g. English, Bengali, Bilingual English & Bengali).\n' +
                  '7. orientationDegrees: Clockwise rotation (0, 90, 180, or 270) needed to turn THIS image upright.\n' +
                  '8. ymin, xmin, ymax, xmax (0-1000): Full physical paper sheet bounding box including all margins, borders, headers, and designs (0,0,1000,1000 if clean paper already fills edge-to-edge).',
              },
            ],
          },
          config: {
            systemInstruction: metaOnly
              ? 'You are a smart human-like document understanding & orientation assistant. Classify any document (letters, CVs, invoices, certificates, forms, handwritten notes, normal papers), write a clear 1-sentence summary, extract accurate visible key details, and determine exact orientation and paper bounds without inventing facts.'
              : 'You are a smart human-like document assistant and verbatim multilingual OCR engine. Preserve every visible word verbatim in original script in extractedText while classifying documentType, writing a clear summary, and extracting structured keyDetails without inventing facts.',
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            ...(metaOnly ? { maxOutputTokens: 760 } : {}),
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                detectedLanguage: { type: Type.STRING, description: 'Detected language(s) e.g. English, Bengali, Arabic' },
                documentType: { type: Type.STRING, description: 'Concise category e.g. CV / Resume, Formal Letter, Printed Paper, Invoice / Receipt' },
                documentSummary: { type: Type.STRING, description: '1-sentence human summary of the document' },
                keyDetails: {
                  type: Type.ARRAY,
                  description: 'Structured key fields extracted from the document',
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      label: { type: Type.STRING },
                      value: { type: Type.STRING },
                    },
                    required: ['label', 'value'],
                  },
                },
                detectedName: { type: Type.STRING, description: 'Primary person name in any language, or empty string' },
                suggestedTitle: { type: Type.STRING, description: 'Natural 2-6 word human-friendly title' },
                orientationDegrees: { type: Type.INTEGER, description: '0, 90, 180, or 270 clockwise rotation needed to read upright' },
                extractedText: { type: Type.STRING, description: metaOnly ? 'Empty string in metaOnly mode' : 'Exact verbatim text preserving line breaks' },
                ymin: { type: Type.INTEGER, description: 'Document top edge 0-1000' },
                xmin: { type: Type.INTEGER, description: 'Document left edge 0-1000' },
                ymax: { type: Type.INTEGER, description: 'Document bottom edge 0-1000' },
                xmax: { type: Type.INTEGER, description: 'Document right edge 0-1000' },
              },
              required: [
                'detectedLanguage',
                'documentType',
                'documentSummary',
                'keyDetails',
                'detectedName',
                'suggestedTitle',
                'orientationDegrees',
                'extractedText',
                'ymin',
                'xmin',
                'ymax',
                'xmax',
              ],
            },
          },
        }),
      ]);

      const parsed = parseGeminiJson(response.text) as {
        detectedLanguage?: string;
        documentType?: string;
        documentSummary?: string;
        keyDetails?: Array<{ label?: unknown; value?: unknown }>;
        detectedName?: string;
        suggestedTitle?: string;
        orientationDegrees?: number;
        extractedText?: string;
        ymin?: number;
        xmin?: number;
        ymax?: number;
        xmax?: number;
      };

      const ymin = Math.max(0, Math.min(900, Number(parsed.ymin ?? 0)));
      const xmin = Math.max(0, Math.min(900, Number(parsed.xmin ?? 0)));
      const ymax = Math.max(ymin + 50, Math.min(1000, Number(parsed.ymax ?? 1000)));
      const xmax = Math.max(xmin + 50, Math.min(1000, Number(parsed.xmax ?? 1000)));
      const detectedName = typeof parsed.detectedName === 'string' ? parsed.detectedName.trim().slice(0, 100) : '';
      const rawTitle = typeof parsed.suggestedTitle === 'string' ? parsed.suggestedTitle.trim() : '';
      const documentType =
        typeof parsed.documentType === 'string' ? parsed.documentType.trim().slice(0, 60) : '';
      const documentSummary =
        typeof parsed.documentSummary === 'string' ? parsed.documentSummary.trim().slice(0, 320) : '';
      const keyDetails = Array.isArray(parsed.keyDetails)
        ? parsed.keyDetails
            .map((item) => ({
              label: typeof item?.label === 'string' ? item.label.trim().slice(0, 48) : '',
              value: typeof item?.value === 'string' ? item.value.trim().slice(0, 200) : '',
            }))
            .filter((item) => item.label.length > 0 && item.value.length > 0)
            .slice(0, 10)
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
      const mergedExtractedText = metaOnly ? '' : geminiText || vision?.ocrText || '';
      const resolvedLanguage =
        typeof parsed.detectedLanguage === 'string' && parsed.detectedLanguage
          ? parsed.detectedLanguage
          : vision?.detectedLanguage || 'Auto-detected';

      const isGenericTitle =
        !rawTitle || /^(scanned\s*document|document|paper|page)$/i.test(rawTitle);
      const bestTitle = !isGenericTitle
        ? rawTitle
        : detectedName || (documentType && documentType !== 'General Paper' ? documentType : 'Scanned Document');

      res.json({
        detectedLanguage: resolvedLanguage,
        documentType: documentType || 'Document',
        documentSummary,
        keyDetails,
        detectedName,
        suggestedTitle: bestTitle.slice(0, 100),
        orientationDegrees,
        extractedText: mergedExtractedText,
        boundingBox: { ymin, xmin, ymax, xmax },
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
      const [vision, interaction] = await Promise.all([
        mode === 'document' || mode === 'nid'
          ? analyzeWithCloudVision(
              validated.imageBase64,
              ['OBJECT_LOCALIZATION', 'DOCUMENT_TEXT_DETECTION'],
              resolveCloudVisionApiKey(),
              950
            )
          : Promise.resolve(null),
        ai.interactions.create({
          model: 'gemini-4-hydrogen',
          system_instruction:
            'You are a human-like document scanner eye. Recognize any real physical paper document (CV, letter, invoice, form, receipt, certificate, book page, handwritten sheet) or ID card against desks/tables/hands. Return ONLY the 4 outer physical corners of the full paper sheet or opaque card — always keep colorful header banners, corner designs, and printed borders intact inside the corners, never shrinking onto inner paragraphs.',
          input: [
            {
              type: 'image',
              mime_type: validated.mimeType,
              data: validated.imageBase64,
            },
            {
              type: 'text',
              text:
                `Inspect this camera frame with human vision (mode: ${
                  mode === 'nid'
                    ? 'NID / National ID Card'
                    : mode === 'passport'
                      ? 'Passport Portrait'
                      : 'Physical Paper Sheet / Document'
                }) and locate the exact 4 outer physical corners.\n\n` +
                (mode === 'nid'
                  ? 'RULES:\n' +
                    '- isDocument=true ONLY if an official opaque ID/NID/smart/voter/driver/resident card is visible. Reject loose A4 paper, desks, keyboards, hands, or empty sleeves.\n' +
                    '- hasPlasticSleeve=true if an overhanging clear/cloudy/colored lamination pouch surrounds the card.\n' +
                    '- hasColoredEdgeDesign=true if colored seals, flags, or colored borders sit near the card perimeter.\n' +
                    '- corners: Return the 4 outer corners [TL, TR, BR, BL] (0..1000) of the INNER OPAQUE WHITE ID CARD following its thin printed black rectangular border + narrow white margin. Exclude protruding plastic sleeves, green/colored mats, tables, or fingers.\n'
                  : mode === 'passport'
                    ? 'RULES:\n' +
                      '- isDocument=true ONLY if a clear human head-and-shoulders portrait with unobstructed face/eyes is visible.\n' +
                      '- hasPlasticSleeve=false; hasColoredEdgeDesign=false; corners=[].\n'
                    : 'RULES:\n' +
                      '- isDocument=true ONLY if a physical paper sheet/document/letter/CV/receipt/certificate/printed or written page is visible. Return isDocument=false and corners=[] for empty wooden desks, shiny table glare spots without paper, blank walls, keyboards, hands alone, or screens.\n' +
                      '- COLORFUL BORDERS & HEADERS: Many CVs, letters, certificates, and forms have dark/navy/blue/colorful headers, corner ribbons, or decorative borders printed near or flush with the paper edge. Treat ALL colored headers, corner designs, logos, and edge borders ON the paper as part of the physical paper sheet — NEVER slice them off or mistake them for background!\n' +
                      '- CLOSE RANGE & LIGHT TABLES: Even if the paper fills 80-97% of the frame OR rests on a light surface, trace the outer physical paper seams, thin cast shadows, and paper-vs-desk contrast.\n' +
                      '- corners: 4 outer physical corners [TL, TR, BR, BL] (0..1000) of the ENTIRE sheet — INCLUDE all white margins, colorful top/side headers, edge artwork, and borders. Strictly EXCLUDE the surrounding desk/table/fingers.\n' +
                      '- hasPlasticSleeve=true only if an overhanging clear/colored plastic sleeve extends outside the paper.\n' +
                      '- hasColoredEdgeDesign=true if colored banners, corner graphics, or dark/colored printed borders sit near any outer edge of the paper.\n') +
                '- orientationDegrees: Exact clockwise rotation (0, 90, 180, or 270) needed to read upright.\n' +
                '- angleOk: true when camera angle is reasonably flat above the subject.\n' +
                '- placementOk: true when all 4 physical corners fit cleanly inside the frame.\n' +
                '- objectType: Short 1-3 word label (e.g. "CV document", "Printed letter", "Empty desk").\n' +
                '- guidance: Short 2-4 word hint (e.g. "Hold steady", "Fit all 4 corners", "Point at document").',
            },
          ],
          generation_config: { thinking_level: 'low' },
          store: false,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                objectType: { type: 'string', description: 'Short 1-3 word label of subject' },
                isDocument: { type: 'boolean', description: 'True only if a valid target is visible' },
                hasPlasticSleeve: { type: 'boolean', description: 'True if overhanging plastic pouch surrounds target' },
                hasColoredEdgeDesign: { type: 'boolean', description: 'True if colored headers, banners, or borders touch/near outer paper edges' },
                orientationDegrees: { type: 'integer', description: 'Clockwise rotation (0, 90, 180, or 270) needed to read upright' },
                angleOk: { type: 'boolean', description: 'True when camera angle is flat enough' },
                placementOk: { type: 'boolean', description: 'True when all 4 corners fit inside frame' },
                guidance: { type: 'string', description: 'Short 2-4 word hint' },
                corners: {
                  type: 'array',
                  description: '4 outer corners [TL, TR, BR, BL] in 0..1000 coordinates, or [] if none',
                  items: {
                    type: 'object',
                    properties: {
                      x: { type: 'integer' },
                      y: { type: 'integer' },
                    },
                    required: ['x', 'y'],
                  },
                },
              },
              required: [
                'objectType',
                'isDocument',
                'hasPlasticSleeve',
                'hasColoredEdgeDesign',
                'orientationDegrees',
                'angleOk',
                'placementOk',
                'guidance',
                'corners',
              ],
            },
          },
        }),
      ]);

      const parsed = parseGeminiJson(interaction.output_text) as {
        objectType?: string;
        isDocument?: boolean;
        hasPlasticSleeve?: boolean;
        hasColoredEdgeDesign?: boolean;
        orientationDegrees?: number;
        angleOk?: boolean;
        placementOk?: boolean;
        guidance?: string;
        corners?: Array<{ x?: number; y?: number }>;
      };

      const isDocument = Boolean(parsed.isDocument);
      let corners: Array<{ x: number; y: number }> | null = null;
      if (isDocument && Array.isArray(parsed.corners) && parsed.corners.length === 4) {
        corners = parsed.corners.map((pt) => ({
          x: Math.max(4, Math.min(996, Number(pt?.x ?? 500))),
          y: Math.max(4, Math.min(996, Number(pt?.y ?? 500))),
        }));
      }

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

      res.json({
        objectType: typeof parsed.objectType === 'string' && parsed.objectType ? parsed.objectType.slice(0, 60) : 'Scanning',
        isDocument,
        hasPlasticSleeve: Boolean(parsed.hasPlasticSleeve),
        hasColoredEdgeDesign: Boolean(parsed.hasColoredEdgeDesign),
        orientationDegrees,
        angleOk: parsed.angleOk !== undefined ? Boolean(parsed.angleOk) : isDocument,
        placementOk: parsed.placementOk !== undefined ? Boolean(parsed.placementOk) : isDocument,
        guidance: typeof parsed.guidance === 'string' ? parsed.guidance.trim().slice(0, 80) : '',
        corners,
        visionConnected: Boolean(vision?.used),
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
      const vision = await analyzeWithCloudVision(
        validated.imageBase64,
        ['DOCUMENT_TEXT_DETECTION', 'OBJECT_LOCALIZATION'],
        resolveCloudVisionApiKey(),
        1200
      );
      const visionGrounding = vision?.contextPrompt
        ? `\n\nSECOND-AI GROUNDING (Google Cloud Vision):\n${vision.contextPrompt}\n\n`
        : '';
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
                'Inspect this generated white document page critically like a strict human print operator:\n' +
                visionGrounding +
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

      const parsed = parseGeminiJson(response.text) as {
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

      const parsed = parseGeminiJson(response.text);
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
    app.get('*', (_req, res) => {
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
