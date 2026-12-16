import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  browserPopupRedirectResolver,
  getAuth,
  GoogleAuthProvider,
  initializeAuth,
  inMemoryPersistence,
  signInWithPopup,
  signOut,
  type Auth,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  getDocsFromServer,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  limit,
  memoryLocalCache,
  onSnapshot,
  persistentLocalCache,
  persistentMultipleTabManager,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Firestore,
  type Unsubscribe,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import type { ColorMode, ScanDocumentPage, ScanJob, UserProfile } from '../types';
import {
  cacheScanPagesLocally,
  cacheScansLocally,
  getPendingSyncPages,
  LOCAL_PROJECTS_UID,
  loadCachedScanPagesLocally,
  markCachedScanPrintedLocally,
  removeCachedScanLocally,
  removePendingSyncEntry,
  TWO_HOURS_MS,
  upsertCachedScanLocally,
} from './localDraftStore';

function canUseWebStorage(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    const probe = '__fizain_storage_probe__';
    window.localStorage.setItem(probe, '1');
    window.localStorage.removeItem(probe);
    return typeof window.indexedDB !== 'undefined';
  } catch {
    return false;
  }
}

export const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
const firestoreDatabaseId =
  (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId ||
  'ai-studio-966c9bf4-7fbb-4704-a3d0-fde8e95fe766';
const storageAvailable = canUseWebStorage();

function createPersistentDb(): Firestore {
  try {
    return initializeFirestore(
      app,
      {
        experimentalAutoDetectLongPolling: true,
        localCache: storageAvailable
          ? persistentLocalCache({
              tabManager: persistentMultipleTabManager(),
            })
          : memoryLocalCache(),
      },
      firestoreDatabaseId
    );
  } catch {
    return getFirestore(app, firestoreDatabaseId);
  }
}

function createAuthInstance(): Auth {
  if (!storageAvailable) {
    try {
      return initializeAuth(app, {
        persistence: inMemoryPersistence,
        popupRedirectResolver: browserPopupRedirectResolver,
      });
    } catch {
      return getAuth(app);
    }
  }
  try {
    return getAuth(app);
  } catch {
    return initializeAuth(app, {
      persistence: inMemoryPersistence,
      popupRedirectResolver: browserPopupRedirectResolver,
    });
  }
}

export const db = createPersistentDb();
export const auth = createAuthInstance();
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
void testConnection();

export async function signInWithGoogle(): Promise<User> {
  const result = await signInWithPopup(auth, googleProvider);
  return result.user;
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

function truncateUtf8(value: string, maxBytes: number): string {
  if (!value || maxBytes <= 0) return '';
  if (value.length * 3 <= maxBytes) return value;
  const bytes = utf8Encoder.encode(value);
  if (bytes.byteLength <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return utf8Decoder.decode(bytes.subarray(0, end));
}

function sanitizeDocId(value: string, fallbackPrefix = 'scan'): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  if (cleaned.length >= 1) return cleaned;
  return `${fallbackPrefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`.slice(0, 128);
}

function sanitizePickupCode(value: string): string {
  const cleaned = value.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 16);
  if (cleaned.length >= 4) return cleaned;
  const suffix = Math.random().toString(36).toUpperCase().replace(/[^A-Z0-9]/g, '').padEnd(4, 'X').slice(0, 4);
  return `FZ-${suffix}`;
}

function isPermissionDeniedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return String(error).toLowerCase().includes('permission-denied');
  const rec = error as { code?: unknown; message?: unknown };
  const code = typeof rec.code === 'string' ? rec.code.toLowerCase() : '';
  const msg = typeof rec.message === 'string' ? rec.message.toLowerCase() : '';
  return code.includes('permission-denied') || msg.includes('permission-denied') || msg.includes('missing or insufficient permissions');
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return String(error).toLowerCase().includes('not-found');
  const rec = error as { code?: unknown; message?: unknown };
  const code = typeof rec.code === 'string' ? rec.code.toLowerCase() : '';
  const msg = typeof rec.message === 'string' ? rec.message.toLowerCase() : '';
  return code.includes('not-found') || msg.includes('no document to update') || msg.includes('not-found');
}

const EXPIRY_SAFETY_BUFFER_MS = 120_000;
let serverTimeOffsetMs: number | null = null;

async function fetchServerTimeOffsetMs(): Promise<number> {
  if (typeof fetch === 'undefined') return serverTimeOffsetMs ?? 0;
  try {
    const t0 = Date.now();
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (!res.ok) return serverTimeOffsetMs ?? 0;
    const data = (await res.json()) as { serverTimeMs?: number };
    const t1 = Date.now();
    if (typeof data.serverTimeMs === 'number' && Number.isFinite(data.serverTimeMs)) {
      serverTimeOffsetMs = Math.round(data.serverTimeMs - (t0 + t1) / 2);
      return serverTimeOffsetMs;
    }
  } catch {
    // Ignore transient network errors while probing server clock
  }
  return serverTimeOffsetMs ?? 0;
}

function getServerAdjustedExpiresAt(requestedMs: number): number {
  const approxNow = Date.now() + (serverTimeOffsetMs ?? 0);
  const maxAllowed = approxNow + TWO_HOURS_MS - EXPIRY_SAFETY_BUFFER_MS;
  const minAllowed = approxNow + 5_000;
  return Math.round(Math.max(minAllowed, Math.min(requestedMs, maxAllowed)));
}

const upsertQueues = new Map<string, Promise<void>>();
const profileReadyPromises = new Map<string, Promise<UserProfile>>();

export function ensureUserProfile(
  user: User,
  defaults: { defaultColorMode: ColorMode; darkMode: boolean }
): Promise<UserProfile> {
  const existing = profileReadyPromises.get(user.uid);
  if (existing) return existing;

  const task = (async (): Promise<UserProfile> => {
    const userRef = doc(db, 'users', user.uid);
    try {
      const snap = await getDoc(userRef);
      if (snap.exists()) {
        return snap.data() as UserProfile;
      }
      const profilePayload = {
        uid: user.uid,
        displayName: truncateUtf8(user.displayName || 'User', 120) || 'User',
        email: truncateUtf8(user.email || '', 200),
        defaultColorMode: defaults.defaultColorMode,
        darkMode: defaults.darkMode,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await setDoc(userRef, profilePayload);
      return {
        ...profilePayload,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
    } catch (error) {
      profileReadyPromises.delete(user.uid);
      handleFirestoreError(error, OperationType.WRITE, `users/${user.uid}`);
    }
  })();

  profileReadyPromises.set(user.uid, task);
  return task;
}

export async function updateUserPreferences(
  uid: string,
  patch: Partial<Pick<UserProfile, 'defaultColorMode' | 'darkMode'>>
): Promise<void> {
  const userRef = doc(db, 'users', uid);
  try {
    await updateDoc(userRef, {
      ...patch,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${uid}`);
  }
}

export function subscribeUserScans(
  uid: string,
  onData: (scans: ScanJob[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = `users/${uid}/scans`;
  const q = query(
    collection(db, path),
    where('ownerId', '==', uid),
    limit(50)
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const now = Date.now() + (serverTimeOffsetMs ?? 0);
      const active: ScanJob[] = [];
      for (const docSnap of snapshot.docs) {
        const data = docSnap.data() as ScanJob;
        if (data.ownerId !== uid) continue;
        if (data.expiresAtMs <= now) {
          // Only auto-delete expired items after a 5-minute skew grace window
          if (data.expiresAtMs <= now - 300_000) {
            void deleteDoc(doc(db, path, docSnap.id)).catch(() => {});
          }
          continue;
        }
        active.push(data);
      }
      active.sort((a, b) => b.expiresAtMs - a.expiresAtMs);
      void cacheScansLocally(uid, active);
      onData(active);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
    }
  );
}

export async function createScanJob(job: Omit<ScanJob, 'createdAt' | 'updatedAt'>): Promise<void> {
  const safeId = sanitizeDocId(job.id, job.scanType === 'nid' ? 'nid' : 'doc');
  const safeOwnerId = sanitizeDocId(job.ownerId, 'user');
  const path = `users/${safeOwnerId}/scans/${safeId}`;
  const buildPayload = (expiresAtMs: number) => ({
    id: safeId,
    ownerId: safeOwnerId,
    title: truncateUtf8(job.title.trim() || 'Scanned Document', 140) || 'Scanned Document',
    scanType: job.scanType,
    colorMode: job.colorMode,
    pickupCode: sanitizePickupCode(job.pickupCode),
    copies: Math.max(1, Math.min(50, Math.round(job.copies))),
    paperSize: 'A4' as const,
    language: truncateUtf8(job.language || 'Auto-detected', 60) || 'Auto-detected',
    extractedText: truncateUtf8(job.extractedText || '', 24500),
    exportMode: job.exportMode,
    fontSize: Math.max(8, Math.min(24, Number(job.fontSize))),
    lineHeight: Math.max(1.0, Math.min(2.5, Number(job.lineHeight))),
    textAlign: job.textAlign,
    frontImageData: truncateUtf8(job.frontImageData, 340000),
    backImageData: truncateUtf8(job.backImageData || '', 340000),
    pageCount: Math.max(1, Math.min(30, Math.round(job.pageCount ?? 1))),
    printStatus: 'ready' as const,
    expiresAtMs,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  const targetRef = doc(db, `users/${safeOwnerId}/scans`, safeId);
  try {
    await setDoc(targetRef, buildPayload(getServerAdjustedExpiresAt(job.expiresAtMs)));
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      const offset = await fetchServerTimeOffsetMs();
      const retryExpiresAt = Math.round(Date.now() + offset + TWO_HOURS_MS - EXPIRY_SAFETY_BUFFER_MS);
      try {
        await setDoc(targetRef, buildPayload(retryExpiresAt));
        return;
      } catch (retryError) {
        handleFirestoreError(retryError, OperationType.CREATE, path);
      }
    }
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateScanJobFields(
  uid: string,
  scanId: string,
  patch: Partial<
    Pick<
      ScanJob,
      | 'title'
      | 'colorMode'
      | 'copies'
      | 'language'
      | 'extractedText'
      | 'exportMode'
      | 'fontSize'
      | 'lineHeight'
      | 'textAlign'
      | 'frontImageData'
      | 'pageCount'
    >
  >
): Promise<void> {
  const path = `users/${uid}/scans/${scanId}`;
  const cleanPatch: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };
  if (typeof patch.title === 'string') {
    cleanPatch.title = truncateUtf8(patch.title.trim() || 'Untitled Scan', 140) || 'Untitled Scan';
  }
  if (patch.colorMode) cleanPatch.colorMode = patch.colorMode;
  if (typeof patch.copies === 'number') cleanPatch.copies = Math.max(1, Math.min(50, Math.round(patch.copies)));
  if (typeof patch.language === 'string') cleanPatch.language = truncateUtf8(patch.language || 'Auto-detected', 60);
  if (typeof patch.extractedText === 'string') cleanPatch.extractedText = truncateUtf8(patch.extractedText, 24500);
  if (patch.exportMode) cleanPatch.exportMode = patch.exportMode;
  if (typeof patch.fontSize === 'number') cleanPatch.fontSize = Math.max(8, Math.min(24, patch.fontSize));
  if (typeof patch.lineHeight === 'number') cleanPatch.lineHeight = Math.max(1.0, Math.min(2.5, patch.lineHeight));
  if (patch.textAlign) cleanPatch.textAlign = patch.textAlign;
  if (typeof patch.frontImageData === 'string') cleanPatch.frontImageData = truncateUtf8(patch.frontImageData, 340000);
  if (typeof patch.pageCount === 'number') {
    cleanPatch.pageCount = Math.max(1, Math.min(30, Math.round(patch.pageCount)));
  }

  try {
    await updateDoc(doc(db, `users/${uid}/scans`, scanId), cleanPatch);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

async function runUpsertProjectJob(
  job: Omit<ScanJob, 'createdAt' | 'updatedAt'>,
  pages?: Array<{ imageData: string; extractedText: string; language: string }>
): Promise<void> {
  if (!job.ownerId || job.ownerId === LOCAL_PROJECTS_UID) return;
  const currentUser = auth.currentUser;
  if (!currentUser || currentUser.uid !== job.ownerId) {
    return;
  }

  // Ensure the owner profile document exists before writing scans/pages (required by Firestore rules)
  await ensureUserProfile(currentUser, {
    defaultColorMode: job.colorMode,
    darkMode: false,
  });

  const safeId = sanitizeDocId(job.id, job.scanType === 'nid' ? 'nid' : 'doc');
  const safeFront = truncateUtf8(job.frontImageData, 340000);
  const safeBack = truncateUtf8(job.backImageData || '', 340000);
  const boundedJob: Omit<ScanJob, 'createdAt' | 'updatedAt'> = {
    ...job,
    id: safeId,
    title: truncateUtf8(job.title.trim() || 'Scanned Document', 140) || 'Scanned Document',
    pickupCode: sanitizePickupCode(job.pickupCode),
    language: truncateUtf8(job.language || 'Auto-detected', 60) || 'Auto-detected',
    extractedText: truncateUtf8(job.extractedText || '', 24500),
    frontImageData: safeFront,
    backImageData: safeBack,
    expiresAtMs: getServerAdjustedExpiresAt(job.expiresAtMs),
  };
  const docRef = doc(db, `users/${boundedJob.ownerId}/scans`, boundedJob.id);
  const existingSnap = await getDoc(docRef);

  const recreateJob = async () => {
    await deleteDoc(docRef).catch(() => {});
    await createScanJob(boundedJob);
    if (pages && pages.length > 1) {
      await saveScanDocumentPages(boundedJob.ownerId, boundedJob.id, pages);
    }
    await upsertCachedScanLocally(boundedJob.ownerId, boundedJob as ScanJob, pages);
  };

  if (!existingSnap.exists()) {
    await createScanJob(boundedJob);
    if (pages && pages.length > 1) {
      await saveScanDocumentPages(boundedJob.ownerId, boundedJob.id, pages);
    }
    await upsertCachedScanLocally(boundedJob.ownerId, boundedJob as ScanJob, pages);
    return;
  }

  const existingData = existingSnap.data() as Partial<ScanJob>;
  const backChanged =
    boundedJob.scanType === 'nid' &&
    safeBack !== (existingData.backImageData || '');
  if (existingData.printStatus === 'printed' || backChanged) {
    await recreateJob();
    return;
  }

  try {
    await updateScanJobFields(boundedJob.ownerId, boundedJob.id, {
      title: boundedJob.title,
      colorMode: boundedJob.colorMode,
      copies: boundedJob.copies,
      language: boundedJob.language,
      extractedText: boundedJob.extractedText,
      exportMode: boundedJob.exportMode,
      fontSize: boundedJob.fontSize,
      lineHeight: boundedJob.lineHeight,
      textAlign: boundedJob.textAlign,
      frontImageData: boundedJob.frontImageData,
      pageCount: boundedJob.pageCount,
    });
  } catch (error) {
    if (isNotFoundError(error) || isPermissionDeniedError(error)) {
      await recreateJob();
      return;
    }
    throw error;
  }

  if (pages) {
    await saveScanDocumentPages(boundedJob.ownerId, boundedJob.id, pages);
  }
  await upsertCachedScanLocally(boundedJob.ownerId, boundedJob as ScanJob, pages);
}

export async function upsertProjectJob(
  job: Omit<ScanJob, 'createdAt' | 'updatedAt'>,
  pages?: Array<{ imageData: string; extractedText: string; language: string }>
): Promise<void> {
  const key = `${job.ownerId}:${sanitizeDocId(job.id, 'scan')}`;
  const prev = upsertQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => runUpsertProjectJob(job, pages));
  const tracked = next.finally(() => {
    if (upsertQueues.get(key) === tracked) {
      upsertQueues.delete(key);
    }
  });
  upsertQueues.set(key, tracked);
  return next;
}

export async function getScanDocumentPages(uid: string, scanId: string): Promise<ScanDocumentPage[]> {
  if (uid === LOCAL_PROJECTS_UID) {
    const cached = await loadCachedScanPagesLocally(uid, scanId);
    if (cached && cached.length > 0) return cached;
    const pending = await getPendingSyncPages(uid, scanId);
    return pending ?? [];
  }

  const path = `users/${uid}/scans/${scanId}/pages`;
  try {
    const q = query(collection(db, path), where('ownerId', '==', uid), limit(30));
    const snap = await getDocsFromServer(q).catch(() => getDocs(q));
    const items = snap.docs.map((d) => d.data() as ScanDocumentPage);
    items.sort((a, b) => a.pageIndex - b.pageIndex);
    if (items.length > 0) {
      void cacheScanPagesLocally(uid, scanId, items);
      return items;
    }
    const cached = await loadCachedScanPagesLocally(uid, scanId);
    if (cached && cached.length > 0) return cached;
    const pending = await getPendingSyncPages(uid, scanId);
    return pending ?? [];
  } catch (error) {
    const cached = await loadCachedScanPagesLocally(uid, scanId);
    if (cached && cached.length > 0) {
      return cached;
    }
    const pending = await getPendingSyncPages(uid, scanId);
    if (pending && pending.length > 0) {
      return pending;
    }
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveScanDocumentPages(
  uid: string,
  scanId: string,
  pages: Array<{
    imageData: string;
    extractedText: string;
    language: string;
  }>
): Promise<void> {
  const path = `users/${uid}/scans/${scanId}/pages`;
  try {
    const pagesQuery = query(collection(db, path), where('ownerId', '==', uid), limit(50));
    const existingSnap = await getDocsFromServer(pagesQuery).catch(() => getDocs(pagesQuery));
    if (!existingSnap.empty) {
      const deleteBatch = writeBatch(db);
      for (const existingDoc of existingSnap.docs) {
        deleteBatch.delete(existingDoc.ref);
      }
      await deleteBatch.commit();
    }

    if (pages.length <= 1) {
      return;
    }

    const bounded = pages.slice(0, 30);
    const writeB = writeBatch(db);
    for (let i = 0; i < bounded.length; i++) {
      const p = bounded[i];
      const pageId = `page_${i + 1}_${Date.now().toString(36)}`;
      const ref = doc(db, path, pageId);
      writeB.set(ref, {
        id: pageId,
        ownerId: uid,
        pageIndex: i,
        imageData: truncateUtf8(p.imageData, 340000),
        extractedText: truncateUtf8(p.extractedText || '', 24500),
        language: truncateUtf8(p.language || 'Auto-detected', 60) || 'Auto-detected',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    await writeB.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function markScanAsPrinted(uid: string, scanId: string): Promise<void> {
  await markCachedScanPrintedLocally(uid, scanId);
  if (uid === LOCAL_PROJECTS_UID) return;

  const path = `users/${uid}/scans/${scanId}`;
  try {
    await updateDoc(doc(db, `users/${uid}/scans`, scanId), {
      printStatus: 'printed',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteScanJob(uid: string, scanId: string): Promise<void> {
  await removeCachedScanLocally(uid, scanId);
  await removePendingSyncEntry(uid, scanId);
  await removeCachedScanLocally(LOCAL_PROJECTS_UID, scanId);
  await removePendingSyncEntry(LOCAL_PROJECTS_UID, scanId);
  if (uid === LOCAL_PROJECTS_UID) return;

  const path = `users/${uid}/scans/${scanId}`;
  const pagesPath = `${path}/pages`;
  try {
    const pagesSnap = await getDocs(query(collection(db, pagesPath), where('ownerId', '==', uid), limit(50)));
    if (!pagesSnap.empty) {
      const batch = writeBatch(db);
      for (const pDoc of pagesSnap.docs) {
        batch.delete(pDoc.ref);
      }
      await batch.commit();
    }
    await deleteDoc(doc(db, `users/${uid}/scans`, scanId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}
