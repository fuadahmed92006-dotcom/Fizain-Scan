import { sendCrossDevicePush, type PushEnvRecord } from '../../../shared/firebasePush';

interface PagesContext {
  request: Request;
  env: PushEnvRecord;
}

const FIREBASE_PROJECT_ID = 'gen-lang-client-0222308995';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function verifyBearerUid(authHeader: string | null): { uid: string } | { error: string } {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { error: 'Sign-in is required.' };
  }
  const token = authHeader.slice('Bearer '.length).trim();
  const segments = token.split('.');
  if (segments.length !== 3) {
    return { error: 'Invalid session token.' };
  }
  try {
    const b64 = segments[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(b64)) as { aud?: string; exp?: number; sub?: string };
    if (!payload.sub || payload.aud !== FIREBASE_PROJECT_ID) {
      return { error: 'Invalid token project.' };
    }
    if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now() - 60_000) {
      return { error: 'Session expired.' };
    }
    return { uid: payload.sub };
  } catch {
    return { error: 'Unable to verify session token.' };
  }
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  const authResult = verifyBearerUid(context.request.headers.get('Authorization'));
  if ('error' in authResult) {
    return jsonResponse({ error: authResult.error }, 401);
  }

  const body = (await context.request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) {
    return jsonResponse({ error: 'Invalid JSON body.' }, 400);
  }

  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 80) : '';
  const msgBody = typeof body.body === 'string' ? body.body.trim().slice(0, 180) : '';
  if (!title || !msgBody) {
    return jsonResponse({ error: 'Notification title and body are required.' }, 400);
  }

  const eventType =
    body.eventType === 'printed' || body.eventType === 'updated' ? body.eventType : 'saved';

  try {
    const result = await sendCrossDevicePush({
      env: context.env,
      uid: authResult.uid,
      title,
      body: msgBody,
      scanId: typeof body.scanId === 'string' ? body.scanId : undefined,
      eventType,
      pickupCode: typeof body.pickupCode === 'string' ? body.pickupCode : undefined,
      excludeToken: typeof body.excludeToken === 'string' ? body.excludeToken : undefined,
    });

    return jsonResponse({
      ok: true,
      ...result,
    });
  } catch (err) {
    return jsonResponse(
      {
        error: err instanceof Error ? err.message : 'Push dispatch failed.',
      },
      500
    );
  }
}
