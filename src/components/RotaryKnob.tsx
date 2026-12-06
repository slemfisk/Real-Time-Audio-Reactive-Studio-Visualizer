import React, { useCallback, useRef } from 'react';

interface RotaryKnobProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  defaultValue: number;
  unit?: string;
  accent?: 'cyan' | 'amber' | 'emerald';
  formatValue?: (val: number) => string;
  onChange: (next: number) => void;
}

export const RotaryKnob: React.FC<RotaryKnobProps> = ({
  label,
  value,
  min,
  max,
  step = 0.01,
  defaultValue,
  unit = '',
  accent = 'cyan',
  formatValue,
  onChange,
}) => {
  const dragState = useRef<{ startY: number; startVal: number } | null>(null);

  const clampAndRound = useCallback(
    (raw: number) => {
      const clamped = Math.min(max, Math.max(min, raw));
      const inv = 1 / step;
      return Math.round(clamped * inv) / inv;
    },
    [min, max, step]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragState.current = { startY: e.clientY, startVal: value };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragState.current) return;
    const dy = dragState.current.startY - e.clientY;
    // Shift + drag enables 10x fine studio precision
    const sensitivity = e.shiftKey ? 1400 : 160;
    const delta = (dy / sensitivity) * (max - min);
    onChange(clampAndRound(dragState.current.startVal + delta));
    dragState.current = { startY: e.clientY, startVal: clampAndRound(dragState.current.startVal + delta) };
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragState.current) {
      e.currentTarget.releasePointerCapture(e.pointerId);
      dragState.current = null;
    }
  };

  const handleDoubleClick = () => {
    onChange(clampAndRound(defaultValue));
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const mult = e.shiftKey ? 0.25 : 2;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
      e.preventDefault();
      onChange(clampAndRound(value + step * mult));
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
      e.preventDefault();
      onChange(clampAndRound(value - step * mult));
    } else if (e.key === 'Home') {
      e.preventDefault();
      onChange(min);
    } else if (e.key === 'End') {
      e.preventDefault();
      onChange(max);
    }
  };

  const norm = max > min ? (value - min) / (max - min) : 0;
  // Sweep from -135 deg to +135 deg (270 deg total)
  const angleDeg = -135 + norm * 270;

  const radius = 17;
  const circumference = 2 * Math.PI * radius;
  const arcLength = circumference * 0.75;
  const dashOffset = arcLength * (1 - norm);

  const strokeColor =
    accent === 'amber'
      ? '#F59E0B'
      : accent === 'emerald'
      ? '#10B981'
      : '#06B6D4';

  const displayStr = formatValue
    ? formatValue(value)
    : unit === 'dB'
    ? `${value >= 0 ? '+' : ''}${value.toFixed(1)} dB`
    : unit === 'ms'
    ? `${Math.round(value)} ms`
    : `${value.toFixed(2)}${unit ? ` ${unit}` : ''}`;

  return (
    <div className="flex flex-col items-center select-none group">
      <div
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={Number(value.toFixed(3))}
        aria-valuetext={displayStr}
        title="Drag vertically to adjust · Shift+Drag for fine precision · Double-click to reset"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleKeyDown}
        className="relative w-12 h-12 flex items-center justify-center cursor-ns-resize rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/80"
      >
        <svg width="46" height="46" viewBox="0 0 46 46" className="overflow-visible">
          {/* Background track arc */}
          <circle
            cx="23"
            cy="23"
            r={radius}
            fill="#121216"
            stroke="rgba(255,255,255,0.12)"
            strokeWidth="2.5"
            strokeDasharray={`${arcLength} ${circumference}`}
            strokeLinecap="round"
            transform="rotate(135 23 23)"
          />
          {/* Value arc */}
          <circle
            cx="23"
            cy="23"
            r={radius}
            fill="none"
            stroke={strokeColor}
            strokeWidth="2.5"
            strokeDasharray={`${arcLength} ${circumference}`}
            strokeDashoffset={dashOffset}
            strokeLinecap="round"
            transform="rotate(135 23 23)"
          />
        </svg>
        {/* Hardware cap & indicator notch */}
        <div
          className="absolute w-7 h-7 rounded-full bg-[#19191F] border border-white/15 flex items-start justify-center pt-1 transition-transform duration-75"
          style={{ transform: `rotate(${angleDeg}deg)` }}
        >
          <span className="w-0.5 h-2 rounded-full bg-white/90" />
        </div>
      </div>

      <span className="mt-1 text-[11px] font-medium text-[#A1A1AA] group-hover:text-white transition-colors truncate max-w-[84px] text-center">
        {label}
      </span>
      <span className="font-mono text-[11px] text-[#E4E4E7] tabular-nums">{displayStr}</span>
    </div>
  );
};
