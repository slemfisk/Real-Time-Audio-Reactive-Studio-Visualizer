import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Clapperboard, Lock, Plus, Trash2 } from 'lucide-react';
import { studioAudioEngine } from '../audio/audioEngine';
import { barToSeconds, liveTimelineState, secondsToBar, type TimelineGrid } from '../audio/timelineEvaluator';
import { SHADER_SCENE_IDS, type ShaderSceneId } from '../shared/sceneRegistry';
import {
  CUE_FADE_MAX_SEC,
  KEYFRAME_BAR_STEP,
  TIMELINE_MACROS,
  TIMELINE_MACRO_IDS,
  formatBarPosition,
  makeTimelineId,
  CUE_TRANSITIONS,
  CUE_TRANSITION_LABELS,
} from '../shared/timeline';
import { useStudioStore } from '../store/studioStore';
import type { CueTransition, MacroKeyframe, SceneCue, TimelineConfig, TimelineCurve, TimelineMacroId } from '../types/studio';
import { SHADER_SCENE_BY_ID } from '../webgl/shaders';

const PX_PER_BAR = 18;
const LANE_H = 22;
const fieldClass =
  'bg-[#09090B] border border-white/12 rounded-md px-2 py-1 text-xs text-white focus:outline-none focus:border-cyan-400/60 disabled:opacity-50';

/** One hue per scene, so cue blocks read at a glance. */
const SCENE_HUES: Record<ShaderSceneId, number> = SHADER_SCENE_IDS.reduce(
  (acc, id, i) => ({ ...acc, [id]: Math.round((i * 360) / SHADER_SCENE_IDS.length + 190) % 360 }),
  {} as Record<ShaderSceneId, number>
);

type Selection = { kind: 'cue'; id: string } | { kind: 'kf'; macro: TimelineMacroId; id: string } | null;

function sceneName(id: string): string {
  const scene = SHADER_SCENE_BY_ID[id as ShaderSceneId];
  return scene ? scene.name.split(/\s+[—-]\s+/)[0] : id;
}

/**
 * Bar-locked Timeline strip: scene cues and macro keyframe lanes on the loaded stem's beat grid.
 * The playhead and the "now" readout are written straight to the DOM from a rAF loop (no React
 * re-render per frame). Editing is locked while an offline render runs.
 */
export const SceneTimeline: React.FC = () => {
  const timeline = useStudioStore((s) => s.postProcess.timeline);
  const setTimeline = useStudioStore((s) => s.setTimeline);
  const stemGrid = useStudioStore((s) => s.stemGrid);
  const baseSceneId = useStudioStore((s) => s.shaderId);
  const locked = useStudioStore((s) => s.offlineRenderActive);
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<Selection>(null);
  const [newLaneMacro, setNewLaneMacro] = useState<TimelineMacroId>('bloomIntensity');
  const playheadRef = useRef<HTMLDivElement | null>(null);
  const readoutRef = useRef<HTMLSpanElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const playheadBarRef = useRef(1);

  const grid: TimelineGrid | null = useMemo(
    () => (stemGrid ? { bpm: stemGrid.bpm, downbeatSec: stemGrid.downbeatSec } : null),
    [stemGrid]
  );
  const totalBars = stemGrid && grid ? Math.max(1, Math.ceil(secondsToBar(stemGrid.durationSec, grid))) : 0;
  const width = totalBars * PX_PER_BAR;
  const barX = (bar: number) => (bar - 1) * PX_PER_BAR;

  // Playhead + readout, ~30 Hz, straight to the DOM
  useEffect(() => {
    if (!grid) return;
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (now - last < 33) return;
      last = now;
      const el = studioAudioEngine.getSourceType() === 'file' ? studioAudioEngine.getAudioElement() : null;
      const t = el ? el.currentTime : 0;
      const bar = secondsToBar(t, grid);
      playheadBarRef.current = bar;
      const ph = playheadRef.current;
      if (ph) ph.style.transform = `translateX(${Math.max(0, barX(bar))}px)`;
      const ro = readoutRef.current;
      if (ro) {
        const f = liveTimelineState.frame;
        const now =
          f && liveTimelineState.active
            ? f.sceneB
              ? `${sceneName(f.sceneA.id)} → ${sceneName(f.sceneB.id)} ${Math.round(f.mix * 100)}%`
              : sceneName(f.sceneA.id)
            : sceneName(baseSceneId);
        ro.textContent = `Bar ${bar < 1 ? '–' : bar.toFixed(2)} · ${now}`;
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // barX only depends on the constant scale
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, grid, baseSceneId]); // open: re-binds the playhead element after expanding

  const update = (next: TimelineConfig) => setTimeline(next);
  const playheadBar = () => Math.max(1, playheadBarRef.current);

  const addCue = () => {
    const bar = Math.max(1, Math.round(playheadBar()));
    // The scene after whatever is showing at that bar
    const showing =
      [...timeline.cues].reverse().find((c) => c.bar <= bar)?.sceneId ?? baseSceneId;
    const nextId = SHADER_SCENE_IDS[(SHADER_SCENE_IDS.indexOf(showing) + 1) % SHADER_SCENE_IDS.length];
    const cue: SceneCue = { id: makeTimelineId('cue'), bar, sceneId: nextId, fadeSec: 0, transition: 'crossfade' };
    update({ ...timeline, enabled: true, cues: [...timeline.cues.filter((c) => c.bar !== bar), cue] });
    setSelection({ kind: 'cue', id: cue.id });
  };

  const addKeyframe = (macro: TimelineMacroId) => {
    const bar = Math.max(1, Math.round(playheadBar() / KEYFRAME_BAR_STEP) * KEYFRAME_BAR_STEP);
    const spec = TIMELINE_MACROS[macro];
    const kf: MacroKeyframe = { id: makeTimelineId('kf'), bar, value: spec.defaultValue, curve: 'smooth' };
    const lanes = timeline.lanes.some((l) => l.macro === macro)
      ? timeline.lanes.map((l) =>
          l.macro === macro ? { ...l, keyframes: [...l.keyframes.filter((k) => k.bar !== bar), kf] } : l
        )
      : [...timeline.lanes, { macro, keyframes: [kf] }];
    update({ ...timeline, enabled: true, lanes });
    setSelection({ kind: 'kf', macro, id: kf.id });
  };

  const patchCue = (id: string, patch: Partial<SceneCue>) =>
    update({ ...timeline, cues: timeline.cues.map((c) => (c.id === id ? { ...c, ...patch } : c)) });
  const removeCue = (id: string) => {
    update({ ...timeline, cues: timeline.cues.filter((c) => c.id !== id) });
    setSelection(null);
  };
  const patchKf = (macro: TimelineMacroId, id: string, patch: Partial<MacroKeyframe>) =>
    update({
      ...timeline,
      lanes: timeline.lanes.map((l) =>
        l.macro === macro ? { ...l, keyframes: l.keyframes.map((k) => (k.id === id ? { ...k, ...patch } : k)) } : l
      ),
    });
  const removeKf = (macro: TimelineMacroId, id: string) => {
    update({
      ...timeline,
      lanes: timeline.lanes.map((l) => (l.macro === macro ? { ...l, keyframes: l.keyframes.filter((k) => k.id !== id) } : l)),
    });
    setSelection(null);
  };

  const seekToBar = (bar: number) => {
    if (!grid || !stemGrid) return;
    studioAudioEngine.seekFile(barToSeconds(bar, grid) / stemGrid.durationSec);
  };

  const selectedCue = selection?.kind === 'cue' ? timeline.cues.find((c) => c.id === selection.id) : undefined;
  const selectedKf =
    selection?.kind === 'kf'
      ? timeline.lanes.find((l) => l.macro === selection.macro)?.keyframes.find((k) => k.id === selection.id)
      : undefined;
  const automatedCount = timeline.cues.length + timeline.lanes.reduce((n, l) => n + l.keyframes.length, 0);

  // Cue blocks: each cue's scene spans to the next cue (the first block is the patch's scene)
  const cueBlocks = useMemo(() => {
    const blocks: Array<{ key: string; from: number; to: number; sceneId: string; cue: SceneCue | null }> = [];
    let from = 1;
    let sceneId: string = baseSceneId;
    let cue: SceneCue | null = null;
    for (const c of timeline.cues) {
      blocks.push({ key: cue ? cue.id : 'base', from, to: c.bar, sceneId, cue });
      from = c.bar;
      sceneId = c.sceneId;
      cue = c;
    }
    blocks.push({ key: cue ? cue.id : 'base', from, to: Math.max(from + 1, totalBars + 1), sceneId, cue });
    return blocks.filter((b) => b.to > b.from);
  }, [timeline.cues, baseSceneId, totalBars]);

  return (
    <div className="fixed left-1/2 -translate-x-1/2 bottom-[88px] z-20 w-[min(760px,calc(100vw-2rem))] bg-[#121215]/92 backdrop-blur-md border border-white/10 rounded-xl">
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1.5 text-left"
        >
          <Clapperboard className="w-4 h-4 text-cyan-300" />
          <span className="text-xs font-medium text-white">Timeline</span>
          <ChevronDown className={`w-4 h-4 text-[#8A8A93] transition-transform ${open ? '' : '-rotate-90'}`} />
        </button>
        <label className="flex items-center gap-1.5 text-[11px] text-[#A1A1AA]">
          <input
            type="checkbox"
            aria-label="Timeline enabled"
            checked={timeline.enabled}
            disabled={locked}
            onChange={(e) => update({ ...timeline, enabled: e.target.checked })}
            className="accent-cyan-400"
          />
          On
        </label>
        <span className="text-[11px] text-[#8A8A93] font-mono truncate">
          {stemGrid ? (
            <>
              {stemGrid.bpm} BPM{stemGrid.overridden ? ' (set)' : ''} · <span ref={readoutRef} className="text-white" />
            </>
          ) : (
            `${automatedCount} cue${automatedCount === 1 ? '' : 's'} / keyframes · needs a stem with a trusted beat grid`
          )}
        </span>
        {locked && (
          <span className="ml-auto inline-flex items-center gap-1 text-[10px] text-amber-300/90">
            <Lock className="w-3 h-3" />
            Rendering
          </span>
        )}
      </div>

      {open && (
        <div className="border-t border-white/8 px-3 pb-3 pt-2 space-y-2">
          {!stemGrid || !grid ? (
            <p className="text-xs text-[#8A8A93]">
              Load a stem with a steady beat (or set its tempo in Export Video → Offline Render). Cues and
              keyframes snap to its bars, so the same patch follows any track.
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={addCue}
                  disabled={locked}
                  className="inline-flex items-center gap-1 px-2 py-1 text-xs text-cyan-300 bg-cyan-500/12 hover:bg-cyan-500/20 rounded-md disabled:opacity-40"
                >
                  <Plus className="w-3.5 h-3.5" /> Scene Cue at Playhead
                </button>
                <select
                  aria-label="Macro for new keyframe"
                  value={newLaneMacro}
                  disabled={locked}
                  onChange={(e) => setNewLaneMacro(e.target.value as TimelineMacroId)}
                  className={fieldClass}
                >
                  {TIMELINE_MACRO_IDS.map((m) => (
                    <option key={m} value={m}>
                      {TIMELINE_MACROS[m].label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => addKeyframe(newLaneMacro)}
                  disabled={locked}
                  className="inline-flex items-center gap-1 px-2 py-1 text-xs text-cyan-300 bg-cyan-500/12 hover:bg-cyan-500/20 rounded-md disabled:opacity-40"
                >
                  <Plus className="w-3.5 h-3.5" /> Keyframe at Playhead
                </button>
              </div>

              <div ref={scrollRef} className="overflow-x-auto rounded-md bg-[#09090B] border border-white/8">
                <div className="relative" style={{ width: width + 1 }}>
                  {/* Ruler: click to seek */}
                  <div
                    className="relative h-4 cursor-pointer border-b border-white/8"
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      seekToBar(1 + (e.clientX - rect.left) / PX_PER_BAR);
                    }}
                    title="Click to seek"
                  >
                    {Array.from({ length: Math.ceil(totalBars / 4) }, (_, i) => i * 4 + 1).map((bar) => (
                      <span
                        key={bar}
                        className="absolute top-0 text-[9px] font-mono text-[#71717A] border-l border-white/15 pl-0.5"
                        style={{ left: barX(bar) }}
                      >
                        {bar}
                      </span>
                    ))}
                  </div>
                  {/* Scene cue lane */}
                  <div className="relative border-b border-white/8" style={{ height: LANE_H }}>
                    {cueBlocks.map((b) => {
                      const hue = SCENE_HUES[b.sceneId as ShaderSceneId] ?? 200;
                      const selected = b.cue && selection?.kind === 'cue' && selection.id === b.cue.id;
                      return (
                        <button
                          key={`${b.key}-${b.from}`}
                          type="button"
                          disabled={!b.cue}
                          onClick={() => b.cue && setSelection({ kind: 'cue', id: b.cue.id })}
                          title={`${b.cue ? formatBarPosition(b.from) : 'Patch scene'}: ${sceneName(b.sceneId)}`}
                          className={`absolute top-0.5 bottom-0.5 rounded-sm text-[9px] text-white/90 text-left px-1 truncate ${
                            selected ? 'ring-1 ring-white' : ''
                          }`}
                          style={{
                            left: barX(b.from),
                            width: Math.max(2, (b.to - b.from) * PX_PER_BAR - 1),
                            background: `hsla(${hue}, 70%, 45%, ${b.cue ? 0.55 : 0.25})`,
                          }}
                        >
                          {b.cue && b.cue.fadeSec > 0 && (
                            <span
                              className="absolute inset-y-0 left-0 bg-gradient-to-r from-black/50 to-transparent"
                              style={{ width: (b.cue.fadeSec / ((60 / grid.bpm) * 4)) * PX_PER_BAR }}
                            />
                          )}
                          <span className="relative">{sceneName(b.sceneId)}</span>
                        </button>
                      );
                    })}
                  </div>
                  {/* Macro lanes */}
                  {timeline.lanes.map((lane) => {
                    const spec = TIMELINE_MACROS[lane.macro];
                    const y = (v: number) => LANE_H - 3 - ((v - spec.min) / (spec.max - spec.min)) * (LANE_H - 6);
                    const pts = lane.keyframes.map((k) => `${barX(k.bar)},${y(k.value)}`);
                    const first = lane.keyframes[0];
                    const last = lane.keyframes[lane.keyframes.length - 1];
                    return (
                      <div key={lane.macro} className="relative border-b border-white/8" style={{ height: LANE_H }}>
                        <svg className="absolute inset-0" width={width} height={LANE_H} aria-hidden>
                          <polyline
                            fill="none"
                            stroke="rgba(34,211,238,0.7)"
                            strokeWidth={1.25}
                            points={[`0,${y(first.value)}`, ...pts, `${width},${y(last.value)}`].join(' ')}
                          />
                        </svg>
                        <span className="absolute left-1 top-0.5 text-[9px] text-[#A1A1AA] pointer-events-none">
                          {spec.label}
                        </span>
                        {lane.keyframes.map((k) => {
                          const selected = selection?.kind === 'kf' && selection.id === k.id;
                          return (
                            <button
                              key={k.id}
                              type="button"
                              aria-label={`${spec.label} keyframe, ${formatBarPosition(k.bar)}`}
                              onClick={() => setSelection({ kind: 'kf', macro: lane.macro, id: k.id })}
                              className={`absolute w-2.5 h-2.5 -ml-[5px] -mt-[5px] rotate-45 border ${
                                selected ? 'bg-white border-white' : 'bg-cyan-400 border-cyan-200'
                              }`}
                              style={{ left: barX(k.bar), top: y(k.value) }}
                            />
                          );
                        })}
                      </div>
                    );
                  })}
                  <div
                    ref={playheadRef}
                    className="absolute top-0 bottom-0 w-px bg-amber-300 pointer-events-none"
                    style={{ left: 0 }}
                  />
                </div>
              </div>

              {selectedCue && (
                <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#A1A1AA]">
                  <span className="text-white font-medium">Cue</span>
                  <label className="flex items-center gap-1">
                    Bar
                    <input
                      type="number"
                      aria-label="Cue bar"
                      min={1}
                      step={1}
                      value={selectedCue.bar}
                      disabled={locked}
                      onChange={(e) => patchCue(selectedCue.id, { bar: Number(e.target.value) })}
                      className={`${fieldClass} w-16`}
                    />
                  </label>
                  <select
                    aria-label="Cue scene"
                    value={selectedCue.sceneId}
                    disabled={locked}
                    onChange={(e) => patchCue(selectedCue.id, { sceneId: e.target.value as ShaderSceneId })}
                    className={fieldClass}
                  >
                    {SHADER_SCENE_IDS.map((id) => (
                      <option key={id} value={id}>
                        {sceneName(id)}
                      </option>
                    ))}
                  </select>
                  <label className="flex items-center gap-1">
                    Fade
                    <input
                      type="range"
                      aria-label="Cue crossfade seconds"
                      min={0}
                      max={CUE_FADE_MAX_SEC}
                      step={0.05}
                      value={selectedCue.fadeSec}
                      disabled={locked}
                      onChange={(e) => patchCue(selectedCue.id, { fadeSec: Number(e.target.value) })}
                      className="accent-cyan-400 w-24"
                    />
                    <span className="font-mono text-white w-12">
                      {selectedCue.fadeSec === 0 ? 'cut' : `${selectedCue.fadeSec.toFixed(2)}s`}
                    </span>
                  </label>
                  <select
                    aria-label="Cue transition style"
                    title="How this cue's fade looks (needs a fade above 0)"
                    value={selectedCue.transition}
                    disabled={locked || selectedCue.fadeSec === 0}
                    onChange={(e) => patchCue(selectedCue.id, { transition: e.target.value as CueTransition })}
                    className={fieldClass}
                  >
                    {CUE_TRANSITIONS.map((t) => (
                      <option key={t} value={t}>
                        {CUE_TRANSITION_LABELS[t]}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => removeCue(selectedCue.id)}
                    disabled={locked}
                    aria-label="Delete cue"
                    className="ml-auto p-1 text-[#8A8A93] hover:text-rose-300 disabled:opacity-40"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {selectedKf && selection?.kind === 'kf' && (
                <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#A1A1AA]">
                  <span className="text-white font-medium">{TIMELINE_MACROS[selection.macro].label}</span>
                  <label className="flex items-center gap-1">
                    Bar
                    <input
                      type="number"
                      aria-label="Keyframe bar"
                      min={1}
                      step={KEYFRAME_BAR_STEP}
                      value={selectedKf.bar}
                      disabled={locked}
                      onChange={(e) => patchKf(selection.macro, selectedKf.id, { bar: Number(e.target.value) })}
                      className={`${fieldClass} w-20`}
                    />
                  </label>
                  <label className="flex items-center gap-1">
                    Value
                    <input
                      type="range"
                      aria-label="Keyframe value"
                      min={TIMELINE_MACROS[selection.macro].min}
                      max={TIMELINE_MACROS[selection.macro].max}
                      step={TIMELINE_MACROS[selection.macro].step}
                      value={selectedKf.value}
                      disabled={locked}
                      onChange={(e) => patchKf(selection.macro, selectedKf.id, { value: Number(e.target.value) })}
                      className="accent-cyan-400 w-28"
                    />
                    <span className="font-mono text-white w-10">
                      {selectedKf.value.toFixed(2)}
                      {TIMELINE_MACROS[selection.macro].kind === 'multiplier' ? '×' : ''}
                    </span>
                  </label>
                  <select
                    aria-label="Keyframe curve"
                    value={selectedKf.curve}
                    disabled={locked}
                    onChange={(e) =>
                      patchKf(selection.macro, selectedKf.id, { curve: e.target.value as TimelineCurve })
                    }
                    className={fieldClass}
                  >
                    <option value="linear">Linear</option>
                    <option value="smooth">Smoothstep</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => removeKf(selection.macro, selectedKf.id)}
                    disabled={locked}
                    aria-label="Delete keyframe"
                    className="ml-auto p-1 text-[#8A8A93] hover:text-rose-300 disabled:opacity-40"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};
