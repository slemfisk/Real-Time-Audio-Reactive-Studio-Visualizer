import React, { useId, useState } from 'react';
import { Aperture, ChevronDown, Lock } from 'lucide-react';
import { useStudioStore } from '../store/studioStore';
import { CAMERA_MODES, CAMERA_MODE_DESCRIPTIONS, CAMERA_MODE_LABELS } from '../webgl/cameraRig';
import { RotaryKnob } from './RotaryKnob';
import { useAutomatedMacro } from './useAutomatedMacro';

const pct = (v: number) => `${Math.round(v * 100)}%`;

/**
 * Collapsible "Camera & Optics" section: the beat-locked camera move and its intensity, camera
 * shake, and the lens optics (chromatic aberration, vignette). All of it is saved with the patch
 * and locked while an offline render runs. Knobs show timeline / MIDI automation when present.
 */
export const CameraOpticsPanel: React.FC = () => {
  const postProcess = useStudioStore((s) => s.postProcess);
  const setCamera = useStudioStore((s) => s.setCamera);
  const setOptics = useStudioStore((s) => s.setOptics);
  const locked = useStudioStore((s) => s.offlineRenderActive);
  const [open, setOpen] = useState(true);
  const panelId = useId();
  const autoShake = useAutomatedMacro('cameraShake');
  const autoCa = useAutomatedMacro('chromaticAberration');
  const autoVignette = useAutomatedMacro('vignette');

  const camera = postProcess.camera;
  const isStatic = camera.mode === 'static';

  return (
    <section className="border-t border-white/8 pt-4 space-y-3">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-1.5 text-left"
      >
        <Aperture className="w-4 h-4 text-cyan-300 shrink-0" />
        <span className="text-sm font-medium text-white">Camera &amp; Optics</span>
        {!isStatic && <span className="text-[10px] font-mono text-cyan-300/90">{CAMERA_MODE_LABELS[camera.mode]}</span>}
        {locked && (
          <span className="inline-flex items-center gap-1 text-[10px] text-amber-300/90" title="Locked while an offline render runs">
            <Lock className="w-3 h-3" />
            Rendering
          </span>
        )}
        <ChevronDown className={`w-4 h-4 ml-auto text-[#8A8A93] transition-transform ${open ? '' : '-rotate-90'}`} />
      </button>

      {open && (
        <div id={panelId} className="space-y-4">
          <div>
            <p className="text-[11px] text-[#A1A1AA] mb-1.5">Camera Move (beat-locked)</p>
            <div role="radiogroup" aria-label="Camera move" className="grid grid-cols-3 gap-1">
              {CAMERA_MODES.map((mode) => {
                const active = camera.mode === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={locked}
                    title={CAMERA_MODE_DESCRIPTIONS[mode]}
                    onClick={() => setCamera({ mode })}
                    className={`px-1.5 py-1.5 text-[10px] font-medium rounded-md border transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                      active
                        ? 'bg-cyan-400/15 border-cyan-400/50 text-cyan-200'
                        : 'bg-[#09090B] border-white/10 text-[#8A8A93] hover:text-white hover:border-white/25'
                    }`}
                  >
                    {CAMERA_MODE_LABELS[mode]}
                  </button>
                );
              })}
            </div>
            <p className="mt-1.5 text-[10px] leading-snug text-[#8A8A93]">{CAMERA_MODE_DESCRIPTIONS[camera.mode]}</p>
          </div>

          <label className="block">
            <span className="flex justify-between text-[11px] text-[#A1A1AA] mb-0.5">
              <span>Move Intensity</span>
              <span className="font-mono text-white">{isStatic ? '—' : pct(camera.intensity)}</span>
            </span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={camera.intensity}
              disabled={locked || isStatic}
              aria-label="Camera move intensity"
              onChange={(e) => setCamera({ intensity: Number(e.target.value) })}
              className="w-full accent-cyan-400 disabled:opacity-40 disabled:cursor-not-allowed"
            />
          </label>

          <div className="grid grid-cols-3 gap-2">
            <RotaryKnob
              label="Shake"
              value={camera.shake}
              min={0}
              max={1}
              step={0.01}
              defaultValue={0}
              accent="amber"
              formatValue={pct}
              automatedValue={autoShake ? autoShake.value : null}
              automationSource={autoShake?.source}
              disabled={locked || autoShake !== null}
              onChange={(next) => setCamera({ shake: next })}
            />
            <RotaryKnob
              label="Chroma Ab."
              value={postProcess.chromaticAberration}
              min={0}
              max={1}
              step={0.02}
              defaultValue={0.2}
              accent="cyan"
              formatValue={pct}
              automatedValue={autoCa ? autoCa.value : null}
              automationSource={autoCa?.source}
              disabled={locked || autoCa !== null}
              onChange={(next) => setOptics({ chromaticAberration: next })}
            />
            <RotaryKnob
              label="Vignette"
              value={postProcess.vignette}
              min={0}
              max={1}
              step={0.01}
              defaultValue={0}
              accent="emerald"
              formatValue={pct}
              automatedValue={autoVignette ? autoVignette.value : null}
              automationSource={autoVignette?.source}
              disabled={locked || autoVignette !== null}
              onChange={(next) => setOptics({ vignette: next })}
            />
          </div>
          <p className="text-[10px] leading-snug text-[#8A8A93]">
            The frame zooms in just enough that roll, moves and shake never show an edge. Shake, chromatic
            aberration and vignette are also Patch Matrix targets and timeline lanes. Safe Mode halves shake.
          </p>
        </div>
      )}
    </section>
  );
};
