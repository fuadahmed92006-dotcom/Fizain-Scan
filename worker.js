/**
 * Cloudflare Worker for Fizain Scan R2 Real-Time Storage & 1-Hour Expiry
 *
 * Required Worker Binding (Cloudflare Dashboard -> Worker -> Settings -> Bindings):
 *   Variable name: BUCKET
 *   R2 bucket:     fezainscan
 *
 * Recommended Cron Trigger (Cloudflare Dashboard -> Worker -> Triggers -> Cron Triggers):
 *   0/10 * * * *  (runs every 10 minutes to purge objects older than 1 hour)
 */

const FIREBASE_PROJECT_ID = 'gen-lang-client-0222308995';
const FIREBASE_ISSUER = `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`;
const GOOGLE_JWK_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

const PUBLIC_DEV_BASE = 'https://pub-c3f305361b6f41a49e69bdd125041c42.r2.dev';
const WORKER_BASE = 'https://fezainscan.fuadahmed92006.workers.dev';
const ONE_HOUR_MS = 60 * 60 * 1000;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB safety cap

let cachedJwks = null;
let cachedJwksExpiresAt = 0;

function isAllowedOrigin(origin, env) {
  if (!origin) return false;
  const fixedAllowed = [
    WORKER_BASE,
    PUBLIC_DEV_BASE,
    'https://aistudio.google.com',
    `https://${FIREBASE_PROJECT_ID}.web.app`,
    `https://${FIREBASE_PROJECT_ID}.firebaseapp.com`,
  ];
  if (fixedAllowed.includes(origin)) return true;

  if (env && typeof env.ALLOWED_ORIGINS === 'string' && env.ALLOWED_ORIGINS.trim()) {
    const customList = env.ALLOWED_ORIGINS.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (customList.includes(origin)) return true;
  }

  return (
    /^https:\/\/[a-z0-9-]+\.run\.app$/i.test(origin) ||
    /^https:\/\/[a-z0-9.-]+\.aistudio\.google\.com$/i.test(origin) ||
    /^https:\/\/[a-z0-9.-]+\.googleusercontent\.com$/i.test(origin) ||
    /^https:\/\/[a-z0-9-]+\.pages\.dev$/i.test(origin) ||
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
  );
}

function buildCorsHeaders(request, env, isPublicRead = false) {
  const origin = request.headers.get('Origin') || '';
  const headers = new Headers();

  if (origin && isAllowedOrigin(origin, env)) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Credentials', 'true');
  } else if (isPublicRead) {
    headers.set('Access-Control-Allow-Origin', '*');
  } else if (origin) {
    headers.set('Access-Control-Allow-Origin', WORKER_BASE);
  }

  headers.set('Vary', 'Origin');
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, PUT, POST, DELETE, OPTIONS');
  headers.set(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Expires-At, X-Scan-Id, X-Content-Type'
  );
  headers.set('Access-Control-Expose-Headers', 'ETag, Content-Length, Content-Type, X-Expires-At');
  headers.set('Access-Control-Max-Age', '3600');
  return headers;
}

function jsonResponse(request, env, status, body, isPublicRead = false) {
  const headers = buildCorsHeaders(request, env, isPublicRead);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(body), { status, headers });
}

function base64UrlToUint8Array(input) {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJwtPart(part) {
  const bytes = base64UrlToUint8Array(part);
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function getGoogleJwks(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedJwks && now < cachedJwksExpiresAt) {
    return cachedJwks;
  }

  const res = await fetch(GOOGLE_JWK_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase JWKs (${res.status})`);
  }
  const cacheControl = res.headers.get('Cache-Control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const ttlSec = maxAgeMatch ? Math.min(3600, Math.max(60, Number(maxAgeMatch[1]))) : 300;

  const data = await res.json();
  if (!data || !Array.isArray(data.keys)) {
    throw new Error('Malformed Firebase JWK response');
  }
  cachedJwks = data.keys;
  cachedJwksExpiresAt = now + ttlSec * 1000;
  return cachedJwks;
}

async function verifyFirebaseIdToken(request) {
  const authHeader = request.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) {
    throw new Error('Missing Bearer token');
  }
  const token = authHeader.slice(7).trim();
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid JWT format');
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeJwtPart(headerB64);
  const payload = decodeJwtPart(payloadB64);

  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Unsupported JWT algorithm');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.iss !== FIREBASE_ISSUER) throw new Error('Invalid token issuer');
  if (payload.aud !== FIREBASE_PROJECT_ID) throw new Error('Invalid token audience');
  if (typeof payload.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 128) {
    throw new Error('Invalid token subject');
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw new Error('Token expired');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    throw new Error('Token issued in future');
  }

  let keys = await getGoogleJwks(false);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    keys = await getGoogleJwks(true);
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) {
    throw new Error('Unknown signing key');
  }

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const signedBytes = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signatureBytes = base64UrlToUint8Array(signatureB64);
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    signatureBytes,
    signedBytes
  );
  if (!valid) {
    throw new Error('Invalid token signature');
  }

  return payload.sub;
}

function sanitizeKey(rawKey) {
  const decoded = decodeURIComponent(rawKey).replace(/^\/+/, '');
  if (!decoded || decoded.includes('..') || decoded.includes('\\') || /[\x00-\x1F\x7F]/.test(decoded)) {
    return null;
  }
  return decoded;
}

function sanitizeSegment(segment) {
  if (!segment || !/^[a-zA-Z0-9._-]{2,100}$/.test(segment) || segment.includes('..')) {
    return null;
  }
  return segment;
}

function encodeUriPath(key) {
  return key
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

function resolveExpiryMs(rawHeader) {
  const now = Date.now();
  const maxExpiry = now + ONE_HOUR_MS;
  const parsed = Number(rawHeader || 0);
  if (Number.isFinite(parsed) && parsed > now) {
    return Math.min(parsed, maxExpiry);
  }
  return maxExpiry;
}

function getObjectExpiryMs(obj) {
  const metaExpiry = Number(obj?.customMetadata?.expiresAtMs || 0);
  if (Number.isFinite(metaExpiry) && metaExpiry > 0) {
    return metaExpiry;
  }
  if (obj?.uploaded instanceof Date) {
    return obj.uploaded.getTime() + ONE_HOUR_MS;
  }
  return 0;
}

async function deletePrefix(bucket, prefix) {
  let cursor;
  let deleted = 0;
  do {
    const listed = await bucket.list({ prefix, cursor, limit: 1000 });
    if (listed.objects.length > 0) {
      const keys = listed.objects.map((o) => o.key);
      await bucket.delete(keys);
      deleted += keys.length;
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return deleted;
}

async function sweepExpiredPrefix(bucket, prefix) {
  const now = Date.now();
  let cursor;
  let deleted = 0;
  do {
    const listed = await bucket.list({
      prefix: prefix || undefined,
      cursor,
      limit: 1000,
      include: ['customMetadata'],
    });
    const expiredKeys = listed.objects
      .filter((obj) => {
        const exp = getObjectExpiryMs(obj);
        return exp > 0 && exp <= now;
      })
      .map((obj) => obj.key);

    if (expiredKeys.length > 0) {
      await bucket.delete(expiredKeys);
      deleted += expiredKeys.length;
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return deleted;
}

export default {
  async fetch(request, env, ctx) {
    if (!env.BUCKET) {
      return jsonResponse(request, env, 500, { error: 'R2 binding BUCKET is not configured.' });
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: buildCorsHeaders(request, env, true),
      });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;

    if (pathname === '/' || pathname === '/health') {
      return jsonResponse(request, env, 200, {
        ok: true,
        service: 'fizainscan-r2',
        ttlMs: ONE_HOUR_MS,
      });
    }

    // Public/CORS-enabled read route for scan images & assets: GET /files/<key>
    if ((request.method === 'GET' || request.method === 'HEAD') && pathname.startsWith('/files/')) {
      const key = sanitizeKey(pathname.slice('/files/'.length));
      if (!key) {
        return jsonResponse(request, env, 400, { error: 'Invalid object key.' }, true);
      }

      const object = await env.BUCKET.get(key);
      if (!object) {
        return jsonResponse(request, env, 404, { error: 'Object not found.' }, true);
      }

      const expiresAtMs = getObjectExpiryMs(object);
      if (expiresAtMs > 0 && Date.now() >= expiresAtMs) {
        ctx.waitUntil(env.BUCKET.delete(key));
        return jsonResponse(request, env, 410, { error: 'Object expired.' }, true);
      }

      const headers = buildCorsHeaders(request, env, true);
      object.writeHttpMetadata(headers);
      if (!headers.get('Content-Type')) {
        headers.set('Content-Type', 'application/octet-stream');
      }
      headers.set('ETag', object.httpEtag);
      headers.set('Cache-Control', 'public, max-age=300');
      if (expiresAtMs > 0) {
        headers.set('X-Expires-At', String(expiresAtMs));
      }

      return new Response(request.method === 'HEAD' ? null : object.body, {
        status: 200,
        headers,
      });
    }

    // All remaining routes require verified Firebase Auth token
    let uid;
    try {
      uid = await verifyFirebaseIdToken(request);
    } catch (err) {
      return jsonResponse(request, env, 401, {
        error: err instanceof Error ? err.message : 'Unauthorized',
      });
    }

    const userPrefix = `scans/${uid}/`;

    // Direct object operations: PUT /objects/<key> | DELETE /objects/<key> | GET /objects/<key>
    if (pathname.startsWith('/objects/')) {
      const key = sanitizeKey(pathname.slice('/objects/'.length));
      if (!key || !key.startsWith(userPrefix)) {
        return jsonResponse(request, env, 403, { error: 'Access denied for this object key.' });
      }

      if (request.method === 'PUT') {
        const bytes = await request.arrayBuffer();
        if (bytes.byteLength === 0) {
          return jsonResponse(request, env, 400, { error: 'Empty payload.' });
        }
        if (bytes.byteLength > MAX_UPLOAD_BYTES) {
          return jsonResponse(request, env, 413, { error: 'Object exceeds 25 MB limit.' });
        }

        const contentType =
          request.headers.get('Content-Type') ||
          request.headers.get('X-Content-Type') ||
          'application/octet-stream';
        const expiresAtMs = resolveExpiryMs(request.headers.get('X-Expires-At'));
        const scanId = sanitizeSegment(request.headers.get('X-Scan-Id') || '') || '';

        await env.BUCKET.put(key, bytes, {
          httpMetadata: {
            contentType,
            cacheControl: 'public, max-age=300',
          },
          customMetadata: {
            ownerId: uid,
            scanId,
            expiresAtMs: String(expiresAtMs),
          },
        });

        const encodedPath = encodeUriPath(key);
        return jsonResponse(request, env, 200, {
          ok: true,
          key,
          expiresAtMs,
          publicUrl: `${PUBLIC_DEV_BASE}/${encodedPath}`,
          workerUrl: `${WORKER_BASE}/files/${encodedPath}`,
        });
      }

      if (request.method === 'GET') {
        const object = await env.BUCKET.get(key);
        if (!object) {
          return jsonResponse(request, env, 404, { error: 'Object not found.' });
        }
        const expiresAtMs = getObjectExpiryMs(object);
        if (expiresAtMs > 0 && Date.now() >= expiresAtMs) {
          ctx.waitUntil(env.BUCKET.delete(key));
          return jsonResponse(request, env, 410, { error: 'Object expired.' });
        }
        const headers = buildCorsHeaders(request, env, false);
        object.writeHttpMetadata(headers);
        headers.set('ETag', object.httpEtag);
        if (expiresAtMs > 0) headers.set('X-Expires-At', String(expiresAtMs));
        return new Response(object.body, { status: 200, headers });
      }

      if (request.method === 'DELETE') {
        await env.BUCKET.delete(key);
        return jsonResponse(request, env, 200, { ok: true, deleted: key });
      }

      return jsonResponse(request, env, 405, { error: 'Method not allowed.' });
    }

    // Real-time project manifest operations: GET /projects
    if (pathname === '/projects' && request.method === 'GET') {
      const manifestsPrefix = `${userPrefix}projects/`;
      const listed = await env.BUCKET.list({
        prefix: manifestsPrefix,
        limit: 200,
        include: ['customMetadata'],
      });

      const now = Date.now();
      const projects = [];
      const expiredCleanupPromises = [];

      for (const item of listed.objects) {
        const exp = getObjectExpiryMs(item);
        const scanIdFromKey = item.key.slice(manifestsPrefix.length).replace(/\.json$/, '');
        if (exp > 0 && exp <= now) {
          expiredCleanupPromises.push(env.BUCKET.delete(item.key));
          if (scanIdFromKey) {
            expiredCleanupPromises.push(deletePrefix(env.BUCKET, `${userPrefix}${scanIdFromKey}/`));
          }
          continue;
        }
        const obj = await env.BUCKET.get(item.key);
        if (!obj) continue;
        try {
          const parsed = await obj.json();
          if (parsed && Number(parsed.expiresAtMs || exp) > now) {
            projects.push(parsed);
          } else {
            expiredCleanupPromises.push(env.BUCKET.delete(item.key));
            if (scanIdFromKey) {
              expiredCleanupPromises.push(deletePrefix(env.BUCKET, `${userPrefix}${scanIdFromKey}/`));
            }
          }
        } catch {
          // Ignore malformed JSON manifest
        }
      }

      if (expiredCleanupPromises.length > 0) {
        ctx.waitUntil(Promise.allSettled(expiredCleanupPromises));
      }

      projects.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
      return jsonResponse(request, env, 200, { ok: true, projects });
    }

    // Project manifest CRUD + cascade delete: /projects/<scanId>
    if (pathname.startsWith('/projects/')) {
      const scanId = sanitizeSegment(pathname.slice('/projects/'.length));
      if (!scanId) {
        return jsonResponse(request, env, 400, { error: 'Invalid project ID.' });
      }
      const manifestKey = `${userPrefix}projects/${scanId}.json`;

      if (request.method === 'PUT') {
        const rawText = await request.text();
        if (!rawText || rawText.length > 1024 * 1024) {
          return jsonResponse(request, env, 400, { error: 'Invalid project manifest payload.' });
        }
        let manifest;
        try {
          manifest = JSON.parse(rawText);
        } catch {
          return jsonResponse(request, env, 400, { error: 'Malformed JSON.' });
        }

        const expiresAtMs = resolveExpiryMs(manifest.expiresAtMs || request.headers.get('X-Expires-At'));
        const safeManifest = {
          ...manifest,
          id: scanId,
          ownerId: uid,
          expiresAtMs,
          updatedAtMs: Date.now(),
        };

        await env.BUCKET.put(manifestKey, JSON.stringify(safeManifest), {
          httpMetadata: {
            contentType: 'application/json; charset=utf-8',
            cacheControl: 'no-store',
          },
          customMetadata: {
            ownerId: uid,
            scanId,
            expiresAtMs: String(expiresAtMs),
          },
        });

        return jsonResponse(request, env, 200, { ok: true, key: manifestKey, expiresAtMs });
      }

      if (request.method === 'DELETE') {
        const [deletedFiles] = await Promise.all([
          deletePrefix(env.BUCKET, `${userPrefix}${scanId}/`),
          env.BUCKET.delete(manifestKey),
        ]);
        return jsonResponse(request, env, 200, {
          ok: true,
          scanId,
          deletedCount: deletedFiles + 1,
        });
      }

      return jsonResponse(request, env, 405, { error: 'Method not allowed.' });
    }

    // Studio real-time draft operations: /drafts/<draftKey>
    if (pathname.startsWith('/drafts/')) {
      const draftKey = sanitizeSegment(pathname.slice('/drafts/'.length));
      if (!draftKey) {
        return jsonResponse(request, env, 400, { error: 'Invalid draft key.' });
      }
      const key = `${userPrefix}drafts/${draftKey}.json`;

      if (request.method === 'GET') {
        const object = await env.BUCKET.get(key);
        if (!object) {
          return jsonResponse(request, env, 200, { ok: true, draft: null });
        }
        const expiresAtMs = getObjectExpiryMs(object);
        if (expiresAtMs > 0 && Date.now() >= expiresAtMs) {
          ctx.waitUntil(env.BUCKET.delete(key));
          return jsonResponse(request, env, 200, { ok: true, draft: null });
        }
        try {
          const draft = await object.json();
          if (draft && Number(draft.expiresAtMs || expiresAtMs) <= Date.now()) {
            ctx.waitUntil(env.BUCKET.delete(key));
            return jsonResponse(request, env, 200, { ok: true, draft: null });
          }
          return jsonResponse(request, env, 200, { ok: true, draft });
        } catch {
          return jsonResponse(request, env, 200, { ok: true, draft: null });
        }
      }

      if (request.method === 'PUT') {
        const rawText = await request.text();
        if (!rawText || rawText.length > 2 * 1024 * 1024) {
          return jsonResponse(request, env, 400, { error: 'Invalid draft payload.' });
        }
        let draft;
        try {
          draft = JSON.parse(rawText);
        } catch {
          return jsonResponse(request, env, 400, { error: 'Malformed JSON.' });
        }
        const expiresAtMs = resolveExpiryMs(draft.expiresAtMs || request.headers.get('X-Expires-At'));
        const safeDraft = { ...draft, ownerId: uid, expiresAtMs, updatedAtMs: Date.now() };
        await env.BUCKET.put(key, JSON.stringify(safeDraft), {
          httpMetadata: {
            contentType: 'application/json; charset=utf-8',
            cacheControl: 'no-store',
          },
          customMetadata: {
            ownerId: uid,
            expiresAtMs: String(expiresAtMs),
          },
        });
        return jsonResponse(request, env, 200, { ok: true, expiresAtMs });
      }

      if (request.method === 'DELETE') {
        await env.BUCKET.delete(key);
        return jsonResponse(request, env, 200, { ok: true, deleted: key });
      }

      return jsonResponse(request, env, 405, { error: 'Method not allowed.' });
    }

    // Immediate user-scoped 1h expiry sweep
    if (pathname === '/cleanup' && request.method === 'POST') {
      const deletedCount = await sweepExpiredPrefix(env.BUCKET, userPrefix);
      return jsonResponse(request, env, 200, { ok: true, deletedCount });
    }

    return jsonResponse(request, env, 404, { error: 'Not found.' });
  },

  // Automatic 1-hour TTL purge via Cloudflare Cron Trigger (e.g. */10 * * * *)
  async scheduled(_controller, env, ctx) {
    if (!env.BUCKET) return;
    ctx.waitUntil(sweepExpiredPrefix(env.BUCKET, ''));
  },
};
