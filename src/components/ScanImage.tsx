import { useEffect, useMemo, useState } from 'react';
import { CreditCard, FileText } from 'lucide-react';
import { getReadableScanImageUrls } from '../lib/r2Storage';

interface ScanImageProps {
  src?: string | null;
  fallbackSrc?: string | null;
  alt: string;
  className?: string;
  fallbackKind?: 'nid' | 'document';
  pointerEventsNone?: boolean;
}

/**
 * Resilient scan image component that resolves R2 Worker URLs first, falls back to
 * public R2 URLs or secondary slots on error, and avoids strict CORS rejections on plain <img> tags.
 */
export function ScanImage({
  src,
  fallbackSrc,
  alt,
  className = '',
  fallbackKind = 'document',
  pointerEventsNone = false,
}: ScanImageProps) {
  const candidates = useMemo(() => {
    const combined = [
      ...getReadableScanImageUrls(src),
      ...getReadableScanImageUrls(fallbackSrc),
    ];
    const unique: string[] = [];
    for (const url of combined) {
      if (url && !unique.includes(url)) {
        unique.push(url);
      }
    }
    return unique;
  }, [src, fallbackSrc]);

  const [attemptIndex, setAttemptIndex] = useState(0);

  useEffect(() => {
    setAttemptIndex(0);
  }, [candidates]);

  const activeSrc = candidates[attemptIndex];
  if (!activeSrc) {
    return (
      <div
        aria-label={alt}
        className={`flex items-center justify-center bg-slate-100 dark:bg-slate-800 text-slate-400 dark:text-slate-500 ${className}`}
      >
        {fallbackKind === 'nid' ? (
          <CreditCard className="w-5 h-5" />
        ) : (
          <FileText className="w-5 h-5" />
        )}
      </div>
    );
  }

  return (
    <img
      src={activeSrc}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => {
        setAttemptIndex((prev) => prev + 1);
      }}
      className={`${className}${pointerEventsNone ? ' pointer-events-none' : ''}`}
    />
  );
}
