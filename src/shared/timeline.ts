import { isShaderSceneId } from './sceneRegistry';
import type {
  CueTransition,
  MacroKeyframe,
  MacroLane,
  SceneCue,
  TimelineConfig,
  TimelineCurve,
  TimelineMacroId,
} from '../types/studio';

/** Lane order: also the index of each macro in compiled timelines. */
export const TIMELINE_MACRO_IDS = [
  'reactivityGain',
  'bloomIntensity',
  'geometryScale',
  'colorGradeIntensity',
  'chromaticAberration',
  'cameraShake',
  'vignette',
] as const satisfies readonly TimelineMacroId[];

/** Order matters: the index is the transition shader's uStyle value. */
export const CUE_TRANSITIONS = ['crossfade', 'flash-bloom', 'glitch-tear'] as const satisfies readonly CueTransition[];

export const CUE_TRANSITION_LABELS: Readonly<Record<CueTransition, string>> = {
  crossfade: 'Crossfade',
  'flash-bloom': 'Flash Bloom',
  'glitch-tear': 'Glitch Tear',
};

function isCueTransition(v: unknown): v is CueTransition {
  return typeof v === 'string' && (CUE_TRANSITIONS as readonly string[]).includes(v);
}

export interface TimelineMacroSpec {
  label: string;
  min: number;
  max: number;
  step: number;
  /** Value a new keyframe starts at. */
  defaultValue: number;
  /** How the value is applied: a multiplier on the base value, or the value itself. */
  kind: 'multiplier' | 'absolute';
  hint: string;
}

export const TIMELINE_MACROS: Readonly<Record<TimelineMacroId, TimelineMacroSpec>> = {
  reactivityGain: {
    label: 'Reactivity Gain',
    min: 0,
    max: 2,
    step: 0.01,
    defaultValue: 1,
    kind: 'multiplier',
    hint: 'Scales every Patch Matrix route and the scene’s own Reactivity Gain (1× = as patched).',
  },
  bloomIntensity: {
    label: 'Bloom Intensity',
    min: 0,
    max: 2,
    step: 0.01,
    defaultValue: 1,
    kind: 'absolute',
    hint: 'Replaces the patch’s bloom intensity; modulation routes still add on top.',
  },
  geometryScale: {
    label: 'Geometry Scale',
    min: 0.25,
    max: 2,
    step: 0.01,
    defaultValue: 1,
    kind: 'multiplier',
    hint: 'Scales the scene’s Geometry Scale (or its displacement on the classic scenes).',
  },
  colorGradeIntensity: {
    label: 'Grade Intensity',
    min: 0,
    max: 1,
    step: 0.01,
    defaultValue: 1,
    kind: 'absolute',
    hint: 'Replaces the color grade intensity (no effect while the grade is Neutral).',
  },
  chromaticAberration: {
    label: 'Chromatic Aberration',
    min: 0,
    max: 1,
    step: 0.01,
    defaultValue: 0.2,
    kind: 'absolute',
    hint: 'Replaces the lens chromatic aberration; modulation routes still add on top.',
  },
  cameraShake: {
    label: 'Camera Shake',
    min: 0,
    max: 1,
    step: 0.01,
    defaultValue: 0.3,
    kind: 'absolute',
    hint: 'Replaces the camera shake amount; modulation routes still add on top.',
  },
  vignette: {
    label: 'Vignette',
    min: 0,
    max: 1,
    step: 0.01,
    defaultValue: 0.4,
    kind: 'absolute',
    hint: 'Replaces the lens vignette; modulation routes still add on top.',
  },
};

export const TIMELINE_MAX_BAR = 999;
export const TIMELINE_MAX_CUES = 64;
export const TIMELINE_MAX_KEYFRAMES = 64;
export const CUE_FADE_MAX_SEC = 2;
/** Keyframes snap to beats: a quarter of a 4/4 bar. */
export const KEYFRAME_BAR_STEP = 0.25;

export const EMPTY_TIMELINE: TimelineConfig = Object.freeze({
  enabled: false,
  cues: [],
  lanes: [],
}) as TimelineConfig;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

let idCounter = 0;
export function makeTimelineId(prefix: string): string {
  idCounter = (idCounter + 1) % 1_000_000;
  return `${prefix}_${Date.now().toString(36)}${idCounter.toString(36)}`;
}

function normalizeCue(raw: unknown): SceneCue | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Partial<SceneCue>;
  if (!isFiniteNumber(c.bar) || typeof c.sceneId !== 'string' || !isShaderSceneId(c.sceneId)) return null;
  return {
    id: typeof c.id === 'string' && c.id ? c.id.slice(0, 64) : makeTimelineId('cue'),
    bar: clamp(Math.round(c.bar), 1, TIMELINE_MAX_BAR),
    sceneId: c.sceneId,
    fadeSec: isFiniteNumber(c.fadeSec) ? clamp(Math.round(c.fadeSec * 100) / 100, 0, CUE_FADE_MAX_SEC) : 0,
    transition: isCueTransition(c.transition) ? c.transition : 'crossfade',
  };
}

function normalizeKeyframe(raw: unknown, macro: TimelineMacroId): MacroKeyframe | null {
  if (!raw || typeof raw !== 'object') return null;
  const k = raw as Partial<MacroKeyframe>;
  if (!isFiniteNumber(k.bar) || !isFiniteNumber(k.value)) return null;
  const spec = TIMELINE_MACROS[macro];
  const curve: TimelineCurve = k.curve === 'smooth' ? 'smooth' : 'linear';
  return {
    id: typeof k.id === 'string' && k.id ? k.id.slice(0, 64) : makeTimelineId('kf'),
    bar: clamp(Math.round(k.bar / KEYFRAME_BAR_STEP) * KEYFRAME_BAR_STEP, 1, TIMELINE_MAX_BAR),
    value: clamp(k.value, spec.min, spec.max),
    curve,
  };
}

/**
 * A valid timeline from anything: unknown scenes and macros are dropped, bars snap and clamp,
 * cues and keyframes sort by bar, and a later entry on an occupied bar replaces the earlier one.
 * Missing input (older patches) gives an empty, disabled timeline.
 */
export function normalizeTimeline(raw: unknown): TimelineConfig {
  if (!raw || typeof raw !== 'object') return { enabled: false, cues: [], lanes: [] };
  const t = raw as Partial<TimelineConfig>;

  const cueByBar = new Map<number, SceneCue>();
  for (const c of Array.isArray(t.cues) ? t.cues : []) {
    const cue = normalizeCue(c);
    if (cue) cueByBar.set(cue.bar, cue);
  }
  const cues = [...cueByBar.values()].sort((a, b) => a.bar - b.bar).slice(0, TIMELINE_MAX_CUES);

  const lanes: MacroLane[] = [];
  for (const macro of TIMELINE_MACRO_IDS) {
    const rawLane = (Array.isArray(t.lanes) ? t.lanes : []).find(
      (l) => l && typeof l === 'object' && (l as MacroLane).macro === macro
    ) as MacroLane | undefined;
    if (!rawLane) continue;
    const kfByBar = new Map<number, MacroKeyframe>();
    for (const k of Array.isArray(rawLane.keyframes) ? rawLane.keyframes : []) {
      const kf = normalizeKeyframe(k, macro);
      if (kf) kfByBar.set(kf.bar, kf);
    }
    const keyframes = [...kfByBar.values()].sort((a, b) => a.bar - b.bar).slice(0, TIMELINE_MAX_KEYFRAMES);
    if (keyframes.length > 0) lanes.push({ macro, keyframes });
  }

  return { enabled: Boolean(t.enabled), cues, lanes };
}

/** "Bar 15", "Bar 9 · beat 3". */
export function formatBarPosition(bar: number): string {
  const whole = Math.floor(bar + 1e-6);
  const beat = Math.round((bar - whole) / KEYFRAME_BAR_STEP) + 1;
  return beat > 1 ? `Bar ${whole} · beat ${beat}` : `Bar ${whole}`;
}
