import { create } from 'zustand';
import type { OfflineRenderPresetId } from '../export/offlineVideoRenderer';

import { isShaderSceneId, type ShaderSceneId } from '../shared/sceneRegistry';
import type {
  DspConfig,
  ModulationRoute,
  PostProcessConfig,
  StudioPreset,
} from '../types/studio';
import { SHADER_SCENE_BY_ID } from '../webgl/shaders';

/** Offline render clip, in seconds of the stem it was set on. */
export interface OfflineTrimRange {
  key: string;
  startSec: number;
  endSec: number;
}

export interface OfflineBeatOverride {
  key: string;
  bpm: number;
  /** Any downbeat: bar lines fall on downbeatSec + k * 4 beats. */
  downbeatSec: number;
}

const LOCAL_STORAGE_KEY = 'vektor_dsp_workspace_v1';

export const FACTORY_PRESETS: StudioPreset[] = [
  {
    id: 'factory_obsidian_sub_wave',
    version: '1.0',
    name: 'Obsidian Sub-Wave',
    authorName: 'Vektor Acoustic Lab',
    description: 'Advected fluid harmonic ribbons driven by 20–60 Hz sub-bass pressure and stereo phase width.',
    shaderId: 'fluid_spectrum_v2',
    isFactory: true,
    dspConfig: {
      fftSize: 2048,
      attackMs: 12,
      releaseMs: 180,
      inputGainDb: 0,
    },
    uniforms: {
      uBaseColor: [0.04, 0.08, 0.14],
      uAccentColor: [0.02, 0.71, 0.83],
      uDisplacement: 0.52,
      uComplexity: 0.62,
      uSymmetry: 0.35,
      uHueShift: 0.0,
      uFeedbackMix: 0.82,
    },
    modulations: [
      { id: 'm1', source: 'uSub', target: 'uDisplacement', amount: 0.75, curve: 'exp', sensitivity: 1.2 },
      { id: 'm2', source: 'uBeatPulse', target: 'uBloomIntensity', amount: 0.42, curve: 'linear', sensitivity: 1.0 },
      { id: 'm3', source: 'uStereoWidth', target: 'uSymmetry', amount: 0.45, curve: 'log', sensitivity: 1.1 },
    ],
    postProcess: {
      bloomIntensity: 0.65,
      bloomThreshold: 0.42,
      chromaticAberration: 0.22,
      grainAmount: 0.045,
      feedbackDecay: 0.88,
      strobeLimiter: false,
    },
  },
  {
    id: 'factory_anodized_torus',
    version: '1.0',
    name: 'Anodized Raymarch Core',
    authorName: 'Vektor Acoustic Lab',
    description: 'Raymarched metallic acoustic resonator deforming across 6 logarithmic frequency bands.',
    shaderId: 'harmonic_torus_3d',
    isFactory: true,
    dspConfig: {
      fftSize: 2048,
      attackMs: 10,
      releaseMs: 160,
      inputGainDb: 0,
    },
    uniforms: {
      uBaseColor: [0.06, 0.06, 0.09],
      uAccentColor: [0.96, 0.62, 0.04],
      uDisplacement: 0.48,
      uComplexity: 0.58,
      uSymmetry: 0.5,
      uHueShift: 0.05,
      uFeedbackMix: 0.68,
    },
    modulations: [
      { id: 'm1', source: 'uBass', target: 'uDisplacement', amount: 0.68, curve: 'exp', sensitivity: 1.15 },
      { id: 'm2', source: 'uHighMid', target: 'uComplexity', amount: 0.5, curve: 'linear', sensitivity: 1.3 },
      { id: 'm3', source: 'uBeatPulse', target: 'uChromaticAberration', amount: 0.35, curve: 'gate', sensitivity: 1.2 },
    ],
    postProcess: {
      bloomIntensity: 0.58,
      bloomThreshold: 0.48,
      chromaticAberration: 0.18,
      grainAmount: 0.04,
      feedbackDecay: 0.76,
      strobeLimiter: false,
    },
  },
  {
    id: 'factory_mastering_horizon',
    version: '1.0',
    name: 'Mastering Horizon Grid',
    authorName: 'Vektor Acoustic Lab',
    description: 'Precision 3D spectrographic waterfall grid with central stereo phase correlation halo.',
    shaderId: 'spectral_horizon',
    isFactory: true,
    dspConfig: {
      fftSize: 2048,
      attackMs: 8,
      releaseMs: 150,
      inputGainDb: 0,
    },
    uniforms: {
      uBaseColor: [0.03, 0.05, 0.09],
      uAccentColor: [0.06, 0.71, 0.83],
      uDisplacement: 0.65,
      uComplexity: 0.6,
      uSymmetry: 0.65,
      uHueShift: 0.0,
      uFeedbackMix: 0.84,
    },
    modulations: [
      { id: 'm1', source: 'uSub', target: 'uDisplacement', amount: 0.55, curve: 'linear', sensitivity: 1.2 },
      { id: 'm2', source: 'uAir', target: 'uBloomIntensity', amount: 0.35, curve: 'log', sensitivity: 1.25 },
    ],
    postProcess: {
      bloomIntensity: 0.55,
      bloomThreshold: 0.46,
      chromaticAberration: 0.12,
      grainAmount: 0.04,
      feedbackDecay: 0.84,
      strobeLimiter: false,
    },
  },
  {
    id: 'factory_chladni_plate',
    version: '1.0',
    name: 'Chladni Modal Plate',
    authorName: 'Vektor Acoustic Lab',
    description: 'Low-strobe standing-wave cymatic nodal geometry tuned for ambient & mastering clarity.',
    shaderId: 'reaction_cymatics',
    isFactory: true,
    dspConfig: {
      fftSize: 4096,
      attackMs: 16,
      releaseMs: 220,
      inputGainDb: 0,
    },
    uniforms: {
      uBaseColor: [0.03, 0.07, 0.08],
      uAccentColor: [0.06, 0.73, 0.51],
      uDisplacement: 0.44,
      uComplexity: 0.7,
      uSymmetry: 0.75,
      uHueShift: 0.0,
      uFeedbackMix: 0.86,
    },
    modulations: [
      { id: 'm1', source: 'uMid', target: 'uComplexity', amount: 0.55, curve: 'log', sensitivity: 1.1 },
      { id: 'm2', source: 'uAir', target: 'uHueShift', amount: 0.3, curve: 'linear', sensitivity: 1.4 },
    ],
    postProcess: {
      bloomIntensity: 0.5,
      bloomThreshold: 0.48,
      chromaticAberration: 0.12,
      grainAmount: 0.05,
      feedbackDecay: 0.9,
      strobeLimiter: true,
    },
  },
  {
    id: 'factory_monolith_grid',
    version: '1.0',
    name: 'Monolith Grid',
    authorName: 'Vektor Acoustic Lab',
    description: 'Brutalist obsidian monoliths over a mirrored grid: sub-bass lifts the slabs, onsets fire edge rim light.',
    shaderId: 'monolith_grid',
    isFactory: true,
    dspConfig: {
      fftSize: 2048,
      attackMs: 10,
      releaseMs: 170,
      inputGainDb: 0,
    },
    uniforms: {
      uBaseColor: [0.035, 0.036, 0.045],
      uAccentColor: [1.0, 0.16, 0.22],
      uGeometryScale: 1.0,
      uFeedbackMix: 0.5,
      uChromaShift: 0.25,
      uReactivityGain: 1.0,
    },
    modulations: [
      { id: 'm1', source: 'uBeatPulse', target: 'uBloomIntensity', amount: 0.45, curve: 'gate', sensitivity: 1.2 },
      { id: 'm2', source: 'uMid', target: 'uChromaShift', amount: 0.35, curve: 'log', sensitivity: 1.1 },
      { id: 'm3', source: 'uSub', target: 'uFeedbackMix', amount: 0.3, curve: 'exp', sensitivity: 1.2 },
    ],
    postProcess: {
      bloomIntensity: 0.7,
      bloomThreshold: 0.5,
      chromaticAberration: 0.14,
      grainAmount: 0.05,
      feedbackDecay: 0.6,
      strobeLimiter: false,
    },
  },
  {
    id: 'factory_harmonic_ferrofluid',
    version: '1.0',
    name: 'Harmonic Ferrofluid',
    authorName: 'Vektor Acoustic Lab',
    description: 'Dark liquid metal that thickens with bass and RMS, raises magnetic spikes on sub hits and disperses light on the highs.',
    shaderId: 'harmonic_ferrofluid',
    isFactory: true,
    dspConfig: {
      fftSize: 2048,
      attackMs: 18,
      releaseMs: 260,
      inputGainDb: 0,
    },
    uniforms: {
      uBaseColor: [0.045, 0.045, 0.06],
      uAccentColor: [0.5, 0.38, 1.0],
      uGeometryScale: 1.0,
      uFeedbackMix: 0.6,
      uChromaShift: 0.35,
      uReactivityGain: 1.0,
    },
    modulations: [
      { id: 'm1', source: 'uAir', target: 'uChromaShift', amount: 0.4, curve: 'log', sensitivity: 1.2 },
      { id: 'm2', source: 'lfoSine', target: 'uGeometryScale', amount: 0.1, curve: 'linear', sensitivity: 1.0 },
      { id: 'm3', source: 'uBass', target: 'uFeedbackMix', amount: 0.18, curve: 'exp', sensitivity: 1.1 },
    ],
    postProcess: {
      bloomIntensity: 0.55,
      bloomThreshold: 0.55,
      chromaticAberration: 0.1,
      grainAmount: 0.045,
      feedbackDecay: 0.6,
      strobeLimiter: false,
    },
  },
  {
    id: 'factory_phosphor_vectorfield',
    version: '1.0',
    name: 'Phosphor Vectorfield',
    authorName: 'Vektor Acoustic Lab',
    description: 'Mastering vector scope: waveform trace, Lissajous rosettes and FFT rings with phosphor afterglow and peak flares.',
    shaderId: 'phosphor_vectorfield',
    isFactory: true,
    dspConfig: {
      fftSize: 4096,
      attackMs: 6,
      releaseMs: 140,
      inputGainDb: 0,
    },
    uniforms: {
      uBaseColor: [0.01, 0.025, 0.018],
      uAccentColor: [0.22, 1.0, 0.45],
      uGeometryScale: 1.0,
      uFeedbackMix: 0.8,
      uChromaShift: 0.2,
      uReactivityGain: 1.0,
    },
    modulations: [
      { id: 'm1', source: 'uBeatPulse', target: 'uBloomIntensity', amount: 0.4, curve: 'gate', sensitivity: 1.2 },
      { id: 'm2', source: 'uHighMid', target: 'uChromaShift', amount: 0.3, curve: 'linear', sensitivity: 1.2 },
      { id: 'm3', source: 'uRms', target: 'uFeedbackMix', amount: 0.15, curve: 'linear', sensitivity: 1.0 },
    ],
    postProcess: {
      bloomIntensity: 0.75,
      bloomThreshold: 0.4,
      chromaticAberration: 0.08,
      grainAmount: 0.06,
      feedbackDecay: 0.8,
      strobeLimiter: false,
    },
  },
];

/** Names an unrecognised scene ID for a message, without echoing an arbitrarily long value. */
function describeSceneId(value: unknown): string {
  return typeof value === 'string' ? `"${value.slice(0, 64)}"` : 'no scene';
}

/** The first modulatable float of a scene: where a new Patch Matrix route points by default. */
function defaultModulationTarget(shaderId: ShaderSceneId): string {
  const param = SHADER_SCENE_BY_ID[shaderId].parameters.find(
    (p) => p.type === 'float' && p.modulatable
  );
  return param?.key ?? 'uBloomIntensity';
}

function detectReducedMotion(): boolean {
  if (typeof window === 'undefined') return false;
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

function loadInitialWorkspace() {
  const reducedMotion = detectReducedMotion();
  const defaultPreset = reducedMotion ? FACTORY_PRESETS[3] : FACTORY_PRESETS[0];
  // Set when a saved workspace cannot be restored as it was; shown as a toast once the store exists
  let restoreNotice: string | null = null;

  if (typeof window !== 'undefined') {
    try {
      const raw = window.localStorage.getItem(LOCAL_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.dspConfig && parsed.uniforms && parsed.postProcess) {
          if (typeof parsed.shaderId !== 'string' || !isShaderSceneId(parsed.shaderId)) {
            restoreNotice = `Your saved workspace uses an unknown scene (${describeSceneId(parsed.shaderId)}), so the "${defaultPreset.name}" preset was loaded instead.`;
          } else {
            return {
              restoreNotice,
              activePresetName: parsed.activePresetName || defaultPreset.name,
              activePresetSlug: parsed.activePresetSlug || null,
              shaderId: parsed.shaderId,
              dspConfig: parsed.dspConfig as DspConfig,
              uniforms: parsed.uniforms as Record<string, number | number[]>,
              modulations: (parsed.modulations || []) as ModulationRoute[],
              postProcess: {
                ...defaultPreset.postProcess,
                ...parsed.postProcess,
                strobeLimiter: reducedMotion ? true : Boolean(parsed.postProcess.strobeLimiter),
              } as PostProcessConfig,
            };
          }
        }
      }
    } catch {
      // Ignore corrupt localStorage entry
    }
  }

  return {
    restoreNotice,
    activePresetName: defaultPreset.name,
    activePresetSlug: defaultPreset.slug || null,
    shaderId: defaultPreset.shaderId,
    dspConfig: { ...defaultPreset.dspConfig },
    uniforms: structuredClone(defaultPreset.uniforms),
    modulations: structuredClone(defaultPreset.modulations),
    postProcess: {
      ...defaultPreset.postProcess,
      strobeLimiter: reducedMotion ? true : defaultPreset.postProcess.strobeLimiter,
    },
  };
}

function persistWorkspace(state: {
  activePresetName: string;
  activePresetSlug: string | null;
  shaderId: ShaderSceneId;
  dspConfig: DspConfig;
  uniforms: Record<string, number | number[]>;
  modulations: ModulationRoute[];
  postProcess: PostProcessConfig;
}) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore quota errors
  }
}

export type ActiveDrawer = 'none' | 'presets' | 'inspector' | 'patch_matrix' | 'audio_setup' | 'export';

export type StudioToastKind = 'error' | 'info' | 'success';

export interface StudioToast {
  id: string;
  kind: StudioToastKind;
  message: string;
}

interface StudioStoreState {
  activePresetName: string;
  activePresetSlug: string | null;
  /** Always a registered scene: every way in (restore, presets, the selector) is checked. */
  shaderId: ShaderSceneId;
  dspConfig: DspConfig;
  uniforms: Record<string, number | number[]>;
  modulations: ModulationRoute[];
  postProcess: PostProcessConfig;

  // UI HUD State
  performanceMode: boolean;
  leftDrawerOpen: boolean;
  rightTab: 'inspector' | 'matrix' | 'post';
  rightDrawerOpen: boolean;
  activeModal: 'none' | 'audio' | 'save' | 'export';
  uploadedTrackName: string | null;
  /** True while an offline render owns the canvas; locks shortcuts and modal dismissal. */
  offlineRenderActive: boolean;
  /** Export format of the offline renderer (aspect, size, bitrate). */
  offlineRenderPresetId: OfflineRenderPresetId;
  /** Previews the selected preset's framing on the live canvas, with dark bars around it. */
  showFrameGuide: boolean;
  /**
   * Offline render trim range. `key` names the stem it was set on (name | duration), so a new
   * stem starts from its full length instead of inheriting a range that may not fit it.
   */
  offlineTrim: OfflineTrimRange | null;
  /** User tempo / downbeat correction of the detected beat grid, for the same stem key. */
  offlineBeatOverride: OfflineBeatOverride | null;
  /** Snap to Bar: null follows the grid (on when the tempo is detected with confidence). */
  offlineSnapToBar: boolean | null;
  offlineSeamlessLoop: boolean;
  /** Requested loop crossfade; the render caps it at min(1.5 s, clip / 4). */
  offlineLoopFadeSec: number;
  toasts: StudioToast[];

  // Actions
  /** Switches scene; an unregistered ID is refused with an error toast. */
  setShaderScene: (shaderId: string) => void;
  setUniform: (key: string, value: number | number[]) => void;
  resetUniformToDefault: (key: string) => void;
  setDspConfig: (patch: Partial<DspConfig>) => void;
  setPostProcess: (patch: Partial<PostProcessConfig>) => void;
  addModulation: (route?: Partial<ModulationRoute>) => void;
  updateModulation: (id: string, patch: Partial<ModulationRoute>) => void;
  removeModulation: (id: string) => void;
  /**
   * Loads a patch. Returns false, after an error toast, if its scene is not registered: patches
   * from the database or a shared link are only typed, not checked, until they reach here.
   */
  loadPreset: (preset: StudioPreset) => boolean;

  setPerformanceMode: (enabled: boolean) => void;
  togglePerformanceMode: () => void;
  setLeftDrawerOpen: (open: boolean) => void;
  setRightDrawerOpen: (open: boolean) => void;
  setRightTab: (tab: 'inspector' | 'matrix' | 'post') => void;
  setActiveModal: (modal: 'none' | 'audio' | 'save' | 'export') => void;
  setUploadedTrackName: (name: string | null) => void;
  setOfflineRenderActive: (active: boolean) => void;
  setOfflineRenderPresetId: (id: OfflineRenderPresetId) => void;
  setShowFrameGuide: (show: boolean) => void;
  // The trim / tempo / loop setters do nothing while an offline render runs
  setOfflineTrim: (trim: OfflineTrimRange | null) => void;
  setOfflineBeatOverride: (override: OfflineBeatOverride | null) => void;
  setOfflineSnapToBar: (snap: boolean | null) => void;
  setOfflineSeamlessLoop: (loop: boolean) => void;
  setOfflineLoopFadeSec: (seconds: number) => void;
  setActivePresetMeta: (name: string, slug: string | null) => void;
  pushToast: (kind: StudioToastKind, message: string) => void;
  dismissToast: (id: string) => void;
}

const { restoreNotice, ...initial } = loadInitialWorkspace();

export const useStudioStore = create<StudioStoreState>((set, get) => ({
  ...initial,
  performanceMode: false,
  leftDrawerOpen: true,
  rightTab: 'inspector',
  rightDrawerOpen: true,
  activeModal: 'none',
  uploadedTrackName: null,
  offlineRenderActive: false,
  offlineRenderPresetId: '16x9',
  showFrameGuide: false,
  offlineTrim: null,
  offlineBeatOverride: null,
  offlineSnapToBar: null,
  offlineSeamlessLoop: false,
  offlineLoopFadeSec: 0.5,
  toasts: [],

  setShaderScene: (shaderId) => {
    if (!isShaderSceneId(shaderId)) {
      get().pushToast('error', `Unknown scene ${describeSceneId(shaderId)}; the current scene was kept.`);
      return;
    }
    const scene = SHADER_SCENE_BY_ID[shaderId];
    const currentUniforms = { ...get().uniforms };
    for (const p of scene.parameters) {
      if (!(p.key in currentUniforms)) {
        currentUniforms[p.key] = Array.isArray(p.defaultValue)
          ? [...p.defaultValue]
          : p.defaultValue;
      }
    }
    set({ shaderId, uniforms: currentUniforms });
    persistWorkspace(get());
  },

  setUniform: (key, value) => {
    set((s) => ({
      uniforms: { ...s.uniforms, [key]: value },
    }));
    persistWorkspace(get());
  },

  resetUniformToDefault: (key) => {
    const def = SHADER_SCENE_BY_ID[get().shaderId].parameters.find((p) => p.key === key);
    if (!def) return;
    const val = Array.isArray(def.defaultValue) ? [...def.defaultValue] : def.defaultValue;
    set((s) => ({
      uniforms: { ...s.uniforms, [key]: val },
    }));
    persistWorkspace(get());
  },

  setDspConfig: (patch) => {
    set((s) => ({ dspConfig: { ...s.dspConfig, ...patch } }));
    persistWorkspace(get());
  },

  setPostProcess: (patch) => {
    set((s) => ({ postProcess: { ...s.postProcess, ...patch } }));
    persistWorkspace(get());
  },

  addModulation: (partial) => {
    const id = `mod_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    const newRoute: ModulationRoute = {
      id,
      source: partial?.source || 'uSub',
      target: partial?.target || defaultModulationTarget(get().shaderId),
      amount: partial?.amount ?? 0.5,
      curve: partial?.curve || 'linear',
      sensitivity: partial?.sensitivity ?? 1.0,
    };
    set((s) => ({
      modulations: [...s.modulations.slice(0, 23), newRoute],
    }));
    persistWorkspace(get());
  },

  updateModulation: (id, patch) => {
    set((s) => ({
      modulations: s.modulations.map((m) => (m.id === id ? { ...m, ...patch } : m)),
    }));
    persistWorkspace(get());
  },

  removeModulation: (id) => {
    set((s) => ({
      modulations: s.modulations.filter((m) => m.id !== id),
    }));
    persistWorkspace(get());
  },

  loadPreset: (preset) => {
    const shaderId: unknown = preset.shaderId;
    if (typeof shaderId !== 'string' || !isShaderSceneId(shaderId)) {
      get().pushToast(
        'error',
        `"${preset.name}" uses an unknown scene (${describeSceneId(shaderId)}), so it was not loaded.`
      );
      return false;
    }
    set({
      activePresetName: preset.name,
      activePresetSlug: preset.slug || null,
      shaderId,
      dspConfig: { ...preset.dspConfig },
      uniforms: structuredClone(preset.uniforms),
      modulations: structuredClone(preset.modulations),
      postProcess: { ...preset.postProcess },
    });
    persistWorkspace(get());
    return true;
  },

  setPerformanceMode: (enabled) => set({ performanceMode: enabled }),
  togglePerformanceMode: () => set((s) => ({ performanceMode: !s.performanceMode })),
  setLeftDrawerOpen: (open) => set({ leftDrawerOpen: open }),
  setRightDrawerOpen: (open) => set({ rightDrawerOpen: open }),
  setRightTab: (tab) => set({ rightTab: tab, rightDrawerOpen: true }),
  setActiveModal: (modal) => set({ activeModal: modal }),
  setUploadedTrackName: (name) => set({ uploadedTrackName: name }),
  setOfflineRenderActive: (active) => set({ offlineRenderActive: active }),
  // The preset is part of what a render reads, so it cannot change while one runs
  setOfflineRenderPresetId: (id) => {
    if (!get().offlineRenderActive) set({ offlineRenderPresetId: id });
  },
  setShowFrameGuide: (show) => set({ showFrameGuide: show }),
  setOfflineTrim: (trim) => {
    if (!get().offlineRenderActive) set({ offlineTrim: trim });
  },
  setOfflineBeatOverride: (override) => {
    if (!get().offlineRenderActive) set({ offlineBeatOverride: override });
  },
  setOfflineSnapToBar: (snap) => {
    if (!get().offlineRenderActive) set({ offlineSnapToBar: snap });
  },
  setOfflineSeamlessLoop: (loop) => {
    if (!get().offlineRenderActive) set({ offlineSeamlessLoop: loop });
  },
  setOfflineLoopFadeSec: (seconds) => {
    if (!get().offlineRenderActive && Number.isFinite(seconds)) {
      set({ offlineLoopFadeSec: Math.min(1.5, Math.max(1 / 60, seconds)) });
    }
  },
  setActivePresetMeta: (name, slug) => {
    set({ activePresetName: name, activePresetSlug: slug });
    persistWorkspace(get());
  },
  pushToast: (kind, message) => {
    const id = `toast_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    set((s) => ({
      toasts: [...s.toasts.slice(-3), { id, kind, message }],
    }));
    if (typeof window !== 'undefined') {
      const ttlMs = kind === 'error' ? 8500 : 5000;
      window.setTimeout(() => {
        set((s) => ({
          toasts: s.toasts.filter((t) => t.id !== id),
        }));
      }, ttlMs);
    }
  },
  dismissToast: (id) => {
    set((s) => ({
      toasts: s.toasts.filter((t) => t.id !== id),
    }));
  },
}));

if (restoreNotice) {
  console.warn(`[studio] ${restoreNotice}`);
  useStudioStore.getState().pushToast('error', restoreNotice);
}
