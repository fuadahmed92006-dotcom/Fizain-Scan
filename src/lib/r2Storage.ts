import { auth } from './firebase';

export const R2_WORKER_URL = (
  import.meta.env.VITE_R2_WORKER_URL || 'https://fezainscan.fuadahmed92006.workers.dev'
).replace(/\/+$/, '');

export const R2_PUBLIC_DEV_URL = (
  import.meta.env.VITE_R2_PUBLIC_URL || 'https://pub-c3f305361b6f41a49e69bdd125041c42.r2.dev'
).replace(/\/+$/, '');

export const ONE_HOUR_MS = 60 * 60 * 1000;

export function isR2Url(src: string | null | undefined): boolean {
  if (!src) return false;
  return (
    src.startsWith(R2_PUBLIC_DEV_URL) ||
    src.startsWith(`${R2_WORKER_URL}/files/`) ||
    src.startsWith(`${R2_WORKER_URL}/objects/`)
  );
}

/**
 * Extracts the R2 object key from a public dev URL or worker file URL.
 */
export function extractR2Key(src: string): string | null {
  if (!src) return null;
  if (src.startsWith(`${R2_PUBLIC_DEV_URL}/`)) {
    return decodeURIComponent(src.slice(R2_PUBLIC_DEV_URL.length + 1));
  }
  if (src.startsWith(`${R2_WORKER_URL}/files/`)) {
    return decodeURIComponent(src.slice(`${R2_WORKER_URL}/files/`.length));
  }
  if (src.startsWith(`${R2_WORKER_URL}/objects/`)) {
    return decodeURIComponent(src.slice(`${R2_WORKER_URL}/objects/`.length));
  }
  return null;
}

/**
 * Converts a direct R2 public URL into the Worker's CORS-guaranteed /files/<key> URL
 * as a reliable read path for previews, canvas pixel processing, and PDF embedding.
 */
export function toWorkerReadUrl(src: string): string {
  const key = extractR2Key(src);
  if (!key) return src;
  const encoded = key
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  return `${R2_WORKER_URL}/files/${encoded}`;
}

/**
 * Converts a Worker /files/ or /objects/ URL into its direct R2 public dev URL fallback.
 */
export function toPublicR2Url(src: string): string {
  const key = extractR2Key(src);
  if (!key) return src;
  const encoded = key
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  return `${R2_PUBLIC_DEV_URL}/${encoded}`;
}

/**
 * Returns deduplicated image URL candidates (Worker proxy first, then public R2 fallback)
 * so previews always render reliably even if R2.dev public CORS is disabled or propagating.
 */
export function getReadableScanImageUrls(src: string | null | undefined): string[] {
  if (!src) return [];
  const trimmed = src.trim();
  if (!trimmed) return [];
  if (!isR2Url(trimmed)) return [trimmed];

  const ordered = [toWorkerReadUrl(trimmed), trimmed, toPublicR2Url(trimmed)];
  const unique: string[] = [];
  for (const item of ordered) {
    if (item && !unique.includes(item)) {
      unique.push(item);
    }
  }
  return unique;
}

let cachedTokenUid: string | null = null;
let cachedTokenValue: string | null = null;
let cachedTokenFetchedAt = 0;
const TOKEN_CACHE_TTL_MS = 45_000;

async function getBearerHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const user = auth?.currentUser;
  if (!user) {
    throw new Error('Authentication required for Cloudflare R2 storage.');
  }
  const now = Date.now();
  let token = cachedTokenValue;
  if (!token || cachedTokenUid !== user.uid || now - cachedTokenFetchedAt > TOKEN_CACHE_TTL_MS) {
    token = await user.getIdToken();
    cachedTokenUid = user.uid;
    cachedTokenValue = token;
    cachedTokenFetchedAt = now;
  }
  return {
    Authorization: `Bearer ${token}`,
    ...extra,
  };
}

function encodeObjectPath(key: string): string {
  return key
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

function decodeDataUrlSync(src: string): { blob: Blob; contentType: string; ext: string } | null {
  const commaIdx = src.indexOf(',');
  if (commaIdx === -1) return null;
  const header = src.slice(5, commaIdx);
  if (!header.toLowerCase().includes(';base64')) return null;
  const contentType = header.split(';')[0] || 'image/jpeg';
  const base64 = src.slice(commaIdx + 1);
  try {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
    return { blob: new Blob([bytes], { type: contentType }), contentType, ext };
  } catch {
    return null;
  }
}

async function sourceToUploadBlob(src: string): Promise<{ blob: Blob; contentType: string; ext: string }> {
  if (src.startsWith('data:')) {
    const fast = decodeDataUrlSync(src);
    if (fast) return fast;
    const res = await fetch(src);
    const blob = await res.blob();
    const contentType = blob.type || 'image/jpeg';
    const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
    return { blob, contentType, ext };
  }

  const res = await fetch(src, { mode: 'cors' });
  if (!res.ok) {
    throw new Error(`Unable to read image source (${res.status}).`);
  }
  const blob = await res.blob();
  const contentType = blob.type || 'image/jpeg';
  const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
  return { blob, contentType, ext };
}

const r2UploadInflight = new Map<string, Promise<string>>();
const r2UploadedUrlBySig = new Map<string, { url: string; expiresAtMs: number }>();

function makeImageSig(uid: string, scanId: string, slot: string, imageSource: string): string {
  const len = imageSource.length;
  const head = imageSource.slice(0, 64);
  const mid = len > 256 ? imageSource.slice(len >> 1, (len >> 1) + 32) : '';
  const tail = len > 64 ? imageSource.slice(-48) : '';
  return `${uid}::${scanId}::${slot}::${len}::${head}::${mid}::${tail}`;
}

/**
 * Uploads an image (data URL, blob URL, or already-hosted image) to Cloudflare R2
 * under `scans/{uid}/{scanId}/{slot}.{ext}` with a strict 1-hour expiry.
 * Deduplicates identical in-flight and recently completed uploads for instant re-syncs.
 */
export async function uploadScanImageToR2(params: {
  uid: string;
  scanId: string;
  slot: string;
  imageSource: string;
  expiresAtMs?: number;
}): Promise<string> {
  const { uid, scanId, slot, imageSource } = params;
  if (!imageSource) return '';

  const existingKey = extractR2Key(imageSource);
  if (existingKey && existingKey.startsWith(`scans/${uid}/${scanId}/`)) {
    return toWorkerReadUrl(imageSource);
  }

  const sig = makeImageSig(uid, scanId, slot, imageSource);
  const cached = r2UploadedUrlBySig.get(sig);
  if (cached && cached.expiresAtMs > Date.now() + 10_000) {
    return cached.url;
  }

  const inflight = r2UploadInflight.get(sig);
  if (inflight) {
    return inflight;
  }

  const task = (async (): Promise<string> => {
    const { blob, contentType, ext } = await sourceToUploadBlob(imageSource);
    const safeSlot = slot.replace(/[^a-zA-Z0-9_-]/g, '_');
    const key = `scans/${uid}/${scanId}/${safeSlot}_${Date.now()}.${ext}`;
    const expiresAtMs = Math.min(params.expiresAtMs || Date.now() + ONE_HOUR_MS, Date.now() + ONE_HOUR_MS);

    const headers = await getBearerHeaders({
      'Content-Type': contentType,
      'X-Expires-At': String(expiresAtMs),
      'X-Scan-Id': scanId,
    });

    const uploadUrl = `${R2_WORKER_URL}/objects/${encodeObjectPath(key)}`;
    let res = await fetch(uploadUrl, {
      method: 'PUT',
      headers,
      body: blob,
    });

    if (!res.ok && res.status >= 500) {
      res = await fetch(uploadUrl, {
        method: 'PUT',
        headers,
        body: blob,
      });
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`R2 image upload failed (${res.status}): ${errText}`);
    }

    const data = (await res.json()) as { workerUrl?: string; publicUrl?: string };
    const resultUrl = data.workerUrl || `${R2_WORKER_URL}/files/${encodeObjectPath(key)}`;
    r2UploadedUrlBySig.set(sig, { url: resultUrl, expiresAtMs });
    if (r2UploadedUrlBySig.size > 120) {
      const firstKey = r2UploadedUrlBySig.keys().next().value;
      if (firstKey) r2UploadedUrlBySig.delete(firstKey);
    }
    return resultUrl;
  })();

  r2UploadInflight.set(sig, task);
  try {
    return await task;
  } finally {
    if (r2UploadInflight.get(sig) === task) {
      r2UploadInflight.delete(sig);
    }
  }
}

/**
 * Saves or updates a real-time project manifest in Cloudflare R2 under `scans/{uid}/projects/{scanId}.json`.
 */
export async function saveProjectManifestToR2(
  scanId: string,
  manifest: Record<string, unknown>
): Promise<void> {
  if (!auth?.currentUser) return;
  const headers = await getBearerHeaders({
    'Content-Type': 'application/json',
    'X-Expires-At': String(manifest.expiresAtMs || Date.now() + ONE_HOUR_MS),
  });
  const res = await fetch(`${R2_WORKER_URL}/projects/${encodeURIComponent(scanId)}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify(manifest),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`R2 project sync failed (${res.status}): ${errText}`);
  }
}

/**
 * Loads all active (non-expired) R2 project manifests for the current user.
 */
export async function listProjectsFromR2<T = Record<string, unknown>>(): Promise<T[]> {
  if (!auth?.currentUser) return [];
  const headers = await getBearerHeaders();
  const res = await fetch(`${R2_WORKER_URL}/projects`, {
    method: 'GET',
    headers,
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { projects?: T[] };
  return Array.isArray(data.projects) ? data.projects : [];
}

/**
 * Deletes an entire project AND all associated image objects from Cloudflare R2.
 */
export async function deleteProjectFromR2(scanId: string): Promise<void> {
  if (!auth?.currentUser || !scanId) return;
  const headers = await getBearerHeaders();
  const res = await fetch(`${R2_WORKER_URL}/projects/${encodeURIComponent(scanId)}`, {
    method: 'DELETE',
    headers,
  });
  if (!res.ok && res.status !== 404) {
    const errText = await res.text().catch(() => '');
    throw new Error(`R2 project deletion failed (${res.status}): ${errText}`);
  }
}

/**
 * Deletes a single R2 object by key or URL (used when deleting individual pages or draft slots).
 */
export async function deleteImageFromR2(urlOrKey: string): Promise<void> {
  if (!auth?.currentUser || !urlOrKey) return;
  const key = extractR2Key(urlOrKey) || urlOrKey;
  if (!key.startsWith(`scans/${auth.currentUser.uid}/`)) return;
  const headers = await getBearerHeaders();
  const res = await fetch(`${R2_WORKER_URL}/objects/${encodeObjectPath(key)}`, {
    method: 'DELETE',
    headers,
  });
  if (!res.ok && res.status !== 404) {
    console.warn(`R2 object deletion warning (${res.status}) for ${key}`);
  }
}

/**
 * Real-time studio draft persistence in Cloudflare R2 (`scans/{uid}/drafts/{draftKey}.json`).
 */
export async function saveDraftToR2(draftKey: string, payload: Record<string, unknown>): Promise<void> {
  if (!auth?.currentUser) return;
  const headers = await getBearerHeaders({
    'Content-Type': 'application/json',
    'X-Expires-At': String(payload.expiresAtMs || Date.now() + ONE_HOUR_MS),
  });
  const res = await fetch(`${R2_WORKER_URL}/drafts/${encodeURIComponent(draftKey)}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`R2 draft sync failed (${res.status})`);
  }
}

export async function loadDraftFromR2<T = Record<string, unknown>>(draftKey: string): Promise<T | null> {
  if (!auth?.currentUser) return null;
  const headers = await getBearerHeaders();
  const res = await fetch(`${R2_WORKER_URL}/drafts/${encodeURIComponent(draftKey)}`, {
    method: 'GET',
    headers,
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { draft?: T | null };
  return data.draft ?? null;
}

export async function deleteDraftFromR2(draftKey: string): Promise<void> {
  if (!auth?.currentUser) return;
  const headers = await getBearerHeaders();
  await fetch(`${R2_WORKER_URL}/drafts/${encodeURIComponent(draftKey)}`, {
    method: 'DELETE',
    headers,
  }).catch(() => {});
}

/**
 * Triggers server-side sweep of all expired (>= 1h) R2 objects owned by this user.
 */
export async function sweepExpiredFromR2(): Promise<number> {
  if (!auth?.currentUser) return 0;
  const headers = await getBearerHeaders();
  const res = await fetch(`${R2_WORKER_URL}/cleanup`, {
    method: 'POST',
    headers,
  });
  if (!res.ok) return 0;
  const data = (await res.json()) as { deletedCount?: number };
  return Number(data.deletedCount || 0);
}
