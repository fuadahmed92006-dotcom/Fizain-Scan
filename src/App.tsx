import { useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, type User as FirebaseUser } from 'firebase/auth';
import { Camera, CreditCard, FileText, LogOut, Moon, RefreshCw, Sun, User, X } from 'lucide-react';
import type { ColorMode, ScanJob, WorkspaceMode } from './types';
import {
  auth,
  createScanJob,
  ensureUserProfile,
  saveScanDocumentPages,
  signInWithGoogle,
  signOutUser,
  subscribeUserScans,
  updateUserPreferences,
} from './lib/firebase';
import {
  getPendingSyncEntries,
  loadCachedScansLocally,
  loadWorkspaceState,
  removePendingSyncEntry,
  saveWorkspaceState,
} from './lib/localDraftStore';
import { ErrorBoundary } from './components/ErrorBoundary';
import { NidStudio } from './components/NidStudio';
import { DocumentStudio } from './components/DocumentStudio';
import { PassportStudio } from './components/PassportStudio';
import { SyncQueuePanel } from './components/SyncQueuePanel';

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
  const [cameraOpen, setCameraOpen] = useState<boolean>(() => Boolean(initialWorkspaceRef.current?.cameraOpen));
  const [colorMode, setColorMode] = useState<ColorMode>(() => initialWorkspaceRef.current?.colorMode ?? 'bw');
  const [colorSelected, setColorSelected] = useState<boolean>(
    () => Boolean(initialWorkspaceRef.current?.colorSelected)
  );
  const [scanType, setScanType] = useState<WorkspaceMode | null>(
    () => initialWorkspaceRef.current?.scanType ?? null
  );

  const [scans, setScans] = useState<ScanJob[]>([]);
  const [scansLoading, setScansLoading] = useState(false);
  const [editingJob, setEditingJob] = useState<ScanJob | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);

  const mergeWithLocalFallback = useCallback(async (uid: string, cloudItems: ScanJob[]) => {
    const now = Date.now();
    const pending = await getPendingSyncEntries(uid);
    const byId = new Map<string, ScanJob>();
    for (const item of cloudItems) {
      if (item.expiresAtMs > now) byId.set(item.id, item);
    }
    for (const entry of pending) {
      if (entry.expiresAtMs > now && !byId.has(entry.job.id)) {
        byId.set(entry.job.id, entry.job as ScanJob);
      }
    }
    const merged = Array.from(byId.values()).sort((a, b) => b.expiresAtMs - a.expiresAtMs);
    setScans(merged);
  }, []);

  const flushPendingSync = useCallback(async (uid: string) => {
    if (!navigator.onLine) return;
    const pending = await getPendingSyncEntries(uid);
    if (pending.length === 0) return;

    let syncedCount = 0;
    for (const entry of pending) {
      try {
        await createScanJob(entry.job);
        if (entry.pages && entry.pages.length > 1) {
          await saveScanDocumentPages(uid, entry.job.id, entry.pages);
        }
        await removePendingSyncEntry(uid, entry.job.id);
        syncedCount += 1;
      } catch {
        // Keep pending entry in 2h local store until network recovers
      }
    }
    if (syncedCount > 0) {
      setNotice(`Synced ${syncedCount} locally saved ${syncedCount === 1 ? 'scan' : 'scans'} back to your Google account.`);
    }
  }, []);

  useEffect(() => {
    saveWorkspaceState({
      cameraOpen,
      colorMode,
      colorSelected,
      scanType,
      editingJobId: editingJob?.id ?? null,
    });
  }, [cameraOpen, colorMode, colorSelected, scanType, editingJob?.id]);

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
      setUser(currentUser);
      setAuthReady(true);
      if (currentUser) {
        try {
          const profile = await ensureUserProfile(currentUser, {
            defaultColorMode: colorMode,
            darkMode,
          });
          if (!initialWorkspaceRef.current?.colorSelected) {
            setColorMode(profile.defaultColorMode);
          }
          setDarkMode(profile.darkMode);
        } catch {
          // Offline / network error during profile sync — keep local preferences & scans intact
        }
      } else {
        setScans([]);
      }
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    if (!authReady || !user) return;
    let active = true;
    setScansLoading(true);

    // Immediately show locally cached / pending 2h scans while Firestore connects or if offline
    void Promise.all([loadCachedScansLocally(user.uid), getPendingSyncEntries(user.uid)]).then(
      ([cached, pending]) => {
        if (!active) return;
        const now = Date.now();
        const combined = [...cached, ...pending.map((p) => p.job as ScanJob)].filter(
          (item) => item.expiresAtMs > now
        );
        if (combined.length > 0) {
          void mergeWithLocalFallback(user.uid, combined);
          setScansLoading(false);
        }
      }
    );

    void flushPendingSync(user.uid);
    const onOnline = () => {
      void flushPendingSync(user.uid);
    };
    window.addEventListener('online', onOnline);

    const unsub = subscribeUserScans(
      user.uid,
      (items) => {
        if (!active) return;
        void mergeWithLocalFallback(user.uid, items);
        setScansLoading(false);
      },
      (err) => {
        if (!active) return;
        setScansLoading(false);
        void loadCachedScansLocally(user.uid).then((cached) => {
          if (!active) return;
          void mergeWithLocalFallback(user.uid, cached);
        });
        setNotice('Network error — keeping your scans saved locally for 2 hours.');
        if (err.message.includes('PERMISSION_DENIED')) {
          setAuthError(err.message);
        }
      }
    );
    return () => {
      active = false;
      window.removeEventListener('online', onOnline);
      unsub();
    };
  }, [authReady, user, flushPendingSync, mergeWithLocalFallback]);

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

  const handleCameraIconClick = async () => {
    setNotice(null);
    setAuthError(null);
    if (!user) {
      try {
        await signInWithGoogle();
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg && !msg.includes('popup-closed-by-user')) {
          setAuthError(msg);
        }
      }
      setCameraOpen(true);
      return;
    }
    setCameraOpen((prev) => !prev);
  };

  const handleColorPick = (mode: ColorMode) => {
    setColorMode(mode);
    setColorSelected(true);
    if (user) {
      void updateUserPreferences(user.uid, { defaultColorMode: mode }).catch(() => {});
    }
  };

  const handleEditJob = (job: ScanJob) => {
    setEditingJob(job);
    setColorMode(job.colorMode);
    setColorSelected(true);
    setScanType(job.language.startsWith('Passport') ? 'passport' : job.scanType);
    setCameraOpen(true);
  };

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 transition-colors">
      {/* Minimalist Top Bar: Brand left + Dark Mode, Camera Icon, Login Icon top right */}
      <header className="sticky top-0 z-30 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border-b border-slate-200 dark:border-slate-800">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <span className="text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap shrink-0">
            Fizain Scan
          </span>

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
                    onClick={() => setCameraOpen(false)}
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
              /* Step 2: Choose NID, Document, or Passport Image */
              <section className="max-w-3xl mx-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-5">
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

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <button
                    type="button"
                    onClick={() => setScanType('nid')}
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
                    onClick={() => setScanType('document')}
                    className="p-5 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-blue-600 dark:hover:border-blue-500 text-left transition-colors space-y-2 cursor-pointer"
                  >
                    <FileText className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                    <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Document
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Clean background, preserve exact text in any language, edit & export A4 PDF.
                    </p>
                  </button>

                  <button
                    type="button"
                    onClick={() => setScanType('passport')}
                    className="p-5 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-blue-600 dark:hover:border-blue-500 text-left transition-colors space-y-2 cursor-pointer"
                  >
                    <User className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                    <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Passport Image
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Sky Blue, Blue, or White studio background, 1.77 × 2.17 in portrait & A4 copies.
                    </p>
                  </button>
                </div>
              </section>
            ) : (
              /* Active Scanner Workspace */
              <div className="space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-200/70 dark:bg-slate-800 rounded-xl">
                    <button
                      type="button"
                      onClick={() => {
                        setScanType('nid');
                        setEditingJob(null);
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
                        setScanType('document');
                        setEditingJob(null);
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
                    <button
                      type="button"
                      onClick={() => {
                        setScanType('passport');
                        setEditingJob(null);
                      }}
                      className={`min-h-[40px] px-4 py-2 text-xs font-medium rounded-lg transition-colors inline-flex items-center gap-2 whitespace-nowrap cursor-pointer ${
                        scanType === 'passport'
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      <User className="w-3.5 h-3.5" />
                      <span>Passport Image</span>
                    </button>
                  </div>

                  <div className="flex items-center gap-2">
                    {scanType !== 'passport' && (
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
                    )}

                    <button
                      type="button"
                      onClick={() => setCameraOpen(false)}
                      aria-label="Close scanner"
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
                    onClearEditing={() => setEditingJob(null)}
                    onExitScanner={() => setScanType(null)}
                    onSaved={(_id, code) =>
                      setNotice(`NID saved to your Google account (Ref ${code}) · Synced across devices for 2 hours.`)
                    }
                    onOfflineSaved={(job) => {
                      if (user) void mergeWithLocalFallback(user.uid, scans.concat(job));
                    }}
                  />
                ) : scanType === 'passport' ? (
                  <PassportStudio
                    user={user}
                    onRequestLogin={handleLoginClick}
                    editingJob={editingJob}
                    onClearEditing={() => setEditingJob(null)}
                    onExitScanner={() => setScanType(null)}
                    onSaved={(_id, code) =>
                      setNotice(`Passport sheet saved to your Google account (Ref ${code}) · Synced across devices for 2 hours.`)
                    }
                    onOfflineSaved={(job) => {
                      if (user) void mergeWithLocalFallback(user.uid, scans.concat(job));
                    }}
                  />
                ) : (
                  <DocumentStudio
                    user={user}
                    onRequestLogin={handleLoginClick}
                    colorMode={colorMode}
                    onColorModeChange={handleColorPick}
                    editingJob={editingJob}
                    onClearEditing={() => setEditingJob(null)}
                    onExitScanner={() => setScanType(null)}
                    onSaved={(_id, code) =>
                      setNotice(`Document saved to your Google account (Ref ${code}) · Synced across devices for 2 hours.`)
                    }
                    onOfflineSaved={(job) => {
                      if (user) void mergeWithLocalFallback(user.uid, scans.concat(job));
                    }}
                  />
                )}
              </div>
            )}
          </div>
        ) : null}

        {/* Synced 2-Hour Scans Queue (shown when signed in) */}
        {user && (scans.length > 0 || !cameraOpen) && (
          <SyncQueuePanel
            uid={user.uid}
            scans={scans}
            loading={scansLoading}
            onEditJob={handleEditJob}
            onStartNewScan={() => setCameraOpen(true)}
          />
        )}

        {/* Minimalist Empty Canvas when camera is closed and signed out */}
        {!cameraOpen && !user && (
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
