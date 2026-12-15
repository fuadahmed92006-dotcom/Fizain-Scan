import { isPushAdminConfigured, type PushEnvRecord } from '../../../shared/firebasePush';

interface PagesContext {
  env: PushEnvRecord;
}

export function onRequestGet(context: PagesContext): Response {
  return new Response(
    JSON.stringify({
      configured: isPushAdminConfigured(context.env),
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }
  );
}
