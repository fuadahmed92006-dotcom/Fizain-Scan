import { ONE_HOUR_MS } from './r2Storage';
import type { ColorMode, ScanDocumentPage, ScanJob, WorkspaceMode } from '../types';

export { ONE_HOUR_MS };
export const TWO_HOURS_MS = ONE_HOUR_MS;
export const LOCAL_PROJECTS_UID = '__session_projects__';

const LEGACY_DB_NAME = 'fizain_scan_persistence_v1';
const LEGACY_WORKSPACE_KEY = 'fizain_workspace_state_v1';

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

// In-memory session stores ONLY (zero browser IndexedDB/localStorage persistence for scans or projects)
const memoryDrafts = new Map<string, { data: unknown; expiresAtMs: number }>();
const memoryScans = new Map<
  string,
  { scans: ScanJob[]; pagesByScanId: Record<string, ScanDocumentPage[]>; expiresAtMs: number }
>();
const memoryPending = new Map<string, PendingSyncEntry>();
const memoryPageScales = new Map<string, number[]>();
const deletedScanTombstones = new Map<string, number>();
let memoryWorkspaceState: PersistedWorkspaceState | null = null;
let legacyPurged = false;

const DELETED_TOMBSTONE_TTL_MS = 10 * 60 * 1000;

export function markScanDeleted(uid: string, scanId: string): void {
  if (!scanId) return;
  const expiresAt = Date.now() + DELETED_TOMBSTONE_TTL_MS;
  deletedScanTombstones.set(`${uid}::${scanId}`, expiresAt);
  deletedScanTombstones.set(`${LOCAL_PROJECTS_UID}::${scanId}`, expiresAt);
  memoryPending.delete(`${uid}::${scanId}`);
  memoryPending.delete(`${LOCAL_PROJECTS_UID}::${scanId}`);

  for (const targetUid of uid === LOCAL_PROJECTS_UID ? [LOCAL_PROJECTS_UID] : [uid, LOCAL_PROJECTS_UID]) {
    const rec = memoryScans.get(targetUid);
    if (rec) {
      delete rec.pagesByScanId[scanId];
      rec.scans = rec.scans.filter((s) => s.id !== scanId);
    }
  }
}

export function isScanDeleted(uid: string, scanId: string): boolean {
  if (!scanId) return false;
  const now = Date.now();
  const key = `${uid}::${scanId}`;
  const exp = deletedScanTombstones.get(key);
  if (exp !== undefined) {
    if (exp > now) return true;
    deletedScanTombstones.delete(key);
  }
  const localKey = `${LOCAL_PROJECTS_UID}::${scanId}`;
  const localExp = deletedScanTombstones.get(localKey);
  if (localExp !== undefined) {
    if (localExp > now) return true;
    deletedScanTombstones.delete(localKey);
  }
  return false;
}

export function purgeLegacyBrowserStorage(): void {
  if (legacyPurged || typeof window === 'undefined') return;
  legacyPurged = true;
  try {
    if (window.indexedDB) {
      window.indexedDB.deleteDatabase(LEGACY_DB_NAME);
    }
    if (window.localStorage) {
      window.localStorage.removeItem(LEGACY_WORKSPACE_KEY);
      const keysToRemove: string[] = [];
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (k && k.startsWith('fizain_a4_scales_')) {
          keysToRemove.push(k);
        }
      }
      for (const k of keysToRemove) {
        window.localStorage.removeItem(k);
      }
    }
  } catch {
    // Ignore browser storage access issues
  }
}

purgeLegacyBrowserStorage();

export function saveWorkspaceState(state: Omit<PersistedWorkspaceState, 'expiresAtMs'>): void {
  memoryWorkspaceState = {
    ...state,
    expiresAtMs: Date.now() + ONE_HOUR_MS,
  };
}

export function loadWorkspaceState(): PersistedWorkspaceState | null {
  if (!memoryWorkspaceState || memoryWorkspaceState.expiresAtMs <= Date.now()) {
    memoryWorkspaceState = null;
    return null;
  }
  return memoryWorkspaceState;
}

export function clearWorkspaceState(): void {
  memoryWorkspaceState = null;
}

const clearedDraftKeys = new Set<string>();

export function peekStudioDraftSync<T>(
  studioKey: 'nid' | 'document' | 'passport',
  ownerUid: string = LOCAL_PROJECTS_UID
): { status: 'cleared' } | { status: 'memory'; data: T; expiresAtMs: number } | { status: 'unknown' } {
  const uidKey = ownerUid || LOCAL_PROJECTS_UID;
  const memKey = `draft_${uidKey}::${studioKey}`;
  if (clearedDraftKeys.has(memKey)) {
    return { status: 'cleared' };
  }
  const rec = memoryDrafts.get(memKey);
  if (!rec) return { status: 'unknown' };
  if (rec.expiresAtMs <= Date.now()) {
    memoryDrafts.delete(memKey);
    return { status: 'cleared' };
  }
  return { status: 'memory', data: rec.data as T, expiresAtMs: rec.expiresAtMs };
}

export async function saveStudioDraft<T>(
  studioKey: 'nid' | 'document' | 'passport',
  data: T,
  existingExpiresAtMs?: number,
  ownerUid: string = LOCAL_PROJECTS_UID
): Promise<number> {
  const now = Date.now();
  const expiresAtMs =
    existingExpiresAtMs && existingExpiresAtMs > now
      ? Math.min(existingExpiresAtMs, now + ONE_HOUR_MS)
      : now + ONE_HOUR_MS;
  const uidKey = ownerUid || LOCAL_PROJECTS_UID;
  const memKey = `draft_${uidKey}::${studioKey}`;

  clearedDraftKeys.delete(memKey);
  memoryDrafts.set(memKey, { data, expiresAtMs });
  return expiresAtMs;
}

export async function loadStudioDraft<T>(
  studioKey: 'nid' | 'document' | 'passport',
  ownerUid: string = LOCAL_PROJECTS_UID
): Promise<{ data: T; expiresAtMs: number } | null> {
  const uidKey = ownerUid || LOCAL_PROJECTS_UID;
  const now = Date.now();
  const memKey = `draft_${uidKey}::${studioKey}`;

  if (clearedDraftKeys.has(memKey)) {
    return null;
  }

  const rec = memoryDrafts.get(memKey);
  if (rec) {
    if (rec.expiresAtMs <= now) {
      memoryDrafts.delete(memKey);
      return null;
    }
    return { data: rec.data as T, expiresAtMs: rec.expiresAtMs };
  }

  return null;
}

export async function clearStudioDraft(
  studioKey: 'nid' | 'document' | 'passport',
  ownerUid: string = LOCAL_PROJECTS_UID
): Promise<void> {
  const uidKey = ownerUid || LOCAL_PROJECTS_UID;
  const memKey = `draft_${uidKey}::${studioKey}`;
  clearedDraftKeys.add(memKey);
  memoryDrafts.delete(memKey);
}

export async function cacheScansLocally(uid: string, scans: ScanJob[]): Promise<void> {
  const now = Date.now();
  const active = scans.filter((s) => s.expiresAtMs > now && !isScanDeleted(uid, s.id));
  const existing = memoryScans.get(uid);
  const maxExpiry = active.reduce((acc, s) => Math.max(acc, s.expiresAtMs), now + ONE_HOUR_MS);
  memoryScans.set(uid, {
    scans: active,
    pagesByScanId: existing?.pagesByScanId ?? {},
    expiresAtMs: maxExpiry,
  });
}

export async function cacheScanPagesLocally(
  uid: string,
  scanId: string,
  pages: ScanDocumentPage[]
): Promise<void> {
  const existing = memoryScans.get(uid) ?? {
    scans: [],
    pagesByScanId: {},
    expiresAtMs: Date.now() + ONE_HOUR_MS,
  };
  memoryScans.set(uid, {
    ...existing,
    pagesByScanId: { ...existing.pagesByScanId, [scanId]: pages },
  });
}

export async function loadCachedScanPagesLocally(
  uid: string,
  scanId: string
): Promise<ScanDocumentPage[] | null> {
  const existing = memoryScans.get(uid);
  if (!existing || existing.expiresAtMs <= Date.now()) return null;
  return existing.pagesByScanId[scanId] ?? null;
}

export async function loadCachedScansLocally(uid: string): Promise<ScanJob[]> {
  const rec = memoryScans.get(uid);
  if (!rec) return [];
  const now = Date.now();
  const active = rec.scans.filter((s) => s.expiresAtMs > now && !isScanDeleted(uid, s.id));
  if (active.length !== rec.scans.length) {
    rec.scans = active;
  }
  return active;
}

export async function removeCachedScanLocally(uid: string, scanId: string): Promise<void> {
  const rec = memoryScans.get(uid);
  if (!rec) return;
  delete rec.pagesByScanId[scanId];
  rec.scans = rec.scans.filter((s) => s.id !== scanId);
}

export async function enqueuePendingSync(
  uid: string,
  job: Omit<ScanJob, 'createdAt' | 'updatedAt'>,
  pages?: Array<{ imageData: string; extractedText: string; language: string }>
): Promise<void> {
  if (isScanDeleted(uid, job.id)) return;
  const key = `${uid}::${job.id}`;
  memoryPending.set(key, {
    key,
    uid,
    job,
    pages,
    expiresAtMs: job.expiresAtMs,
  });
}

export async function getPendingSyncEntries(uid: string): Promise<PendingSyncEntry[]> {
  const now = Date.now();
  const valid: PendingSyncEntry[] = [];
  for (const [key, item] of memoryPending.entries()) {
    if (item.expiresAtMs <= now || isScanDeleted(uid, item.job.id)) {
      memoryPending.delete(key);
    } else if (item.uid === uid) {
      valid.push(item);
    }
  }
  return valid;
}

export async function removePendingSyncEntry(uid: string, scanId: string): Promise<void> {
  memoryPending.delete(`${uid}::${scanId}`);
}

export async function upsertCachedScanLocally(
  uid: string,
  scan: ScanJob,
  pages?: Array<{ imageData: string; extractedText: string; language: string }>
): Promise<void> {
  const now = Date.now();
  if (scan.expiresAtMs <= now || isScanDeleted(uid, scan.id)) return;
  const existing = memoryScans.get(uid) ?? {
    scans: [],
    pagesByScanId: {},
    expiresAtMs: scan.expiresAtMs,
  };
  const filtered = existing.scans.filter(
    (s) => s.id !== scan.id && s.expiresAtMs > now && !isScanDeleted(uid, s.id)
  );
  filtered.unshift(scan);
  const nextPagesMap = { ...existing.pagesByScanId };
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
  memoryScans.set(uid, {
    scans: filtered,
    pagesByScanId: nextPagesMap,
    expiresAtMs: maxExpiry,
  });
}

export async function markCachedScanPrintedLocally(uid: string, scanId: string): Promise<void> {
  for (const targetUid of uid === LOCAL_PROJECTS_UID ? [LOCAL_PROJECTS_UID] : [uid, LOCAL_PROJECTS_UID]) {
    const rec = memoryScans.get(targetUid);
    if (rec) {
      rec.scans = rec.scans.map((s) =>
        s.id === scanId ? { ...s, printStatus: 'printed' as const } : s
      );
    }
    const pending = memoryPending.get(`${targetUid}::${scanId}`);
    if (pending) {
      pending.job = { ...pending.job, printStatus: 'printed' };
    }
  }
}

export async function getPendingSyncPages(uid: string, scanId: string): Promise<ScanDocumentPage[] | null> {
  const entry =
    memoryPending.get(`${uid}::${scanId}`) ??
    memoryPending.get(`${LOCAL_PROJECTS_UID}::${scanId}`);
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
}

export async function claimLocalProjectsForUser(uid: string): Promise<void> {
  if (!uid || uid === LOCAL_PROJECTS_UID) return;
  const now = Date.now();
  const localRec = memoryScans.get(LOCAL_PROJECTS_UID);
  if (localRec && localRec.scans.length > 0) {
    for (const s of localRec.scans) {
      if (s.expiresAtMs <= now) continue;
      const pages = localRec.pagesByScanId[s.id]?.map((p) => ({
        imageData: p.imageData,
        extractedText: p.extractedText,
        language: p.language,
      }));
      const claimedJob: Omit<ScanJob, 'createdAt' | 'updatedAt'> = {
        ...s,
        ownerId: uid,
        expiresAtMs: Math.min(s.expiresAtMs, now + ONE_HOUR_MS),
      };
      await upsertCachedScanLocally(uid, claimedJob as ScanJob, pages);
      await enqueuePendingSync(uid, claimedJob, pages);
      memoryPending.delete(`${LOCAL_PROJECTS_UID}::${s.id}`);
    }
    memoryScans.delete(LOCAL_PROJECTS_UID);
  }

  const sessionPending = await getPendingSyncEntries(LOCAL_PROJECTS_UID);
  for (const entry of sessionPending) {
    const claimedJob: Omit<ScanJob, 'createdAt' | 'updatedAt'> = {
      ...entry.job,
      ownerId: uid,
      expiresAtMs: Math.min(entry.job.expiresAtMs, now + ONE_HOUR_MS),
    };
    await upsertCachedScanLocally(uid, claimedJob as ScanJob, entry.pages);
    await enqueuePendingSync(uid, claimedJob, entry.pages);
    memoryPending.delete(entry.key);
  }
}

export function saveJobPageScales(jobId: string, scales: number[]): void {
  if (!jobId) return;
  const clean = scales.map((s) => Math.max(50, Math.min(100, Math.round(Number(s) || 100))));
  memoryPageScales.set(jobId, clean);
}

export function loadJobPageScales(jobId: string): number[] | null {
  if (!jobId) return null;
  return memoryPageScales.get(jobId) ?? null;
}
