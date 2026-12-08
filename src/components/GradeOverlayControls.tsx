import React, { useId, useRef, useState } from 'react';
import { ChevronDown, ImagePlus, Lock, Palette, Type, X } from 'lucide-react';
import {
  COLOR_GRADE_DESCRIPTIONS,
  COLOR_GRADE_IDS,
  COLOR_GRADE_LABELS,
  OVERLAY_ANCHORS,
  OVERLAY_ANCHOR_LABELS,
  OVERLAY_OPACITY_MAX,
  OVERLAY_OPACITY_MIN,
  OVERLAY_SCALE_MAX,
  OVERLAY_SCALE_MIN,
  OVERLAY_TEXT_MAX_LENGTH,
} from '../shared/postFx';
import { useStudioStore } from '../store/studioStore';
import { useAutomatedMacro } from './useAutomatedMacro';
import type { ColorGradeId, OverlayAnchor, OverlayConfig, PostProcessConfig } from '../types/studio';

const fieldClass =
  'w-full bg-[#09090B] border border-white/12 rounded-lg px-2.5 py-1.5 text-xs text-white placeholder:text-[#52525B] focus:outline-none focus:border-cyan-400/60 disabled:opacity-50 disabled:cursor-not-allowed';
const labelClass = 'block text-[11px] font-medium text-[#A1A1AA] mb-1';
const rangeClass = 'w-full accent-cyan-400 disabled:opacity-50 disabled:cursor-not-allowed';

/** One-line summary of the grade and overlay, e.g. for the export panel. */
export function describeGradeAndOverlay(pp: PostProcessConfig, hasLogo: boolean): {
  grade: string;
  overlay: string;
} {
  const grade =
    pp.colorGrade === 'none'
      ? 'Neutral (no grade)'
      : `${COLOR_GRADE_LABELS[pp.colorGrade]} · ${Math.round(pp.gradeIntensity * 100)}%`;
  const o = pp.overlay;
  if (!o.enabled) return { grade, overlay: 'Off' };
  const parts: string[] = [];
  if (o.title.trim()) parts.push('Title');
  if (o.artist.trim()) parts.push('Artist');
  if (o.showHud) parts.push('BPM + timecode HUD');
  if (hasLogo) parts.push('Logo');
  const overlay = parts.length
    ? `${parts.join(' · ')} · ${OVERLAY_ANCHOR_LABELS[o.anchor]}${o.exportOnly ? ' · export only' : ''}`
    : 'On, but empty';
  return { grade, overlay };
}

const Switch: React.FC<{
  checked: boolean;
  disabled: boolean;
  labelledBy: string;
  onChange: (next: boolean) => void;
}> = ({ checked, disabled, labelledBy, onChange }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-labelledby={labelledBy}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className={`px-3 py-1 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 disabled:cursor-not-allowed ${
      checked
        ? 'bg-cyan-500/20 border-cyan-400/50 text-cyan-200'
        : 'bg-[#09090B] border-white/12 text-[#8A8A93] hover:text-white'
    }`}
  >
    {checked ? 'On' : 'Off'}
  </button>
);

const SwitchRow: React.FC<{
  label: string;
  hint?: string;
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}> = ({ label, hint, checked, disabled, onChange }) => {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <div id={id} className="text-xs font-medium text-white">
          {label}
        </div>
        {hint && <p className="text-[11px] text-[#71717A] leading-snug mt-0.5">{hint}</p>}
      </div>
      <Switch checked={checked} disabled={disabled} labelledBy={id} onChange={onChange} />
    </div>
  );
};

/** Color grade preset + intensity. Locked while an offline render runs. */
export const ColorGradeControls: React.FC = () => {
  const colorGrade = useStudioStore((s) => s.postProcess.colorGrade);
  const gradeIntensity = useStudioStore((s) => s.postProcess.gradeIntensity);
  const locked = useStudioStore((s) => s.offlineRenderActive);
  const setColorGrade = useStudioStore((s) => s.setColorGrade);
  const setGradeIntensity = useStudioStore((s) => s.setGradeIntensity);
  const selectId = useId();
  const intensityId = useId();
  // A timeline lane replaces the intensity while it plays: show it, keep the base untouched
  const autoIntensity = useAutomatedMacro('colorGradeIntensity');
  const shownIntensity = autoIntensity ? autoIntensity.value : gradeIntensity;
  const autoLabel = autoIntensity?.source === 'midi' ? 'MIDI' : 'Auto';

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-1.5">
        <Palette className="w-4 h-4 text-cyan-300 shrink-0" />
        <h3 className="text-sm font-medium text-white">Color Grade</h3>
        {locked && <LockedBadge />}
      </div>
      <div>
        <label htmlFor={selectId} className={labelClass}>
          Grade Preset
        </label>
        <select
          id={selectId}
          value={colorGrade}
          disabled={locked}
          onChange={(e) => setColorGrade(e.target.value as ColorGradeId)}
          className={fieldClass}
        >
          {COLOR_GRADE_IDS.map((id) => (
            <option key={id} value={id}>
              {COLOR_GRADE_LABELS[id]}
            </option>
          ))}
        </select>
        <p className="text-[11px] text-[#71717A] leading-snug mt-1">{COLOR_GRADE_DESCRIPTIONS[colorGrade]}</p>
      </div>
      <div>
        <div className="flex items-center justify-between">
          <label htmlFor={intensityId} className={labelClass}>
            Intensity
          </label>
          <span className="text-[11px] font-mono text-[#A1A1AA] inline-flex items-center gap-1">
            {Math.round(shownIntensity * 100)}%
            {autoIntensity !== null && (
              <span
                className="rounded bg-violet-500/20 px-1 text-[9px] font-sans font-semibold uppercase text-violet-300"
                title={autoIntensity.source === 'midi' ? 'Driven by a MIDI controller' : 'Driven by a timeline automation lane'}
              >
                {autoLabel}
              </span>
            )}
          </span>
        </div>
        <input
          id={intensityId}
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={shownIntensity}
          disabled={locked || colorGrade === 'none' || autoIntensity !== null}
          aria-valuetext={
            autoIntensity !== null
              ? `${Math.round(shownIntensity * 100)}% (${autoIntensity.source === 'midi' ? 'MIDI control' : 'timeline automation'})`
              : undefined
          }
          onChange={(e) => setGradeIntensity(Number(e.target.value))}
          className={rangeClass}
        />
      </div>
    </div>
  );
};

const LockedBadge: React.FC = () => (
  <span
    className="ml-auto inline-flex items-center gap-1 text-[10px] text-amber-300/90"
    title="Locked while an offline render runs"
  >
    <Lock className="w-3 h-3" />
    Rendering
  </span>
);

/** Collapsible branding / HUD overlay section. Locked while an offline render runs. */
export const OverlayBrandingSection: React.FC = () => {
  const overlay = useStudioStore((s) => s.postProcess.overlay);
  const logo = useStudioStore((s) => s.overlayLogo);
  const locked = useStudioStore((s) => s.offlineRenderActive);
  const setOverlay = useStudioStore((s) => s.setOverlay);
  const setOverlayLogoFile = useStudioStore((s) => s.setOverlayLogoFile);
  const clearOverlayLogo = useStudioStore((s) => s.clearOverlayLogo);
  const [open, setOpen] = useState(true);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const titleId = useId();
  const artistId = useId();
  const anchorId = useId();
  const scaleId = useId();
  const opacityId = useId();
  const panelId = useId();

  const update = (patch: Partial<OverlayConfig>) => setOverlay(patch);
  const off = locked || !overlay.enabled;

  return (
    <div className="border-t border-white/8 pt-4 space-y-3">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-1.5 text-left"
      >
        <Type className="w-4 h-4 text-cyan-300 shrink-0" />
        <span className="text-sm font-medium text-white">Overlay &amp; Branding</span>
        {locked && <LockedBadge />}
        <ChevronDown
          className={`w-4 h-4 text-[#8A8A93] transition-transform ${locked ? '' : 'ml-auto'} ${
            open ? '' : '-rotate-90'
          }`}
        />
      </button>

      {open && (
        <div id={panelId} className="space-y-3">
          <SwitchRow
            label="Show Overlay"
            hint="Title, artist, HUD and logo over the graded picture, live and in exports."
            checked={overlay.enabled}
            disabled={locked}
            onChange={(enabled) => update({ enabled })}
          />
          <SwitchRow
            label="Export Only"
            hint="Keep the live viewport clean; the overlay is still baked into exports."
            checked={overlay.exportOnly}
            disabled={off}
            onChange={(exportOnly) => update({ exportOnly })}
          />

          <div>
            <label htmlFor={titleId} className={labelClass}>
              Track Title
            </label>
            <input
              id={titleId}
              type="text"
              value={overlay.title}
              maxLength={OVERLAY_TEXT_MAX_LENGTH}
              placeholder="Untitled"
              disabled={off}
              onChange={(e) => update({ title: e.target.value })}
              className={fieldClass}
            />
          </div>
          <div>
            <label htmlFor={artistId} className={labelClass}>
              Artist
            </label>
            <input
              id={artistId}
              type="text"
              value={overlay.artist}
              maxLength={OVERLAY_TEXT_MAX_LENGTH}
              placeholder="Artist name"
              disabled={off}
              onChange={(e) => update({ artist: e.target.value })}
              className={fieldClass}
            />
          </div>

          <SwitchRow
            label="HUD Readout"
            hint="BPM and a frame-accurate mm:ss.ms timecode."
            checked={overlay.showHud}
            disabled={off}
            onChange={(showHud) => update({ showHud })}
          />

          <div>
            <label htmlFor={anchorId} className={labelClass}>
              Placement
            </label>
            <select
              id={anchorId}
              value={overlay.anchor}
              disabled={off}
              onChange={(e) => update({ anchor: e.target.value as OverlayAnchor })}
              className={fieldClass}
            >
              {OVERLAY_ANCHORS.map((a) => (
                <option key={a} value={a}>
                  {OVERLAY_ANCHOR_LABELS[a]}
                </option>
              ))}
            </select>
            <p className="text-[11px] text-[#71717A] leading-snug mt-1">
              Inside the safe area: 9:16 keeps clear of the Spotify Canvas / Reels UI at the top and bottom.
            </p>
          </div>

          <div>
            <span className={labelClass}>Logo / Watermark</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={off}
                onClick={() => fileRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-white/12 bg-[#09090B] text-white hover:border-cyan-400/50 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <ImagePlus className="w-3.5 h-3.5" />
                {logo ? 'Replace' : 'Upload PNG / SVG'}
              </button>
              {logo && (
                <>
                  <span className="min-w-0 flex-1 truncate text-[11px] text-[#A1A1AA]" title={logo.name}>
                    {logo.name}
                  </span>
                  <button
                    type="button"
                    disabled={locked}
                    onClick={clearOverlayLogo}
                    aria-label="Clear logo"
                    className="p-1 rounded-md text-[#8A8A93] hover:text-white disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </>
              )}
              <input
                ref={fileRef}
                type="file"
                accept="image/png,image/svg+xml,.png,.svg"
                className="hidden"
                aria-label="Logo file"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void setOverlayLogoFile(file);
                }}
              />
            </div>
            <p className="text-[11px] text-[#71717A] leading-snug mt-1">
              Kept in this browser session only; never uploaded or saved with the patch.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <div className="flex items-center justify-between">
                <label htmlFor={scaleId} className={labelClass}>
                  Logo Scale
                </label>
                <span className="text-[11px] font-mono text-[#A1A1AA]">{Math.round(overlay.scale * 100)}%</span>
              </div>
              <input
                id={scaleId}
                type="range"
                min={OVERLAY_SCALE_MIN}
                max={OVERLAY_SCALE_MAX}
                step={0.01}
                value={overlay.scale}
                disabled={off}
                onChange={(e) => update({ scale: Number(e.target.value) })}
                className={rangeClass}
              />
            </div>
            <div>
              <div className="flex items-center justify-between">
                <label htmlFor={opacityId} className={labelClass}>
                  Logo Opacity
                </label>
                <span className="text-[11px] font-mono text-[#A1A1AA]">{Math.round(overlay.opacity * 100)}%</span>
              </div>
              <input
                id={opacityId}
                type="range"
                min={OVERLAY_OPACITY_MIN}
                max={OVERLAY_OPACITY_MAX}
                step={0.01}
                value={overlay.opacity}
                disabled={off}
                onChange={(e) => update({ opacity: Number(e.target.value) })}
                className={rangeClass}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
