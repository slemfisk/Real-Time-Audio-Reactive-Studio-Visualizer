import { CUE_TRANSITIONS, TIMELINE_MACRO_IDS } from '../shared/timeline';
import type { ShaderSceneModule, TimelineConfig } from '../types/studio';

/** The part of a beat grid the timeline needs: bar n starts at downbeatSec + (n - 1) * barSec. */
export interface TimelineGrid {
  bpm: number;
  downbeatSec: number;
}

const MACRO_COUNT = TIMELINE_MACRO_IDS.length;
const MACRO_REACTIVITY = 0;
const MACRO_BLOOM = 1;
const MACRO_GEOMETRY = 2;
const MACRO_GRADE = 3;
const MACRO_CHROMATIC = 4;
const MACRO_SHAKE = 5;
const MACRO_VIGNETTE = 6;

interface CompiledLane {
  count: number;
  times: Float64Array;
  values: Float64Array;
  /** 1 = smoothstep into this keyframe, 0 = linear. */
  smooth: Uint8Array;
}

/**
 * A timeline resolved against one beat grid and base scene: cue and keyframe times in stem
 * seconds, scene modules looked up, fades clamped. Built once per edit (it allocates);
 * evaluateTimelineAtTime() then reads it without allocating.
 */
export interface CompiledTimeline {
  /** False when the timeline is off or empty: evaluation then returns the base patch. */
  active: boolean;
  baseScene: ShaderSceneModule;
  cueCount: number;
  cueTimes: Float64Array;
  /** Effective fade: the cue's fade, capped so it ends before the next cue starts. */
  cueFades: Float64Array;
  /** Transition style per cue (CUE_TRANSITIONS index). */
  cueStyles: Uint8Array;
  cueScenes: ShaderSceneModule[];
  /** Scene shown before cue k starts (the outgoing scene of its crossfade). */
  cuePrevScenes: ShaderSceneModule[];
  lanes: CompiledLane[];
}

/** Evaluated timeline state for one instant. Mutable and reused: never allocated per frame. */
export interface TimelineFrame {
  /** Scene fully shown, or the outgoing scene during a crossfade. */
  sceneA: ShaderSceneModule;
  /** Incoming scene during a crossfade, else null. */
  sceneB: ShaderSceneModule | null;
  /** Weight of sceneB, 0..1 (smoothstep of the fade progress). */
  mix: number;
  /** Linear fade progress 0..1 (0 outside a fade). */
  progress: number;
  /** Transition style of the running fade: CUE_TRANSITIONS index (0 = crossfade). */
  transition: number;
  /** Multipliers: 1 = as patched. */
  reactivityGain: number;
  geometryScale: number;
  /** Absolute overrides; NaN = no lane, use the patch value. */
  bloomIntensity: number;
  gradeIntensity: number;
  chromaticAberration: number;
  cameraShake: number;
  vignette: number;
  /** 1-based bar under the playhead (fractional), for readouts. */
  bar: number;
}

export function createTimelineFrame(baseScene: ShaderSceneModule): TimelineFrame {
  return {
    sceneA: baseScene,
    sceneB: null,
    mix: 0,
    progress: 0,
    transition: 0,
    reactivityGain: 1,
    geometryScale: 1,
    bloomIntensity: NaN,
    gradeIntensity: NaN,
    chromaticAberration: NaN,
    cameraShake: NaN,
    vignette: NaN,
    bar: 1,
  };
}

/** Stem time of a (possibly fractional) 1-based bar position on the grid. */
export function barToSeconds(bar: number, grid: TimelineGrid): number {
  return grid.downbeatSec + (bar - 1) * ((60 / grid.bpm) * 4);
}

/** 1-based fractional bar position of a stem time. */
export function secondsToBar(sec: number, grid: TimelineGrid): number {
  return 1 + (sec - grid.downbeatSec) / ((60 / grid.bpm) * 4);
}

/**
 * Resolves a (normalized) timeline against a grid. Cues that would not change the scene are
 * dropped, so every compiled cue is a real switch. `lookupScene` maps scene IDs to modules.
 */
export function compileTimeline(
  timeline: TimelineConfig,
  grid: TimelineGrid | null,
  baseScene: ShaderSceneModule,
  lookupScene: (id: string) => ShaderSceneModule | undefined
): CompiledTimeline {
  const cueTimes: number[] = [];
  const cueScenes: ShaderSceneModule[] = [];
  const cuePrevScenes: ShaderSceneModule[] = [];
  const rawFades: number[] = [];
  const styles: number[] = [];
  const lanes: CompiledLane[] = [];
  for (let m = 0; m < MACRO_COUNT; m++) {
    lanes.push({ count: 0, times: new Float64Array(0), values: new Float64Array(0), smooth: new Uint8Array(0) });
  }

  const usable = timeline.enabled && grid !== null && grid.bpm > 0;
  if (usable) {
    let current = baseScene;
    for (const cue of timeline.cues) {
      const scene = lookupScene(cue.sceneId);
      if (!scene || scene.id === current.id) continue;
      cueTimes.push(barToSeconds(cue.bar, grid));
      cueScenes.push(scene);
      cuePrevScenes.push(current);
      rawFades.push(cue.fadeSec);
      styles.push(Math.max(0, CUE_TRANSITIONS.indexOf(cue.transition)));
      current = scene;
    }
    for (const lane of timeline.lanes) {
      const m = TIMELINE_MACRO_IDS.indexOf(lane.macro);
      if (m < 0 || lane.keyframes.length === 0) continue;
      const n = lane.keyframes.length;
      const compiled: CompiledLane = {
        count: n,
        times: new Float64Array(n),
        values: new Float64Array(n),
        smooth: new Uint8Array(n),
      };
      for (let k = 0; k < n; k++) {
        const kf = lane.keyframes[k];
        compiled.times[k] = barToSeconds(kf.bar, grid);
        compiled.values[k] = kf.value;
        compiled.smooth[k] = kf.curve === 'smooth' ? 1 : 0;
      }
      lanes[m] = compiled;
    }
  }

  const cueCount = cueTimes.length;
  const cueFades = new Float64Array(cueCount);
  for (let k = 0; k < cueCount; k++) {
    const gap = k + 1 < cueCount ? cueTimes[k + 1] - cueTimes[k] : Infinity;
    cueFades[k] = Math.max(0, Math.min(rawFades[k], gap));
  }
  let anyLane = false;
  for (let m = 0; m < MACRO_COUNT; m++) if (lanes[m].count > 0) anyLane = true;

  return {
    active: usable && (cueCount > 0 || anyLane),
    baseScene,
    cueCount,
    cueTimes: Float64Array.from(cueTimes),
    cueFades,
    cueStyles: Uint8Array.from(styles),
    cueScenes,
    cuePrevScenes,
    lanes,
  };
}

function evaluateLane(lane: CompiledLane, t: number): number {
  const n = lane.count;
  if (n === 0) return NaN;
  const times = lane.times;
  const values = lane.values;
  if (t <= times[0]) return values[0];
  if (t >= times[n - 1]) return values[n - 1];
  // Binary search: last keyframe at or before t
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid;
  }
  let u = (t - times[lo]) / (times[hi] - times[lo]);
  if (lane.smooth[hi] === 1) u = u * u * (3 - 2 * u);
  return values[lo] + (values[hi] - values[lo]) * u;
}

/**
 * The timeline's state at stem time `timeSec`, written into `out` (no allocation). Pure: the
 * same time and compiled timeline always give the same frame, so the live preview, the offline
 * pre-roll, the loop lead-in and every encoded frame agree.
 *
 * A cue switches on its downbeat: during [cueTime, cueTime + fade) sceneA is the outgoing scene
 * and sceneB the incoming one, weighted by smoothstep(progress); afterwards sceneA is the new one.
 */
export function evaluateTimelineAtTime(
  timeSec: number,
  timeline: CompiledTimeline,
  grid: TimelineGrid | null,
  out: TimelineFrame
): TimelineFrame {
  out.sceneA = timeline.baseScene;
  out.sceneB = null;
  out.mix = 0;
  out.progress = 0;
  out.transition = 0;
  out.reactivityGain = 1;
  out.geometryScale = 1;
  out.bloomIntensity = NaN;
  out.gradeIntensity = NaN;
  out.chromaticAberration = NaN;
  out.cameraShake = NaN;
  out.vignette = NaN;
  out.bar = grid ? secondsToBar(timeSec, grid) : 1;
  if (!timeline.active) return out;

  // Last cue that has started
  const times = timeline.cueTimes;
  let k = -1;
  let lo = 0;
  let hi = timeline.cueCount - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= timeSec) {
      k = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (k >= 0) {
    const elapsed = timeSec - times[k];
    const fade = timeline.cueFades[k];
    if (fade > 0 && elapsed < fade) {
      const x = elapsed / fade;
      out.sceneA = timeline.cuePrevScenes[k];
      out.sceneB = timeline.cueScenes[k];
      out.mix = x * x * (3 - 2 * x);
      out.progress = x;
      out.transition = timeline.cueStyles[k];
    } else {
      out.sceneA = timeline.cueScenes[k];
    }
  }

  const lanes = timeline.lanes;
  const gain = evaluateLane(lanes[MACRO_REACTIVITY], timeSec);
  if (gain === gain) out.reactivityGain = gain;
  const geom = evaluateLane(lanes[MACRO_GEOMETRY], timeSec);
  if (geom === geom) out.geometryScale = geom;
  out.bloomIntensity = evaluateLane(lanes[MACRO_BLOOM], timeSec);
  out.gradeIntensity = evaluateLane(lanes[MACRO_GRADE], timeSec);
  out.chromaticAberration = evaluateLane(lanes[MACRO_CHROMATIC], timeSec);
  out.cameraShake = evaluateLane(lanes[MACRO_SHAKE], timeSec);
  out.vignette = evaluateLane(lanes[MACRO_VIGNETTE], timeSec);
  return out;
}

/** True when the macro has a lane in this compiled timeline (its control shows the automation). */
export function isMacroAutomated(timeline: CompiledTimeline | null, macroIndex: number): boolean {
  return timeline !== null && timeline.active && timeline.lanes[macroIndex].count > 0;
}

/**
 * Live timeline readout for the UI (macro controls, the strip's playhead). Written by the live
 * render loop every frame; read by components on their own timers. Never allocated per frame.
 */
export const liveTimelineState: {
  active: boolean;
  compiled: CompiledTimeline | null;
  grid: TimelineGrid | null;
  frame: TimelineFrame | null;
  timeSec: number;
} = { active: false, compiled: null, grid: null, frame: null, timeSec: 0 };
