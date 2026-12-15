export interface PushEnvRecord {
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
  FIREBASE_ADMIN_SDK?: string;
  FIREBASE_SERVICE_ACCOUNT?: string;
  FIREBASE_SERVICE_ACCOUNT_KEY?: string;
  GOOGLE_SERVICE_ACCOUNT_JSON?: string;
  FIREBASE_PRIVATE_KEY_JSON?: string;
  FIREBASE_CLIENT_EMAIL?: string;
  FIREBASE_PRIVATE_KEY?: string;
  FIREBASE_PROJECT_ID?: string;
  [key: string]: unknown;
}

interface ParsedServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKeyPem: string;
  tokenUri: string;
}

export interface CrossDevicePushPayload {
  env?: PushEnvRecord;
  uid: string;
  title: string;
  body: string;
  scanId?: string;
  eventType?: 'saved' | 'updated' | 'printed';
  pickupCode?: string;
  excludeToken?: string;
}

export interface CrossDevicePushResult {
  configured: boolean;
  sentCount: number;
  skippedSameDeviceCount: number;
  removedStaleCount: number;
  totalRegistered: number;
}

const DEFAULT_FIREBASE_PROJECT_ID = 'gen-lang-client-0222308995';
const FIRESTORE_DATABASE_ID = 'ai-studio-966c9bf4-7fbb-4704-a3d0-fde8e95fe766';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const OAUTH_SCOPE =
  'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/datastore';

interface CachedAccessToken {
  accessToken: string;
  expiresAtMs: number;
}

const tokenCache = new Map<string, CachedAccessToken>();

function readEnvValue(env: PushEnvRecord | undefined, key: string): string | undefined {
  if (env && typeof env[key] === 'string' && env[key].trim()) {
    return env[key].trim();
  }
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const procVal = proc?.env?.[key];
  return typeof procVal === 'string' && procVal.trim() ? procVal.trim() : undefined;
}

function parseServiceAccount(env?: PushEnvRecord): ParsedServiceAccount | null {
  const jsonCandidates = [
    'FIREBASE_SERVICE_ACCOUNT_JSON',
    'FIREBASE_ADMIN_SDK',
    'FIREBASE_SERVICE_ACCOUNT',
    'FIREBASE_SERVICE_ACCOUNT_KEY',
    'GOOGLE_SERVICE_ACCOUNT_JSON',
    'FIREBASE_PRIVATE_KEY_JSON',
  ];

  for (const key of jsonCandidates) {
    const raw = readEnvValue(env, key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : '';
      const rawPrivateKey =
        typeof parsed.private_key === 'string' ? parsed.private_key.replace(/\\n/g, '\n').trim() : '';
      const projectId =
        typeof parsed.project_id === 'string' && parsed.project_id.trim()
          ? parsed.project_id.trim()
          : DEFAULT_FIREBASE_PROJECT_ID;
      const tokenUri =
        typeof parsed.token_uri === 'string' && parsed.token_uri.startsWith('https://')
          ? parsed.token_uri.trim()
          : DEFAULT_TOKEN_URI;

      if (clientEmail && rawPrivateKey.includes('BEGIN PRIVATE KEY')) {
        return { projectId, clientEmail, privateKeyPem: rawPrivateKey, tokenUri };
      }
    } catch {
      // Ignore malformed candidate and check next
    }
  }

  const splitEmail = readEnvValue(env, 'FIREBASE_CLIENT_EMAIL');
  const splitKey = readEnvValue(env, 'FIREBASE_PRIVATE_KEY')?.replace(/\\n/g, '\n');
  if (splitEmail && splitKey && splitKey.includes('BEGIN PRIVATE KEY')) {
    return {
      projectId: readEnvValue(env, 'FIREBASE_PROJECT_ID') || DEFAULT_FIREBASE_PROJECT_ID,
      clientEmail: splitEmail,
      privateKeyPem: splitKey,
      tokenUri: DEFAULT_TOKEN_URI,
    };
  }

  return null;
}

export function isPushAdminConfigured(env?: PushEnvRecord): boolean {
  return parseServiceAccount(env) !== null;
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlEncodeJson(value: unknown): string {
  const encoded = new TextEncoder().encode(JSON.stringify(value));
  return base64UrlEncodeBytes(encoded);
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const b64 = pem
    .replace(/-----BEGIN [A-Z ]+-----/g, '')
    .replace(/-----END [A-Z ]+-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function getGoogleAdminAccessToken(account: ParsedServiceAccount): Promise<string> {
  const cacheKey = `${account.projectId}:${account.clientEmail}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs > Date.now() + 120_000) {
    return cached.accessToken;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const headerB64 = base64UrlEncodeJson({ alg: 'RS256', typ: 'JWT' });
  const claimB64 = base64UrlEncodeJson({
    iss: account.clientEmail,
    scope: OAUTH_SCOPE,
    aud: account.tokenUri,
    iat: nowSec,
    exp: nowSec + 3600,
  });
  const signingInput = `${headerB64}.${claimB64}`;

  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(account.privateKeyPem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const sigBuffer = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(signingInput)
  );
  const jwt = `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(sigBuffer))}`;

  const tokenRes = await fetch(account.tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text().catch(() => '');
    throw new Error(`OAuth token exchange failed (${tokenRes.status}): ${errText.slice(0, 180)}`);
  }

  const tokenJson = (await tokenRes.json()) as { access_token?: string; expires_in?: number };
  if (!tokenJson.access_token) {
    throw new Error('OAuth token response missing access_token.');
  }

  const expiresInMs = Math.max(300, Number(tokenJson.expires_in ?? 3600)) * 1000;
  tokenCache.set(cacheKey, {
    accessToken: tokenJson.access_token,
    expiresAtMs: Date.now() + expiresInMs,
  });
  return tokenJson.access_token;
}

interface FirestoreTokenDoc {
  name?: string;
  fields?: {
    token?: { stringValue?: string };
    enabled?: { booleanValue?: boolean };
  };
}

export async function sendCrossDevicePush(
  payload: CrossDevicePushPayload
): Promise<CrossDevicePushResult> {
  const account = parseServiceAccount(payload.env);
  if (!account) {
    return {
      configured: false,
      sentCount: 0,
      skippedSameDeviceCount: 0,
      removedStaleCount: 0,
      totalRegistered: 0,
    };
  }

  const accessToken = await getGoogleAdminAccessToken(account);
  const listUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    account.projectId
  )}/databases/${encodeURIComponent(FIRESTORE_DATABASE_ID)}/documents/users/${encodeURIComponent(
    payload.uid
  )}/pushTokens?pageSize=25`;

  const listRes = await fetch(listUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!listRes.ok) {
    return {
      configured: true,
      sentCount: 0,
      skippedSameDeviceCount: 0,
      removedStaleCount: 0,
      totalRegistered: 0,
    };
  }

  const listData = (await listRes.json()) as { documents?: FirestoreTokenDoc[] };
  const docs = Array.isArray(listData.documents) ? listData.documents : [];
  if (docs.length === 0) {
    return {
      configured: true,
      sentCount: 0,
      skippedSameDeviceCount: 0,
      removedStaleCount: 0,
      totalRegistered: 0,
    };
  }

  const cleanExclude = payload.excludeToken?.trim() || '';
  const seenTokens = new Set<string>();
  let skippedSameDeviceCount = 0;
  const targets: Array<{ docName: string; fcmToken: string }> = [];

  for (const docItem of docs) {
    const fcmToken = docItem.fields?.token?.stringValue?.trim() || '';
    const enabled = docItem.fields?.enabled?.booleanValue !== false;
    if (!enabled || !fcmToken || !docItem.name) continue;
    if (cleanExclude && fcmToken === cleanExclude) {
      skippedSameDeviceCount += 1;
      continue;
    }
    if (seenTokens.has(fcmToken)) continue;
    seenTokens.add(fcmToken);
    targets.push({ docName: docItem.name, fcmToken });
  }

  const cleanTitle = payload.title.trim().slice(0, 80) || 'Fizain Scan';
  const cleanBody = payload.body.trim().slice(0, 180) || 'Scan project updated across your devices.';
  const cleanScanId = (payload.scanId || '').trim().slice(0, 128);
  const cleanEvent = payload.eventType || 'saved';
  const cleanPickupCode = (payload.pickupCode || '').trim().slice(0, 16);

  const fcmUrl = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.projectId)}/messages:send`;
  let sentCount = 0;
  let removedStaleCount = 0;

  await Promise.all(
    targets.map(async (target) => {
      const fcmRes = await fetch(fcmUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token: target.fcmToken,
            notification: {
              title: cleanTitle,
              body: cleanBody,
            },
            data: {
              scanId: cleanScanId,
              eventType: cleanEvent,
              pickupCode: cleanPickupCode,
              title: cleanTitle,
              body: cleanBody,
            },
            webpush: {
              headers: {
                Urgency: 'high',
              },
              notification: {
                title: cleanTitle,
                body: cleanBody,
                tag: cleanScanId ? `fizain-scan-${cleanScanId}` : 'fizain-scan-update',
                renotify: true,
              },
              fcm_options: {
                link: '/',
              },
            },
          },
        }),
      });

      if (fcmRes.ok) {
        sentCount += 1;
        return;
      }

      const errText = await fcmRes.text().catch(() => '');
      const isUnregistered =
        fcmRes.status === 404 ||
        errText.includes('UNREGISTERED') ||
        errText.includes('INVALID_ARGUMENT') ||
        errText.includes('Requested entity was not found');
      if (isUnregistered) {
        const delRes = await fetch(`https://firestore.googleapis.com/v1/${target.docName}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${accessToken}` },
        }).catch(() => null);
        if (delRes?.ok) {
          removedStaleCount += 1;
        }
      }
    })
  );

  return {
    configured: true,
    sentCount,
    skippedSameDeviceCount,
    removedStaleCount,
    totalRegistered: docs.length,
  };
}
