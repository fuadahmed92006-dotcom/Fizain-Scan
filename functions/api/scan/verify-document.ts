import { analyzeWithCloudVision, resolveCloudVisionApiKey } from '../../../shared/cloudVision';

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
  if (!apiKey) return jsonResponse({ error: 'GEMINI_API_KEY is not configured in Cloudflare Pages environment.' }, 503);

  const body = (await context.request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return jsonResponse({ error: 'Invalid JSON body.' }, 400);

  const mimeType = typeof body.mimeType === 'string' ? body.mimeType.trim() : '';
  const rawBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64.trim() : '';
  const cleanBase64 = rawBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');

  if (!ALLOWED_MIME_TYPES.has(mimeType) || !cleanBase64 || cleanBase64.length > 6_000_000) {
    return jsonResponse({ error: 'Invalid or oversized image.' }, 400);
  }

  const visionKey = resolveCloudVisionApiKey(context.env);
  const vision = await analyzeWithCloudVision(
    cleanBase64,
    ['DOCUMENT_TEXT_DETECTION', 'OBJECT_LOCALIZATION'],
    visionKey,
    1200
  );
  const visionGrounding = vision?.contextPrompt
    ? `\n\nSECOND-AI GROUNDING (Google Cloud Vision):\n${vision.contextPrompt}\n\n`
    : '\n';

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
                'You are a strict Dual-AI print-shop visual quality inspector auditing a newly generated scanned document page. Detect ANY visual flaws: random gray/black glitch speckles, leftover shaded gray rectangular paper frames, dark edge blotches/smudges, faint eroded/washed-out headings, wrong rotation, or blurry unreadable text, and pinpoint the clean content bounds to repair immediately.',
            },
          ],
        },
        contents: [
          {
            parts: [
              { inlineData: { mimeType, data: cleanBase64 } },
              {
                text:
                  'Inspect this generated white document page critically like a strict human print operator:' +
                  visionGrounding +
                  '1) Check EVERY margin and white background region: are there random gray/black glitch dots, edge blotches, leftover shaded gray rectangular paper shadows/vignettes, or dark desk/plastic remnants sitting outside the real printed text bounds?\n' +
                  '2) Check ALL text lines, headings, dates, signatures, seals, and tables: is everything dark, crisp, upright (0°), and easily legible, or are headings faint/washed-out or tilted?\n' +
                  '3) Return cleanContentBox (ymin, xmin, ymax, xmax from 0..1000) tightly enclosing ONLY the genuine text, signature, stamps, tables, and clean inner content while EXCLUDING any outer gray shadow rectangle, edge blotches, or noisy perimeter glitches (return 0,0,1000,1000 only if the entire page is spotless).\n' +
                  '4) Return JSON: isClear (boolean), issues (array from ["glitch_speckles","gray_shadow_box","edge_artifacts","blurry_or_faint_text","wrong_orientation","clipped_content"]), ymin, xmin, ymax, xmax, orientationDegrees (0, 90, 180, or 270 clockwise correction needed so it is upright), fixStrategy ("none" | "denoise_and_trim" | "reprocess_gentle" | "retake_recommended"), summary (short 3-7 word inspection note).',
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
    return jsonResponse({ error: 'Document verification failed.' }, geminiRes.status);
  }

  const result = (await geminiRes.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const parsed = parseGeminiJson(result.candidates?.[0]?.content?.parts?.[0]?.text);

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

  return jsonResponse({
    isClear: Boolean(parsed.isClear) && issues.length === 0,
    issues,
    cleanContentBox: { ymin, xmin, ymax, xmax },
    orientationDegrees,
    fixStrategy,
    summary: typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim().slice(0, 80) : 'Page inspected cleanly.',
  });
}
