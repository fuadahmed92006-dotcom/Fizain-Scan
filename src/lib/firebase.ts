import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  limit,
  onSnapshot,
  orderBy,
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

export const app = initializeApp(firebaseConfig);
const firestoreDatabaseId =
  (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId ||
  'ai-studio-966c9bf4-7fbb-4704-a3d0-fde8e95fe766';
function createPersistentDb(): Firestore {
  try {
    return initializeFirestore(
      app,
      {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      firestoreDatabaseId
    );
  } catch {
    return getFirestore(app, firestoreDatabaseId);
  }
}
export const db = createPersistentDb();
export const GOOGLE_DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive.file'] as const;
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
for (const scope of GOOGLE_DRIVE_SCOPES) {
  googleProvider.addScope(scope);
}
googleProvider.setCustomParameters({ prompt: 'select_account' });

// Store Google Workspace access token strictly in memory (never in localStorage/sessionStorage).
let cachedDriveAccessToken: string | null = null;
let cachedDriveTokenUid: string | null = null;
let cachedDriveTokenExpiresAt = 0;
let silentRefreshPromise: Promise<string | null> | null = null;
let backgroundRefreshTimer: number | null = null;
const driveListeners = new Set<() => void>();

interface GisTokenResponse {
  access_token?: string;
  expires_in?: number;
  error?: string;
}

interface GisOauth2Client {
  initTokenClient: (config: {
    client_id: string;
    scope: string;
    callback: (resp: GisTokenResponse) => void;
    error_callback?: () => void;
  }) => {
    requestAccessToken: (opts?: { prompt?: string; login_hint?: string }) => void;
  };
}

function notifyDriveListeners(): void {
  for (const listener of driveListeners) {
    try {
      listener();
    } catch {
      // Ignore listener failures
    }
  }
}

function setCachedDriveToken(token: string, uid: string, expiresInSec = 3500): void {
  cachedDriveAccessToken = token;
  cachedDriveTokenUid = uid;
  cachedDriveTokenExpiresAt = Date.now() + Math.max(120, expiresInSec - 120) * 1000;
  scheduleBackgroundDriveRefresh();
  notifyDriveListeners();
}

function clearScheduledDriveRefresh(): void {
  if (backgroundRefreshTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(backgroundRefreshTimer);
    backgroundRefreshTimer = null;
  }
}

function scheduleBackgroundDriveRefresh(): void {
  clearScheduledDriveRefresh();
  if (typeof window === 'undefined' || !auth.currentUser) return;
  const delayMs = Math.max(60_000, Math.min(45 * 60_000, cachedDriveTokenExpiresAt - Date.now()));
  backgroundRefreshTimer = window.setTimeout(() => {
    const activeUser = auth.currentUser;
    if (activeUser) {
      void trySilentDriveRefresh(activeUser.email);
    }
  }, delayMs);
}

let gsiScriptPromise: Promise<boolean> | null = null;

function ensureGsiLoaded(): Promise<boolean> {
  if (typeof window === 'undefined') return Promise.resolve(false);
  const w = window as unknown as { google?: { accounts?: { oauth2?: GisOauth2Client } } };
  if (w.google?.accounts?.oauth2) return Promise.resolve(true);
  if (gsiScriptPromise) return gsiScriptPromise;

  gsiScriptPromise = new Promise<boolean>((resolve) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[src="https://accounts.google.com/gsi/client"]'
    );
    if (existing) {
      existing.addEventListener('load', () => resolve(true), { once: true });
      existing.addEventListener('error', () => resolve(false), { once: true });
      window.setTimeout(() => resolve(Boolean((window as unknown as { google?: { accounts?: { oauth2?: unknown } } }).google?.accounts?.oauth2)), 2500);
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.head.appendChild(script);
  });
  return gsiScriptPromise;
}

export async function trySilentDriveRefresh(loginHint?: string | null): Promise<string | null> {
  const activeUser = auth.currentUser;
  const oAuthClientId = (firebaseConfig as { oAuthClientId?: string }).oAuthClientId;
  if (!activeUser || !oAuthClientId) return null;
  if (
    cachedDriveAccessToken &&
    cachedDriveTokenUid === activeUser.uid &&
    Date.now() < cachedDriveTokenExpiresAt
  ) {
    return cachedDriveAccessToken;
  }
  if (silentRefreshPromise) return silentRefreshPromise;

  silentRefreshPromise = (async () => {
    const loaded = await ensureGsiLoaded();
    const w = window as unknown as { google?: { accounts?: { oauth2?: GisOauth2Client } } };
    const oauth2 = loaded ? w.google?.accounts?.oauth2 : undefined;
    if (!oauth2) return null;

    return new Promise<string | null>((resolve) => {
      let settled = false;
      const done = (val: string | null) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve(val);
      };
      const timer = window.setTimeout(() => done(null), 3500);

      try {
        const client = oauth2.initTokenClient({
          client_id: oAuthClientId,
          scope: GOOGLE_DRIVE_SCOPES.join(' '),
          callback: (resp) => {
            if (resp.access_token && auth.currentUser?.uid === activeUser.uid) {
              setCachedDriveToken(resp.access_token, activeUser.uid, Number(resp.expires_in ?? 3500));
              done(resp.access_token);
            } else {
              done(null);
            }
          },
          error_callback: () => done(null),
        });
        client.requestAccessToken({
          prompt: '',
          login_hint: loginHint || activeUser.email || undefined,
        });
      } catch {
        done(null);
      }
    });
  })().finally(() => {
    silentRefreshPromise = null;
  });

  return silentRefreshPromise;
}

export function subscribeDriveConnection(listener: () => void): () => void {
  driveListeners.add(listener);
  return () => {
    driveListeners.delete(listener);
  };
}

onAuthStateChanged(auth, (currentUser) => {
  if (!currentUser || (cachedDriveTokenUid && cachedDriveTokenUid !== currentUser.uid)) {
    cachedDriveAccessToken = null;
    cachedDriveTokenUid = null;
    cachedDriveTokenExpiresAt = 0;
    clearScheduledDriveRefresh();
    notifyDriveListeners();
  }
  if (currentUser && !getDriveAccessToken()) {
    void trySilentDriveRefresh(currentUser.email);
  }
});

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
  const credential = GoogleAuthProvider.credentialFromResult(result);
  if (credential?.accessToken) {
    setCachedDriveToken(credential.accessToken, result.user.uid);
  }
  return result.user;
}

export function getDriveAccessToken(): string | null {
  const uid = auth.currentUser?.uid ?? null;
  if (
    !uid ||
    (cachedDriveTokenUid && cachedDriveTokenUid !== uid) ||
    (cachedDriveTokenExpiresAt > 0 && Date.now() >= cachedDriveTokenExpiresAt)
  ) {
    return null;
  }
  return cachedDriveAccessToken;
}

export function clearDriveAccessToken(): void {
  cachedDriveAccessToken = null;
  cachedDriveTokenUid = null;
  cachedDriveTokenExpiresAt = 0;
  clearScheduledDriveRefresh();
  notifyDriveListeners();
}

export async function requestDriveAccessToken(): Promise<string | null> {
  const existing = getDriveAccessToken();
  if (existing) return existing;
  if (auth.currentUser) {
    const silent = await trySilentDriveRefresh(auth.currentUser.email);
    if (silent) return silent;
  }
  const result = await signInWithPopup(auth, googleProvider);
  const credential = GoogleAuthProvider.credentialFromResult(result);
  if (credential?.accessToken) {
    setCachedDriveToken(credential.accessToken, result.user.uid);
    return cachedDriveAccessToken;
  }
  return null;
}

async function ensureFizainDriveFolder(accessToken: string): Promise<string | null> {
  const q = encodeURIComponent(
    "name='Fizain Scan' and mimeType='application/vnd.google-apps.folder' and trashed=false"
  );
  const searchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&pageSize=1`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );
  if (searchRes.status === 401) {
    clearDriveAccessToken();
    throw new Error('DRIVE_UNAUTHORIZED');
  }
  if (searchRes.ok) {
    const searchData = (await searchRes.json()) as { files?: Array<{ id?: string }> };
    if (searchData.files?.[0]?.id) {
      return searchData.files[0].id;
    }
  }

  const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: 'Fizain Scan',
      mimeType: 'application/vnd.google-apps.folder',
    }),
  });
  if (!createRes.ok) return null;
  const created = (await createRes.json()) as { id?: string };
  return created.id ?? null;
}

async function performDrivePdfUpload(
  token: string,
  pdfBlob: Blob,
  cleanName: string
): Promise<{ id: string; webViewLink?: string }> {
  const folderId = await ensureFizainDriveFolder(token);
  const metadata: { name: string; mimeType: string; parents?: string[] } = {
    name: cleanName,
    mimeType: 'application/pdf',
  };
  if (folderId) {
    metadata.parents = [folderId];
  }

  const form = new FormData();
  form.append(
    'metadata',
    new Blob([JSON.stringify(metadata)], { type: 'application/json; charset=UTF-8' })
  );
  form.append('file', pdfBlob, cleanName);

  const uploadRes = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    }
  );

  if (uploadRes.status === 401) {
    clearDriveAccessToken();
    throw new Error('DRIVE_UNAUTHORIZED');
  }
  if (!uploadRes.ok) {
    throw new Error('Could not save PDF to Google Drive. Please try again.');
  }
  return (await uploadRes.json()) as { id: string; webViewLink?: string };
}

export async function uploadPdfToGoogleDrive(
  pdfBlob: Blob,
  fileName: string
): Promise<{ id: string; webViewLink?: string }> {
  const cleanName = (fileName.trim() || `Fizain_Scan_${Date.now()}.pdf`).slice(0, 120);
  let token = await requestDriveAccessToken();
  if (!token) {
    throw new Error('Sign in with Google to save projects to Google Drive.');
  }

  try {
    return await performDrivePdfUpload(token, pdfBlob, cleanName);
  } catch (err) {
    if (err instanceof Error && err.message === 'DRIVE_UNAUTHORIZED') {
      token = await requestDriveAccessToken();
      if (!token) {
        throw new Error('Google Drive authorization expired. Please try again.');
      }
      return await performDrivePdfUpload(token, pdfBlob, cleanName);
    }
    throw err;
  }
}

export async function signOutUser(): Promise<void> {
  clearDriveAccessToken();
  await signOut(auth);
}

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
        displayName: (user.displayName || 'User').slice(0, 120),
        email: (user.email || '').slice(0, 200),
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
    orderBy('expiresAtMs', 'desc'),
    limit(25)
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const now = Date.now();
      const active: ScanJob[] = [];
      for (const docSnap of snapshot.docs) {
        const data = docSnap.data() as ScanJob;
        if (data.ownerId !== uid) continue;
        if (data.expiresAtMs <= now) {
          // Auto-delete expired 2-hour items quietly
          void deleteDoc(doc(db, path, docSnap.id)).catch(() => {});
          continue;
        }
        active.push(data);
      }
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
  const path = `users/${job.ownerId}/scans/${job.id}`;
  const sanitized = {
    id: job.id.slice(0, 128),
    ownerId: job.ownerId.slice(0, 128),
    title: (job.title.trim() || 'Scanned Document').slice(0, 140),
    scanType: job.scanType,
    colorMode: job.colorMode,
    pickupCode: job.pickupCode.slice(0, 16),
    copies: Math.max(1, Math.min(50, Math.round(job.copies))),
    paperSize: 'A4' as const,
    language: (job.language || 'Auto-detected').slice(0, 60),
    extractedText: (job.extractedText || '').slice(0, 25000),
    exportMode: job.exportMode,
    fontSize: Math.max(8, Math.min(24, Number(job.fontSize))),
    lineHeight: Math.max(1.0, Math.min(2.5, Number(job.lineHeight))),
    textAlign: job.textAlign,
    frontImageData: job.frontImageData.slice(0, 350000),
    backImageData: (job.backImageData || '').slice(0, 350000),
    pageCount: Math.max(1, Math.min(30, Math.round(job.pageCount ?? 1))),
    printStatus: 'ready' as const,
    expiresAtMs: Math.round(job.expiresAtMs),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  try {
    await setDoc(doc(db, `users/${job.ownerId}/scans`, job.id), sanitized);
  } catch (error) {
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
  if (typeof patch.title === 'string') cleanPatch.title = (patch.title.trim() || 'Untitled Scan').slice(0, 140);
  if (patch.colorMode) cleanPatch.colorMode = patch.colorMode;
  if (typeof patch.copies === 'number') cleanPatch.copies = Math.max(1, Math.min(50, Math.round(patch.copies)));
  if (typeof patch.language === 'string') cleanPatch.language = patch.language.slice(0, 60);
  if (typeof patch.extractedText === 'string') cleanPatch.extractedText = patch.extractedText.slice(0, 25000);
  if (patch.exportMode) cleanPatch.exportMode = patch.exportMode;
  if (typeof patch.fontSize === 'number') cleanPatch.fontSize = Math.max(8, Math.min(24, patch.fontSize));
  if (typeof patch.lineHeight === 'number') cleanPatch.lineHeight = Math.max(1.0, Math.min(2.5, patch.lineHeight));
  if (patch.textAlign) cleanPatch.textAlign = patch.textAlign;
  if (typeof patch.frontImageData === 'string') cleanPatch.frontImageData = patch.frontImageData.slice(0, 350000);
  if (typeof patch.pageCount === 'number') {
    cleanPatch.pageCount = Math.max(1, Math.min(30, Math.round(patch.pageCount)));
  }

  try {
    await updateDoc(doc(db, `users/${uid}/scans`, scanId), cleanPatch);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function upsertProjectJob(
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

  const now = Date.now();
  const boundedJob: Omit<ScanJob, 'createdAt' | 'updatedAt'> = {
    ...job,
    expiresAtMs: Math.max(now + 5000, Math.min(job.expiresAtMs, now + TWO_HOURS_MS - 10_000)),
  };
  const docRef = doc(db, `users/${boundedJob.ownerId}/scans`, boundedJob.id);
  const existingSnap = await getDoc(docRef);

  if (!existingSnap.exists()) {
    await createScanJob(boundedJob);
    if (pages && pages.length > 1) {
      await saveScanDocumentPages(boundedJob.ownerId, boundedJob.id, pages);
    }
    await upsertCachedScanLocally(boundedJob.ownerId, boundedJob as ScanJob, pages);
    return;
  }

  const existingData = existingSnap.data() as Partial<ScanJob>;
  if (
    boundedJob.scanType === 'nid' &&
    (boundedJob.backImageData || '') !== (existingData.backImageData || '')
  ) {
    await deleteDoc(docRef);
    await createScanJob(boundedJob);
    await upsertCachedScanLocally(boundedJob.ownerId, boundedJob as ScanJob);
    return;
  }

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

  if (pages) {
    await saveScanDocumentPages(boundedJob.ownerId, boundedJob.id, pages);
  }
  await upsertCachedScanLocally(boundedJob.ownerId, boundedJob as ScanJob, pages);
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
    const snap = await getDocs(q);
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
    const existingSnap = await getDocs(query(collection(db, path), where('ownerId', '==', uid), limit(50)));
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
        imageData: p.imageData.slice(0, 350000),
        extractedText: (p.extractedText || '').slice(0, 25000),
        language: (p.language || 'Auto-detected').slice(0, 60),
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
