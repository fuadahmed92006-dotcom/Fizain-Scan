import { useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, type User as FirebaseUser } from 'firebase/auth';
import { ArrowLeft, Bell, BellOff, Camera, CreditCard, FileText, LogOut, Moon, RefreshCw, Sun, X } from 'lucide-react';
import type { ColorMode, ExportMode, ScanJob, TextAlignMode, WorkspaceMode } from './types';
import { consumeTopOverlayBackHandler, hasOverlayBackHandler } from './lib/backNavigation';
import {
  disableDevicePushNotifications,
  enableDevicePushNotifications,
  fetchPushServerConfigured,
  isPushOptedOutForUser,
  isWebPushSupported,
  subscribeForegroundPush,
  syncExistingPushRegistration,
} from './lib/webPush';
import {
  auth,
  ensureUserProfile,
  signInWithGoogle,
  signOutUser,
  subscribeUserScans,
  sweepExpiredProjects,
  updateUserPreferences,
  upsertProjectJob,
} from './lib/firebase';
import {
  claimLocalProjectsForUser,
  clearStudioDraft,
  enqueuePendingSync,
  getPendingSyncEntries,
  isScanDeleted,
  LOCAL_PROJECTS_UID,
  loadCachedScansLocally,
  loadStudioDraft,
  loadWorkspaceState,
  markScanDeleted,
  ONE_HOUR_MS,
  removePendingSyncEntry,
  saveWorkspaceState,
  upsertCachedScanLocally,
} from './lib/localDraftStore';
import { ErrorBoundary } from './components/ErrorBoundary';
import { NidStudio } from './components/NidStudio';
import { DocumentStudio } from './components/DocumentStudio';
import { SyncQueuePanel } from './components/SyncQueuePanel';

interface StoredNidSide {
  raw?: string;
  enhanced?: string;
}

interface StoredNidDraft {
  title?: string;
  colorMode?: ColorMode;
  copies?: number;
  front?: StoredNidSide | null;
  back?: StoredNidSide | null;
  pickupCode?: string;
  savedId?: string | null;
}

interface StoredDocumentPage {
  rawImage?: string;
  enhancedImage?: string | null;
  extractedText?: string;
  language?: string;
}

interface StoredDocumentDraft {
  pages?: StoredDocumentPage[];
  title?: string;
  colorMode?: ColorMode;
  exportMode?: ExportMode;
  fontSize?: number;
  lineHeight?: number;
  textAlign?: TextAlignMode;
  copies?: number;
  pickupCode?: string;
  savedId?: string | null;
}

function makePickupCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'FZ-';
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function FizainScanWorkspace() {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<FirebaseUser | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);

  const [darkMode, setDarkMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem('fizain_dark') === 'true';
    } catch {
      return false;
    }
  });

  const initialWorkspaceRef = useRef(loadWorkspaceState());
  // On page refresh, always land outside Camera Options so refreshed scans appear under Projects.
  const [cameraOpen, setCameraOpen] = useState<boolean>(false);
  const [colorMode, setColorMode] = useState<ColorMode>(() => initialWorkspaceRef.current?.colorMode ?? 'bw');
  const [colorSelected, setColorSelected] = useState<boolean>(false);
  const [scanType, setScanType] = useState<WorkspaceMode | null>(null);

  const [scans, setScans] = useState<ScanJob[]>([]);
  const [scansLoading, setScansLoading] = useState(false);
  const [editingJob, setEditingJob] = useState<ScanJob | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);

  const colorModeRef = useRef<ColorMode>(colorMode);
  colorModeRef.current = colorMode;
  const promotionPromiseRef = useRef<Promise<number> | null>(null);
  const studioSaveNowRef = useRef<(() => Promise<void>) | null>(null);
  const prevUidRef = useRef<string | null>(null);
  const hasResolvedAuthRef = useRef(false);
  const hasFirestoreSnapshotRef = useRef(false);
  const latestCloudScansRef = useRef<ScanJob[]>([]);
  const mergeSeqRef = useRef(0);
  const flushingUidsRef = useRef(new Set<string>());
  const lastPushedDepthRef = useRef(0);
  const ignorePopCountRef = useRef(0);
  const ignorePopResetTimerRef = useRef<number | null>(null);

  const mergeWithLocalFallback = useCallback(
    async (uid: string, cloudItems: ScanJob[], opts?: { fromFirestore?: boolean }) => {
      const seq = ++mergeSeqRef.current;
      const expectedUid = auth.currentUser?.uid ?? LOCAL_PROJECTS_UID;
      if (uid !== expectedUid) return;

      if (opts?.fromFirestore) {
        hasFirestoreSnapshotRef.current = true;
        latestCloudScansRef.current = cloudItems;
      }

      const baseItems =
        !opts?.fromFirestore && uid !== LOCAL_PROJECTS_UID && hasFirestoreSnapshotRef.current
          ? latestCloudScansRef.current
          : cloudItems;

      const now = Date.now();
      const pending = await getPendingSyncEntries(uid);
      if (seq !== mergeSeqRef.current) return;

      const byId = new Map<string, ScanJob>();
      for (const item of baseItems) {
        if (item.ownerId === uid && item.expiresAtMs > now && !isScanDeleted(uid, item.id)) {
          byId.set(item.id, item);
        }
      }
      // Pending local updates take precedence over stale cloud snapshots until flushed
      for (const entry of pending) {
        if (entry.job.ownerId === uid && entry.expiresAtMs > now && !isScanDeleted(uid, entry.job.id)) {
          byId.set(entry.job.id, entry.job as ScanJob);
        }
      }
      const merged = Array.from(byId.values()).sort((a, b) => b.expiresAtMs - a.expiresAtMs);
      if ((auth.currentUser?.uid ?? LOCAL_PROJECTS_UID) === uid) {
        setScans(merged);
      }
    },
    []
  );

  const refreshLocalProjects = useCallback(
    async (uid: string) => {
      const [cached, pending] = await Promise.all([
        loadCachedScansLocally(uid),
        getPendingSyncEntries(uid),
      ]);
      const now = Date.now();
      const combined = [...cached, ...pending.map((p) => p.job as ScanJob)].filter(
        (item) => item.expiresAtMs > now
      );
      await mergeWithLocalFallback(uid, combined);
    },
    [mergeWithLocalFallback]
  );

  const promoteDraftsToProjects = useCallback(
    async (preferredUid?: string | null): Promise<number> => {
      const targetUid = preferredUid || auth.currentUser?.uid || LOCAL_PROJECTS_UID;
      const now = Date.now();
      let promotedCount = 0;

      const nidDraft = await loadStudioDraft<StoredNidDraft>('nid', targetUid);
      if (nidDraft && nidDraft.expiresAtMs > now && (nidDraft.data.front || nidDraft.data.back)) {
        const d = nidDraft.data;
        const frontSrc = d.front?.enhanced || d.front?.raw || '';
        const backSrc = d.back?.enhanced || d.back?.raw || '';
        if (frontSrc || backSrc) {
          const id = d.savedId || `nid_${now}_${Math.random().toString(36).slice(2, 7)}`;
          const job: Omit<ScanJob, 'createdAt' | 'updatedAt'> = {
            id,
            ownerId: targetUid,
            title: (d.title || 'National ID Card').trim().slice(0, 140) || 'National ID Card',
            scanType: 'nid',
            colorMode: d.colorMode || colorModeRef.current,
            pickupCode: d.pickupCode || makePickupCode(),
            copies: Math.max(1, Math.min(50, Math.round(d.copies || 1))),
            paperSize: 'A4',
            language: 'ID Card',
            extractedText: '',
            exportMode: 'image',
            fontSize: 12,
            lineHeight: 1.4,
            textAlign: 'left',
            frontImageData: frontSrc || backSrc,
            backImageData: frontSrc ? backSrc : '',
            pageCount: 1,
            printStatus: 'ready',
            expiresAtMs: Math.min(nidDraft.expiresAtMs, now + ONE_HOUR_MS - 30_000),
          };
          await upsertCachedScanLocally(targetUid, job as ScanJob);
          await enqueuePendingSync(targetUid, job);
          await clearStudioDraft('nid', targetUid);
          promotedCount += 1;
        }
      }

      const docDraft = await loadStudioDraft<StoredDocumentDraft>('document', targetUid);
      if (
        docDraft &&
        docDraft.expiresAtMs > now &&
        Array.isArray(docDraft.data.pages) &&
        docDraft.data.pages.length > 0
      ) {
        const d = docDraft.data;
        const draftPages = d.pages ?? [];
        const validPages = draftPages
          .map((p) => ({
            imageData: p.enhancedImage || p.rawImage || '',
            extractedText: p.extractedText || '',
            language: (p.language || 'Auto-detected').slice(0, 60),
          }))
          .filter((p) => Boolean(p.imageData));
        if (validPages.length > 0) {
          const first = validPages[0];
          const combinedText = validPages
            .map((p) => p.extractedText.trim())
            .filter(Boolean)
            .join('\n\n---\n\n')
            .slice(0, 25000);
          const id = d.savedId || `doc_${now}_${Math.random().toString(36).slice(2, 7)}`;
          const job: Omit<ScanJob, 'createdAt' | 'updatedAt'> = {
            id,
            ownerId: targetUid,
            title: (d.title || 'Scanned Document').trim().slice(0, 140) || 'Scanned Document',
            scanType: 'document',
            colorMode: d.colorMode || colorModeRef.current,
            pickupCode: d.pickupCode || makePickupCode(),
            copies: Math.max(1, Math.min(50, Math.round(d.copies || 1))),
            paperSize: 'A4',
            language: first.language || 'Auto-detected',
            extractedText: validPages.length === 1 ? first.extractedText : combinedText,
            exportMode: d.exportMode || 'image',
            fontSize: Math.max(8, Math.min(24, Number(d.fontSize || 12))),
            lineHeight: Math.max(1.0, Math.min(2.5, Number(d.lineHeight || 1.5))),
            textAlign: d.textAlign || 'left',
            frontImageData: first.imageData,
            backImageData: '',
            pageCount: validPages.length,
            printStatus: 'ready',
            expiresAtMs: Math.min(docDraft.expiresAtMs, now + ONE_HOUR_MS - 30_000),
          };
          await upsertCachedScanLocally(targetUid, job as ScanJob, validPages);
          await enqueuePendingSync(targetUid, job, validPages);
          await clearStudioDraft('document', targetUid);
          promotedCount += 1;
        }
      }

      if (promotedCount > 0) {
        await refreshLocalProjects(targetUid);
      }
      return promotedCount;
    },
    [refreshLocalProjects]
  );

  const ensureDraftsPromoted = useCallback(
    async (preferredUid?: string | null): Promise<number> => {
      if (promotionPromiseRef.current) {
        await promotionPromiseRef.current;
      }
      const p = promoteDraftsToProjects(preferredUid);
      promotionPromiseRef.current = p;
      try {
        return await p;
      } finally {
        if (promotionPromiseRef.current === p) {
          promotionPromiseRef.current = null;
        }
      }
    },
    [promoteDraftsToProjects]
  );

  const flushPendingSync = useCallback(async (uid: string) => {
    if (!navigator.onLine || !uid || uid === LOCAL_PROJECTS_UID) return;
    if (flushingUidsRef.current.has(uid)) return;
    flushingUidsRef.current.add(uid);
    try {
      const pending = await getPendingSyncEntries(uid);
      if (pending.length === 0) return;

      let syncedCount = 0;
      for (const entry of pending) {
        try {
          await upsertProjectJob(entry.job, entry.pages);
          await removePendingSyncEntry(uid, entry.job.id);
          syncedCount += 1;
        } catch (err) {
          console.warn('Pending sync retry deferred:', err);
        }
      }
      if (syncedCount > 0) {
        setNotice(
          `Synced ${syncedCount} ${syncedCount === 1 ? 'project' : 'projects'} to your Google account.`
        );
      }
    } finally {
      flushingUidsRef.current.delete(uid);
    }
  }, []);

  useEffect(() => {
    saveWorkspaceState({
      cameraOpen: false,
      colorMode,
      colorSelected: false,
      scanType: null,
      editingJobId: null,
    });
  }, [colorMode]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    try {
      localStorage.setItem('fizain_dark', String(darkMode));
    } catch {
      // Ignore storage failures
    }
  }, [darkMode]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (currentUser) => {
      const nextUid = currentUser?.uid ?? null;
      const prevUid = prevUidRef.current;
      const uidChanged = hasResolvedAuthRef.current && nextUid !== prevUid;

      if (!hasResolvedAuthRef.current || nextUid !== prevUid) {
        // Strictly clear previous account's project list & edit selection before new account renders
        hasFirestoreSnapshotRef.current = false;
        latestCloudScansRef.current = [];
        setScans([]);
        setScansLoading(true);
        setEditingJob(null);
        setAccountMenuOpen(false);
        if (uidChanged && prevUid !== null) {
          // Account switch or logout: close any open scanner belonging to previous account
          setCameraOpen(false);
          setScanType(null);
          setColorSelected(false);
          setNotice(null);
        }
      }

      prevUidRef.current = nextUid;
      hasResolvedAuthRef.current = true;
      setUser(currentUser);
      setAuthReady(true);

      if (currentUser) {
        if (
          isWebPushSupported() &&
          Notification.permission === 'granted' &&
          !isPushOptedOutForUser(currentUser.uid)
        ) {
          void syncExistingPushRegistration(currentUser).then((active) => {
            if (auth.currentUser?.uid === currentUser.uid) {
              setPushEnabled(active);
            }
          });
        } else {
          setPushEnabled(false);
        }
        try {
          const profile = await ensureUserProfile(currentUser, {
            defaultColorMode: colorMode,
            darkMode,
          });
          if (auth.currentUser?.uid === currentUser.uid) {
            setColorMode(profile.defaultColorMode);
            setDarkMode(profile.darkMode);
          }
        } catch {
          // Offline / network error during profile sync — keep local preferences & projects intact
        }
      } else {
        setPushEnabled(false);
      }
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    if (!user) return;
    return subscribeForegroundPush((msg) => {
      setNotice(`${msg.title}: ${msg.body}`);
    });
  }, [user]);

  const userUid = user?.uid ?? null;

  // Load & subscribe projects (authenticated user -> real-time Firestore stream + Cloudflare R2 storage & 1-hour expiry sweep)
  useEffect(() => {
    if (!authReady) return;
    let active = true;
    hasFirestoreSnapshotRef.current = false;
    latestCloudScansRef.current = [];

    if (!userUid) {
      setScans([]);
      setScansLoading(true);
      void ensureDraftsPromoted(LOCAL_PROJECTS_UID)
        .then(() => refreshLocalProjects(LOCAL_PROJECTS_UID))
        .finally(() => {
          if (active) setScansLoading(false);
        });
      return () => {
        active = false;
      };
    }

    const uid = userUid;
    setScans([]);
    setScansLoading(true);

    // 1. Immediately attach Firestore real-time subscription so user's projects show right away after login
    const unsubFirestore = subscribeUserScans(
      uid,
      (items) => {
        if (!active || auth.currentUser?.uid !== uid) return;
        void mergeWithLocalFallback(uid, items, { fromFirestore: true });
        setScansLoading(false);
      },
      (err) => {
        if (!active || auth.currentUser?.uid !== uid) return;
        setScansLoading(false);
        void refreshLocalProjects(uid);
        setNotice('Network error — pending projects will sync to Cloudflare R2 & Firebase once reconnected (1-hour limit).');
        if (err.message.includes('PERMISSION_DENIED')) {
          setAuthError(err.message);
        }
      }
    );

    // 2. Sweep expired (>1h) projects & promote any local drafts to Firestore
    void (async () => {
      await sweepExpiredProjects(uid);
      if (!active || auth.currentUser?.uid !== uid) return;
      await ensureDraftsPromoted(uid);
      await claimLocalProjectsForUser(uid);
      if (!active || auth.currentUser?.uid !== uid) return;
      await refreshLocalProjects(uid);
      void flushPendingSync(uid);
    })();

    const triggerFlushAndSweep = () => {
      if (navigator.onLine && auth.currentUser?.uid === uid) {
        void flushPendingSync(uid);
        void sweepExpiredProjects(uid);
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        triggerFlushAndSweep();
      }
    };
    window.addEventListener('online', triggerFlushAndSweep);
    document.addEventListener('visibilitychange', onVisibilityChange);
    const syncTimer = window.setInterval(triggerFlushAndSweep, 20_000);

    return () => {
      active = false;
      window.removeEventListener('online', triggerFlushAndSweep);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.clearInterval(syncTimer);
      unsubFirestore();
    };
  }, [authReady, userUid, ensureDraftsPromoted, flushPendingSync, mergeWithLocalFallback, refreshLocalProjects]);

  const handleToggleDarkMode = () => {
    const next = !darkMode;
    setDarkMode(next);
    if (user) {
      void updateUserPreferences(user.uid, { darkMode: next }).catch(() => {});
    }
  };

  const handleLoginClick = async () => {
    setAuthError(null);
    if (user) {
      setAccountMenuOpen((prev) => !prev);
      return;
    }
    try {
      await signInWithGoogle();
      setNotice(null);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Google sign-in failed.');
    }
  };

  const handleSwitchAccount = async () => {
    setAuthError(null);
    setAccountMenuOpen(false);
    try {
      await signInWithGoogle();
      setNotice(null);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Could not switch Google account.');
    }
  };


  const handleTogglePushAlerts = async () => {
    if (!user || pushBusy) return;
    setAuthError(null);
    setAccountMenuOpen(false);
    setPushBusy(true);
    try {
      if (pushEnabled) {
        await disableDevicePushNotifications(user);
        setPushEnabled(false);
        setNotice('Cross-device scan alerts turned off for this device.');
      } else {
        await enableDevicePushNotifications(user);
        setPushEnabled(true);
        const serverReady = await fetchPushServerConfigured();
        setNotice(
          serverReady
            ? 'Cross-device scan alerts enabled on this device.'
            : 'Device alerts registered. Cross-device pushes start automatically when push credentials are active.'
        );
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Could not update scan notification setting.');
    } finally {
      setPushBusy(false);
    }
  };

  const handleSignOut = async () => {
    setAuthError(null);
    setAccountMenuOpen(false);
    try {
      await signOutUser();
      setNotice('Signed out.');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Sign out failed.');
    }
  };

  const flushActiveProjectInBackground = useCallback(() => {
    const targetUid = auth.currentUser?.uid ?? user?.uid ?? LOCAL_PROJECTS_UID;
    const saveTask = studioSaveNowRef.current
      ? studioSaveNowRef.current().catch(() => {})
      : Promise.resolve();
    void saveTask.then(async () => {
      const count = await ensureDraftsPromoted(targetUid);
      if (count > 0 && auth.currentUser?.uid) {
        void flushPendingSync(auth.currentUser.uid);
      }
      await refreshLocalProjects(targetUid);
    });
  }, [ensureDraftsPromoted, flushPendingSync, refreshLocalProjects, user?.uid]);

  const navDepth = !cameraOpen ? 0 : editingJob ? 1 : !colorSelected ? 1 : !scanType ? 2 : 3;

  useEffect(() => {
    if (typeof window === 'undefined' || !window.history) return;
    const prevDepth = lastPushedDepthRef.current;
    if (navDepth > prevDepth) {
      window.history.pushState({ fizainDepth: navDepth }, '');
      lastPushedDepthRef.current = navDepth;
    } else if (navDepth < prevDepth) {
      const delta = prevDepth - navDepth;
      lastPushedDepthRef.current = navDepth;
      const stateDepth = Number((window.history.state as { fizainDepth?: number } | null)?.fizainDepth || 0);
      const stepsBack = Math.min(delta, stateDepth);
      if (stepsBack > 0) {
        ignorePopCountRef.current += 1;
        if (ignorePopResetTimerRef.current) {
          window.clearTimeout(ignorePopResetTimerRef.current);
        }
        ignorePopResetTimerRef.current = window.setTimeout(() => {
          ignorePopCountRef.current = 0;
          ignorePopResetTimerRef.current = null;
        }, 160);
        window.history.go(-stepsBack);
      }
    }
  }, [navDepth]);

  const handleCloseCamera = useCallback(() => {
    flushActiveProjectInBackground();
    setEditingJob(null);
    setScanType(null);
    setColorSelected(false);
    setCameraOpen(false);
  }, [flushActiveProjectInBackground]);

  const handleTopLeftBack = useCallback(() => {
    if (scanType) {
      flushActiveProjectInBackground();
      if (editingJob) {
        setEditingJob(null);
        setScanType(null);
        setColorSelected(false);
        setCameraOpen(false);
      } else {
        setEditingJob(null);
        setScanType(null);
      }
    } else if (colorSelected) {
      setColorSelected(false);
    } else {
      setCameraOpen(false);
    }
  }, [scanType, editingJob, colorSelected, flushActiveProjectInBackground]);

  const handleLogoHomeClick = () => {
    setNotice(null);
    setAccountMenuOpen(false);
    if (!cameraOpen && !scanType && !editingJob) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    flushActiveProjectInBackground();
    setEditingJob(null);
    setScanType(null);
    setColorSelected(false);
    setCameraOpen(false);
  };

  useEffect(() => {
    const onPopState = (e: PopStateEvent) => {
      if (ignorePopCountRef.current > 0) {
        ignorePopCountRef.current -= 1;
        return;
      }
      if (hasOverlayBackHandler()) {
        consumeTopOverlayBackHandler();
        window.history.pushState({ fizainDepth: lastPushedDepthRef.current }, '');
        return;
      }
      if (lastPushedDepthRef.current === 0) return;

      const rawStateDepth = (e.state as { fizainDepth?: number } | null)?.fizainDepth;
      const targetDepth =
        typeof rawStateDepth === 'number'
          ? Math.max(0, Math.min(lastPushedDepthRef.current - 1, rawStateDepth))
          : Math.max(0, lastPushedDepthRef.current - 1);

      lastPushedDepthRef.current = targetDepth;
      if (scanType) {
        flushActiveProjectInBackground();
      }
      if (targetDepth <= 0) {
        setEditingJob(null);
        setScanType(null);
        setColorSelected(false);
        setCameraOpen(false);
      } else if (targetDepth === 1) {
        setEditingJob(null);
        setScanType(null);
        setColorSelected(false);
        setCameraOpen(true);
      } else {
        setEditingJob(null);
        setScanType(null);
        setColorSelected(true);
        setCameraOpen(true);
      }
    };

    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [scanType, flushActiveProjectInBackground]);

  const openFreshCameraOptions = () => {
    const targetUid = auth.currentUser?.uid ?? user?.uid ?? LOCAL_PROJECTS_UID;
    if (scanType) {
      flushActiveProjectInBackground();
    }
    void clearStudioDraft('nid', targetUid);
    void clearStudioDraft('document', targetUid);
    setEditingJob(null);
    setScanType(null);
    setColorSelected(false);
    setCameraOpen(true);
  };

  const handleCameraIconClick = async () => {
    setNotice(null);
    setAuthError(null);
    if (cameraOpen) {
      handleCloseCamera();
      return;
    }
    if (!user) {
      try {
        await signInWithGoogle();
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg && !msg.includes('popup-closed-by-user')) {
          setAuthError(msg);
        }
      }
    }
    openFreshCameraOptions();
  };

  const handleColorPick = (mode: ColorMode) => {
    setColorMode(mode);
    setColorSelected(true);
    if (user) {
      void updateUserPreferences(user.uid, { defaultColorMode: mode }).catch(() => {});
    }
  };

  const handleEditJob = (job: ScanJob) => {
    const targetUid = user?.uid ?? LOCAL_PROJECTS_UID;
    void clearStudioDraft(job.scanType, targetUid);
    setEditingJob(job);
    setColorMode(job.colorMode);
    setColorSelected(true);
    setScanType(job.scanType);
    setCameraOpen(true);
  };

  const activeUid = user?.uid ?? LOCAL_PROJECTS_UID;

  const handleRegisterSaveNow = useCallback((fn: (() => Promise<void>) | null) => {
    studioSaveNowRef.current = fn;
  }, []);

  const handleOfflineSaved = useCallback(() => {
    void refreshLocalProjects(auth.currentUser?.uid ?? LOCAL_PROJECTS_UID);
  }, [refreshLocalProjects]);

  const handleClearEditing = useCallback(() => {
    setEditingJob(null);
  }, []);

  const handleProjectDeleted = useCallback((scanId: string) => {
    const uid = auth.currentUser?.uid ?? LOCAL_PROJECTS_UID;
    markScanDeleted(uid, scanId);
    latestCloudScansRef.current = latestCloudScansRef.current.filter((s) => s.id !== scanId);
    setScans((prev) => prev.filter((s) => s.id !== scanId));
    setEditingJob((prev) => (prev?.id === scanId ? null : prev));
  }, []);

  const handleNidSaved = useCallback((_id: string, code: string) => {
    setNotice(`NID project saved to Firebase & R2 (Ref ${code}) · Auto-deletes after 1 hour.`);
  }, []);

  const handleDocSaved = useCallback((_id: string, code: string) => {
    setNotice(`Document project saved to Firebase & R2 (Ref ${code}) · Auto-deletes after 1 hour.`);
  }, []);

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 transition-colors">
      {/* Minimalist Top Bar: Brand left + Dark Mode, Camera Icon, Login Icon top right */}
      <header className="sticky top-0 z-30 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border-b border-slate-200 dark:border-slate-800">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            {cameraOpen && (
              <button
                type="button"
                onClick={handleTopLeftBack}
                aria-label="Save project and go back"
                title="Save project and go back"
                className="min-h-[40px] px-3 inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs sm:text-sm font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer shrink-0"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>Back</span>
              </button>
            )}

            <button
              type="button"
              onClick={handleLogoHomeClick}
              title={cameraOpen ? 'Save project & go to Home' : 'Fizain Scan Home'}
              className="text-left text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100 hover:text-blue-600 dark:hover:text-blue-400 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Fizain Scan
            </button>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleToggleDarkMode}
              aria-label={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
              title={darkMode ? 'Light mode' : 'Dark mode'}
              className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              {darkMode ? <Sun className="w-5 h-5" /> : <Moon className="w-5 h-5" />}
            </button>

            <button
              type="button"
              onClick={() => void handleCameraIconClick()}
              aria-label="Open camera scanner options"
              title="Scan with camera"
              className={`min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-xl border transition-colors cursor-pointer ${
                cameraOpen
                  ? 'bg-blue-600 border-blue-600 text-white'
                  : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Camera className="w-5 h-5" />
            </button>

            <div className="relative">
              <button
                type="button"
                onClick={() => void handleLoginClick()}
                aria-label={user ? `Google account (${user.email ?? 'Signed in'})` : 'Log In'}
                title={user ? `Signed in as ${user.displayName || user.email}` : 'Log In with Google'}
                className={`min-h-[44px] inline-flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors overflow-hidden cursor-pointer ${
                  user ? 'min-w-[44px] px-2' : 'px-3.5 text-xs sm:text-sm font-semibold whitespace-nowrap'
                }`}
              >
                {user?.photoURL ? (
                  <img
                    src={user.photoURL}
                    alt={user.displayName || 'User'}
                    referrerPolicy="no-referrer"
                    className="w-6 h-6 rounded-full object-cover"
                  />
                ) : user ? (
                  <span className="text-xs font-semibold px-1 max-w-[90px] truncate">
                    {user.displayName?.split(' ')[0] || 'Account'}
                  </span>
                ) : (
                  <span>Log In</span>
                )}
              </button>

              {user && accountMenuOpen && (
                <div className="absolute right-0 mt-2 w-56 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-lg py-1.5 z-50">
                  <div className="px-3.5 py-2 border-b border-slate-100 dark:border-slate-800">
                    <p className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {user.displayName || 'Google Account'}
                    </p>
                    {user.email && (
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                        {user.email}
                      </p>
                    )}
                  </div>
                  {isWebPushSupported() && (
                    <button
                      type="button"
                      disabled={pushBusy}
                      onClick={() => void handleTogglePushAlerts()}
                      className="w-full px-3.5 py-2 text-left text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-2 cursor-pointer disabled:opacity-60"
                    >
                      {pushEnabled ? (
                        <Bell className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <BellOff className="w-3.5 h-3.5 text-slate-400" />
                      )}
                      <span>{pushEnabled ? 'Scan Alerts: On' : 'Enable Scan Alerts'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleSwitchAccount()}
                    className="w-full px-3.5 py-2 text-left text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-2 cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Switch Google Account</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSignOut()}
                    className="w-full px-3.5 py-2 text-left text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 inline-flex items-center gap-2 cursor-pointer"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>Log Out</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-8 space-y-6">
        {authError && (
          <div className="p-3.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
            {authError}
          </div>
        )}

        {notice && (
          <div className="p-3.5 rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-900 text-xs text-blue-800 dark:text-blue-200 flex items-center justify-between gap-3">
            <span>{notice}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label="Dismiss notice"
              className="text-blue-600 dark:text-blue-300 hover:opacity-75 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {cameraOpen ? (
          <div className="space-y-6">
            {/* Step 1: Choose Color or Black & White */}
            {!colorSelected && !editingJob ? (
              <section className="max-w-xl mx-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-5">
                <div className="flex items-center justify-between">
                  <div>
                    <h1 className="text-lg font-bold text-slate-900 dark:text-slate-100">
                      Select Document Color Type
                    </h1>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      Choose how your scanned output will be saved into A4 PDF.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleCloseCamera}
                    aria-label="Close scanner options"
                    className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => handleColorPick('color')}
                    className="p-4 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-blue-600 dark:hover:border-blue-500 text-left transition-colors space-y-1 cursor-pointer"
                  >
                    <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">Color</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Full color photos, stamps, and ink with cleaned white background.
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleColorPick('bw')}
                    className="p-4 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-blue-600 dark:hover:border-blue-500 text-left transition-colors space-y-1 cursor-pointer"
                  >
                    <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">Black & White</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Crisp monochrome photostat contrast on clean white A4 paper.
                    </p>
                  </button>
                </div>
              </section>
            ) : !scanType ? (
              /* Step 2: Choose NID or Document */
              <section className="max-w-xl mx-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-5">
                <div className="flex items-center justify-between">
                  <div>
                    <h1 className="text-lg font-bold text-slate-900 dark:text-slate-100">
                      Choose Scan Option
                    </h1>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      Output: {colorMode === 'bw' ? 'Black & White' : 'Color'} · A4 PDF
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setColorSelected(false)}
                    className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                  >
                    Change Color
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      void clearStudioDraft('nid', activeUid);
                      setScanType('nid');
                    }}
                    className="p-5 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-blue-600 dark:hover:border-blue-500 text-left transition-colors space-y-2 cursor-pointer"
                  >
                    <CreditCard className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                    <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      NID (Front & Back)
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Scan both sides, auto-crop, and align vertically on one A4 PDF page.
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      void clearStudioDraft('document', activeUid);
                      setScanType('document');
                    }}
                    className="p-5 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-blue-600 dark:hover:border-blue-500 text-left transition-colors space-y-2 cursor-pointer"
                  >
                    <FileText className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                    <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Document
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Clean background, remove dust and stains, and export crisp A4 PDF.
                    </p>
                  </button>
                </div>
              </section>
            ) : (
              /* Active Scanner / Project Workspace */
              <div className="space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-200/70 dark:bg-slate-800 rounded-xl">
                    <button
                      type="button"
                      onClick={() => {
                        if (scanType === 'nid') return;
                        flushActiveProjectInBackground();
                        void clearStudioDraft('nid', activeUid);
                        setEditingJob(null);
                        setScanType('nid');
                      }}
                      className={`min-h-[40px] px-4 py-2 text-xs font-medium rounded-lg transition-colors inline-flex items-center gap-2 whitespace-nowrap cursor-pointer ${
                        scanType === 'nid'
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      <CreditCard className="w-3.5 h-3.5" />
                      <span>NID</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (scanType === 'document') return;
                        flushActiveProjectInBackground();
                        void clearStudioDraft('document', activeUid);
                        setEditingJob(null);
                        setScanType('document');
                      }}
                      className={`min-h-[40px] px-4 py-2 text-xs font-medium rounded-lg transition-colors inline-flex items-center gap-2 whitespace-nowrap cursor-pointer ${
                        scanType === 'document'
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      <FileText className="w-3.5 h-3.5" />
                      <span>Document</span>
                    </button>
                  </div>

                  <div className="flex items-center gap-2">
                    <div className="flex items-center gap-1 p-1 bg-slate-200/70 dark:bg-slate-800 rounded-xl">
                      <button
                        type="button"
                        onClick={() => handleColorPick('color')}
                        className={`min-h-[36px] px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                          colorMode === 'color'
                            ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                            : 'text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        Color
                      </button>
                      <button
                        type="button"
                        onClick={() => handleColorPick('bw')}
                        className={`min-h-[36px] px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                          colorMode === 'bw'
                            ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                            : 'text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        Black & White
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={handleCloseCamera}
                      aria-label="Close scanner and save to Projects"
                      className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {scanType === 'nid' ? (
                  <NidStudio
                    user={user}
                    onRequestLogin={handleLoginClick}
                    colorMode={colorMode}
                    onColorModeChange={handleColorPick}
                    editingJob={editingJob}
                    onClearEditing={handleClearEditing}
                    onRegisterSaveNow={handleRegisterSaveNow}
                    onExitScanner={handleTopLeftBack}
                    onSaved={handleNidSaved}
                    onOfflineSaved={handleOfflineSaved}
                  />
                ) : (
                  <DocumentStudio
                    user={user}
                    onRequestLogin={handleLoginClick}
                    colorMode={colorMode}
                    onColorModeChange={handleColorPick}
                    editingJob={editingJob}
                    onClearEditing={handleClearEditing}
                    onRegisterSaveNow={handleRegisterSaveNow}
                    onExitScanner={handleTopLeftBack}
                    onSaved={handleDocSaved}
                    onOfflineSaved={handleOfflineSaved}
                  />
                )}
              </div>
            )}
          </div>
        ) : null}

        {/* Saved 1-Hour Projects (synced in real time via Firebase & R2 image storage) */}
        {(user || scans.length > 0) && (scans.length > 0 || !cameraOpen) && (
          <SyncQueuePanel
            uid={activeUid}
            isSignedIn={Boolean(user)}
            scans={scans}
            loading={scansLoading}
            onEditJob={handleEditJob}
            onStartNewScan={openFreshCameraOptions}
            onProjectsChanged={() => void refreshLocalProjects(activeUid)}
            onProjectDeleted={handleProjectDeleted}
          />
        )}

        {/* Minimalist Empty Canvas when camera is closed, signed out, and no projects */}
        {!cameraOpen && !user && scans.length === 0 && (
          <div className="min-h-[55vh] flex flex-col items-center justify-center text-center gap-3">
            <button
              type="button"
              onClick={() => void handleCameraIconClick()}
              aria-label="Open camera scanner"
              className="w-14 h-14 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 flex items-center justify-center hover:border-blue-600 dark:hover:border-blue-500 transition-colors cursor-pointer"
            >
              <Camera className="w-6 h-6" />
            </button>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              Tap the camera icon to scan
            </p>
          </div>
        )}
      </main>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <FizainScanWorkspace />
    </ErrorBoundary>
  );
}
