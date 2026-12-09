import { create } from 'zustand';
import {
  DEFAULT_OFFLINE_RENDER_QUALITY,
  isOfflineRenderBitrate,
  type OfflineRenderPresetId,
  type OfflineRenderQuality,
} from '../export/renderPresets';

import { normalizeCamera, normalizeOverlay, normalizePostProcess } from '../shared/postFx';
import { normalizeDspConfig } from '../shared/dspConfig';
import { normalizeTimeline } from '../shared/timeline';
import { isShaderSceneId, type ShaderSceneId } from '../shared/sceneRegistry';
import {
  MIDI_MAX_BINDINGS,
  defaultRangeFor,
  liveMidiMacros,
  makeMidiBindingId,
  normalizeMidiBindings,
  parseMidiTarget,
} from '../midi/liveMidiMacros';
import type {
  CameraConfig,
  ColorGradeId,
  DspConfig,
  MidiBinding,
  ModulationRoute,
  OverlayConfig,
  PostProcessConfig,
  StoredDspConfig,
  StoredPostProcessConfig,
  StudioPreset,
  TimelineConfig,
} from '../types/studio';
import { decodeOverlayLogo } from '../webgl/overlayCompositor';
import { SHADER_SCENE_BY_ID } from '../webgl/shaders';

/** Uploaded logo: session only, never saved to localStorage or the database. */
export interface OverlayLogo {
  bitmap: ImageBitmap;
  name: string;
}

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
/** Hardware MIDI mappings: kept apart from the workspace and never written into patches. */
export const MIDI_BINDINGS_STORAGE_KEY = 'vektor_dsp_midi_bindings_v1';

function loadMidiBindings(): MidiBinding[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(MIDI_BINDINGS_STORAGE_KEY);
    return raw ? normalizeMidiBindings(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

function persistMidiBindings(bindings: MidiBinding[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(MIDI_BINDINGS_STORAGE_KEY, JSON.stringify({ version: 1, bindings }));
  } catch {
    // Storage full or blocked: the mappings still work for this session
  }
}

/** Drops a target's live MIDI value, so the patch / timeline value shows again. */
function releaseLiveTarget(targetId: string): void {
  const t = parseMidiTarget(targetId);
  if (t) liveMidiMacros.release(t);
}

export type RightTab = 'inspector' | 'matrix' | 'post' | 'midi';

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
              dspConfig: normalizeDspConfig(parsed.dspConfig as StoredDspConfig),
              uniforms: parsed.uniforms as Record<string, number | number[]>,
              modulations: (parsed.modulations || []) as ModulationRoute[],
              postProcess: normalizePostProcess({
                ...defaultPreset.postProcess,
                ...(parsed.postProcess as StoredPostProcessConfig),
                strobeLimiter: reducedMotion ? true : Boolean(parsed.postProcess.strobeLimiter),
              }),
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
    dspConfig: normalizeDspConfig(defaultPreset.dspConfig),
    uniforms: structuredClone(defaultPreset.uniforms),
    modulations: structuredClone(defaultPreset.modulations),
    postProcess: normalizePostProcess({
      ...defaultPreset.postProcess,
      strobeLimiter: reducedMotion ? true : defaultPreset.postProcess.strobeLimiter,
    }),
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
    // Only the patch: callers pass the whole store, whose UI state, session data and hardware
    // MIDI bindings (kept under their own key) do not belong in the workspace
    const { activePresetName, activePresetSlug, shaderId, dspConfig, uniforms, modulations, postProcess } = state;
    window.localStorage.setItem(
      LOCAL_STORAGE_KEY,
      JSON.stringify({ activePresetName, activePresetSlug, shaderId, dspConfig, uniforms, modulations, postProcess })
    );
  } catch {
    // Ignore quota errors
  }
}

/**
 * Trusted beat grid of the loaded stem (detected with confidence, or the user's tempo override),
 * published for the timeline and the live HUD. `key` identifies the stem (name | length | rate).
 */
export interface StemGridInfo {
  key: string;
  bpm: number;
  downbeatSec: number;
  durationSec: number;
  overridden: boolean;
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
  rightTab: RightTab;
  rightDrawerOpen: boolean;
  activeModal: 'none' | 'audio' | 'save' | 'export';
  uploadedTrackName: string | null;
  /** True while an offline render owns the canvas; locks shortcuts and modal dismissal. */
  offlineRenderActive: boolean;
  /** Export format of the offline renderer (aspect, size, bitrate). */
  offlineRenderPresetId: OfflineRenderPresetId;
  /** Resolution (1080p / 4K UHD) and bitrate of single offline renders. */
  offlineRenderQuality: OfflineRenderQuality;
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
  /** Branding overlay logo for this session; its settings live in postProcess.overlay. */
  overlayLogo: OverlayLogo | null;
  /** Trusted grid of the current stem; null without a stem or a trusted tempo. */
  stemGrid: StemGridInfo | null;
  /** Hardware MIDI bindings (localStorage only). */
  midiBindings: MidiBinding[];
  /** Target waiting for the next CC / Note On in MIDI Learn, or null. */
  midiLearnTargetId: string | null;
  /** True while the pop-out stage window is open. */
  stageOutputActive: boolean;
  /**
   * Bumped by every successful loadPreset. The live render loop clears the feedback history
   * when it changes, so a new look never fades in over the previous one (same scene included).
   */
  presetLoadSerial: number;
  toasts: StudioToast[];
  /** Undo / redo availability (the stacks themselves live outside the store). */
  canUndo: boolean;
  canRedo: boolean;

  // Actions
  /** Switches scene; an unregistered ID is refused with an error toast. Ignored during an offline render. */
  setShaderScene: (shaderId: string) => void;
  setUniform: (key: string, value: number | number[]) => void;
  resetUniformToDefault: (key: string) => void;
  setDspConfig: (patch: Partial<DspConfig>) => void;
  setPostProcess: (patch: Partial<PostProcessConfig>) => void;
  /** Camera rig settings (normalized). Does nothing while an offline render runs. */
  setCamera: (patch: Partial<CameraConfig>) => void;
  /** Lens optics: chromatic aberration and vignette, 0..1. Does nothing while an offline render runs. */
  setOptics: (patch: { chromaticAberration?: number; vignette?: number }) => void;
  // Grade, overlay and logo setters do nothing while an offline render runs
  setColorGrade: (grade: ColorGradeId) => void;
  setGradeIntensity: (intensity: number) => void;
  setOverlay: (patch: Partial<OverlayConfig>) => void;
  /** Decodes and installs a PNG / SVG logo, closing the previous one. Errors become a toast. */
  setOverlayLogoFile: (file: File) => Promise<void>;
  clearOverlayLogo: () => void;
  /** Replaces the timeline (normalized). Does nothing while an offline render runs. */
  setTimeline: (timeline: TimelineConfig) => void;
  setStemGrid: (grid: StemGridInfo | null) => void;
  addModulation: (route?: Partial<ModulationRoute>) => void;
  updateModulation: (id: string, patch: Partial<ModulationRoute>) => void;
  removeModulation: (id: string) => void;
  /**
   * Loads a patch in one store update. Returns false, after an error toast, if its scene is not
   * registered (patches from the database or a shared link are only typed, not checked, until
   * they reach here), and returns false without changes while an offline render runs.
   * keepSession keeps the session's overlay text, timeline, camera move and Safe Mode (strobe limiter), for
   * looks such as the factory library that carry no branding or arrangement of their own.
   */
  loadPreset: (preset: StudioPreset, options?: { keepSession?: boolean }) => boolean;

  setPerformanceMode: (enabled: boolean) => void;
  togglePerformanceMode: () => void;
  setLeftDrawerOpen: (open: boolean) => void;
  setRightDrawerOpen: (open: boolean) => void;
  setRightTab: (tab: RightTab) => void;
  setActiveModal: (modal: 'none' | 'audio' | 'save' | 'export') => void;
  setUploadedTrackName: (name: string | null) => void;
  setOfflineRenderActive: (active: boolean) => void;
  setOfflineRenderPresetId: (id: OfflineRenderPresetId) => void;
  /** Ignored while an offline render runs; an unknown bitrate is refused. */
  setOfflineRenderQuality: (patch: Partial<OfflineRenderQuality>) => void;
  setShowFrameGuide: (show: boolean) => void;
  // The trim / tempo / loop setters do nothing while an offline render runs
  setOfflineTrim: (trim: OfflineTrimRange | null) => void;
  setOfflineBeatOverride: (override: OfflineBeatOverride | null) => void;
  setOfflineSnapToBar: (snap: boolean | null) => void;
  setOfflineSeamlessLoop: (loop: boolean) => void;
  setOfflineLoopFadeSec: (seconds: number) => void;
  setActivePresetMeta: (name: string, slug: string | null) => void;
  /** Arms MIDI Learn for a target (null cancels). Ignored while an offline render runs. */
  setMidiLearnTarget: (targetId: string | null) => void;
  /** Binds a learned control to a target, replacing that target's previous binding. */
  learnMidiBinding: (binding: Omit<MidiBinding, 'id' | 'min' | 'max' | 'invert'>) => void;
  updateMidiBinding: (id: string, patch: Partial<Omit<MidiBinding, 'id' | 'targetId'>>) => void;
  removeMidiBinding: (id: string) => void;
  /** Replaces every binding (JSON import); input is normalized. Returns how many were kept. */
  replaceMidiBindings: (raw: unknown) => number;
  setStageOutputActive: (active: boolean) => void;
  pushToast: (kind: StudioToastKind, message: string) => void;
  dismissToast: (id: string) => void;
  /**
   * Steps back / forward through patch edits (scene, macros, Patch Matrix routes, grade, overlay,
   * camera / optics, timeline, preset loads). Both do nothing while an offline render runs.
   */
  undo: () => void;
  redo: () => void;
}

const { restoreNotice, ...initial } = loadInitialWorkspace();

// ---- Undo / redo -------------------------------------------------------------------------------
// A snapshot is the patch document by reference: every setter replaces these objects instead of
// mutating them, so a snapshot costs six references, not a copy.
interface PatchSnapshot {
  activePresetName: string;
  activePresetSlug: string | null;
  shaderId: ShaderSceneId;
  uniforms: Record<string, number | number[]>;
  modulations: ModulationRoute[];
  postProcess: PostProcessConfig;
}

const HISTORY_LIMIT = 50;
/** Repeated edits of one control closer together than this are one undo step (a knob drag). */
const HISTORY_COALESCE_MS = 750;
const historyPast: PatchSnapshot[] = [];
const historyFuture: PatchSnapshot[] = [];
let lastHistoryKey: string | null = null;
let lastHistoryAt = 0;

function snapshotPatch(s: PatchSnapshot): PatchSnapshot {
  return {
    activePresetName: s.activePresetName,
    activePresetSlug: s.activePresetSlug,
    shaderId: s.shaderId,
    uniforms: s.uniforms,
    modulations: s.modulations,
    postProcess: s.postProcess,
  };
}

/**
 * Records the patch as it is before an edit. `key` names the control being edited: further edits
 * with the same key within HISTORY_COALESCE_MS join the same step. null always starts a step.
 */
function recordHistory(
  get: () => StudioStoreState,
  set: (partial: Partial<StudioStoreState>) => void,
  key: string | null
): void {
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const coalesce = key !== null && key === lastHistoryKey && now - lastHistoryAt < HISTORY_COALESCE_MS;
  lastHistoryKey = key;
  lastHistoryAt = now;
  if (coalesce) return;
  historyPast.push(snapshotPatch(get()));
  if (historyPast.length > HISTORY_LIMIT) historyPast.shift();
  historyFuture.length = 0;
  if (!get().canUndo || get().canRedo) set({ canUndo: true, canRedo: false });
}
/** Bumped by every logo upload / clear, so a slow decode cannot replace a newer choice. */
let logoLoadToken = 0;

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
  offlineRenderQuality: { ...DEFAULT_OFFLINE_RENDER_QUALITY },
  showFrameGuide: false,
  offlineTrim: null,
  offlineBeatOverride: null,
  offlineSnapToBar: null,
  offlineSeamlessLoop: false,
  offlineLoopFadeSec: 0.5,
  overlayLogo: null,
  stemGrid: null,
  midiBindings: loadMidiBindings(),
  midiLearnTargetId: null,
  stageOutputActive: false,
  presetLoadSerial: 0,
  toasts: [],
  canUndo: false,
  canRedo: false,

  setShaderScene: (shaderId) => {
    if (get().offlineRenderActive) return;
    if (!isShaderSceneId(shaderId)) {
      get().pushToast('error', `Unknown scene ${describeSceneId(shaderId)}; the current scene was kept.`);
      return;
    }
    recordHistory(get, set, null);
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
    recordHistory(get, set, `uniform:${key}`);
    set((s) => ({
      uniforms: { ...s.uniforms, [key]: value },
    }));
    persistWorkspace(get());
  },

  resetUniformToDefault: (key) => {
    const def = SHADER_SCENE_BY_ID[get().shaderId].parameters.find((p) => p.key === key);
    if (!def) return;
    const val = Array.isArray(def.defaultValue) ? [...def.defaultValue] : def.defaultValue;
    recordHistory(get, set, null);
    set((s) => ({
      uniforms: { ...s.uniforms, [key]: val },
    }));
    persistWorkspace(get());
  },

  setDspConfig: (patch) => {
    set((s) => ({ dspConfig: normalizeDspConfig({ ...s.dspConfig, ...patch }) }));
    persistWorkspace(get());
  },

  setPostProcess: (patch) => {
    // Safe Mode is a viewer-safety setting, not part of the edit history (undo never restores it)
    const keys = Object.keys(patch).filter((k) => k !== 'strobeLimiter');
    if (keys.length > 0) recordHistory(get, set, `post:${keys.sort().join(',')}`);
    set((s) => ({ postProcess: { ...s.postProcess, ...patch } }));
    persistWorkspace(get());
  },

  setCamera: (patch) => {
    if (get().offlineRenderActive) return;
    recordHistory(get, set, `camera:${Object.keys(patch).sort().join(',')}`);
    set((s) => ({ postProcess: { ...s.postProcess, camera: normalizeCamera({ ...s.postProcess.camera, ...patch }) } }));
    persistWorkspace(get());
  },

  setOptics: (patch) => {
    if (get().offlineRenderActive) return;
    recordHistory(get, set, `optics:${Object.keys(patch).sort().join(',')}`);
    const clamp01 = (v: number | undefined, fallback: number) =>
      typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fallback;
    set((s) => ({
      postProcess: {
        ...s.postProcess,
        chromaticAberration: clamp01(patch.chromaticAberration, s.postProcess.chromaticAberration),
        vignette: clamp01(patch.vignette, s.postProcess.vignette),
      },
    }));
    persistWorkspace(get());
  },

  setColorGrade: (grade) => {
    if (get().offlineRenderActive) return;
    recordHistory(get, set, null);
    set((s) => ({ postProcess: normalizePostProcess({ ...s.postProcess, colorGrade: grade }) }));
    persistWorkspace(get());
  },

  setGradeIntensity: (intensity) => {
    if (get().offlineRenderActive || !Number.isFinite(intensity)) return;
    recordHistory(get, set, 'gradeIntensity');
    set((s) => ({ postProcess: normalizePostProcess({ ...s.postProcess, gradeIntensity: intensity }) }));
    persistWorkspace(get());
  },

  setOverlay: (patch) => {
    if (get().offlineRenderActive) return;
    recordHistory(get, set, `overlay:${Object.keys(patch).sort().join(',')}`);
    set((s) => ({
      postProcess: { ...s.postProcess, overlay: normalizeOverlay({ ...s.postProcess.overlay, ...patch }) },
    }));
    persistWorkspace(get());
  },

  setOverlayLogoFile: async (file) => {
    if (get().offlineRenderActive) return;
    const token = ++logoLoadToken;
    let bitmap: ImageBitmap;
    try {
      bitmap = await decodeOverlayLogo(file);
    } catch (err) {
      if (token === logoLoadToken) {
        get().pushToast(
          'error',
          `Could not load "${file.name}" as a logo: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      return;
    }
    // A newer upload, or a render that started meanwhile, wins: this one is discarded
    if (token !== logoLoadToken || get().offlineRenderActive) {
      bitmap.close();
      return;
    }
    const previous = get().overlayLogo;
    set({ overlayLogo: { bitmap, name: file.name } });
    previous?.bitmap.close();
  },

  clearOverlayLogo: () => {
    if (get().offlineRenderActive) return;
    logoLoadToken++;
    const previous = get().overlayLogo;
    if (!previous) return;
    set({ overlayLogo: null });
    previous.bitmap.close();
  },

  setTimeline: (timeline) => {
    if (get().offlineRenderActive) return;
    recordHistory(get, set, 'timeline');
    set((s) => ({ postProcess: { ...s.postProcess, timeline: normalizeTimeline(timeline) } }));
    persistWorkspace(get());
  },

  setStemGrid: (grid) => {
    const prev = get().stemGrid;
    if (
      prev === grid ||
      (prev &&
        grid &&
        prev.key === grid.key &&
        prev.bpm === grid.bpm &&
        prev.downbeatSec === grid.downbeatSec &&
        prev.overridden === grid.overridden)
    ) {
      return;
    }
    set({ stemGrid: grid });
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
    recordHistory(get, set, null);
    set((s) => ({
      modulations: [...s.modulations.slice(0, 23), newRoute],
    }));
    persistWorkspace(get());
  },

  updateModulation: (id, patch) => {
    recordHistory(get, set, `route:${id}:${Object.keys(patch).sort().join(',')}`);
    set((s) => ({
      modulations: s.modulations.map((m) => (m.id === id ? { ...m, ...patch } : m)),
    }));
    persistWorkspace(get());
  },

  removeModulation: (id) => {
    recordHistory(get, set, null);
    set((s) => ({
      modulations: s.modulations.filter((m) => m.id !== id),
    }));
    persistWorkspace(get());
  },

  loadPreset: (preset, options) => {
    // The render snapshotted the patch it is exporting; the live store must not change under it
    if (get().offlineRenderActive) return false;
    const shaderId: unknown = preset.shaderId;
    if (typeof shaderId !== 'string' || !isShaderSceneId(shaderId)) {
      get().pushToast(
        'error',
        `"${preset.name}" uses an unknown scene (${describeSceneId(shaderId)}), so it was not loaded.`
      );
      return false;
    }
    const current = get().postProcess;
    const storedPost: StoredPostProcessConfig = options?.keepSession
      ? {
          ...preset.postProcess,
          overlay: current.overlay,
          timeline: current.timeline,
          // The camera move is arrangement, like the timeline: a factory look keeps it
          camera: current.camera,
          strobeLimiter: current.strobeLimiter,
        }
      : preset.postProcess;
    recordHistory(get, set, null);
    set((s) => ({
      activePresetName: preset.name,
      activePresetSlug: preset.slug || null,
      shaderId,
      // Older patches have no crossovers / transient settings: they load the defaults
      dspConfig: normalizeDspConfig(preset.dspConfig),
      uniforms: structuredClone(preset.uniforms),
      modulations: structuredClone(preset.modulations),
      // Older patches have no grade or overlay: they load Neutral with the overlay off
      postProcess: normalizePostProcess(storedPost),
      presetLoadSerial: s.presetLoadSerial + 1,
    }));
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
  // A render also cancels MIDI Learn: controller input is ignored until it ends
  setOfflineRenderActive: (active) =>
    set(active ? { offlineRenderActive: true, midiLearnTargetId: null } : { offlineRenderActive: false }),
  // The preset is part of what a render reads, so it cannot change while one runs
  setOfflineRenderPresetId: (id) => {
    if (!get().offlineRenderActive) set({ offlineRenderPresetId: id });
  },
  setOfflineRenderQuality: (patch) => {
    if (get().offlineRenderActive) return;
    const current = get().offlineRenderQuality;
    const resolution =
      patch.resolution === '1080p' || patch.resolution === '4k' ? patch.resolution : current.resolution;
    const bitrateMbps = isOfflineRenderBitrate(patch.bitrateMbps) ? patch.bitrateMbps : current.bitrateMbps;
    if (resolution !== current.resolution || bitrateMbps !== current.bitrateMbps) {
      set({ offlineRenderQuality: { resolution, bitrateMbps } });
    }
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
  setMidiLearnTarget: (targetId) => {
    if (targetId !== null && (get().offlineRenderActive || !parseMidiTarget(targetId))) return;
    set({ midiLearnTargetId: targetId });
  },
  learnMidiBinding: (learned) => {
    if (get().offlineRenderActive || !parseMidiTarget(learned.targetId)) return;
    const previous = get().midiBindings.find((b) => b.targetId === learned.targetId);
    const range = previous ? { min: previous.min, max: previous.max } : defaultRangeFor(learned.targetId);
    const binding: MidiBinding = {
      ...learned,
      id: previous ? previous.id : makeMidiBindingId(),
      min: range.min,
      max: range.max,
      invert: previous ? previous.invert : false,
    };
    const others = get().midiBindings.filter((b) => b.targetId !== learned.targetId);
    if (!previous && others.length >= MIDI_MAX_BINDINGS) {
      get().pushToast('error', `At most ${MIDI_MAX_BINDINGS} MIDI bindings; remove one first.`);
      return;
    }
    const midiBindings = [...others, binding];
    set({ midiBindings, midiLearnTargetId: null });
    persistMidiBindings(midiBindings);
  },
  updateMidiBinding: (id, patch) => {
    const midiBindings = normalizeMidiBindings(
      get().midiBindings.map((b) => (b.id === id ? { ...b, ...patch, id: b.id, targetId: b.targetId } : b))
    );
    set({ midiBindings });
    persistMidiBindings(midiBindings);
  },
  removeMidiBinding: (id) => {
    const removed = get().midiBindings.find((b) => b.id === id);
    if (!removed) return;
    const midiBindings = get().midiBindings.filter((b) => b.id !== id);
    releaseLiveTarget(removed.targetId);
    set({ midiBindings });
    persistMidiBindings(midiBindings);
  },
  replaceMidiBindings: (raw) => {
    const midiBindings = normalizeMidiBindings(raw);
    liveMidiMacros.releaseAll();
    set({ midiBindings, midiLearnTargetId: null });
    persistMidiBindings(midiBindings);
    return midiBindings.length;
  },
  setStageOutputActive: (active) => set({ stageOutputActive: active }),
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
  undo: () => {
    if (get().offlineRenderActive || historyPast.length === 0) return;
    const target = historyPast.pop()!;
    historyFuture.push(snapshotPatch(get()));
    applyHistorySnapshot(target);
  },
  redo: () => {
    if (get().offlineRenderActive || historyFuture.length === 0) return;
    const target = historyFuture.pop()!;
    historyPast.push(snapshotPatch(get()));
    applyHistorySnapshot(target);
  },
}));

/** Restores a history snapshot; the session's Safe Mode setting is kept as it is now. */
function applyHistorySnapshot(target: PatchSnapshot): void {
  lastHistoryKey = null;
  useStudioStore.setState((s) => ({
    ...target,
    postProcess: { ...target.postProcess, strobeLimiter: s.postProcess.strobeLimiter },
    // A different scene starts from a clean feedback buffer, as a preset load does
    presetLoadSerial: target.shaderId !== s.shaderId ? s.presetLoadSerial + 1 : s.presetLoadSerial,
    canUndo: historyPast.length > 0,
    canRedo: historyFuture.length > 0,
  }));
  persistWorkspace(useStudioStore.getState());
}

if (restoreNotice) {
  console.warn(`[studio] ${restoreNotice}`);
  useStudioStore.getState().pushToast('error', restoreNotice);
}
