import { useEffect, useState } from 'react';
import { CheckCircle2, Download, Edit3, Loader2, Printer, Share2, Trash2 } from 'lucide-react';
import type { ScanJob } from '../types';
import { deleteScanJob, getScanDocumentPages, markScanAsPrinted } from '../lib/firebase';
import { generateDocumentA4Pdf, generateNidA4Pdf, generatePassportA4Pdf } from '../lib/pdfGenerator';

interface SyncQueuePanelProps {
  uid: string;
  scans: ScanJob[];
  loading: boolean;
  onEditJob: (job: ScanJob) => void;
  onStartNewScan: () => void;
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
  scans,
  loading,
  onEditJob,
  onStartNewScan,
}: SyncQueuePanelProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [filter, setFilter] = useState<'all' | 'ready' | 'printed'>('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNowMs(current);
      // Clean up any scan whose 2-hour TTL just elapsed
      for (const item of scans) {
        if (item.expiresAtMs <= current) {
          void deleteScanJob(uid, item.id).catch(() => {});
        }
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [scans, uid]);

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
    if (job.language.startsWith('Passport') && job.backImageData) {
      const lower = job.language.toLowerCase();
      const sizeId = lower.includes('35x45')
        ? '35x45'
        : lower.includes('51x51')
          ? '51x51'
          : '45x55';
      return generatePassportA4Pdf({
        title: job.title,
        passportImageData: job.backImageData,
        copies: job.copies || 8,
        sizeId,
        showBorders: !lower.includes('noborder'),
      });
    }
    if ((job.pageCount ?? 1) > 1) {
      const syncedPages = await getScanDocumentPages(uid, job.id);
      if (syncedPages.length > 0) {
        return generateDocumentA4Pdf({
          title: job.title,
          pages: syncedPages.map((p) => ({
            imageData: p.imageData,
            extractedText: p.extractedText,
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
      setFeedback(`Marked ${job.title} (${job.pickupCode}) as printed.`);
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (job: ScanJob) => {
    setBusyId(job.id);
    try {
      await deleteScanJob(uid, job.id);
      setFeedback(`Removed ${job.title} from synced queue.`);
    } finally {
      setBusyId(null);
    }
  };

  const activeScans = scans.filter((s) => s.expiresAtMs > nowMs);
  const filtered = activeScans.filter((s) => (filter === 'all' ? true : s.printStatus === filter));

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden">
      <div className="p-5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            Synced Print Queue
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Automatically synced across all devices logged into your Google account · Auto-deletes after 2 hours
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
              {tab === 'all' ? 'All Scans' : tab === 'ready' ? 'Scanned Documents' : 'Printed'}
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
          <span>Syncing saved documents...</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="p-12 text-center space-y-3">
          <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
            {filter === 'all' ? 'No active scans in your 2-hour cloud queue.' : `No ${filter} print jobs right now.`}
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
            Scan an NID card or plain paper document, save it to your Google account, and open Fizain Scan on any print counter device to download or print.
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
              <div className="flex items-start gap-4 min-w-0">
                <img
                  src={job.frontImageData}
                  alt={job.title}
                  referrerPolicy="no-referrer"
                  className="w-14 h-18 object-cover rounded-lg border border-slate-200 dark:border-slate-700 bg-white shrink-0"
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
                        ? 'NID Front & Back'
                        : job.language.startsWith('Passport')
                          ? job.language.includes('35x45')
                            ? 'Passport Photo (35×45 mm)'
                            : job.language.includes('51x51')
                              ? 'Passport Photo (2×2 in)'
                              : 'Passport Photo (1.77×2.17 in)'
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
                      {job.printStatus === 'printed' ? 'Printed' : 'Scanned Document'}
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

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {job.printStatus !== 'printed' && (
                  <button
                    type="button"
                    disabled={busyId === job.id}
                    onClick={() => onEditJob(job)}
                    className="min-h-[40px] px-3 py-2 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                    <span>Edit</span>
                  </button>
                )}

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
                  onClick={() => void handleDelete(job)}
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
