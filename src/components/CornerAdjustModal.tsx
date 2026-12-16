import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, X } from 'lucide-react';
import { orderQuadPoints, type Point2D, type QuadPoints } from '../lib/perspectiveScanner';

interface CornerAdjustModalProps {
  rawImageUrl: string;
  initialQuad: QuadPoints;
  onApply: (quad: QuadPoints) => void;
  onClose: () => void;
  applyLabel?: string;
}

const DEFAULT_QUAD: QuadPoints = [
  { x: 0.06, y: 0.06 },
  { x: 0.94, y: 0.06 },
  { x: 0.94, y: 0.94 },
  { x: 0.06, y: 0.94 },
];

export function CornerAdjustModal({
  rawImageUrl,
  initialQuad,
  onApply,
  onClose,
  applyLabel = 'Apply Crop',
}: CornerAdjustModalProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [quad, setQuad] = useState<QuadPoints>(initialQuad || DEFAULT_QUAD);
  const [draggingIndex, setDraggingIndex] = useState<number | null>(null);

  const updateCornerFromPointer = (clientX: number, clientY: number, index: number) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const nx = Math.max(0.008, Math.min(0.992, (clientX - rect.left) / rect.width));
    const ny = Math.max(0.008, Math.min(0.992, (clientY - rect.top) / rect.height));
    setQuad((prev) => {
      const next = [...prev] as QuadPoints;
      next[index] = { x: nx, y: ny };
      return next;
    });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (draggingIndex === null) return;
    updateCornerFromPointer(e.clientX, e.clientY, draggingIndex);
  };

  const handlePointerUp = () => {
    setDraggingIndex(null);
  };

  const ordered = orderQuadPoints(quad);
  const polyPoints = ordered
    .map((p: Point2D) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`)
    .join(' ');
  const cutoutPath = `M 0 0 H 100 V 100 H 0 Z M ${(ordered[0].x * 100).toFixed(2)} ${(ordered[0].y * 100).toFixed(2)} L ${(ordered[1].x * 100).toFixed(2)} ${(ordered[1].y * 100).toFixed(2)} L ${(ordered[2].x * 100).toFixed(2)} ${(ordered[2].y * 100).toFixed(2)} L ${(ordered[3].x * 100).toFixed(2)} ${(ordered[3].y * 100).toFixed(2)} Z`;

  const modal = (
    <div className="fixed inset-0 z-50 bg-black/95 flex flex-col overflow-hidden select-none">
      <div className="shrink-0 flex items-center justify-between gap-2 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2.5 pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] border-b border-white/10 text-white">
        <div className="min-w-0">
          <p className="text-sm font-semibold truncate">Crop Paper Edges</p>
          <p className="text-[11px] text-slate-300 truncate">
            Drag the 4 corners onto the outer edges of the paper.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Cancel corner adjust"
          className="shrink-0 min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-lg border border-white/20 hover:bg-white/10 cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div
        className="flex-1 min-h-0 flex items-center justify-center p-4 sm:p-6 overflow-hidden"
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      >
        <div ref={stageRef} className="relative inline-flex max-h-full max-w-full touch-none">
          <img
            src={rawImageUrl}
            alt="Original capture for corner adjustment"
            crossOrigin="anonymous"
            referrerPolicy="no-referrer"
            className="max-h-full max-w-full w-auto h-auto object-contain block pointer-events-none"
          />
          <svg
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            className="absolute inset-0 w-full h-full pointer-events-none"
          >
            <path d={cutoutPath} fill="rgba(0, 0, 0, 0.56)" fillRule="evenodd" />
            <polygon
              points={polyPoints}
              fill="none"
              stroke="#60a5fa"
              strokeWidth="2"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
          {quad.map((pt, idx) => (
            <button
              key={idx}
              type="button"
              aria-label={`Corner ${idx + 1}`}
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                setDraggingIndex(idx);
              }}
              style={{
                left: `${pt.x * 100}%`,
                top: `${pt.y * 100}%`,
              }}
              className={`absolute -translate-x-1/2 -translate-y-1/2 w-9 h-9 rounded-full border-2 border-white shadow-md cursor-grab active:cursor-grabbing flex items-center justify-center transition-transform ${
                draggingIndex === idx ? 'scale-125 bg-blue-500' : 'bg-blue-600/90'
              }`}
            >
              <span className="w-2.5 h-2.5 rounded-full bg-white" />
            </button>
          ))}
        </div>
      </div>

      <div className="shrink-0 pt-3 pb-[max(0.875rem,calc(env(safe-area-inset-bottom)+0.375rem))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] border-t border-white/10 flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => setQuad(DEFAULT_QUAD)}
          className="min-h-[44px] px-4 py-2 text-xs font-medium rounded-xl border border-white/20 text-white hover:bg-white/10 cursor-pointer shrink-0"
        >
          Reset
        </button>
        <button
          type="button"
          onClick={() => onApply(orderQuadPoints(quad))}
          className="min-h-[44px] px-5 sm:px-6 py-2 text-sm font-semibold rounded-xl bg-blue-600 text-white hover:bg-blue-700 inline-flex items-center gap-2 cursor-pointer shrink-0"
        >
          <Check className="w-4 h-4" />
          <span>{applyLabel}</span>
        </button>
      </div>
    </div>
  );

  if (typeof document === 'undefined') return modal;
  return createPortal(modal, document.body);
}
