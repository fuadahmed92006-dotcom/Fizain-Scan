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
  isScanDeleted,
  LOCAL_PROJECTS_UID,
  loadCachedScanPagesLocally,
  markCachedScanPrintedLocally,
  markScanDeleted,
  ONE_HOUR_MS,
  removeCachedScanLocally,
  removePendingSyncEntry,
  upsertCachedScanLocally,
} from './localDraftStore';
import {
  deleteProjectFromR2,
  sweepExpiredFromR2,
  uploadScanImageToR2,
} from './r2Storage';
import { compressForCloudSync } from './imageProcessor';

async function ensureFirestoreSafeImage(src: string): Promise<string> {
  if (!src) return '';
  if (!src.startsWith('data:')) {
    return truncateUtf8(src, 340000);
  }
  if (src.length <= 320000) return src;
  try {
    const compressed = await compressForCloudSync(src, 300000, 1400);
    return compressed.length <= 340000 ? compressed : '';
  } catch {
    return '';
  }
}

function canUseWebStorage(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    const probe = '__fizain_storage_probe__';
    window.localStorage.setItem(probe, '1');
    window.localStorage.removeItem(probe);
    return true;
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
        localCache: memoryLocalCache(),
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

const EXPIRY_SAFETY_BUFFER_MS = 30_000;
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

void fetchServerTimeOffsetMs();

function getServerAdjustedExpiresAt(requestedMs: number): number {
  const approxNow = Date.now() + (serverTimeOffsetMs ?? 0);
  const maxAllowed = approxNow + ONE_HOUR_MS - EXPIRY_SAFETY_BUFFER_MS;
  const minAllowed = approxNow + 5_000;
  return Math.round(Math.max(minAllowed, Math.min(requestedMs, maxAllowed)));
}

const upsertQueues = new Map<string, Promise<void>>();
const profileReadyPromises = new Map<string, Promise<UserProfile>>();
const ensuredProfileUids = new Set<string>();
const knownScanMeta = new Map<string, { printStatus?: string; backImageData?: string }>();
const lastSyncedPagesSigByKey = new Map<string, string>();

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
        ensuredProfileUids.add(user.uid);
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
      ensuredProfileUids.add(user.uid);
      return {
        ...profilePayload,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
    } catch (error) {
      profileReadyPromises.delete(user.uid);
      ensuredProfileUids.delete(user.uid);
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

const deletingExpiredIds = new Set<string>();

async function purgeExpiredFirestoreAndR2(uid: string, scanId: string): Promise<void> {
  const key = `${uid}::${scanId}`;
  if (deletingExpiredIds.has(key)) return;
  deletingExpiredIds.add(key);
  try {
    const pagesPath = `users/${uid}/scans/${scanId}/pages`;
    const pagesSnap = await getDocs(query(collection(db, pagesPath), where('ownerId', '==', uid), limit(50))).catch(
      () => null
    );
    if (pagesSnap && !pagesSnap.empty) {
      const batch = writeBatch(db);
      for (const pDoc of pagesSnap.docs) {
        batch.delete(pDoc.ref);
      }
      await batch.commit().catch(() => {});
    }
    await deleteDoc(doc(db, `users/${uid}/scans`, scanId)).catch(() => {});
    knownScanMeta.delete(`${uid}:${scanId}`);
    await deleteProjectFromR2(scanId).catch(() => {});
    await removeCachedScanLocally(uid, scanId);
  } finally {
    deletingExpiredIds.delete(key);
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
        if (isScanDeleted(uid, docSnap.id)) continue;
        const data = docSnap.data() as ScanJob;
        if (data.ownerId !== uid) continue;
        knownScanMeta.set(`${uid}:${docSnap.id}`, {
          printStatus: data.printStatus,
          backImageData: data.backImageData || '',
        });
        if (data.expiresAtMs <= now) {
          // Immediately cascade-delete expired items (1h TTL) from both Firestore and Cloudflare R2
          if (data.expiresAtMs <= now - 5_000) {
            void purgeExpiredFirestoreAndR2(uid, docSnap.id);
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

async function writeNewScanDocOnly(
  safeOwnerId: string,
  safeId: string,
  job: Omit<ScanJob, 'createdAt' | 'updatedAt'>,
  adjustedExpiresAt: number,
  safeFront: string,
  safeBack: string
): Promise<Record<string, unknown>> {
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
    frontImageData: safeFront,
    backImageData: safeBack,
    pageCount: Math.max(1, Math.min(30, Math.round(job.pageCount ?? 1))),
    printStatus: 'ready' as const,
    expiresAtMs,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  const targetRef = doc(db, `users/${safeOwnerId}/scans`, safeId);
  try {
    const payload = buildPayload(adjustedExpiresAt);
    await setDoc(targetRef, payload);
    knownScanMeta.set(`${safeOwnerId}:${safeId}`, {
      printStatus: 'ready',
      backImageData: safeBack,
    });
    return payload;
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      const offset = await fetchServerTimeOffsetMs();
      const retryExpiresAt = Math.round(Date.now() + offset + ONE_HOUR_MS - EXPIRY_SAFETY_BUFFER_MS);
      try {
        const retryPayload = buildPayload(retryExpiresAt);
        await setDoc(targetRef, retryPayload);
        knownScanMeta.set(`${safeOwnerId}:${safeId}`, {
          printStatus: 'ready',
          backImageData: safeBack,
        });
        return retryPayload;
      } catch (retryError) {
        handleFirestoreError(retryError, OperationType.CREATE, path);
      }
    }
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function createScanJob(job: Omit<ScanJob, 'createdAt' | 'updatedAt'>): Promise<void> {
  const safeId = sanitizeDocId(job.id, job.scanType === 'nid' ? 'nid' : 'doc');
  const safeOwnerId = sanitizeDocId(job.ownerId, 'user');
  const adjustedExpiresAt = getServerAdjustedExpiresAt(job.expiresAtMs);

  let r2Front = job.frontImageData;
  let r2Back = job.backImageData || '';
  if (auth.currentUser?.uid === safeOwnerId) {
    const [uFront, uBack] = await Promise.all([
      r2Front
        ? uploadScanImageToR2({
            uid: safeOwnerId,
            scanId: safeId,
            slot: 'front',
            imageSource: r2Front,
            expiresAtMs: adjustedExpiresAt,
          })
        : Promise.resolve(''),
      r2Back
        ? uploadScanImageToR2({
            uid: safeOwnerId,
            scanId: safeId,
            slot: 'back',
            imageSource: r2Back,
            expiresAtMs: adjustedExpiresAt,
          })
        : Promise.resolve(''),
    ]);
    r2Front = uFront || r2Front;
    r2Back = uBack || r2Back;
  }

  const [safeFront, safeBack] = await Promise.all([
    ensureFirestoreSafeImage(r2Front),
    ensureFirestoreSafeImage(r2Back),
  ]);

  await writeNewScanDocOnly(
    safeOwnerId,
    safeId,
    job,
    adjustedExpiresAt,
    safeFront,
    safeBack
  );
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

  const safeId = sanitizeDocId(job.id, job.scanType === 'nid' ? 'nid' : 'doc');
  if (isScanDeleted(job.ownerId, safeId)) {
    return;
  }

  const docKey = `${job.ownerId}:${safeId}`;
  const adjustedExpiresAt = getServerAdjustedExpiresAt(job.expiresAtMs);

  // Run profile check (once per session) IN PARALLEL with Cloudflare R2 image uploads
  const profilePromise = !ensuredProfileUids.has(currentUser.uid)
    ? ensureUserProfile(currentUser, {
        defaultColorMode: job.colorMode,
        darkMode: false,
      })
    : Promise.resolve(null);

  let r2Pages = pages;
  let r2Front = job.frontImageData;
  let r2Back = job.backImageData || '';

  const uploadTask = (async () => {
    if (pages && pages.length > 0) {
      r2Pages = await Promise.all(
        pages.map(async (p, idx) => ({
          ...p,
          imageData: p.imageData
            ? await uploadScanImageToR2({
                uid: job.ownerId,
                scanId: safeId,
                slot: `page_${idx + 1}`,
                imageSource: p.imageData,
                expiresAtMs: adjustedExpiresAt,
              })
            : '',
        }))
      );
      r2Front = r2Pages[0]?.imageData || r2Front;
    } else {
      const [uploadedFront, uploadedBack] = await Promise.all([
        r2Front
          ? uploadScanImageToR2({
              uid: job.ownerId,
              scanId: safeId,
              slot: 'front',
              imageSource: r2Front,
              expiresAtMs: adjustedExpiresAt,
            })
          : Promise.resolve(''),
        r2Back
          ? uploadScanImageToR2({
              uid: job.ownerId,
              scanId: safeId,
              slot: 'back',
              imageSource: r2Back,
              expiresAtMs: adjustedExpiresAt,
            })
          : Promise.resolve(''),
      ]);
      r2Front = uploadedFront || r2Front;
      r2Back = uploadedBack || r2Back;
    }
  })();

  await Promise.all([profilePromise, uploadTask]);

  // Guard against deletion that occurred while R2 uploads were in flight
  if (isScanDeleted(job.ownerId, safeId)) {
    void deleteProjectFromR2(safeId).catch(() => {});
    return;
  }

  const [safeFront, safeBack] = await Promise.all([
    ensureFirestoreSafeImage(r2Front),
    ensureFirestoreSafeImage(r2Back),
  ]);
  const boundedJob: Omit<ScanJob, 'createdAt' | 'updatedAt'> = {
    ...job,
    id: safeId,
    title: truncateUtf8(job.title.trim() || 'Scanned Document', 140) || 'Scanned Document',
    pickupCode: sanitizePickupCode(job.pickupCode),
    language: truncateUtf8(job.language || 'Auto-detected', 60) || 'Auto-detected',
    extractedText: truncateUtf8(job.extractedText || '', 24500),
    frontImageData: safeFront,
    backImageData: safeBack,
    expiresAtMs: adjustedExpiresAt,
  };

  const docRef = doc(db, `users/${boundedJob.ownerId}/scans`, boundedJob.id);
  const pagesSig = r2Pages
    ? r2Pages
        .map((p, idx) => `${idx}:${p.imageData}:${p.extractedText.length}:${p.extractedText.slice(-32)}:${p.language}`)
        .join('|')
    : '';

  const recreateJob = async () => {
    if (isScanDeleted(boundedJob.ownerId, boundedJob.id)) return;
    await deleteDoc(docRef).catch(() => {});
    knownScanMeta.delete(docKey);
    lastSyncedPagesSigByKey.delete(docKey);
    if (isScanDeleted(boundedJob.ownerId, boundedJob.id)) return;
    await writeNewScanDocOnly(
      boundedJob.ownerId,
      boundedJob.id,
      boundedJob,
      adjustedExpiresAt,
      safeFront,
      safeBack
    );
    if (r2Pages && r2Pages.length > 1) {
      await saveScanDocumentPages(boundedJob.ownerId, boundedJob.id, r2Pages, adjustedExpiresAt, {
        isNewScan: true,
      });
    }
    if (pagesSig) lastSyncedPagesSigByKey.set(docKey, pagesSig);
  };

  const firestoreTask = async () => {
    if (isScanDeleted(boundedJob.ownerId, boundedJob.id)) return;
    let known = knownScanMeta.get(docKey);
    if (!known) {
      // Fast path for brand-new scan IDs: create immediately without extra getDoc round-trip
      try {
        await writeNewScanDocOnly(
          boundedJob.ownerId,
          boundedJob.id,
          boundedJob,
          adjustedExpiresAt,
          safeFront,
          safeBack
        );
        if (r2Pages && r2Pages.length > 1) {
          await saveScanDocumentPages(boundedJob.ownerId, boundedJob.id, r2Pages, adjustedExpiresAt, {
            isNewScan: true,
          });
        }
        if (pagesSig) lastSyncedPagesSigByKey.set(docKey, pagesSig);
        return;
      } catch (err) {
        if (!isPermissionDeniedError(err)) {
          throw err;
        }
        const existingSnap = await getDoc(docRef).catch(() => null);
        if (!existingSnap || !existingSnap.exists()) {
          throw err;
        }
        const existingData = existingSnap.data() as Partial<ScanJob>;
        known = {
          printStatus: existingData.printStatus,
          backImageData: existingData.backImageData || '',
        };
        knownScanMeta.set(docKey, known);
      }
    }

    if (isScanDeleted(boundedJob.ownerId, boundedJob.id)) return;

    const backChanged =
      boundedJob.scanType === 'nid' && safeBack !== (known.backImageData || '');
    if (known.printStatus === 'printed' || backChanged) {
      await recreateJob();
      return;
    }

    const pagesChanged = Boolean(r2Pages && pagesSig !== lastSyncedPagesSigByKey.get(docKey));

    try {
      await Promise.all([
        updateScanJobFields(boundedJob.ownerId, boundedJob.id, {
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
        }),
        pagesChanged && r2Pages
          ? saveScanDocumentPages(boundedJob.ownerId, boundedJob.id, r2Pages, adjustedExpiresAt)
          : Promise.resolve(),
      ]);
      if (pagesChanged && pagesSig) {
        lastSyncedPagesSigByKey.set(docKey, pagesSig);
      }
    } catch (error) {
      if (isNotFoundError(error) || isPermissionDeniedError(error)) {
        await recreateJob();
        return;
      }
      throw error;
    }
  };

  await Promise.all([
    firestoreTask(),
    upsertCachedScanLocally(boundedJob.ownerId, boundedJob as ScanJob, r2Pages),
  ]);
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
  }>,
  expiresAtMs?: number,
  options?: { isNewScan?: boolean }
): Promise<void> {
  if (options?.isNewScan && pages.length <= 1) {
    return;
  }

  const path = `users/${uid}/scans/${scanId}/pages`;
  try {
    const pagesQuery = query(collection(db, path), where('ownerId', '==', uid), limit(50));
    const bounded = pages.slice(0, 30);
    const shouldUpload = auth.currentUser?.uid === uid && bounded.length > 1;

    const [existingSnap, uploadedPages] = await Promise.all([
      options?.isNewScan ? Promise.resolve(null) : getDocs(pagesQuery),
      shouldUpload
        ? Promise.all(
            bounded.map(async (p, i) => ({
              ...p,
              imageData: p.imageData
                ? await uploadScanImageToR2({
                    uid,
                    scanId,
                    slot: `page_${i + 1}`,
                    imageSource: p.imageData,
                    expiresAtMs: expiresAtMs || Date.now() + ONE_HOUR_MS,
                  })
                : '',
            }))
          )
        : Promise.resolve(bounded),
    ]);

    const hasDeletes = Boolean(existingSnap && !existingSnap.empty);
    const hasCreates = uploadedPages.length > 1;
    if (!hasDeletes && !hasCreates) {
      return;
    }

    const batch = writeBatch(db);
    if (existingSnap && !existingSnap.empty) {
      for (const existingDoc of existingSnap.docs) {
        batch.delete(existingDoc.ref);
      }
    }
    if (hasCreates) {
      const stamp = Date.now().toString(36);
      for (let i = 0; i < uploadedPages.length; i++) {
        const p = uploadedPages[i];
        const pageId = `page_${i + 1}_${stamp}`;
        const ref = doc(db, path, pageId);
        batch.set(ref, {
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
    }
    await batch.commit();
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

export async function deleteScanJob(
  uid: string,
  scanId: string,
  options?: { pageCount?: number }
): Promise<void> {
  markScanDeleted(uid, scanId);
  knownScanMeta.delete(`${uid}:${scanId}`);
  lastSyncedPagesSigByKey.delete(`${uid}:${scanId}`);
  await Promise.all([
    removeCachedScanLocally(uid, scanId),
    removePendingSyncEntry(uid, scanId),
    removeCachedScanLocally(LOCAL_PROJECTS_UID, scanId),
    removePendingSyncEntry(LOCAL_PROJECTS_UID, scanId),
  ]);
  if (uid === LOCAL_PROJECTS_UID) return;

  const path = `users/${uid}/scans/${scanId}`;
  const pagesPath = `${path}/pages`;

  const deleteParentPromise = deleteDoc(doc(db, `users/${uid}/scans`, scanId)).catch((error) => {
    if (isNotFoundError(error)) return;
    handleFirestoreError(error, OperationType.DELETE, path);
  });

  const deletePagesPromise =
    options?.pageCount !== undefined && options.pageCount <= 1
      ? Promise.resolve()
      : getDocs(query(collection(db, pagesPath), where('ownerId', '==', uid), limit(50)))
          .then(async (pagesSnap) => {
            if (pagesSnap.empty) return;
            const batch = writeBatch(db);
            for (const pDoc of pagesSnap.docs) {
              batch.delete(pDoc.ref);
            }
            await batch.commit();
          })
          .catch(() => {});

  const r2DeletePromise = deleteProjectFromR2(scanId).catch((err) => {
    console.warn('Cloudflare R2 delete warning:', err);
  });

  await Promise.all([deleteParentPromise, deletePagesPromise, r2DeletePromise]);
}

export async function sweepExpiredProjects(uid: string): Promise<void> {
  if (!uid || uid === LOCAL_PROJECTS_UID || auth.currentUser?.uid !== uid) return;
  try {
    const path = `users/${uid}/scans`;
    const snap = await getDocs(query(collection(db, path), where('ownerId', '==', uid), limit(50)));
    const now = Date.now() + (serverTimeOffsetMs ?? 0);
    await Promise.allSettled(
      snap.docs
        .filter((d) => {
          const data = d.data() as ScanJob;
          return data.expiresAtMs <= now - 5_000;
        })
        .map((d) => purgeExpiredFirestoreAndR2(uid, d.id))
    );
    await sweepExpiredFromR2();
  } catch {
    // Ignore transient sweep errors
  }
}
