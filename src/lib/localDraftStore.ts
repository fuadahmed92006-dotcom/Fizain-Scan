import { auth } from './firebase';
import {
  deleteDraftFromR2,
  loadDraftFromR2,
  ONE_HOUR_MS,
  saveDraftToR2,
  uploadScanImageToR2,
} from './r2Storage';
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
let memoryWorkspaceState: PersistedWorkspaceState | null = null;
let legacyPurged = false;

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

async function prepareDraftImagesForR2<T>(
  uid: string,
  studioKey: string,
  data: T,
  expiresAtMs: number
): Promise<T> {
  if (!data || typeof data !== 'object') return data;
  const clone = structuredClone(data) as Record<string, unknown>;
  const draftScanId = `draft_${studioKey}`;

  if (studioKey === 'nid') {
    for (const sideKey of ['front', 'back'] as const) {
      const side = clone[sideKey] as Record<string, unknown> | null | undefined;
      if (!side) continue;
      if (typeof side.raw === 'string' && side.raw.startsWith('data:')) {
        try {
          side.raw = await uploadScanImageToR2({
            uid,
            scanId: draftScanId,
            slot: `${sideKey}_raw`,
            imageSource: side.raw,
            expiresAtMs,
          });
        } catch {
          // Keep in-memory copy if upload temporarily fails
        }
      }
      if (typeof side.enhanced === 'string' && side.enhanced.startsWith('data:')) {
        try {
          side.enhanced = await uploadScanImageToR2({
            uid,
            scanId: draftScanId,
            slot: `${sideKey}_enhanced`,
            imageSource: side.enhanced,
            expiresAtMs,
          });
        } catch {
          // Keep in-memory copy if upload temporarily fails
        }
      }
    }
  } else if (studioKey === 'document' && Array.isArray(clone.pages)) {
    const pages = clone.pages as Array<Record<string, unknown>>;
    await Promise.all(
      pages.map(async (page, idx) => {
        if (typeof page.rawImage === 'string' && page.rawImage.startsWith('data:')) {
          try {
            page.rawImage = await uploadScanImageToR2({
              uid,
              scanId: draftScanId,
              slot: `p${idx}_raw`,
              imageSource: page.rawImage,
              expiresAtMs,
            });
          } catch {
            // Keep in-memory copy if upload temporarily fails
          }
        }
        if (typeof page.enhancedImage === 'string' && page.enhancedImage.startsWith('data:')) {
          try {
            page.enhancedImage = await uploadScanImageToR2({
              uid,
              scanId: draftScanId,
              slot: `p${idx}_enhanced`,
              imageSource: page.enhancedImage,
              expiresAtMs,
            });
          } catch {
            // Keep in-memory copy if upload temporarily fails
          }
        }
      })
    );
  }

  return clone as T;
}

const clearedDraftKeys = new Set<string>();
const pendingR2DraftTimers = new Map<string, number>();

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

  const signedInUser = auth?.currentUser;
  if (signedInUser && uidKey === signedInUser.uid) {
    const existingTimer = pendingR2DraftTimers.get(memKey);
    if (existingTimer) {
      window.clearTimeout(existingTimer);
    }
    const timer = window.setTimeout(() => {
      pendingR2DraftTimers.delete(memKey);
      if (clearedDraftKeys.has(memKey)) return;
      const latest = memoryDrafts.get(memKey);
      if (!latest || latest.expiresAtMs <= Date.now()) return;
      void (async () => {
        try {
          const prepared = await prepareDraftImagesForR2(
            signedInUser.uid,
            studioKey,
            latest.data,
            latest.expiresAtMs
          );
          if (clearedDraftKeys.has(memKey)) return;
          await saveDraftToR2(studioKey, {
            data: prepared,
            expiresAtMs: latest.expiresAtMs,
          });
        } catch (err) {
          console.warn('Real-time R2 draft save deferred:', err);
        }
      })();
    }, 650);
    pendingR2DraftTimers.set(memKey, timer);
  }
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

  const signedInUser = auth?.currentUser;
  if (signedInUser && uidKey === signedInUser.uid) {
    try {
      const r2Draft = await loadDraftFromR2<{ data?: T; expiresAtMs?: number }>(studioKey);
      if (clearedDraftKeys.has(memKey)) return null;
      if (r2Draft && r2Draft.data && Number(r2Draft.expiresAtMs || 0) > now) {
        const exp = Number(r2Draft.expiresAtMs);
        memoryDrafts.set(memKey, { data: r2Draft.data, expiresAtMs: exp });
        return {
          data: r2Draft.data,
          expiresAtMs: exp,
        };
      }
      clearedDraftKeys.add(memKey);
    } catch {
      // Ignore transient load error
    }
  }

  return null;
}

export async function clearStudioDraft(
  studioKey: 'nid' | 'document' | 'passport',
  ownerUid: string = LOCAL_PROJECTS_UID
): Promise<void> {
  const uidKey = ownerUid || LOCAL_PROJECTS_UID;
  const memKey = `draft_${uidKey}::${studioKey}`;
  const pendingTimer = pendingR2DraftTimers.get(memKey);
  if (pendingTimer) {
    window.clearTimeout(pendingTimer);
    pendingR2DraftTimers.delete(memKey);
  }
  clearedDraftKeys.add(memKey);
  memoryDrafts.delete(memKey);

  const signedInUser = auth?.currentUser;
  if (signedInUser && uidKey === signedInUser.uid) {
    void deleteDraftFromR2(studioKey).catch(() => {});
  }
}

export async function cacheScansLocally(uid: string, scans: ScanJob[]): Promise<void> {
  const now = Date.now();
  const active = scans.filter((s) => s.expiresAtMs > now);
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
  const active = rec.scans.filter((s) => s.expiresAtMs > now);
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
    if (item.expiresAtMs <= now) {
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
  if (scan.expiresAtMs <= now) return;
  const existing = memoryScans.get(uid) ?? {
    scans: [],
    pagesByScanId: {},
    expiresAtMs: scan.expiresAtMs,
  };
  const filtered = existing.scans.filter((s) => s.id !== scan.id && s.expiresAtMs > now);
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
