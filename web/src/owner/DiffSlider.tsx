import { useRef, useState } from 'react';
import { MoveHorizontal } from 'lucide-react';

interface DiffSliderProps {
  beforeUrl: string;
  afterUrl: string;
  beforeLabel: string;
  afterLabel: string;
  alt: string;
}

/** Accessible keyboard + touch Before/After comparison slider with zero external dependencies. */
export function DiffSlider({ beforeUrl, afterUrl, beforeLabel, afterLabel, alt }: DiffSliderProps) {
  const [pct, setPct] = useState(50);
  const containerRef = useRef<HTMLDivElement>(null);

  const updateFromClientX = (clientX: number) => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    setPct(Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100)));
  };

  return (
    <div
      ref={containerRef}
      className="relative aspect-[4/3] w-full bg-ink overflow-hidden select-none touch-none"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        updateFromClientX(e.clientX);
      }}
      onPointerMove={(e) => {
        if (e.buttons === 1) updateFromClientX(e.clientX);
      }}
    >
      <img src={afterUrl} alt={`${alt} (${afterLabel})`} className="absolute inset-0 w-full h-full object-cover pointer-events-none" />
      <div
        className="absolute inset-0 overflow-hidden pointer-events-none"
        style={{ clipPath: `inset(0 ${100 - pct}% 0 0)` }}
      >
        <img src={beforeUrl} alt={`${alt} (${beforeLabel})`} className="w-full h-full object-cover" />
      </div>

      <span className="absolute top-3 left-3 bg-surface/95 text-ink text-xs font-medium rounded-md px-2 py-1 pointer-events-none">
        {beforeLabel}
      </span>
      <span className="absolute top-3 right-3 bg-surface/95 text-ink text-xs font-medium rounded-md px-2 py-1 pointer-events-none">
        {afterLabel}
      </span>

      <div
        className="absolute top-0 bottom-0 w-0.5 bg-surface pointer-events-none"
        style={{ left: `${pct}%` }}
        aria-hidden
      >
        <div className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-8 h-8 rounded-full bg-surface text-ink border border-line-strong shadow-card flex items-center justify-center">
          <MoveHorizontal className="w-4 h-4" />
        </div>
      </div>

      <input
        type="range"
        min={0}
        max={100}
        value={Math.round(pct)}
        aria-label="Compare baseline and latest camera photo"
        onChange={(e) => setPct(Number(e.target.value))}
        className="absolute bottom-3 left-1/2 -translate-x-1/2 w-40 rounded-full accent-[var(--color-accent)] cursor-pointer focus-visible:outline-offset-4"
      />
    </div>
  );
}
