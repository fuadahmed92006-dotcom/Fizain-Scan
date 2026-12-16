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

async function getBearerHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const user = auth?.currentUser;
  if (!user) {
    throw new Error('Authentication required for Cloudflare R2 storage.');
  }
  const token = await user.getIdToken();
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

async function sourceToUploadBlob(src: string): Promise<{ blob: Blob; contentType: string; ext: string }> {
  if (src.startsWith('data:')) {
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

/**
 * Uploads an image (data URL, blob URL, or already-hosted image) to Cloudflare R2
 * under `scans/{uid}/{scanId}/{slot}.{ext}` with a strict 1-hour expiry.
 * Returns the Worker-proxied read URL (if already hosted in this same scan slot, normalizes to Worker URL).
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

  const { blob, contentType, ext } = await sourceToUploadBlob(imageSource);
  const safeSlot = slot.replace(/[^a-zA-Z0-9_-]/g, '_');
  const key = `scans/${uid}/${scanId}/${safeSlot}_${Date.now()}.${ext}`;
  const expiresAtMs = Math.min(params.expiresAtMs || Date.now() + ONE_HOUR_MS, Date.now() + ONE_HOUR_MS);

  const headers = await getBearerHeaders({
    'Content-Type': contentType,
    'X-Expires-At': String(expiresAtMs),
    'X-Scan-Id': scanId,
  });

  const res = await fetch(`${R2_WORKER_URL}/objects/${encodeObjectPath(key)}`, {
    method: 'PUT',
    headers,
    body: blob,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`R2 image upload failed (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as { workerUrl?: string; publicUrl?: string };
  return data.workerUrl || `${R2_WORKER_URL}/files/${encodeObjectPath(key)}`;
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
