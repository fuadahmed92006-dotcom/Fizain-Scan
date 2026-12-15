import type { ColorMode, ScanDocumentPage, ScanJob, WorkspaceMode } from '../types';

export const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
export const LOCAL_PROJECTS_UID = '__local_projects__';

const WORKSPACE_STORAGE_KEY = 'fizain_workspace_state_v1';
const DB_NAME = 'fizain_scan_persistence_v1';
const DB_VERSION = 1;
const STORE_DRAFTS = 'drafts';
const STORE_SCANS = 'cached_scans';
const STORE_PENDING = 'pending_sync';

export interface PersistedWorkspaceState {
  cameraOpen: boolean;
  colorMode: ColorMode;
  colorSelected: boolean;
  scanType: WorkspaceMode | null;
  editingJobId: string | null;
  expiresAtMs: number;
}

export interface PendingSyncEntry {
  key: string; // `${uid}::${job.id}`
  uid: string;
  job: Omit<ScanJob, 'createdAt' | 'updatedAt'>;
  pages?: Array<{
    imageData: string;
    extractedText: string;
    language: string;
  }>;
  expiresAtMs: number;
}

interface DraftRecord<T> {
  key: string;
  data: T;
  expiresAtMs: number;
  updatedAtMs: number;
}

interface CachedScansRecord {
  uid: string;
  scans: ScanJob[];
  pagesByScanId?: Record<string, ScanDocumentPage[]>;
  expiresAtMs: number;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_DRAFTS)) {
        db.createObjectStore(STORE_DRAFTS, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_SCANS)) {
        db.createObjectStore(STORE_SCANS, { keyPath: 'uid' });
      }
      if (!db.objectStoreNames.contains(STORE_PENDING)) {
        db.createObjectStore(STORE_PENDING, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
  });
}

function txGet<T>(storeName: string, key: string): Promise<T | undefined> {
  return openDb().then(
    (db) =>
      new Promise<T | undefined>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const req = store.get(key);
        req.onsuccess = () => resolve(req.result as T | undefined);
        req.onerror = () => reject(req.error);
        tx.oncomplete = () => db.close();
      })
  );
}

function txPut<T>(storeName: string, value: T): Promise<void> {
  return openDb().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        const req = store.put(value);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
        tx.oncomplete = () => db.close();
      })
  );
}

function txDelete(storeName: string, key: string): Promise<void> {
  return openDb().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        const req = store.delete(key);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
        tx.oncomplete = () => db.close();
      })
  );
}

function txGetAll<T>(storeName: string): Promise<T[]> {
  return openDb().then(
    (db) =>
      new Promise<T[]>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const req = store.getAll();
        req.onsuccess = () => resolve((req.result as T[]) || []);
        req.onerror = () => reject(req.error);
        tx.oncomplete = () => db.close();
      })
  );
}

export function saveWorkspaceState(state: Omit<PersistedWorkspaceState, 'expiresAtMs'>): void {
  try {
    const payload: PersistedWorkspaceState = {
      ...state,
      expiresAtMs: Date.now() + TWO_HOURS_MS,
    };
    localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage errors
  }
}

export function loadWorkspaceState(): PersistedWorkspaceState | null {
  try {
    const raw = localStorage.getItem(WORKSPACE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedWorkspaceState;
    if (!parsed || typeof parsed.expiresAtMs !== 'number' || parsed.expiresAtMs <= Date.now()) {
      localStorage.removeItem(WORKSPACE_STORAGE_KEY);
      return null;
    }
    if (parsed.scanType !== 'nid' && parsed.scanType !== 'document') {
      parsed.scanType = null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearWorkspaceState(): void {
  try {
    localStorage.removeItem(WORKSPACE_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export async function saveStudioDraft<T>(
  studioKey: 'nid' | 'document' | 'passport',
  data: T,
  existingExpiresAtMs?: number,
  ownerUid: string = LOCAL_PROJECTS_UID
): Promise<number> {
  const now = Date.now();
  const expiresAtMs =
    existingExpiresAtMs && existingExpiresAtMs > now ? existingExpiresAtMs : now + TWO_HOURS_MS;
  const uidKey = ownerUid || LOCAL_PROJECTS_UID;
  const record: DraftRecord<T> = {
    key: `draft_${uidKey}::${studioKey}`,
    data,
    expiresAtMs,
    updatedAtMs: now,
  };
  try {
    await txPut(STORE_DRAFTS, record);
  } catch {
    // Ignore IndexedDB quota/availability errors
  }
  return expiresAtMs;
}

export async function loadStudioDraft<T>(
  studioKey: 'nid' | 'document' | 'passport',
  ownerUid: string = LOCAL_PROJECTS_UID
): Promise<{ data: T; expiresAtMs: number } | null> {
  const uidKey = ownerUid || LOCAL_PROJECTS_UID;
  const draftKey = `draft_${uidKey}::${studioKey}`;
  try {
    const record = await txGet<DraftRecord<T>>(STORE_DRAFTS, draftKey);
    if (!record) return null;
    if (record.expiresAtMs <= Date.now()) {
      await txDelete(STORE_DRAFTS, draftKey).catch(() => {});
      return null;
    }
    return { data: record.data, expiresAtMs: record.expiresAtMs };
  } catch {
    return null;
  }
}

export async function clearStudioDraft(
  studioKey: 'nid' | 'document' | 'passport',
  ownerUid: string = LOCAL_PROJECTS_UID
): Promise<void> {
  const uidKey = ownerUid || LOCAL_PROJECTS_UID;
  try {
    await txDelete(STORE_DRAFTS, `draft_${uidKey}::${studioKey}`);
  } catch {
    // Ignore
  }
}

export async function cacheScansLocally(uid: string, scans: ScanJob[]): Promise<void> {
  const now = Date.now();
  const active = scans.filter((s) => s.expiresAtMs > now);
  try {
    const existing = await txGet<CachedScansRecord>(STORE_SCANS, uid);
    const maxExpiry = active.reduce((acc, s) => Math.max(acc, s.expiresAtMs), now + TWO_HOURS_MS);
    await txPut<CachedScansRecord>(STORE_SCANS, {
      uid,
      scans: active,
      pagesByScanId: existing?.pagesByScanId,
      expiresAtMs: maxExpiry,
    });
  } catch {
    // Ignore
  }
}

export async function cacheScanPagesLocally(
  uid: string,
  scanId: string,
  pages: ScanDocumentPage[]
): Promise<void> {
  try {
    const existing = (await txGet<CachedScansRecord>(STORE_SCANS, uid)) ?? {
      uid,
      scans: [],
      expiresAtMs: Date.now() + TWO_HOURS_MS,
    };
    const nextPagesMap = { ...(existing.pagesByScanId ?? {}), [scanId]: pages };
    await txPut<CachedScansRecord>(STORE_SCANS, {
      ...existing,
      pagesByScanId: nextPagesMap,
    });
  } catch {
    // Ignore
  }
}

export async function loadCachedScanPagesLocally(
  uid: string,
  scanId: string
): Promise<ScanDocumentPage[] | null> {
  try {
    const existing = await txGet<CachedScansRecord>(STORE_SCANS, uid);
    if (!existing || existing.expiresAtMs <= Date.now()) return null;
    return existing.pagesByScanId?.[scanId] ?? null;
  } catch {
    return null;
  }
}

export async function loadCachedScansLocally(uid: string): Promise<ScanJob[]> {
  try {
    const record = await txGet<CachedScansRecord>(STORE_SCANS, uid);
    if (!record) return [];
    const now = Date.now();
    const active = record.scans.filter((s) => s.expiresAtMs > now);
    if (active.length !== record.scans.length) {
      await txPut<CachedScansRecord>(STORE_SCANS, { ...record, scans: active }).catch(() => {});
    }
    return active;
  } catch {
    return [];
  }
}

export async function removeCachedScanLocally(uid: string, scanId: string): Promise<void> {
  try {
    const record = await txGet<CachedScansRecord>(STORE_SCANS, uid);
    if (!record) return;
    const nextMap = { ...(record.pagesByScanId ?? {}) };
    delete nextMap[scanId];
    await txPut<CachedScansRecord>(STORE_SCANS, {
      ...record,
      scans: record.scans.filter((s) => s.id !== scanId),
      pagesByScanId: nextMap,
    });
  } catch {
    // Ignore
  }
}

export async function enqueuePendingSync(
  uid: string,
  job: Omit<ScanJob, 'createdAt' | 'updatedAt'>,
  pages?: Array<{ imageData: string; extractedText: string; language: string }>
): Promise<void> {
  const entry: PendingSyncEntry = {
    key: `${uid}::${job.id}`,
    uid,
    job,
    pages,
    expiresAtMs: job.expiresAtMs,
  };
  try {
    await txPut(STORE_PENDING, entry);
  } catch {
    // Ignore
  }
}

export async function getPendingSyncEntries(uid: string): Promise<PendingSyncEntry[]> {
  try {
    const all = await txGetAll<PendingSyncEntry>(STORE_PENDING);
    const now = Date.now();
    const valid: PendingSyncEntry[] = [];
    for (const item of all) {
      if (item.expiresAtMs <= now) {
        await txDelete(STORE_PENDING, item.key).catch(() => {});
      } else if (item.uid === uid) {
        valid.push(item);
      }
    }
    return valid;
  } catch {
    return [];
  }
}

export async function removePendingSyncEntry(uid: string, scanId: string): Promise<void> {
  try {
    await txDelete(STORE_PENDING, `${uid}::${scanId}`);
  } catch {
    // Ignore
  }
}

export async function upsertCachedScanLocally(
  uid: string,
  scan: ScanJob,
  pages?: Array<{ imageData: string; extractedText: string; language: string }>
): Promise<void> {
  const now = Date.now();
  if (scan.expiresAtMs <= now) return;
  try {
    const existing = (await txGet<CachedScansRecord>(STORE_SCANS, uid)) ?? {
      uid,
      scans: [],
      pagesByScanId: {},
      expiresAtMs: scan.expiresAtMs,
    };
    const filtered = existing.scans.filter((s) => s.id !== scan.id && s.expiresAtMs > now);
    filtered.unshift(scan);
    const nextPagesMap = { ...(existing.pagesByScanId ?? {}) };
    if (pages && pages.length > 0) {
      nextPagesMap[scan.id] = pages.map((p, idx) => ({
        id: `page_${idx + 1}`,
        ownerId: uid,
        pageIndex: idx,
        imageData: p.imageData,
        extractedText: p.extractedText,
        language: p.language,
      }));
    }
    const maxExpiry = filtered.reduce((acc, s) => Math.max(acc, s.expiresAtMs), scan.expiresAtMs);
    await txPut<CachedScansRecord>(STORE_SCANS, {
      uid,
      scans: filtered,
      pagesByScanId: nextPagesMap,
      expiresAtMs: maxExpiry,
    });
  } catch {
    // Ignore
  }
}

export async function markCachedScanPrintedLocally(uid: string, scanId: string): Promise<void> {
  try {
    for (const targetUid of uid === LOCAL_PROJECTS_UID ? [LOCAL_PROJECTS_UID] : [uid, LOCAL_PROJECTS_UID]) {
      const record = await txGet<CachedScansRecord>(STORE_SCANS, targetUid);
      if (record) {
        const nextScans = record.scans.map((s) =>
          s.id === scanId ? { ...s, printStatus: 'printed' as const } : s
        );
        await txPut<CachedScansRecord>(STORE_SCANS, { ...record, scans: nextScans }).catch(() => {});
      }
      const pending = await txGet<PendingSyncEntry>(STORE_PENDING, `${targetUid}::${scanId}`);
      if (pending) {
        await txPut<PendingSyncEntry>(STORE_PENDING, {
          ...pending,
          job: { ...pending.job, printStatus: 'printed' },
        }).catch(() => {});
      }
    }
  } catch {
    // Ignore
  }
}

export async function getPendingSyncPages(uid: string, scanId: string): Promise<ScanDocumentPage[] | null> {
  try {
    const entry =
      (await txGet<PendingSyncEntry>(STORE_PENDING, `${uid}::${scanId}`)) ??
      (await txGet<PendingSyncEntry>(STORE_PENDING, `${LOCAL_PROJECTS_UID}::${scanId}`));
    if (!entry || entry.expiresAtMs <= Date.now() || !entry.pages || entry.pages.length === 0) {
      return null;
    }
    return entry.pages.map((p, idx) => ({
      id: `page_${idx + 1}`,
      ownerId: uid,
      pageIndex: idx,
      imageData: p.imageData,
      extractedText: p.extractedText,
      language: p.language,
    }));
  } catch {
    return null;
  }
}

export async function claimLocalProjectsForUser(uid: string): Promise<void> {
  if (!uid || uid === LOCAL_PROJECTS_UID) return;
  try {
    const now = Date.now();
    const localRecord = await txGet<CachedScansRecord>(STORE_SCANS, LOCAL_PROJECTS_UID);
    if (localRecord && localRecord.scans.length > 0) {
      for (const s of localRecord.scans) {
        if (s.expiresAtMs <= now) continue;
        const pages = localRecord.pagesByScanId?.[s.id]?.map((p) => ({
          imageData: p.imageData,
          extractedText: p.extractedText,
          language: p.language,
        }));
        const claimedJob: Omit<ScanJob, 'createdAt' | 'updatedAt'> = {
          ...s,
          ownerId: uid,
          expiresAtMs: Math.min(s.expiresAtMs, now + TWO_HOURS_MS),
        };
        await upsertCachedScanLocally(uid, claimedJob as ScanJob, pages);
        const existingPending = await txGet<PendingSyncEntry>(
          STORE_PENDING,
          `${LOCAL_PROJECTS_UID}::${s.id}`
        );
        if (existingPending) {
          await enqueuePendingSync(uid, claimedJob, existingPending.pages ?? pages);
          await txDelete(STORE_PENDING, `${LOCAL_PROJECTS_UID}::${s.id}`).catch(() => {});
        } else {
          await enqueuePendingSync(uid, claimedJob, pages);
        }
      }
      await txDelete(STORE_SCANS, LOCAL_PROJECTS_UID).catch(() => {});
    }

    const guestPending = await getPendingSyncEntries(LOCAL_PROJECTS_UID);
    for (const entry of guestPending) {
      const claimedJob: Omit<ScanJob, 'createdAt' | 'updatedAt'> = {
        ...entry.job,
        ownerId: uid,
        expiresAtMs: Math.min(entry.job.expiresAtMs, now + TWO_HOURS_MS),
      };
      await upsertCachedScanLocally(uid, claimedJob as ScanJob, entry.pages);
      await enqueuePendingSync(uid, claimedJob, entry.pages);
      await txDelete(STORE_PENDING, entry.key).catch(() => {});
    }
  } catch {
    // Ignore
  }
}

export function saveJobPageScales(jobId: string, scales: number[]): void {
  if (!jobId) return;
  try {
    const clean = scales.map((s) => Math.max(50, Math.min(100, Math.round(Number(s) || 100))));
    localStorage.setItem(`fizain_a4_scales_${jobId}`, JSON.stringify(clean));
  } catch {
    // Ignore storage errors
  }
}

export function loadJobPageScales(jobId: string): number[] | null {
  if (!jobId) return null;
  try {
    const raw = localStorage.getItem(`fizain_a4_scales_${jobId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.map((s) => Math.max(50, Math.min(100, Math.round(Number(s) || 100))));
  } catch {
    return null;
  }
}
