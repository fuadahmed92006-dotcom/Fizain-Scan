import { useRef, useState } from 'react';
import { Check, X } from 'lucide-react';
import type { Point2D, QuadPoints } from '../lib/perspectiveScanner';

interface CornerAdjustModalProps {
  rawImageUrl: string;
  initialQuad: QuadPoints;
  onApply: (quad: QuadPoints) => void;
  onClose: () => void;
  applyLabel?: string;
}

const DEFAULT_QUAD: QuadPoints = [
  { x: 0.08, y: 0.08 },
  { x: 0.92, y: 0.08 },
  { x: 0.92, y: 0.92 },
  { x: 0.08, y: 0.92 },
];

export function CornerAdjustModal({
  rawImageUrl,
  initialQuad,
  onApply,
  onClose,
  applyLabel = 'Apply Perspective',
}: CornerAdjustModalProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [quad, setQuad] = useState<QuadPoints>(initialQuad || DEFAULT_QUAD);
  const [draggingIndex, setDraggingIndex] = useState<number | null>(null);

  const updateCornerFromPointer = (clientX: number, clientY: number, index: number) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const nx = Math.max(0.01, Math.min(0.99, (clientX - rect.left) / rect.width));
    const ny = Math.max(0.01, Math.min(0.99, (clientY - rect.top) / rect.height));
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

  const polyPoints = quad
    .map((p: Point2D) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`)
    .join(' ');

  const lerpPt = (a: Point2D, b: Point2D, t: number): Point2D => ({
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
  });

  // Subtle internal grid lines to help align text baselines & page borders accurately
  const gridLines: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  for (const t of [0.333, 0.667]) {
    const topP = lerpPt(quad[0], quad[1], t);
    const botP = lerpPt(quad[3], quad[2], t);
    gridLines.push({ x1: topP.x * 100, y1: topP.y * 100, x2: botP.x * 100, y2: botP.y * 100 });
    const lftP = lerpPt(quad[0], quad[3], t);
    const rgtP = lerpPt(quad[1], quad[2], t);
    gridLines.push({ x1: lftP.x * 100, y1: lftP.y * 100, x2: rgtP.x * 100, y2: rgtP.y * 100 });
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/92 flex flex-col select-none">
      <div className="flex items-center justify-between px-4 py-3 border-b border-white/10 text-white">
        <div>
          <p className="text-sm font-semibold">Set Perspective Corners</p>
          <p className="text-[11px] text-slate-300">
            Drag the 4 corner handles tightly onto the document edges.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Cancel corner adjust"
          className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-lg border border-white/20 hover:bg-white/10 cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div
        className="flex-1 flex items-center justify-center p-4 overflow-hidden"
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      >
        <div ref={stageRef} className="relative inline-block max-h-[75dvh] max-w-full touch-none">
          <img
            src={rawImageUrl}
            alt="Original capture for corner adjustment"
            referrerPolicy="no-referrer"
            className="max-h-[75dvh] max-w-full object-contain block pointer-events-none"
          />
          <svg
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            className="absolute inset-0 w-full h-full pointer-events-none"
          >
            <polygon
              points={polyPoints}
              fill="rgba(16, 185, 129, 0.14)"
              stroke="#10b981"
              strokeWidth="0.7"
              vectorEffect="non-scaling-stroke"
            />
            {gridLines.map((gl, idx) => (
              <line
                key={idx}
                x1={gl.x1}
                y1={gl.y1}
                x2={gl.x2}
                y2={gl.y2}
                stroke="rgba(16, 185, 129, 0.45)"
                strokeWidth="0.4"
                strokeDasharray="1.5 1.5"
                vectorEffect="non-scaling-stroke"
              />
            ))}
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
                draggingIndex === idx ? 'scale-125 bg-emerald-500' : 'bg-blue-600/90'
              }`}
            >
              <span className="w-2.5 h-2.5 rounded-full bg-white" />
            </button>
          ))}
        </div>
      </div>

      <div className="px-4 py-4 border-t border-white/10 flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => setQuad(DEFAULT_QUAD)}
          className="min-h-[44px] px-4 py-2 text-xs font-medium rounded-xl border border-white/20 text-white hover:bg-white/10 cursor-pointer"
        >
          Reset Corners
        </button>
        <button
          type="button"
          onClick={() => onApply(quad)}
          className="min-h-[44px] px-6 py-2 text-sm font-semibold rounded-xl bg-blue-600 text-white hover:bg-blue-700 inline-flex items-center gap-2 cursor-pointer"
        >
          <Check className="w-4 h-4" />
          <span>{applyLabel}</span>
        </button>
      </div>
    </div>
  );
}
