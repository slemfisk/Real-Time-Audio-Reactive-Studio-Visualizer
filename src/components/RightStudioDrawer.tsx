import React from 'react';
import { Plus, RotateCcw, ShieldCheck, Trash2, X } from 'lucide-react';
import { useStudioStore } from '../store/studioStore';
import { SHADER_SCENES, SHADER_SCENE_BY_ID } from '../webgl/shaders';
import { studioAudioEngine } from '../audio/audioEngine';
import { RotaryKnob } from './RotaryKnob';
import { ColorGradeControls, OverlayBrandingSection } from './GradeOverlayControls';
import { DspCrossoversPanel } from './DspCrossoversPanel';
import { StemSidechainPanel, useMissingStemSlots } from './StemSidechainPanel';
import { STEM_SLOT_BY_SOURCE, STEM_SLOT_LABELS, isStemSource } from '../audio/stemSidechain';
import { useAutomatedMacro, useLiveMidiVersion } from './useAutomatedMacro';
import { MidiPanel } from './MidiPanel';
import { FactoryPresetBrowser } from './FactoryPresetBrowser';
import { liveMidiMacros } from '../midi/liveMidiMacros';
import { formatHz } from '../shared/dspConfig';
import type {
  FftSizeOption,
  ModulationCurve,
  ModulationSource,
} from '../types/studio';

/** Patch Matrix sources; the six band labels show the current crossovers. */
function modSourceOptions(crossoversHz: readonly number[]): Array<{ value: ModulationSource; label: string }> {
  const edges = [20, ...crossoversHz, 20000];
  const range = (b: number) => `${formatHz(edges[b]).replace(' Hz', '')}–${formatHz(edges[b + 1])}`;
  return [
    { value: 'uSub', label: `Sub (${range(0)})` },
    { value: 'uBass', label: `Bass (${range(1)})` },
    { value: 'uLowMid', label: `Low-Mid (${range(2)})` },
    { value: 'uMid', label: `Mid (${range(3)})` },
    { value: 'uHighMid', label: `High-Mid (${range(4)})` },
    { value: 'uAir', label: `Air (${range(5)})` },
    { value: 'uTransient', label: 'Transient (adaptive onset)' },
    { value: 'uBeatPulse', label: 'Beat Onset Impulse' },
    { value: 'uRms', label: 'Master RMS Loudness' },
    { value: 'uPeak', label: 'True Peak Transient' },
    { value: 'uStereoWidth', label: 'Stereo Width (Side / Mid+Side)' },
    { value: 'stemDrums', label: 'Stem: Drums' },
    { value: 'stemBass', label: 'Stem: Bass' },
    { value: 'stemVocals', label: 'Stem: Vocals' },
    { value: 'stemOther', label: 'Stem: Other' },
    { value: 'lfoSine', label: 'Internal LFO (Sine)' },
    { value: 'lfoSaw', label: 'Internal LFO (Ramp)' },
  ];
}

const MOD_CURVES: Array<{ value: ModulationCurve; label: string }> = [
  { value: 'linear', label: 'Linear' },
  { value: 'exp', label: 'Exponential (x²)' },
  { value: 'log', label: 'Logarithmic (√x)' },
  { value: 'gate', label: 'Threshold Gate' },
];

function rgbFloatToHex(rgb: number[]): string {
  const toHex = (c: number) =>
    Math.max(0, Math.min(255, Math.round(c * 255)))
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(rgb[0] ?? 0)}${toHex(rgb[1] ?? 0)}${toHex(rgb[2] ?? 0)}`;
}

function hexToRgbFloat(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return [
    Number.isFinite(r) ? r : 0,
    Number.isFinite(g) ? g : 0,
    Number.isFinite(b) ? b : 0,
  ];
}

export const RightStudioDrawer: React.FC = () => {
  const rightDrawerOpen = useStudioStore((s) => s.rightDrawerOpen);
  const performanceMode = useStudioStore((s) => s.performanceMode);
  const rightTab = useStudioStore((s) => s.rightTab);
  const shaderId = useStudioStore((s) => s.shaderId);
  const uniforms = useStudioStore((s) => s.uniforms);
  const dspConfig = useStudioStore((s) => s.dspConfig);
  const modulations = useStudioStore((s) => s.modulations);
  const postProcess = useStudioStore((s) => s.postProcess);

  const setRightDrawerOpen = useStudioStore((s) => s.setRightDrawerOpen);
  const setRightTab = useStudioStore((s) => s.setRightTab);
  const setShaderScene = useStudioStore((s) => s.setShaderScene);
  const setUniform = useStudioStore((s) => s.setUniform);
  const setDspConfig = useStudioStore((s) => s.setDspConfig);
  const setPostProcess = useStudioStore((s) => s.setPostProcess);
  const addModulation = useStudioStore((s) => s.addModulation);
  const updateModulation = useStudioStore((s) => s.updateModulation);
  const removeModulation = useStudioStore((s) => s.removeModulation);
  const missingStems = useMissingStemSlots();
  const modSources = React.useMemo(() => modSourceOptions(dspConfig.crossoversHz), [dspConfig.crossoversHz]);
  // Timeline macro automation, shown on the controls it drives (base values are not changed)
  const autoReactivity = useAutomatedMacro('reactivityGain');
  const autoGeometry = useAutomatedMacro('geometryScale');
  const autoBloom = useAutomatedMacro('bloomIntensity');
  // Re-renders while MIDI moves route depths, so their knobs follow the hardware
  useLiveMidiVersion();

  if (performanceMode || !rightDrawerOpen) return null;

  const activeScene = SHADER_SCENE_BY_ID[shaderId];
  const floatParams = activeScene.parameters.filter((p) => p.type === 'float');
  // Same target the renderer scales: Geometry Scale, else Displacement on the classic scenes
  const geometryKey = floatParams.some((p) => p.key === 'uGeometryScale')
    ? 'uGeometryScale'
    : floatParams.some((p) => p.key === 'uDisplacement')
    ? 'uDisplacement'
    : null;
  const paramAutomation = (key: string) =>
    key === 'uReactivityGain' ? autoReactivity : key === geometryKey ? autoGeometry : null;
  const colorParams = activeScene.parameters.filter((p) => p.type === 'color');

  const modulatableTargets = [
    ...floatParams.map((p) => ({ key: p.key, label: p.label })),
    { key: 'uBloomIntensity', label: 'Bloom Intensity' },
    { key: 'uChromaticAberration', label: 'Chromatic Aberration' },
  ];

  const handleResetSceneDefaults = () => {
    for (const p of activeScene.parameters) {
      setUniform(
        p.key,
        Array.isArray(p.defaultValue) ? [...p.defaultValue] : p.defaultValue
      );
    }
  };

  return (
    <aside
      aria-label="Studio Inspector and Patch Matrix"
      className="fixed top-16 right-4 bottom-24 w-[356px] z-20 flex flex-col bg-[#121215]/90 backdrop-blur-md border border-white/10 rounded-xl overflow-hidden"
    >
      {/* Header & Tabs */}
      <div className="flex items-center justify-between px-4 py-3 border-b border-white/8">
        <div className="flex items-center gap-1 p-1 bg-[#09090B]/90 rounded-lg border border-white/6">
          <button
            type="button"
            onClick={() => setRightTab('inspector')}
            className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              rightTab === 'inspector'
                ? 'bg-[#1E1E24] text-white'
                : 'text-[#8A8A93] hover:text-white'
            }`}
          >
            Inspector
          </button>
          <button
            type="button"
            onClick={() => setRightTab('matrix')}
            className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              rightTab === 'matrix'
                ? 'bg-[#1E1E24] text-white'
                : 'text-[#8A8A93] hover:text-white'
            }`}
          >
            Matrix ({modulations.length})
          </button>
          <button
            type="button"
            onClick={() => setRightTab('post')}
            className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              rightTab === 'post'
                ? 'bg-[#1E1E24] text-white'
                : 'text-[#8A8A93] hover:text-white'
            }`}
          >
            Grading
          </button>
          <button
            type="button"
            onClick={() => setRightTab('midi')}
            className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              rightTab === 'midi'
                ? 'bg-[#1E1E24] text-white'
                : 'text-[#8A8A93] hover:text-white'
            }`}
          >
            MIDI
          </button>
        </div>

        <button
          type="button"
          onClick={() => setRightDrawerOpen(false)}
          aria-label="Close Studio Inspector"
          className="p-1.5 text-[#8A8A93] hover:text-white rounded-md transition-colors"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Scrollable Workspace Content */}
      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-6">
        {rightTab === 'inspector' && (
          <>
            <FactoryPresetBrowser />

            {/* Shader Architecture Selector */}
            <section className="space-y-2.5">
              <div className="flex items-center justify-between">
                <label htmlFor="shader-scene-select" className="text-xs font-medium text-[#A1A1AA]">
                  Shader Core (GLSL 300 es)
                </label>
                <button
                  type="button"
                  onClick={handleResetSceneDefaults}
                  className="inline-flex items-center gap-1 text-[11px] text-[#8A8A93] hover:text-white transition-colors"
                >
                  <RotateCcw className="w-3 h-3" />
                  Reset
                </button>
              </div>
              <select
                id="shader-scene-select"
                value={shaderId}
                onChange={(e) => setShaderScene(e.target.value)}
                className="w-full px-3 py-2 text-xs font-medium bg-[#09090B] text-white border border-white/12 rounded-lg focus:outline-none focus:border-cyan-400"
              >
                {SHADER_SCENES.map((scene) => (
                  <option key={scene.id} value={scene.id}>
                    {scene.name} — {scene.category}
                  </option>
                ))}
              </select>
              <p className="text-xs text-[#8A8A93] leading-relaxed">{activeScene.description}</p>
            </section>

            <div className="border-t border-white/8" />

            {/* Shader Uniform Knobs */}
            <section className="space-y-3">
              <h3 className="text-xs font-medium text-[#A1A1AA]">Scene Parameters</h3>
              <div className="grid grid-cols-3 gap-y-4 gap-x-2 pt-1">
                {floatParams.map((param) => {
                  const val =
                    typeof uniforms[param.key] === 'number'
                      ? (uniforms[param.key] as number)
                      : (param.defaultValue as number);
                  return (
                    <RotaryKnob
                      key={param.key}
                      label={param.label}
                      value={val}
                      min={param.min ?? 0}
                      max={param.max ?? 1}
                      step={param.step ?? 0.01}
                      defaultValue={param.defaultValue as number}
                      accent="cyan"
                      automatedValue={(() => {
                        const a = paramAutomation(param.key);
                        return a ? val * a.value : null;
                      })()}
                      automationSource={paramAutomation(param.key)?.source}
                      onChange={(next) => setUniform(param.key, next)}
                    />
                  );
                })}
              </div>

              {/* Color Swatches */}
              {colorParams.length > 0 && (
                <div className="pt-3 grid grid-cols-2 gap-3">
                  {colorParams.map((cp) => {
                    const rgb =
                      (uniforms[cp.key] as number[] | undefined) ||
                      (cp.defaultValue as number[]);
                    const hex = rgbFloatToHex(rgb);
                    return (
                      <label
                        key={cp.key}
                        className="flex items-center justify-between px-3 py-2 bg-[#09090B] border border-white/10 rounded-lg cursor-pointer hover:border-white/20 transition-colors"
                      >
                        <span className="text-xs text-[#D4D4D8] truncate pr-2">{cp.label}</span>
                        <input
                          type="color"
                          value={hex}
                          onChange={(e) => setUniform(cp.key, hexToRgbFloat(e.target.value))}
                          aria-label={cp.label}
                          className="w-6 h-6 rounded border-0 bg-transparent cursor-pointer shrink-0"
                        />
                      </label>
                    );
                  })}
                </div>
              )}
            </section>

            <div className="border-t border-white/8" />

            {/* DSP Envelope & FFT Calibration */}
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-medium text-[#A1A1AA]">DSP Envelope & FFT</h3>
                <div className="flex items-center gap-1 bg-[#09090B] p-0.5 rounded-md border border-white/8">
                  {([1024, 2048, 4096] as FftSizeOption[]).map((size) => (
                    <button
                      key={size}
                      type="button"
                      onClick={() => {
                        setDspConfig({ fftSize: size });
                        studioAudioEngine.applyFftSize(size);
                      }}
                      className={`px-2 py-0.5 font-mono text-[11px] rounded transition-colors tabular-nums ${
                        dspConfig.fftSize === size
                          ? 'bg-[#1E1E24] text-cyan-300'
                          : 'text-[#8A8A93] hover:text-white'
                      }`}
                    >
                      {size}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2 pt-1">
                <RotaryKnob
                  label="Input Gain"
                  value={dspConfig.inputGainDb}
                  min={-18}
                  max={18}
                  step={0.5}
                  defaultValue={0}
                  unit="dB"
                  accent="emerald"
                  onChange={(next) => {
                    setDspConfig({ inputGainDb: next });
                    studioAudioEngine.setInputGainDb(next);
                  }}
                />
                <RotaryKnob
                  label="Attack"
                  value={dspConfig.attackMs}
                  min={2}
                  max={120}
                  step={1}
                  defaultValue={12}
                  unit="ms"
                  accent="cyan"
                  onChange={(next) => setDspConfig({ attackMs: next })}
                />
                <RotaryKnob
                  label="Release"
                  value={dspConfig.releaseMs}
                  min={30}
                  max={650}
                  step={5}
                  defaultValue={180}
                  unit="ms"
                  accent="amber"
                  onChange={(next) => setDspConfig({ releaseMs: next })}
                />
              </div>
            </section>

            <DspCrossoversPanel />
            <StemSidechainPanel />
          </>
        )}

        {rightTab === 'matrix' && (
          <section className="space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-medium text-white">Modular Patch Matrix</h3>
                <p className="text-xs text-[#8A8A93]">
                  Route perceptual frequency bands to shader uniforms
                </p>
              </div>
              <button
                type="button"
                onClick={() => addModulation()}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-cyan-300 bg-cyan-500/12 hover:bg-cyan-500/20 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Route
              </button>
            </div>

            {modulations.length === 0 && (
              <div className="py-8 text-center text-xs text-[#8A8A93]">
                No active modulation cables. Click Add Route to map audio bands to visual uniforms.
              </div>
            )}

            <div className="divide-y divide-white/8">
              {modulations.map((route, idx) => (
                <div key={route.id} className="py-4 first:pt-1 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] text-cyan-400 tabular-nums">
                      0{idx + 1}. Cable Route
                    </span>
                    <button
                      type="button"
                      onClick={() => removeModulation(route.id)}
                      aria-label={`Remove modulation route ${idx + 1}`}
                      className="p-1 text-[#8A8A93] hover:text-rose-400 rounded transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-[11px] text-[#8A8A93] mb-1">Source</label>
                      <select
                        value={route.source}
                        onChange={(e) =>
                          updateModulation(route.id, {
                            source: e.target.value as ModulationSource,
                          })
                        }
                        aria-label="Modulation Source"
                        className="w-full px-2.5 py-1.5 text-xs bg-[#09090B] text-white border border-white/10 rounded-md focus:outline-none focus:border-cyan-400"
                      >
                        {modSources.map((src) => (
                          <option key={src.value} value={src.value}>
                            {src.label}
                          </option>
                        ))}
                      </select>
                      {isStemSource(route.source) && missingStems.includes(STEM_SLOT_BY_SOURCE[route.source]) && (
                        <p className="mt-1 text-[10px] leading-snug text-amber-300/90">
                          No {STEM_SLOT_LABELS[STEM_SLOT_BY_SOURCE[route.source]].toLowerCase()} stem loaded: reads 0. Load it under Inspector → Stem Sidechain.
                        </p>
                      )}
                    </div>

                    <div>
                      <label className="block text-[11px] text-[#8A8A93] mb-1">Target</label>
                      <select
                        value={route.target}
                        onChange={(e) => updateModulation(route.id, { target: e.target.value })}
                        aria-label="Modulation Target"
                        className="w-full px-2.5 py-1.5 text-xs bg-[#09090B] text-white border border-white/10 rounded-md focus:outline-none focus:border-cyan-400"
                      >
                        {modulatableTargets.map((tgt) => (
                          <option key={tgt.key} value={tgt.key}>
                            {tgt.label}
                          </option>
                        ))}
                        {/* Scenes expose different parameters: name a route the active scene
                            ignores instead of showing it under some other target */}
                        {!modulatableTargets.some((tgt) => tgt.key === route.target) && (
                          <option value={route.target}>{route.target} (not in this scene)</option>
                        )}
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-2 items-center pt-1">
                    <div>
                      <label className="block text-[11px] text-[#8A8A93] mb-1">Curve</label>
                      <select
                        value={route.curve}
                        onChange={(e) =>
                          updateModulation(route.id, {
                            curve: e.target.value as ModulationCurve,
                          })
                        }
                        aria-label="Response Curve"
                        className="w-full px-2 py-1.5 text-xs bg-[#09090B] text-white border border-white/10 rounded-md focus:outline-none focus:border-cyan-400"
                      >
                        {MOD_CURVES.map((c) => (
                          <option key={c.value} value={c.value}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <RotaryKnob
                      label="Amount"
                      value={route.amount}
                      min={-1}
                      max={1}
                      step={0.02}
                      defaultValue={0.5}
                      accent="cyan"
                      formatValue={(v) => `${v >= 0 ? '+' : ''}${Math.round(v * 100)}%`}
                      automatedValue={(() => {
                        const midi = liveMidiMacros.routeTarget(route.id);
                        return midi === midi ? midi : null;
                      })()}
                      automationSource="midi"
                      disabled={liveMidiMacros.routeTarget(route.id) === liveMidiMacros.routeTarget(route.id)}
                      onChange={(next) => updateModulation(route.id, { amount: next })}
                    />

                    <RotaryKnob
                      label="Sensitivity"
                      value={route.sensitivity}
                      min={0.2}
                      max={3.0}
                      step={0.05}
                      defaultValue={1.0}
                      accent="emerald"
                      formatValue={(v) => `${v.toFixed(2)}x`}
                      onChange={(next) => updateModulation(route.id, { sensitivity: next })}
                    />
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {rightTab === 'midi' && <MidiPanel />}

        {rightTab === 'post' && (
          <section className="space-y-6">
            <ColorGradeControls />

            <div className="border-t border-white/8 pt-4">
              <h3 className="text-sm font-medium text-white">Studio Post-Processing</h3>
              <p className="text-xs text-[#8A8A93] mt-0.5">
                Dual-Kawase HDR Bloom, ACES Filmic tone mapping & anti-banding dither
              </p>
            </div>

            <div className="grid grid-cols-2 gap-y-5 gap-x-4 pt-1">
              <RotaryKnob
                label="Bloom Gain"
                value={postProcess.bloomIntensity}
                min={0}
                max={1.8}
                step={0.02}
                defaultValue={0.65}
                accent="cyan"
                automatedValue={autoBloom ? autoBloom.value : null}
                automationSource={autoBloom?.source}
                disabled={autoBloom !== null}
                onChange={(next) => setPostProcess({ bloomIntensity: next })}
              />
              <RotaryKnob
                label="Bloom Knee"
                value={postProcess.bloomThreshold}
                min={0.1}
                max={0.95}
                step={0.02}
                defaultValue={0.42}
                accent="amber"
                onChange={(next) => setPostProcess({ bloomThreshold: next })}
              />
              <RotaryKnob
                label="Beat Optics CA"
                value={postProcess.chromaticAberration}
                min={0}
                max={1}
                step={0.02}
                defaultValue={0.2}
                accent="cyan"
                onChange={(next) => setPostProcess({ chromaticAberration: next })}
              />
              <RotaryKnob
                label="Analog Grain"
                value={postProcess.grainAmount}
                min={0}
                max={0.18}
                step={0.005}
                defaultValue={0.045}
                accent="emerald"
                formatValue={(v) => `${Math.round(v * 1000)}‰`}
                onChange={(next) => setPostProcess({ grainAmount: next })}
              />
            </div>

            <div className="border-t border-white/8 pt-4">
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-white">
                    <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span>Safe Mode (Strobe Limiter)</span>
                  </div>
                  <p className="text-xs text-[#8A8A93] leading-relaxed">
                    Caps onset flash impulses and compresses high-luminance frame deltas for photosensitivity safety.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={postProcess.strobeLimiter}
                  onClick={() => setPostProcess({ strobeLimiter: !postProcess.strobeLimiter })}
                  className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 ${
                    postProcess.strobeLimiter
                      ? 'bg-emerald-500/20 border-emerald-400/50 text-emerald-200'
                      : 'bg-[#09090B] border-white/12 text-[#8A8A93] hover:text-white'
                  }`}
                >
                  {postProcess.strobeLimiter ? 'Enabled' : 'Off'}
                </button>
              </div>
            </div>

            <OverlayBrandingSection />
          </section>
        )}
      </div>
    </aside>
  );
};
