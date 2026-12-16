import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Camera,
  Check,
  Contrast,
  Crop,
  Loader2,
  Palette,
  RotateCw,
  X,
} from 'lucide-react';
import type { ColorMode } from '../types';

interface ScanReviewModalProps {
  side: 'front' | 'back';
  hasOtherSide: boolean;
  imageUrl: string;
  colorMode: ColorMode;
  verifying?: boolean;
  busy?: boolean;
  onRetake: () => void;
  onCrop: () => void;
  onRotate: () => void;
  onToggleColorMode: () => void;
  onKeepAndNext?: () => void;
  onDone: () => void;
  onClose: () => void;
}

export function ScanReviewModal({
  side,
  hasOtherSide,
  imageUrl,
  colorMode,
  verifying = false,
  busy = false,
  onRetake,
  onCrop,
  onRotate,
  onToggleColorMode,
  onKeepAndNext,
  onDone,
  onClose,
}: ScanReviewModalProps) {
  const [isLandscape, setIsLandscape] = useState<boolean>(
    () => typeof window !== 'undefined' && window.innerWidth > window.innerHeight && window.innerHeight < 560
  );

  useEffect(() => {
    const onResize = () => {
      setIsLandscape(window.innerWidth > window.innerHeight && window.innerHeight < 560);
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
    };
  }, []);

  const sideTitle = side === 'front' ? 'Front Side Preview' : 'Back Side Preview';
  const showScanBack = side === 'front' && !hasOtherSide && Boolean(onKeepAndNext);
  const colorLabel = colorMode === 'bw' ? 'B&W' : 'Color';

  const modal = (
    <div
      className={`fixed inset-0 z-50 bg-slate-950 text-white flex overflow-hidden select-none ${
        isLandscape ? 'flex-row' : 'flex-col'
      }`}
    >
      {!isLandscape && (
        <div className="shrink-0 flex items-center justify-between gap-2 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2.5 pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] border-b border-white/10">
          <div className="min-w-0 flex items-center gap-2">
            <p className="text-sm font-semibold truncate">{sideTitle}</p>
            {(verifying || busy) && (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-400 shrink-0" aria-label="Updating preview" />
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Discard preview"
            className="shrink-0 min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-lg border border-white/20 text-white hover:bg-white/10 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Center crisp document stage */}
      <div
        className={`flex-1 min-w-0 min-h-0 flex items-center justify-center overflow-hidden ${
          isLandscape
            ? 'pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-3'
            : 'p-4 sm:p-6'
        }`}
      >
        <div className="relative w-full h-full flex items-center justify-center min-w-0 min-h-0">
          <img
            src={imageUrl}
            alt={sideTitle}
            crossOrigin="anonymous"
            referrerPolicy="no-referrer"
            className={`max-h-full max-w-full w-auto h-auto object-contain bg-white rounded-md shadow-2xl border border-white/15 transition-opacity ${
              busy ? 'opacity-65' : 'opacity-100'
            }`}
          />
          {busy && (
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <div className="w-10 h-10 rounded-full bg-slate-950/75 border border-white/20 flex items-center justify-center">
                <Loader2 className="w-5 h-5 animate-spin text-white" />
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Controls: compact right side rail on short landscape phones, classic Google Drive bottom bar in portrait/tablet */}
      {isLandscape ? (
        <div className="shrink-0 h-full bg-slate-950 border-l border-white/10 pt-[max(0.5rem,env(safe-area-inset-top))] pb-[max(0.5rem,env(safe-area-inset-bottom))] pl-2.5 pr-[max(0.75rem,env(safe-area-inset-right))] flex flex-col overflow-y-auto">
          <div className="w-44 sm:w-48 flex-1 flex flex-col justify-between gap-2 min-h-0">
            <div className="flex items-center justify-between gap-1.5">
              <div className="min-w-0 flex items-center gap-1.5">
                <p className="text-xs font-semibold truncate">{sideTitle}</p>
                {(verifying || busy) && (
                  <Loader2 className="w-3 h-3 animate-spin text-sky-400 shrink-0" />
                )}
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Discard preview"
                className="shrink-0 min-h-[34px] min-w-[34px] inline-flex items-center justify-center rounded-lg border border-white/20 text-white hover:bg-white/10 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={onRetake}
                disabled={busy}
                className="min-h-[42px] px-2 py-1.5 rounded-xl border border-white/15 bg-white/5 hover:bg-white/15 text-[11px] font-medium inline-flex flex-col items-center justify-center gap-0.5 cursor-pointer disabled:opacity-50"
              >
                <Camera className="w-4 h-4" />
                <span>Retake</span>
              </button>
              <button
                type="button"
                onClick={onCrop}
                disabled={busy}
                className="min-h-[42px] px-2 py-1.5 rounded-xl border border-white/15 bg-white/5 hover:bg-white/15 text-[11px] font-medium inline-flex flex-col items-center justify-center gap-0.5 cursor-pointer disabled:opacity-50"
              >
                <Crop className="w-4 h-4" />
                <span>Crop</span>
              </button>
              <button
                type="button"
                onClick={onRotate}
                disabled={busy}
                className="min-h-[42px] px-2 py-1.5 rounded-xl border border-white/15 bg-white/5 hover:bg-white/15 text-[11px] font-medium inline-flex flex-col items-center justify-center gap-0.5 cursor-pointer disabled:opacity-50"
              >
                <RotateCw className="w-4 h-4" />
                <span>Rotate</span>
              </button>
              <button
                type="button"
                onClick={onToggleColorMode}
                disabled={busy}
                className="min-h-[42px] px-2 py-1.5 rounded-xl border border-white/15 bg-white/5 hover:bg-white/15 text-[11px] font-medium inline-flex flex-col items-center justify-center gap-0.5 cursor-pointer disabled:opacity-50"
              >
                {colorMode === 'bw' ? <Contrast className="w-4 h-4" /> : <Palette className="w-4 h-4" />}
                <span>{colorLabel}</span>
              </button>
            </div>

            <div className="flex flex-col gap-1.5">
              {showScanBack && onKeepAndNext && (
                <button
                  type="button"
                  onClick={onKeepAndNext}
                  disabled={busy}
                  className="min-h-[40px] w-full px-3 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Camera className="w-3.5 h-3.5" />
                  <span>Scan Back</span>
                </button>
              )}
              <button
                type="button"
                onClick={onDone}
                disabled={busy}
                className={`min-h-[40px] w-full px-3 py-2 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 ${
                  showScanBack
                    ? 'border border-white/25 bg-white/10 hover:bg-white/20 text-white'
                    : 'bg-blue-600 hover:bg-blue-700 text-white'
                }`}
              >
                <Check className="w-3.5 h-3.5" />
                <span>Done</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="shrink-0 bg-slate-950 border-t border-white/10 pt-2.5 pb-[max(0.875rem,calc(env(safe-area-inset-bottom)+0.375rem))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))]">
          <div className="max-w-lg mx-auto space-y-2.5">
            <div className="grid grid-cols-4 gap-1.5 sm:gap-2">
              <button
                type="button"
                onClick={onRetake}
                disabled={busy}
                className="min-w-0 min-h-[52px] px-1.5 py-2 rounded-xl border border-white/15 bg-white/5 hover:bg-white/15 text-[11px] sm:text-xs font-medium text-white inline-flex flex-col items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
              >
                <Camera className="w-4 h-4 shrink-0" />
                <span className="truncate max-w-full">Retake</span>
              </button>
              <button
                type="button"
                onClick={onCrop}
                disabled={busy}
                className="min-w-0 min-h-[52px] px-1.5 py-2 rounded-xl border border-white/15 bg-white/5 hover:bg-white/15 text-[11px] sm:text-xs font-medium text-white inline-flex flex-col items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
              >
                <Crop className="w-4 h-4 shrink-0" />
                <span className="truncate max-w-full">Crop</span>
              </button>
              <button
                type="button"
                onClick={onRotate}
                disabled={busy}
                className="min-w-0 min-h-[52px] px-1.5 py-2 rounded-xl border border-white/15 bg-white/5 hover:bg-white/15 text-[11px] sm:text-xs font-medium text-white inline-flex flex-col items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
              >
                <RotateCw className="w-4 h-4 shrink-0" />
                <span className="truncate max-w-full">Rotate</span>
              </button>
              <button
                type="button"
                onClick={onToggleColorMode}
                disabled={busy}
                className="min-w-0 min-h-[52px] px-1.5 py-2 rounded-xl border border-white/15 bg-white/5 hover:bg-white/15 text-[11px] sm:text-xs font-medium text-white inline-flex flex-col items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
              >
                {colorMode === 'bw' ? (
                  <Contrast className="w-4 h-4 shrink-0" />
                ) : (
                  <Palette className="w-4 h-4 shrink-0" />
                )}
                <span className="truncate max-w-full">{colorLabel}</span>
              </button>
            </div>

            {showScanBack && onKeepAndNext ? (
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={onDone}
                  disabled={busy}
                  className="min-w-0 min-h-[44px] px-3 py-2 rounded-xl border border-white/25 bg-white/10 hover:bg-white/20 text-sm font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Check className="w-4 h-4 shrink-0" />
                  <span className="truncate">Done</span>
                </button>
                <button
                  type="button"
                  onClick={onKeepAndNext}
                  disabled={busy}
                  className="min-w-0 min-h-[44px] px-3 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-sm font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Camera className="w-4 h-4 shrink-0" />
                  <span className="truncate">Scan Back</span>
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={onDone}
                disabled={busy}
                className="w-full min-h-[44px] px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-sm font-semibold text-white inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
              >
                <Check className="w-4 h-4 shrink-0" />
                <span>Done</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );

  if (typeof document === 'undefined') return modal;
  return createPortal(modal, document.body);
}
