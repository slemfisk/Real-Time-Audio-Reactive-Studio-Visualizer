import React, { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, Lock, RotateCcw, SlidersHorizontal } from 'lucide-react';
import { studioAudioEngine } from '../audio/audioEngine';
import {
  BAND_LABELS,
  BAND_SHORT_LABELS,
  CROSSOVER_COUNT,
  CROSSOVER_MAX_HZ,
  CROSSOVER_MIN_HZ,
  DEFAULT_CROSSOVERS_HZ,
  DEFAULT_TRANSIENT_ATTACK_MS,
  DEFAULT_TRANSIENT_RELEASE_MS,
  DEFAULT_TRANSIENT_THRESHOLD,
  TRANSIENT_ATTACK_RANGE,
  TRANSIENT_RELEASE_RANGE,
  TRANSIENT_THRESHOLD_RANGE,
  formatHz,
  setCrossover,
} from '../shared/dspConfig';
import { useStudioStore } from '../store/studioStore';

const rangeClass = 'w-full accent-cyan-400 disabled:opacity-50 disabled:cursor-not-allowed';
const SLIDER_STEPS = 1000;
const LOG_MIN = Math.log(CROSSOVER_MIN_HZ);
const LOG_SPAN = Math.log(CROSSOVER_MAX_HZ) - LOG_MIN;

/** Slider position (0..SLIDER_STEPS) <-> frequency on a log scale. */
const hzToSlider = (hz: number) => Math.round(((Math.log(hz) - LOG_MIN) / LOG_SPAN) * SLIDER_STEPS);
const sliderToHz = (pos: number) => Math.exp(LOG_MIN + (pos / SLIDER_STEPS) * LOG_SPAN);

const METER_COLORS = ['#22d3ee', '#22d3ee', '#22d3ee', '#22d3ee', '#22d3ee', '#22d3ee', '#f472b6', '#a78bfa'];

/**
 * Collapsible "DSP Crossovers" section: the five band crossovers, the transient detector's
 * threshold / attack / release, and live meters for the six bands, Transient, Stereo Width and
 * phase correlation. The meters draw straight from the engine telemetry on a canvas at about
 * 30 Hz, so they cause no React re-renders.
 */
export const DspCrossoversPanel: React.FC = () => {
  const dspConfig = useStudioStore((s) => s.dspConfig);
  const setDspConfig = useStudioStore((s) => s.setDspConfig);
  const locked = useStudioStore((s) => s.offlineRenderActive);
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const meterRef = useRef<HTMLCanvasElement | null>(null);
  const corrRef = useRef<HTMLSpanElement | null>(null);

  const crossovers = dspConfig.crossoversHz;
  const isDefault =
    crossovers.every((v, i) => v === DEFAULT_CROSSOVERS_HZ[i]) &&
    dspConfig.transientAttackMs === DEFAULT_TRANSIENT_ATTACK_MS &&
    dspConfig.transientReleaseMs === DEFAULT_TRANSIENT_RELEASE_MS &&
    dspConfig.transientThreshold === DEFAULT_TRANSIENT_THRESHOLD;

  useEffect(() => {
    if (!open) return;
    const canvas = meterRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    let raf = 0;
    let last = 0;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cssW = canvas.clientWidth || 280;
    const cssH = 64;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = '9px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';

    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (now - last < 33) return;
      last = now;
      const t = studioAudioEngine.telemetry;
      // Read into locals: no arrays built per frame
      ctx.clearRect(0, 0, cssW, cssH);
      const cols = 8;
      const gap = 4;
      const colW = (cssW - gap * (cols - 1)) / cols;
      const barH = cssH - 12;
      for (let i = 0; i < cols; i++) {
        const v =
          i === 0 ? t.uSub
          : i === 1 ? t.uBass
          : i === 2 ? t.uLowMid
          : i === 3 ? t.uMid
          : i === 4 ? t.uHighMid
          : i === 5 ? t.uAir
          : i === 6 ? t.uTransient
          : t.uStereoWidth;
        const x = i * (colW + gap);
        ctx.fillStyle = 'rgba(255,255,255,0.06)';
        ctx.fillRect(x, 0, colW, barH);
        const h = Math.max(0, Math.min(1, v)) * barH;
        ctx.fillStyle = METER_COLORS[i];
        ctx.fillRect(x, barH - h, colW, h);
        ctx.fillStyle = '#8A8A93';
        ctx.fillText(i < 6 ? BAND_SHORT_LABELS[i] : i === 6 ? 'TRN' : 'WID', x + colW * 0.5, cssH - 1);
      }
      const corrEl = corrRef.current;
      if (corrEl) corrEl.textContent = `${t.uPhaseCorrelation >= 0 ? '+' : ''}${t.uPhaseCorrelation.toFixed(2)}`;
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [open]);

  const resetDefaults = () =>
    setDspConfig({
      crossoversHz: [...DEFAULT_CROSSOVERS_HZ],
      transientAttackMs: DEFAULT_TRANSIENT_ATTACK_MS,
      transientReleaseMs: DEFAULT_TRANSIENT_RELEASE_MS,
      transientThreshold: DEFAULT_TRANSIENT_THRESHOLD,
    });

  return (
    <section className="border-t border-white/8 pt-4 space-y-3">
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((v) => !v)}
          className="flex-1 flex items-center gap-1.5 text-left"
        >
          <SlidersHorizontal className="w-4 h-4 text-cyan-300 shrink-0" />
          <span className="text-xs font-medium text-[#A1A1AA]">DSP Crossovers</span>
          {locked && (
            <span className="inline-flex items-center gap-1 text-[10px] text-amber-300/90" title="Locked while an offline render runs">
              <Lock className="w-3 h-3" />
              Rendering
            </span>
          )}
          <ChevronDown className={`w-4 h-4 ml-auto text-[#8A8A93] transition-transform ${open ? '' : '-rotate-90'}`} />
        </button>
      </div>

      {open && (
        <div id={panelId} className="space-y-3">
          <canvas ref={meterRef} className="w-full h-16 block" aria-label="Live band, transient and stereo width meters" />
          <div className="flex items-center justify-between text-[10px] text-[#8A8A93] font-mono">
            <span>TRN transient · WID width</span>
            <span>
              Phase corr <span ref={corrRef} className="text-white">+1.00</span>
            </span>
          </div>

          <div className="space-y-2">
            {Array.from({ length: CROSSOVER_COUNT }, (_, i) => (
              <label key={i} className="block">
                <span className="flex justify-between text-[11px] text-[#A1A1AA] mb-0.5">
                  <span>
                    {BAND_LABELS[i]} | {BAND_LABELS[i + 1]}
                  </span>
                  <span className="font-mono text-white">{formatHz(crossovers[i])}</span>
                </span>
                <input
                  type="range"
                  min={0}
                  max={SLIDER_STEPS}
                  step={1}
                  value={hzToSlider(crossovers[i])}
                  disabled={locked}
                  aria-label={`${BAND_LABELS[i]} to ${BAND_LABELS[i + 1]} crossover`}
                  aria-valuetext={formatHz(crossovers[i])}
                  onChange={(e) =>
                    setDspConfig({ crossoversHz: setCrossover(crossovers, i, sliderToHz(Number(e.target.value))) })
                  }
                  className={rangeClass}
                />
              </label>
            ))}
          </div>

          <div className="pt-1 space-y-2">
            <p className="text-[11px] font-medium text-[#A1A1AA]">Transient Detector</p>
            <TransientSlider
              label="Threshold"
              value={dspConfig.transientThreshold}
              range={TRANSIENT_THRESHOLD_RANGE}
              step={0.05}
              format={(v) => `${v.toFixed(2)}× median`}
              disabled={locked}
              onChange={(v) => setDspConfig({ transientThreshold: v })}
            />
            <TransientSlider
              label="Attack"
              value={dspConfig.transientAttackMs}
              range={TRANSIENT_ATTACK_RANGE}
              step={1}
              format={(v) => `${Math.round(v)} ms`}
              disabled={locked}
              onChange={(v) => setDspConfig({ transientAttackMs: v })}
            />
            <TransientSlider
              label="Release"
              value={dspConfig.transientReleaseMs}
              range={TRANSIENT_RELEASE_RANGE}
              step={5}
              format={(v) => `${Math.round(v)} ms`}
              disabled={locked}
              onChange={(v) => setDspConfig({ transientReleaseMs: v })}
            />
          </div>

          <button
            type="button"
            onClick={resetDefaults}
            disabled={locked || isDefault}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-cyan-300 bg-cyan-500/12 hover:bg-cyan-500/20 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Reset to Defaults
          </button>
        </div>
      )}
    </section>
  );
};

const TransientSlider: React.FC<{
  label: string;
  value: number;
  range: readonly [number, number];
  step: number;
  format: (v: number) => string;
  disabled: boolean;
  onChange: (v: number) => void;
}> = ({ label, value, range, step, format, disabled, onChange }) => (
  <label className="block">
    <span className="flex justify-between text-[11px] text-[#A1A1AA] mb-0.5">
      <span>{label}</span>
      <span className="font-mono text-white">{format(value)}</span>
    </span>
    <input
      type="range"
      min={range[0]}
      max={range[1]}
      step={step}
      value={value}
      disabled={disabled}
      aria-label={`Transient ${label}`}
      onChange={(e) => onChange(Number(e.target.value))}
      className={rangeClass}
    />
  </label>
);
