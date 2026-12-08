import type { ShaderSceneId } from '../shared/sceneRegistry';
import type {
  ColorGradeId,
  FftSizeOption,
  ModulationCurve,
  ModulationRoute,
  ModulationSource,
  StudioPreset,
} from '../types/studio';

/**
 * Factory Preset Library: ten curated looks for the three studio scenes (Monolith Grid,
 * Harmonic Ferrofluid, Phosphor Vectorfield), each pairing a colour grade with tuned macros and
 * two or three Patch Matrix routes.
 *
 * A library entry turns into an ordinary StudioPreset (see toStudioPreset), so it loads through
 * studioStore.loadPreset, saves to /p/:slug like any patch and renders offline unchanged. Values
 * stay inside each scene parameter's range and inside the server's Zod schema.
 */

export const FACTORY_PRESET_CATEGORIES = [
  'Techno/Club',
  'Dark/Bass',
  'Cinematic/Ambient',
  'Glitch/Retro',
] as const;

export type FactoryPresetCategory = (typeof FACTORY_PRESET_CATEGORIES)[number];

/** Scenes with Geometry Scale / Feedback / Chroma Shift / Reactivity Gain parameters. */
export type FactoryPresetSceneId = Extract<ShaderSceneId, 'monolith_grid' | 'harmonic_ferrofluid' | 'phosphor_vectorfield'>;

export interface FactoryPresetMacros {
  /** Scales every Patch Matrix route and the scene's own response (uReactivityGain), 0..2. */
  reactivityGain: number;
  /** Post-process bloom, 0..2. */
  bloomIntensity: number;
  /** uGeometryScale, inside the scene's range. */
  geometryScale: number;
  /** uFeedbackMix: how long trails persist. */
  feedbackMix: number;
  /** uChromaShift, 0..1. */
  chromaShift: number;
}

export interface FactoryPresetRoute {
  source: ModulationSource;
  target: 'uGeometryScale' | 'uFeedbackMix' | 'uChromaShift' | 'uBloomIntensity' | 'uChromaticAberration';
  amount: number;
  curve: ModulationCurve;
  sensitivity: number;
}

export interface FactoryPresetDef {
  id: string;
  name: string;
  category: FactoryPresetCategory;
  description: string;
  sceneId: FactoryPresetSceneId;
  colorGrade: ColorGradeId;
  gradeIntensity: number;
  macros: FactoryPresetMacros;
  baseColor: [number, number, number];
  accentColor: [number, number, number];
  routes: FactoryPresetRoute[];
  dsp: { fftSize: FftSizeOption; attackMs: number; releaseMs: number };
  bloomThreshold: number;
  chromaticAberration: number;
  grainAmount: number;
}

export const FACTORY_PRESET_LIBRARY: readonly FactoryPresetDef[] = [
  {
    id: 'sub_zero_monolith',
    name: 'Sub-Zero Monolith',
    category: 'Dark/Bass',
    description: 'Ice-blue rim light on black slabs; sub-bass lifts the grid, kicks gate the bloom.',
    sceneId: 'monolith_grid',
    colorGrade: 'obsidian-neon',
    gradeIntensity: 0.85,
    macros: { reactivityGain: 1.15, bloomIntensity: 0.6, geometryScale: 1.05, feedbackMix: 0.45, chromaShift: 0.18 },
    baseColor: [0.02, 0.03, 0.05],
    accentColor: [0.1, 0.75, 1.0],
    routes: [
      { source: 'uSub', target: 'uGeometryScale', amount: 0.35, curve: 'exp', sensitivity: 1.3 },
      { source: 'uBeatPulse', target: 'uBloomIntensity', amount: 0.4, curve: 'gate', sensitivity: 1.2 },
      { source: 'uStereoWidth', target: 'uChromaShift', amount: 0.3, curve: 'log', sensitivity: 1.0 },
    ],
    dsp: { fftSize: 2048, attackMs: 10, releaseMs: 200 },
    bloomThreshold: 0.48,
    chromaticAberration: 0.12,
    grainAmount: 0.05,
  },
  {
    id: 'mercury_singularity',
    name: 'Mercury Singularity',
    category: 'Cinematic/Ambient',
    description: 'Slow chrome liquid that swells with the bass; air frequencies scatter silver light.',
    sceneId: 'harmonic_ferrofluid',
    colorGrade: 'silver-halide',
    gradeIntensity: 0.9,
    macros: { reactivityGain: 0.9, bloomIntensity: 0.5, geometryScale: 1.2, feedbackMix: 0.7, chromaShift: 0.15 },
    baseColor: [0.06, 0.065, 0.075],
    accentColor: [0.85, 0.88, 0.95],
    routes: [
      { source: 'uBass', target: 'uGeometryScale', amount: 0.3, curve: 'exp', sensitivity: 1.1 },
      { source: 'uAir', target: 'uChromaShift', amount: 0.35, curve: 'log', sensitivity: 1.2 },
      { source: 'lfoSine', target: 'uFeedbackMix', amount: 0.12, curve: 'linear', sensitivity: 1.0 },
    ],
    dsp: { fftSize: 4096, attackMs: 20, releaseMs: 320 },
    bloomThreshold: 0.55,
    chromaticAberration: 0.08,
    grainAmount: 0.04,
  },
  {
    id: 'crt_meltdown',
    name: 'CRT Meltdown',
    category: 'Glitch/Retro',
    description: 'Overdriven green phosphor with long burn-in; onsets tear the colour channels apart.',
    sceneId: 'phosphor_vectorfield',
    colorGrade: 'phosphor-crt',
    gradeIntensity: 1,
    macros: { reactivityGain: 1.3, bloomIntensity: 0.85, geometryScale: 0.95, feedbackMix: 0.88, chromaShift: 0.45 },
    baseColor: [0.01, 0.03, 0.015],
    accentColor: [0.3, 1.0, 0.4],
    routes: [
      { source: 'uTransient', target: 'uChromaticAberration', amount: 0.5, curve: 'gate', sensitivity: 1.4 },
      { source: 'uHighMid', target: 'uChromaShift', amount: 0.35, curve: 'linear', sensitivity: 1.2 },
      { source: 'uPeak', target: 'uBloomIntensity', amount: 0.35, curve: 'exp', sensitivity: 1.1 },
    ],
    dsp: { fftSize: 2048, attackMs: 5, releaseMs: 120 },
    bloomThreshold: 0.4,
    chromaticAberration: 0.25,
    grainAmount: 0.1,
  },
  {
    id: 'solar_flare_collapse',
    name: 'Solar Flare Collapse',
    category: 'Techno/Club',
    description: 'Molten amber ferrofluid: sub hits raise the spikes, every beat flares the bloom.',
    sceneId: 'harmonic_ferrofluid',
    colorGrade: 'amber-noir',
    gradeIntensity: 0.9,
    macros: { reactivityGain: 1.4, bloomIntensity: 0.9, geometryScale: 1.1, feedbackMix: 0.55, chromaShift: 0.3 },
    baseColor: [0.06, 0.035, 0.02],
    accentColor: [1.0, 0.55, 0.1],
    routes: [
      { source: 'uBeatPulse', target: 'uBloomIntensity', amount: 0.55, curve: 'gate', sensitivity: 1.3 },
      { source: 'uSub', target: 'uGeometryScale', amount: 0.4, curve: 'exp', sensitivity: 1.2 },
      { source: 'uTransient', target: 'uChromaShift', amount: 0.3, curve: 'linear', sensitivity: 1.2 },
    ],
    dsp: { fftSize: 2048, attackMs: 8, releaseMs: 160 },
    bloomThreshold: 0.45,
    chromaticAberration: 0.12,
    grainAmount: 0.05,
  },
  {
    id: 'ultraviolet_voidwalk',
    name: 'Ultraviolet Voidwalk',
    category: 'Cinematic/Ambient',
    description: 'Tall violet monoliths breathing on a slow LFO, with long trails that widen with the stereo field.',
    sceneId: 'monolith_grid',
    colorGrade: 'ultraviolet',
    gradeIntensity: 0.8,
    macros: { reactivityGain: 0.8, bloomIntensity: 0.65, geometryScale: 1.3, feedbackMix: 0.75, chromaShift: 0.35 },
    baseColor: [0.03, 0.02, 0.05],
    accentColor: [0.62, 0.3, 1.0],
    routes: [
      { source: 'lfoSine', target: 'uGeometryScale', amount: 0.12, curve: 'linear', sensitivity: 1.0 },
      { source: 'uAir', target: 'uBloomIntensity', amount: 0.3, curve: 'log', sensitivity: 1.1 },
      { source: 'uStereoWidth', target: 'uFeedbackMix', amount: 0.15, curve: 'log', sensitivity: 1.0 },
    ],
    dsp: { fftSize: 4096, attackMs: 24, releaseMs: 400 },
    bloomThreshold: 0.5,
    chromaticAberration: 0.1,
    grainAmount: 0.045,
  },
  {
    id: 'bloodline_telemetry',
    name: 'Bloodline Telemetry',
    category: 'Glitch/Retro',
    description: 'Crimson vector scope: bass drives the channel split, beats kick the lens fringing.',
    sceneId: 'phosphor_vectorfield',
    colorGrade: 'cyber-crimson',
    gradeIntensity: 0.95,
    macros: { reactivityGain: 1.2, bloomIntensity: 0.7, geometryScale: 1.0, feedbackMix: 0.7, chromaShift: 0.3 },
    baseColor: [0.03, 0.008, 0.01],
    accentColor: [1.0, 0.12, 0.18],
    routes: [
      { source: 'uBass', target: 'uChromaShift', amount: 0.4, curve: 'exp', sensitivity: 1.2 },
      { source: 'uBeatPulse', target: 'uChromaticAberration', amount: 0.35, curve: 'gate', sensitivity: 1.3 },
      { source: 'uRms', target: 'uFeedbackMix', amount: 0.15, curve: 'linear', sensitivity: 1.0 },
    ],
    dsp: { fftSize: 2048, attackMs: 6, releaseMs: 140 },
    bloomThreshold: 0.42,
    chromaticAberration: 0.14,
    grainAmount: 0.07,
  },
  {
    id: 'hyperspace_lattice',
    name: 'Hyperspace Lattice',
    category: 'Techno/Club',
    description: 'Tight teal grid with short trails: beats punch the geometry, hi-hats sweep the chroma.',
    sceneId: 'monolith_grid',
    colorGrade: 'obsidian-neon',
    gradeIntensity: 1,
    macros: { reactivityGain: 1.5, bloomIntensity: 0.8, geometryScale: 0.85, feedbackMix: 0.35, chromaShift: 0.4 },
    baseColor: [0.02, 0.03, 0.04],
    accentColor: [0.0, 0.95, 0.85],
    routes: [
      { source: 'uBeatPulse', target: 'uGeometryScale', amount: 0.3, curve: 'gate', sensitivity: 1.3 },
      { source: 'uHighMid', target: 'uChromaShift', amount: 0.4, curve: 'linear', sensitivity: 1.2 },
      { source: 'lfoSaw', target: 'uBloomIntensity', amount: 0.2, curve: 'linear', sensitivity: 1.0 },
    ],
    dsp: { fftSize: 1024, attackMs: 6, releaseMs: 130 },
    bloomThreshold: 0.46,
    chromaticAberration: 0.16,
    grainAmount: 0.04,
  },
  {
    id: 'liquid_obsidian',
    name: 'Liquid Obsidian',
    category: 'Dark/Bass',
    description: 'Heavy black liquid with a light neon grade; sub pressure swells it, loudness stretches the trails.',
    sceneId: 'harmonic_ferrofluid',
    colorGrade: 'obsidian-neon',
    gradeIntensity: 0.45,
    macros: { reactivityGain: 1.0, bloomIntensity: 0.45, geometryScale: 1.35, feedbackMix: 0.65, chromaShift: 0.2 },
    baseColor: [0.02, 0.022, 0.03],
    accentColor: [0.2, 0.55, 1.0],
    routes: [
      { source: 'uSub', target: 'uGeometryScale', amount: 0.45, curve: 'exp', sensitivity: 1.3 },
      { source: 'uRms', target: 'uFeedbackMix', amount: 0.2, curve: 'linear', sensitivity: 1.0 },
      { source: 'uLowMid', target: 'uChromaShift', amount: 0.25, curve: 'log', sensitivity: 1.1 },
    ],
    dsp: { fftSize: 2048, attackMs: 16, releaseMs: 260 },
    bloomThreshold: 0.55,
    chromaticAberration: 0.08,
    grainAmount: 0.05,
  },
  {
    id: 'ghost_in_the_wire',
    name: 'Ghost in the Wire',
    category: 'Glitch/Retro',
    description: 'Pale monochrome scope with near-permanent afterglow; stereo width bends the chroma.',
    sceneId: 'phosphor_vectorfield',
    colorGrade: 'silver-halide',
    gradeIntensity: 0.85,
    macros: { reactivityGain: 1.0, bloomIntensity: 0.6, geometryScale: 0.9, feedbackMix: 0.92, chromaShift: 0.25 },
    baseColor: [0.012, 0.014, 0.02],
    accentColor: [0.75, 0.85, 1.0],
    routes: [
      { source: 'uStereoWidth', target: 'uChromaShift', amount: 0.45, curve: 'log', sensitivity: 1.2 },
      { source: 'uTransient', target: 'uBloomIntensity', amount: 0.4, curve: 'gate', sensitivity: 1.3 },
    ],
    dsp: { fftSize: 4096, attackMs: 8, releaseMs: 200 },
    bloomThreshold: 0.44,
    chromaticAberration: 0.1,
    grainAmount: 0.12,
  },
  {
    id: 'afterburner_overdrive',
    name: 'Afterburner Overdrive',
    category: 'Techno/Club',
    description: 'Full-gain amber grid for peak-time sets: heavy beat-gated bloom and peak-driven fringing.',
    sceneId: 'monolith_grid',
    colorGrade: 'amber-noir',
    gradeIntensity: 1,
    macros: { reactivityGain: 1.7, bloomIntensity: 1.0, geometryScale: 1.1, feedbackMix: 0.5, chromaShift: 0.3 },
    baseColor: [0.05, 0.03, 0.02],
    accentColor: [1.0, 0.42, 0.05],
    routes: [
      { source: 'uBeatPulse', target: 'uBloomIntensity', amount: 0.6, curve: 'gate', sensitivity: 1.4 },
      { source: 'uSub', target: 'uGeometryScale', amount: 0.35, curve: 'exp', sensitivity: 1.3 },
      { source: 'uPeak', target: 'uChromaticAberration', amount: 0.3, curve: 'exp', sensitivity: 1.2 },
    ],
    dsp: { fftSize: 2048, attackMs: 6, releaseMs: 150 },
    bloomThreshold: 0.45,
    chromaticAberration: 0.2,
    grainAmount: 0.05,
  },
];

/** Stable StudioPreset id for a library entry. */
export function factoryPresetId(def: FactoryPresetDef): string {
  return `factory_lib_${def.id}`;
}

/**
 * The library entry as a loadable patch. Route ids are m1..m3, like the built-in presets, so a
 * MIDI knob mapped to a route depth keeps working across factory presets.
 */
export function toStudioPreset(def: FactoryPresetDef): StudioPreset {
  const modulations: ModulationRoute[] = def.routes.map((r, i) => ({
    id: `m${i + 1}`,
    source: r.source,
    target: r.target,
    amount: r.amount,
    curve: r.curve,
    sensitivity: r.sensitivity,
  }));
  return {
    id: factoryPresetId(def),
    version: '1.0',
    name: def.name,
    description: def.description,
    authorName: 'Vektor Acoustic Lab',
    isFactory: true,
    shaderId: def.sceneId,
    dspConfig: { fftSize: def.dsp.fftSize, attackMs: def.dsp.attackMs, releaseMs: def.dsp.releaseMs, inputGainDb: 0 },
    uniforms: {
      uBaseColor: [...def.baseColor],
      uAccentColor: [...def.accentColor],
      uGeometryScale: def.macros.geometryScale,
      uFeedbackMix: def.macros.feedbackMix,
      uChromaShift: def.macros.chromaShift,
      uReactivityGain: def.macros.reactivityGain,
    },
    modulations,
    postProcess: {
      bloomIntensity: def.macros.bloomIntensity,
      bloomThreshold: def.bloomThreshold,
      chromaticAberration: def.chromaticAberration,
      grainAmount: def.grainAmount,
      feedbackDecay: def.macros.feedbackMix,
      strobeLimiter: false,
      colorGrade: def.colorGrade,
      gradeIntensity: def.gradeIntensity,
    },
  };
}

/**
 * A random entry of `pool` (default: the whole library), never `excludeId` (the one loaded now)
 * when there is another choice.
 */
export function pickRandomFactoryPreset(
  excludeId: string | null,
  pool: readonly FactoryPresetDef[] = FACTORY_PRESET_LIBRARY,
  random: () => number = Math.random
): FactoryPresetDef {
  const others = pool.filter((p) => p.id !== excludeId);
  const from = others.length > 0 ? others : pool.length > 0 ? pool : FACTORY_PRESET_LIBRARY;
  return from[Math.min(from.length - 1, Math.floor(random() * from.length))];
}
