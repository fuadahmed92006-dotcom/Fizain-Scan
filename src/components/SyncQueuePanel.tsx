import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, FolderOpen, Loader2, Printer, Share2, Trash2, X } from 'lucide-react';
import type { ScanJob } from '../types';
import {
  auth,
  deleteScanJob,
  getScanDocumentPages,
  markScanAsPrinted,
} from '../lib/firebase';
import { pushOverlayBackHandler } from '../lib/backNavigation';
import { loadJobPageScales } from '../lib/localDraftStore';
import { generateDocumentA4Pdf, generateNidA4Pdf } from '../lib/pdfGenerator';
import { notifyScanDevices } from '../lib/webPush';
import { ScanImage } from './ScanImage';

interface SyncQueuePanelProps {
  uid: string;
  isSignedIn: boolean;
  scans: ScanJob[];
  loading: boolean;
  onEditJob: (job: ScanJob) => void;
  onStartNewScan: () => void;
  onProjectsChanged?: () => void;
  onProjectDeleted?: (scanId: string) => void;
}

function formatRemaining(expiresAtMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((expiresAtMs - nowMs) / 1000));
  const hrs = Math.floor(diffSec / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  return `${hrs}h ${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
}

export function SyncQueuePanel({
  uid,
  isSignedIn,
  scans,
  loading,
  onEditJob,
  onStartNewScan,
  onProjectsChanged,
  onProjectDeleted,
}: SyncQueuePanelProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [filter, setFilter] = useState<'all' | 'ready' | 'printed'>('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteJob, setConfirmDeleteJob] = useState<ScanJob | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const expiringIdsRef = useRef(new Set<string>());

  useEffect(() => {
    setFeedback(null);
    setConfirmDeleteJob(null);
  }, [uid]);

  useEffect(() => {
    if (!confirmDeleteJob) return;
    const removeBack = pushOverlayBackHandler(() => setConfirmDeleteJob(null));
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setConfirmDeleteJob(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      removeBack();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [confirmDeleteJob]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNowMs(current);
      // Delete any project whose 1-hour TTL has elapsed from both Firebase and Cloudflare R2 (once per expired ID)
      for (const item of scans) {
        if (item.expiresAtMs <= current && item.ownerId === uid && !expiringIdsRef.current.has(item.id)) {
          expiringIdsRef.current.add(item.id);
          onProjectDeleted?.(item.id);
          void deleteScanJob(uid, item.id, { pageCount: item.pageCount })
            .then(() => onProjectsChanged?.())
            .catch(() => {})
            .finally(() => {
              expiringIdsRef.current.delete(item.id);
            });
        }
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [scans, uid, onProjectsChanged, onProjectDeleted]);

  const buildPdf = async (job: ScanJob) => {
    if (job.scanType === 'nid') {
      return generateNidA4Pdf({
        title: job.title,
        frontImageData: job.frontImageData,
        backImageData: job.backImageData,
        colorMode: job.colorMode,
        pickupCode: job.pickupCode,
      });
    }
    const savedScales = loadJobPageScales(job.id);
    if ((job.pageCount ?? 1) > 1) {
      const syncedPages = await getScanDocumentPages(uid, job.id);
      if (syncedPages.length > 0) {
        return generateDocumentA4Pdf({
          title: job.title,
          pages: syncedPages.map((p, idx) => ({
            imageData: p.imageData,
            extractedText: p.extractedText,
            pageScale: savedScales?.[idx] ?? 100,
          })),
          exportMode: job.exportMode,
          fontSize: job.fontSize,
          lineHeight: job.lineHeight,
          textAlign: job.textAlign,
          colorMode: job.colorMode,
          pickupCode: job.pickupCode,
        });
      }
    }
    return generateDocumentA4Pdf({
      title: job.title,
      imageData: job.frontImageData,
      extractedText: job.extractedText,
      exportMode: job.exportMode,
      fontSize: job.fontSize,
      lineHeight: job.lineHeight,
      textAlign: job.textAlign,
      colorMode: job.colorMode,
      pickupCode: job.pickupCode,
      pageScale: savedScales?.[0] ?? 100,
    });
  };

  const handleDownload = async (job: ScanJob) => {
    setBusyId(job.id);
    setFeedback(null);
    try {
      const pdf = await buildPdf(job);
      const url = URL.createObjectURL(pdf.blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = pdf.filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setFeedback(`Downloaded ${pdf.filename}.`);
    } finally {
      setBusyId(null);
    }
  };

  const handleShare = async (job: ScanJob) => {
    setBusyId(job.id);
    setFeedback(null);
    try {
      const pdf = await buildPdf(job);
      const file = new File([pdf.blob], pdf.filename, { type: 'application/pdf' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          title: job.title,
          text: `Pickup Code ${job.pickupCode} · ${job.copies} ${job.copies === 1 ? 'copy' : 'copies'} · A4 ${job.colorMode === 'bw' ? 'B&W' : 'Color'}`,
          files: [file],
        });
      } else if (navigator.clipboard) {
        await navigator.clipboard.writeText(
          `${job.title} | Ref: ${job.pickupCode} | ${job.copies} copies | A4 ${job.colorMode === 'bw' ? 'Black & White' : 'Color'}`
        );
        setFeedback(`Copied pickup reference ${job.pickupCode} to clipboard.`);
      }
    } catch {
      // Cancelled share
    } finally {
      setBusyId(null);
    }
  };

  const handlePrintNow = async (job: ScanJob) => {
    setBusyId(job.id);
    try {
      const pdf = await buildPdf(job);
      const url = URL.createObjectURL(pdf.blob);
      const iframe = document.createElement('iframe');
      iframe.style.display = 'none';
      iframe.src = url;
      document.body.appendChild(iframe);
      iframe.onload = () => {
        iframe.contentWindow?.focus();
        iframe.contentWindow?.print();
        window.setTimeout(() => {
          iframe.remove();
          URL.revokeObjectURL(url);
        }, 60000);
      };
    } finally {
      setBusyId(null);
    }
  };

  const handleMarkPrinted = async (job: ScanJob) => {
    setBusyId(job.id);
    try {
      await markScanAsPrinted(uid, job.id);
      onProjectsChanged?.();
      setFeedback(`Marked ${job.title} (${job.pickupCode}) as printed.`);
      if (isSignedIn) {
        void notifyScanDevices(auth.currentUser, {
          title: 'Scan Marked Printed',
          body: `${job.title} (Ref ${job.pickupCode}) was printed.`,
          scanId: job.id,
          eventType: 'printed',
          pickupCode: job.pickupCode,
        });
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmDelete = () => {
    const job = confirmDeleteJob;
    if (!job) return;
    setConfirmDeleteJob(null);
    // Remove optimistically in 0ms so the UI is instant and never shows deleted projects
    onProjectDeleted?.(job.id);
    setFeedback(`Deleted "${job.title}" from Projects.`);
    void deleteScanJob(uid, job.id, { pageCount: job.pageCount })
      .then(() => {
        onProjectsChanged?.();
      })
      .catch((err) => {
        setFeedback(
          err instanceof Error
            ? `Delete error for "${job.title}": ${err.message}`
            : `Could not finish deleting "${job.title}".`
        );
      });
  };

  const activeScans = scans.filter((s) => s.expiresAtMs > nowMs);
  const filtered = activeScans.filter((s) => (filter === 'all' ? true : s.printStatus === filter));

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden">
      {confirmDeleteJob && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
          onClick={() => setConfirmDeleteJob(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-project-title"
            className="w-full max-w-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xl p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-red-50 dark:bg-red-950/50 text-red-600 dark:text-red-400 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h3
                    id="delete-project-title"
                    className="text-sm font-semibold text-slate-900 dark:text-slate-100"
                  >
                    Delete project?
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                    {confirmDeleteJob.title} · Ref {confirmDeleteJob.pickupCode}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setConfirmDeleteJob(null)}
                aria-label="Close confirmation"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              This will permanently remove <span className="font-semibold text-slate-900 dark:text-slate-100">{confirmDeleteJob.title}</span> and its scanned images from Firebase and Cloudflare R2. This action cannot be undone.
            </p>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setConfirmDeleteJob(null)}
                className="min-h-[40px] px-4 py-2 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                className="min-h-[40px] px-4 py-2 text-xs font-semibold rounded-xl bg-red-600 text-white hover:bg-red-700 transition-colors inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Delete Project</span>
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="p-5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            Projects
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {isSignedIn
              ? 'Synced in real time on Firebase & images stored in Cloudflare R2 · Auto-deletes after 1 hour'
              : 'Sign in with Google to sync projects in real time on Firebase & store images in Cloudflare R2'}
          </p>
        </div>

        <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
          {(['all', 'ready', 'printed'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setFilter(tab)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                filter === tab
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              {tab === 'all' ? 'Projects' : tab === 'ready' ? 'Scanned Documents' : 'Printed'}
            </button>
          ))}
        </div>
      </div>

      {feedback && (
        <div className="px-5 py-2.5 text-xs text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800">
          {feedback}
        </div>
      )}

      {loading ? (
        <div className="p-10 flex items-center justify-center gap-2 text-sm text-slate-500 dark:text-slate-400">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>Loading saved projects...</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="p-12 text-center space-y-3">
          <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
            {filter === 'all' ? 'No active projects right now.' : `No ${filter} projects right now.`}
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
            Scan an NID card or document — once saved, it stays in Projects and Cloudflare R2 for 1 hour so you can reopen and continue anytime.
          </p>
          <button
            type="button"
            onClick={onStartNewScan}
            className="mt-2 px-4 py-2 text-xs font-semibold rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-colors cursor-pointer"
          >
            Scan a Document
          </button>
        </div>
      ) : (
        <div className="divide-y divide-slate-200 dark:divide-slate-800">
          {filtered.map((job) => (
            <div
              key={job.id}
              className="p-4 sm:p-5 flex flex-col md:flex-row md:items-center justify-between gap-4 hover:bg-slate-50/70 dark:hover:bg-slate-800/30 transition-colors"
            >
              <div className="flex items-start gap-3 sm:gap-4 min-w-0">
                <ScanImage
                  src={job.frontImageData}
                  fallbackSrc={job.backImageData}
                  alt={job.title}
                  fallbackKind={job.scanType === 'nid' ? 'nid' : 'document'}
                  className="w-14 h-[72px] sm:w-16 sm:h-[82px] object-contain rounded-lg border border-slate-200 dark:border-slate-700 bg-white shrink-0 p-0.5"
                />
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {job.title}
                    </h3>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                    <span>
                      {job.scanType === 'nid'
                        ? job.backImageData
                          ? 'NID Front & Back'
                          : 'NID Front (Back pending)'
                        : (job.pageCount ?? 1) > 1
                          ? `A4 Document · ${job.pageCount} pages`
                          : 'A4 Document'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{job.colorMode === 'bw' ? 'Black & White' : 'Color'}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">
                      {job.copies} {job.copies === 1 ? 'copy' : 'copies'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono font-medium text-slate-700 dark:text-slate-200">
                      Ref {job.pickupCode}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 text-xs">
                    <span
                      className={
                        job.printStatus === 'printed'
                          ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                          : 'text-blue-600 dark:text-blue-400 font-medium'
                      }
                    >
                      {job.printStatus === 'printed' ? 'Printed' : 'Project Ready'}
                    </span>
                    <span aria-hidden="true" className="text-slate-400">
                      ·
                    </span>
                    <span className="font-mono tabular-nums text-amber-600 dark:text-amber-400">
                      Deletes in {formatRemaining(job.expiresAtMs, nowMs)}
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 min-w-0 md:shrink-0">
                <button
                  type="button"
                  disabled={busyId === job.id}
                  onClick={() => onEditJob(job)}
                  className="min-h-[40px] px-3 py-2 text-xs font-medium rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50/70 dark:bg-blue-950/30 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/50 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  <span>Open Project</span>
                </button>

                <button
                  type="button"
                  disabled={busyId === job.id}
                  onClick={() => void handleDownload(job)}
                  className="min-h-[40px] px-3 py-2 text-xs font-medium rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90 transition-opacity inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>PDF</span>
                </button>

                <button
                  type="button"
                  disabled={busyId === job.id}
                  onClick={() => void handlePrintNow(job)}
                  className="min-h-[40px] px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print</span>
                </button>

                <button
                  type="button"
                  disabled={busyId === job.id}
                  onClick={() => void handleShare(job)}
                  aria-label="Share PDF"
                  className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                >
                  <Share2 className="w-3.5 h-3.5" />
                </button>

                {job.printStatus !== 'printed' && (
                  <button
                    type="button"
                    disabled={busyId === job.id}
                    onClick={() => void handleMarkPrinted(job)}
                    className="min-h-[40px] px-3 py-2 text-xs font-medium rounded-lg border border-emerald-200 dark:border-emerald-900 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/50 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Mark Printed</span>
                  </button>
                )}

                <button
                  type="button"
                  disabled={busyId === job.id}
                  onClick={() => setConfirmDeleteJob(job)}
                  aria-label="Delete scan"
                  className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
