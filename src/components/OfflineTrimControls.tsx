import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Magnet, Repeat, Scissors } from 'lucide-react';
import { BEATS_PER_BAR, type BeatGrid } from '../audio/beatGrid';
import {
  LOOP_FADE_MAX_SECONDS,
  OFFLINE_MIN_CLIP_SECONDS,
  OFFLINE_RENDER_FPS,
  SPOTIFY_CANVAS_MAX_SECONDS,
  computeClipFrames,
  computeLoopFadeFrames,
} from '../export/offlineVideoRenderer';

/** Tempo range accepted from the BPM field and the ÷2 / ×2 buttons. */
export const TEMPO_OVERRIDE_MIN_BPM = 40;
export const TEMPO_OVERRIDE_MAX_BPM = 300;
const NUDGE_SECONDS = 0.01;
const FREE_STEP_SECONDS = 0.1;

export type TrimHandle = 'start' | 'end';
export type SnapMode = 'bar' | 'beat' | 'free';

export interface TrimSeconds {
  startSec: number;
  endSec: number;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** `mm:ss.mmm`, e.g. 00:07.500; minutes keep counting past an hour (75:02.000). */
export function formatTimecode(seconds: number): string {
  // The epsilon keeps 9.0995 (a float a hair under the half) from rounding down to .099
  const ms = Math.max(0, Math.round(seconds * 1000 + 1e-6));
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}

/** Accepts `mm:ss.mmm`, `m:ss`, `ss.mmm` or plain seconds. Returns null for anything else. */
export function parseTimecode(text: string): number | null {
  const t = text.trim();
  const match = /^(?:(\d+):)?(\d+(?:\.\d*)?)$/.exec(t);
  if (!match) return null;
  const minutes = match[1] ? Number(match[1]) : 0;
  const seconds = Number(match[2]);
  if (!Number.isFinite(seconds) || (match[1] && seconds >= 60)) return null;
  return minutes * 60 + seconds;
}

/**
 * Snaps a time to the nearest bar or beat of the grid, or to 0.1 s without one, inside the stem.
 */
export function snapTime(t: number, mode: SnapMode, grid: BeatGrid | null, duration: number): number {
  if (mode !== 'free' && grid) {
    const step = mode === 'bar' ? grid.barSec : grid.beatSec;
    let snapped = grid.downbeatSec + Math.round((t - grid.downbeatSec) / step) * step;
    if (snapped < -1e-9) snapped += step;
    if (snapped > duration + 1e-9) snapped -= step;
    return clamp(snapped, 0, duration);
  }
  return clamp(Math.round(t / FREE_STEP_SECONDS) * FREE_STEP_SECONDS, 0, duration);
}

/**
 * Moves one handle to `t`, keeping end > start by at least 1 s and both inside the stem.
 * Moving Start past End (or within 1 s of it) carries End forward so the clip keeps its
 * length, cut short at the end of the stem; near the end of the stem Start stops 1 s early.
 */
export function constrainTrim(
  which: TrimHandle,
  t: number,
  trim: TrimSeconds,
  duration: number
): TrimSeconds {
  const minClip = Math.min(OFFLINE_MIN_CLIP_SECONDS, duration);
  if (which === 'start') {
    const startSec = clamp(t, 0, Math.max(0, duration - minClip));
    if (startSec <= trim.endSec - minClip) return { startSec, endSec: trim.endSec };
    const length = Math.max(minClip, trim.endSec - trim.startSec);
    return { startSec, endSec: Math.min(duration, startSec + length) };
  }
  return { startSec: trim.startSec, endSec: clamp(t, Math.min(duration, trim.startSec + minClip), duration) };
}

/**
 * Spotify Canvas range: with a trusted grid and Snap on, start on the downbeat nearest the
 * current start and end after the most whole bars that fit in 8.0 s (128 BPM: 4 bars = 7.500 s,
 * 120 BPM: 8.000 s, 140 BPM: 6.857 s). Otherwise 8.0 s from the start. Both stay in the stem.
 */
export function computeSpotifyCanvasRange(
  currentStart: number,
  duration: number,
  grid: BeatGrid | null,
  snapToBar: boolean
): TrimSeconds & { bars: number | null } {
  if (grid && snapToBar) {
    const bars = Math.floor(SPOTIFY_CANVAS_MAX_SECONDS / grid.barSec + 1e-9);
    const length = bars * grid.barSec;
    if (bars >= 1 && length <= duration + 1e-9) {
      let start = snapTime(currentStart, 'bar', grid, duration);
      if (start + length > duration + 1e-9) {
        // Not enough stem left: the latest downbeat that still fits the whole bars
        const k = Math.floor((duration - length - grid.downbeatSec) / grid.barSec + 1e-9);
        start = grid.downbeatSec + k * grid.barSec;
        while (start < -1e-9) start += grid.barSec;
      }
      if (start >= -1e-9 && start + length <= duration + 1e-9) {
        start = Math.max(0, start);
        return { startSec: start, endSec: Math.min(duration, start + length), bars };
      }
    }
  }
  const length = Math.min(SPOTIFY_CANVAS_MAX_SECONDS, duration);
  const start = clamp(currentStart, 0, duration - length);
  return { startSec: start, endSec: start + length, bars: null };
}

// ---------------------------------------------------------------------------------------------
// Waveform scrubber
// ---------------------------------------------------------------------------------------------

const SCRUBBER_HEIGHT = 84;
const LABEL_BAND = 14;

function drawScrubber(
  canvas: HTMLCanvasElement,
  cssWidth: number,
  waveform: Float32Array | null,
  duration: number,
  trim: TrimSeconds,
  grid: BeatGrid | null
): void {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.round(cssWidth * dpr));
  const h = Math.round(SCRUBBER_HEIGHT * dpr);
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssWidth, SCRUBBER_HEIGHT);

  const x = (t: number) => (t / duration) * cssWidth;
  const top = LABEL_BAND;
  const waveH = SCRUBBER_HEIGHT - LABEL_BAND;
  const mid = top + waveH / 2;
  const selX0 = x(trim.startSec);
  const selX1 = x(trim.endSec);

  // Waveform: min / max columns, brighter inside the clip
  if (waveform && waveform.length >= 2) {
    const columns = waveform.length / 2;
    let peak = 1e-6;
    for (let i = 0; i < waveform.length; i++) peak = Math.max(peak, Math.abs(waveform[i]));
    const gain = (waveH / 2 - 2) / peak;
    for (let px = 0; px < cssWidth; px++) {
      const c0 = Math.floor((px / cssWidth) * columns);
      const c1 = Math.max(c0 + 1, Math.floor(((px + 1) / cssWidth) * columns));
      let lo = 0;
      let hi = 0;
      for (let c = c0; c < c1 && c < columns; c++) {
        lo = Math.min(lo, waveform[c * 2]);
        hi = Math.max(hi, waveform[c * 2 + 1]);
      }
      const inside = px + 0.5 >= selX0 && px + 0.5 <= selX1;
      ctx.fillStyle = inside ? 'rgba(103, 232, 249, 0.75)' : 'rgba(161, 161, 170, 0.35)';
      const y0 = mid - hi * gain;
      const y1 = mid - lo * gain;
      ctx.fillRect(px, y0, 1, Math.max(1, y1 - y0));
    }
  } else {
    ctx.fillStyle = 'rgba(161, 161, 170, 0.25)';
    ctx.fillRect(0, mid, cssWidth, 1);
  }

  // Beat ticks (subtle) and numbered bar lines (brighter), thinned out when they get dense
  if (grid) {
    const beatPx = (grid.beatSec / duration) * cssWidth;
    if (beatPx >= 4) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
      for (let i = 0; i < grid.beatTimes.length; i++) {
        ctx.fillRect(Math.round(x(grid.beatTimes[i])), SCRUBBER_HEIGHT - 7, 1, 7);
      }
    }
    const barPx = beatPx * BEATS_PER_BAR;
    let lineEvery = 1;
    while (barPx * lineEvery < 4) lineEvery *= 2;
    let labelEvery = lineEvery;
    while (barPx * labelEvery < 26) labelEvery *= 2;
    ctx.font = '9px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textBaseline = 'top';
    for (let i = 0; i < grid.barTimes.length; i++) {
      const n = grid.barNumbers[i];
      const step = n - 1;
      if (((step % lineEvery) + lineEvery) % lineEvery !== 0) continue;
      const bx = Math.round(x(grid.barTimes[i]));
      ctx.fillStyle = 'rgba(255, 255, 255, 0.32)';
      ctx.fillRect(bx, top, 1, waveH);
      if (n >= 1 && ((step % labelEvery) + labelEvery) % labelEvery === 0 && bx + 2 < cssWidth - 8) {
        ctx.fillStyle = n === 1 ? 'rgba(103, 232, 249, 0.95)' : 'rgba(228, 228, 231, 0.7)';
        ctx.fillText(String(n), bx + 2, 2);
      }
    }
  }

  // Outside the clip: dimmed
  ctx.fillStyle = 'rgba(9, 9, 11, 0.55)';
  ctx.fillRect(0, top, Math.max(0, selX0), waveH);
  ctx.fillRect(selX1, top, Math.max(0, cssWidth - selX1), waveH);
}

export const TrimScrubber: React.FC<{
  duration: number;
  waveform: Float32Array | null;
  trim: TrimSeconds;
  grid: BeatGrid | null;
  snapToBar: boolean;
  disabled: boolean;
  /** Render progress, in stem seconds; null hides the playhead. */
  playheadSec: number | null;
  onChange: (trim: TrimSeconds) => void;
}> = ({ duration, waveform, trim, grid, snapToBar, disabled, playheadSec, onChange }) => {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [width, setWidth] = useState(0);
  const dragRef = useRef<TrimHandle | null>(null);
  // Latest values for the pointer handlers, which outlive a render
  const latest = useRef({ trim, grid, snapToBar, duration, onChange });
  latest.current = { trim, grid, snapToBar, duration, onChange };

  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas && width > 0 && duration > 0) drawScrubber(canvas, width, waveform, duration, trim, grid);
  }, [width, waveform, duration, trim, grid]);

  const modeFor = (shiftKey: boolean, g: BeatGrid | null, snap: boolean): SnapMode =>
    g && shiftKey ? 'beat' : g && snap ? 'bar' : 'free';

  const moveHandle = useCallback((which: TrimHandle, clientX: number, shiftKey: boolean) => {
    const el = trackRef.current;
    const { trim: tr, grid: g, snapToBar: snap, duration: d, onChange: change } = latest.current;
    if (!el || d <= 0) return;
    const rect = el.getBoundingClientRect();
    const raw = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1) * d;
    const t = snapTime(raw, modeFor(shiftKey, g, snap), g, d);
    const next = constrainTrim(which, t, tr, d);
    if (next.startSec !== tr.startSec || next.endSec !== tr.endSec) change(next);
  }, []);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>, handle?: TrimHandle) => {
    if (disabled || e.button !== 0) return;
    e.preventDefault();
    const el = trackRef.current;
    if (!el) return;
    let which = handle;
    if (!which) {
      // A press on the waveform grabs the nearer handle
      const rect = el.getBoundingClientRect();
      const t = ((e.clientX - rect.left) / Math.max(1, rect.width)) * duration;
      which = Math.abs(t - trim.startSec) <= Math.abs(t - trim.endSec) ? 'start' : 'end';
    }
    dragRef.current = which;
    el.setPointerCapture(e.pointerId);
    moveHandle(which, e.clientX, e.shiftKey);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) moveHandle(dragRef.current, e.clientX, e.shiftKey);
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    trackRef.current?.releasePointerCapture?.(e.pointerId);
  };

  const onHandleKey = (which: TrimHandle) => (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
    if (dir === 0) return;
    e.preventDefault();
    const mode = modeFor(e.shiftKey, grid, snapToBar);
    const step = mode === 'bar' && grid ? grid.barSec : mode === 'beat' && grid ? grid.beatSec : FREE_STEP_SECONDS;
    const current = which === 'start' ? trim.startSec : trim.endSec;
    const t = snapTime(current + dir * step, mode, grid, duration);
    onChange(constrainTrim(which, t, trim, duration));
  };

  const pct = (t: number) => `${(clamp(t / Math.max(duration, 1e-9), 0, 1) * 100).toFixed(4)}%`;

  const handle = (which: TrimHandle) => {
    const value = which === 'start' ? trim.startSec : trim.endSec;
    return (
      <div
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={which === 'start' ? 'Trim start' : 'Trim end'}
        aria-valuemin={0}
        aria-valuemax={Math.round(duration * 1000) / 1000}
        aria-valuenow={Math.round(value * 1000) / 1000}
        aria-valuetext={formatTimecode(value)}
        aria-disabled={disabled || undefined}
        data-handle={which}
        onPointerDown={(e) => {
          e.stopPropagation();
          onPointerDown(e, which);
        }}
        onKeyDown={onHandleKey(which)}
        className={`absolute top-0 bottom-0 w-3 -ml-1.5 flex justify-center outline-none group ${
          disabled ? 'cursor-not-allowed' : 'cursor-ew-resize'
        }`}
        style={{ left: pct(value) }}
      >
        <span
          className={`block h-full w-[2px] rounded-full ${
            disabled ? 'bg-white/40' : 'bg-cyan-300 group-focus-visible:bg-white'
          }`}
        />
        <span
          className={`absolute ${which === 'start' ? 'left-1.5' : 'right-1.5'} bottom-0 px-1 py-px text-[9px] font-semibold rounded-sm ${
            disabled ? 'bg-white/30 text-[#09090B]' : 'bg-cyan-300 text-[#09090B] group-focus-visible:bg-white'
          }`}
        >
          {which === 'start' ? 'S' : 'E'}
        </span>
      </div>
    );
  };

  return (
    <div
      ref={trackRef}
      onPointerDown={(e) => onPointerDown(e)}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      className={`relative w-full select-none touch-none rounded-lg bg-[#09090B] border border-white/8 ${
        disabled ? 'opacity-80' : 'cursor-crosshair'
      }`}
      style={{ height: SCRUBBER_HEIGHT }}
      data-testid="trim-scrubber"
    >
      <canvas ref={canvasRef} className="absolute inset-0 w-full h-full rounded-lg pointer-events-none" />
      {handle('start')}
      {handle('end')}
      {playheadSec !== null && (
        <span
          aria-hidden="true"
          className="absolute top-0 bottom-0 w-px bg-amber-300 pointer-events-none"
          style={{ left: pct(playheadSec) }}
        />
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------------------------
// Small inputs
// ---------------------------------------------------------------------------------------------

/** Text field that commits on Enter or blur and reverts anything it cannot parse. */
const CommitField: React.FC<{
  label: string;
  value: string;
  disabled: boolean;
  onCommit: (text: string) => boolean;
  className?: string;
  inputMode?: React.HTMLAttributes<HTMLInputElement>['inputMode'];
}> = ({ label, value, disabled, onCommit, className, inputMode }) => {
  // While focused the field shows what is being typed; otherwise it always shows the live value
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null && draft !== value) onCommit(draft);
    setDraft(null);
  };
  return (
    <input
      type="text"
      aria-label={label}
      value={draft ?? value}
      disabled={disabled}
      inputMode={inputMode}
      spellCheck={false}
      onFocus={() => setDraft(value)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          commit();
          e.currentTarget.blur();
        }
        if (e.key === 'Escape') {
          setDraft(null);
          e.currentTarget.blur();
        }
      }}
      className={`px-2 py-1.5 font-mono tabular-nums text-xs text-[#F4F4F6] bg-[#09090B] border border-white/10 rounded-md focus:outline-none focus:border-cyan-400/60 disabled:opacity-50 disabled:cursor-not-allowed ${
        className ?? ''
      }`}
    />
  );
};

const smallButton =
  'px-2 py-1.5 text-[11px] font-medium rounded-md border border-white/10 bg-[#09090B] text-[#D4D4D8] hover:text-white hover:border-white/25 transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:text-[#D4D4D8] disabled:hover:border-white/10 whitespace-nowrap';

const SwitchButton: React.FC<{
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
  labelledBy: string;
}> = ({ checked, disabled, onChange, labelledBy }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-labelledby={labelledBy}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 disabled:cursor-not-allowed disabled:opacity-45 ${
      checked
        ? 'bg-cyan-500/15 border-cyan-400/50 text-cyan-200'
        : 'bg-[#09090B] border-white/12 text-[#8A8A93] hover:text-white disabled:hover:text-[#8A8A93]'
    }`}
  >
    {checked ? 'On' : 'Off'}
  </button>
);

// ---------------------------------------------------------------------------------------------
// The trim / tempo / loop section of the offline render panel
// ---------------------------------------------------------------------------------------------

export interface TempoState {
  /** Null until the stem is analysed. */
  bpm: number | null;
  downbeatSec: number;
  confidence: number | null;
  /** The grid can be snapped to: confident detection, or a user-set tempo. */
  trusted: boolean;
  overridden: boolean;
  analyzing: boolean;
  error: string | null;
}

export const OfflineTrimSection: React.FC<{
  duration: number;
  waveform: Float32Array | null;
  trim: TrimSeconds;
  grid: BeatGrid | null;
  tempo: TempoState;
  snapToBar: boolean;
  seamlessLoop: boolean;
  loopFadeSec: number;
  locked: boolean;
  playheadSec: number | null;
  onTrimChange: (trim: TrimSeconds) => void;
  onSnapChange: (snap: boolean) => void;
  onTempoChange: (bpm: number, downbeatSec: number) => void;
  onTempoReset: () => void;
  onSeamlessLoopChange: (loop: boolean) => void;
  onLoopFadeChange: (seconds: number) => void;
  onSpotifyCanvas: () => void;
}> = ({
  duration,
  waveform,
  trim,
  grid,
  tempo,
  snapToBar,
  seamlessLoop,
  loopFadeSec,
  locked,
  playheadSec,
  onTrimChange,
  onSnapChange,
  onTempoChange,
  onTempoReset,
  onSeamlessLoopChange,
  onLoopFadeChange,
  onSpotifyCanvas,
}) => {
  const clipSec = trim.endSec - trim.startSec;
  const clipFrames = computeClipFrames(trim.startSec, trim.endSec);
  const fadeFrames = computeLoopFadeFrames(loopFadeSec, clipFrames);
  const fadeCapSec = Math.min(LOOP_FADE_MAX_SECONDS, Math.floor(clipFrames / 4) / OFFLINE_RENDER_FPS);
  const bars = grid ? clipSec / grid.barSec : null;
  const wholeBars = bars !== null && Math.abs(bars - Math.round(bars)) < 0.01 ? Math.round(bars) : null;
  const bpm = tempo.bpm;
  const tempoDisabled = locked || bpm === null;

  const setTempo = (next: number) => {
    if (!Number.isFinite(next) || next < TEMPO_OVERRIDE_MIN_BPM || next > TEMPO_OVERRIDE_MAX_BPM) return false;
    onTempoChange(Math.round(next * 100) / 100, tempo.downbeatSec);
    return true;
  };

  const commitTime = (which: TrimHandle) => (text: string): boolean => {
    const t = parseTimecode(text);
    if (t === null) return false;
    onTrimChange(constrainTrim(which, clamp(t, 0, duration), trim, duration));
    return true;
  };

  let tempoNote: string;
  if (tempo.analyzing) tempoNote = 'Detecting tempo…';
  else if (tempo.error) tempoNote = `Tempo detection failed: ${tempo.error}`;
  else if (bpm === null) tempoNote = '';
  else if (tempo.overridden) tempoNote = 'Set by you';
  else if (tempo.trusted) tempoNote = `Detected · ${Math.round((tempo.confidence ?? 0) * 100)}% confidence`;
  else
    tempoNote = `No steady beat (${Math.round((tempo.confidence ?? 0) * 100)}% confidence): set the tempo to use the grid`;

  return (
    <section aria-label="Trim range" className="space-y-3 px-3 py-3 bg-[#0C0C0F] border border-white/8 rounded-lg">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-medium text-[#E4E4E7]">
          <Scissors className="w-3.5 h-3.5 text-cyan-300" />
          Trim
          <span className="font-mono tabular-nums text-[11px] text-[#A1A1AA]">
            · {clipSec.toFixed(3)} s · {clipFrames.toLocaleString()} frames
            {wholeBars !== null && wholeBars > 0 && ` · ${wholeBars} bar${wholeBars === 1 ? '' : 's'}`}
          </span>
        </div>
        <button
          type="button"
          onClick={onSpotifyCanvas}
          disabled={locked}
          title="9:16, Seamless Loop on, and the most whole bars that fit in 8 s from the nearest downbeat (8 s without a beat grid)"
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-semibold rounded-md border border-emerald-400/40 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20 transition-colors disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
        >
          Spotify Canvas (≤8s · 9:16)
        </button>
      </div>

      <TrimScrubber
        duration={duration}
        waveform={waveform}
        trim={trim}
        grid={grid}
        snapToBar={snapToBar}
        disabled={locked}
        playheadSec={playheadSec}
        onChange={onTrimChange}
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-[11px] text-[#8A8A93]">
            Start
            <CommitField
              label="Trim start (mm:ss.ms)"
              value={formatTimecode(trim.startSec)}
              disabled={locked}
              onCommit={commitTime('start')}
              className="w-[86px]"
            />
          </label>
          <label className="flex items-center gap-1.5 text-[11px] text-[#8A8A93]">
            End
            <CommitField
              label="Trim end (mm:ss.ms)"
              value={formatTimecode(trim.endSec)}
              disabled={locked}
              onCommit={commitTime('end')}
              className="w-[86px]"
            />
          </label>
        </div>
        <div className="flex items-center gap-2">
          <span id="snap-to-bar-label" className="flex items-center gap-1 text-[11px] text-[#A1A1AA]">
            <Magnet className="w-3 h-3" />
            Snap to Bar
          </span>
          <SwitchButton
            checked={snapToBar}
            disabled={locked || !tempo.trusted}
            onChange={onSnapChange}
            labelledBy="snap-to-bar-label"
          />
        </div>
      </div>
      <p className="text-[10px] leading-snug text-[#71717A]">
        Drag S / E or use the arrow keys. {tempo.trusted ? 'Hold Shift to snap to beats; ' : ''}
        {snapToBar ? 'handles snap to bar lines.' : 'without Snap, handles move in 0.1 s steps.'}
      </p>

      <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-white/5">
        <span className="text-[11px] text-[#8A8A93] mr-0.5">Tempo</span>
        <CommitField
          label="Tempo (BPM)"
          value={bpm !== null ? String(bpm) : '—'}
          disabled={tempoDisabled}
          onCommit={(text) => setTempo(Number(text))}
          inputMode="decimal"
          className="w-[64px]"
        />
        <span className="text-[11px] text-[#71717A]">BPM</span>
        <button
          type="button"
          className={smallButton}
          disabled={tempoDisabled || (bpm ?? 0) / 2 < TEMPO_OVERRIDE_MIN_BPM}
          onClick={() => bpm !== null && setTempo(bpm / 2)}
          aria-label="Halve tempo"
        >
          ÷2
        </button>
        <button
          type="button"
          className={smallButton}
          disabled={tempoDisabled || (bpm ?? 0) * 2 > TEMPO_OVERRIDE_MAX_BPM}
          onClick={() => bpm !== null && setTempo(bpm * 2)}
          aria-label="Double tempo"
        >
          ×2
        </button>
        <button
          type="button"
          className={smallButton}
          disabled={tempoDisabled}
          onClick={() => bpm !== null && onTempoChange(bpm, trim.startSec)}
          title="Makes the Start handle bar 1"
        >
          Set Downbeat Here
        </button>
        <button
          type="button"
          className={smallButton}
          disabled={tempoDisabled}
          onClick={() => bpm !== null && onTempoChange(bpm, tempo.downbeatSec - NUDGE_SECONDS)}
          aria-label="Nudge beat grid 10 ms earlier"
        >
          −10 ms
        </button>
        <button
          type="button"
          className={smallButton}
          disabled={tempoDisabled}
          onClick={() => bpm !== null && onTempoChange(bpm, tempo.downbeatSec + NUDGE_SECONDS)}
          aria-label="Nudge beat grid 10 ms later"
        >
          +10 ms
        </button>
        {tempo.overridden && (
          <button type="button" className={smallButton} disabled={locked} onClick={onTempoReset}>
            Reset
          </button>
        )}
        <span
          className={`basis-full text-[10px] leading-snug ${
            tempo.error || (!tempo.trusted && bpm !== null) ? 'text-amber-300/90' : 'text-[#71717A]'
          }`}
        >
          {tempoNote}
        </span>
      </div>

      <div className="flex items-center justify-between gap-3 pt-2 border-t border-white/5">
        <div className="min-w-0">
          <div id="seamless-loop-label" className="flex items-center gap-1.5 text-xs font-medium text-[#E4E4E7]">
            <Repeat className="w-3.5 h-3.5 text-cyan-300" />
            Seamless Loop
          </div>
          <p className="mt-0.5 text-[10px] leading-snug text-[#71717A]">
            Crossfades the clip's last {(fadeFrames / OFFLINE_RENDER_FPS).toFixed(2)} s ({fadeFrames} frames), picture
            and sound, into the moments just before Start, so the last frame flows into the first.
            {!seamlessLoop && ' Off: the audio gets an 8 ms fade at each end.'}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <label className="flex items-center gap-1 text-[11px] text-[#8A8A93]">
            Fade
            <CommitField
              label="Loop crossfade (seconds)"
              value={loopFadeSec.toFixed(2)}
              disabled={locked || !seamlessLoop}
              inputMode="decimal"
              onCommit={(text) => {
                const v = Number(text);
                if (!Number.isFinite(v) || v <= 0) return false;
                onLoopFadeChange(Math.min(v, LOOP_FADE_MAX_SECONDS));
                return true;
              }}
              className="w-[52px]"
            />
            s
          </label>
          <SwitchButton
            checked={seamlessLoop}
            disabled={locked}
            onChange={onSeamlessLoopChange}
            labelledBy="seamless-loop-label"
          />
        </div>
      </div>
      {seamlessLoop && loopFadeSec > fadeCapSec + 1e-9 && (
        <p className="text-[10px] leading-snug text-amber-300/90">
          Capped at {fadeCapSec.toFixed(2)} s: the crossfade can be at most a quarter of the clip and 1.5 s.
        </p>
      )}
    </section>
  );
};
