import type { ShaderSceneId } from '../shared/sceneRegistry';

export type AudioSourceType = 'synth' | 'file' | 'live';

export type TestSignalMode =
  | 'mastering_groove'
  | 'sine_sweep'
  | 'sub_pulse'
  | 'pink_noise'
  | 'ref_1khz';

export type FftSizeOption = 1024 | 2048 | 4096;

export type ModulationSource =
  | 'uSub'
  | 'uBass'
  | 'uLowMid'
  | 'uMid'
  | 'uHighMid'
  | 'uAir'
  | 'uRms'
  | 'uPeak'
  | 'uBeatPulse'
  | 'uTransient'
  | 'uStereoWidth'
  | 'stemDrums'
  | 'stemBass'
  | 'stemVocals'
  | 'stemOther'
  | 'lfoSine'
  | 'lfoSaw';

export type ModulationCurve = 'linear' | 'exp' | 'log' | 'gate';

export interface ModulationRoute {
  id: string;
  source: ModulationSource;
  target: string;
  amount: number; // [-1.0, +1.0]
  curve: ModulationCurve;
  sensitivity: number; // [0.1, 4.0]
}

/** DSP settings as stored in presets; crossovers and transient settings are missing from older patches. */
export interface StoredDspConfig {
  fftSize: FftSizeOption;
  attackMs: number;
  releaseMs: number;
  inputGainDb: number;
  crossoversHz?: number[];
  transientAttackMs?: number;
  transientReleaseMs?: number;
  transientThreshold?: number;
}

/** Complete DSP settings, as the store and both analysis paths use them (see normalizeDspConfig). */
export interface DspConfig extends StoredDspConfig {
  /** Five ascending crossovers separating Sub | Bass | Low-Mid | Mid | High-Mid | Air. */
  crossoversHz: number[];
  /** Transient envelope attack, 1..40 ms. */
  transientAttackMs: number;
  /** Transient envelope release, 30..600 ms. */
  transientReleaseMs: number;
  /** Onset threshold as a multiple of the rolling median spectral flux, 1..3. */
  transientThreshold: number;
}

export type ColorGradeId =
  | 'none'
  | 'obsidian-neon'
  | 'phosphor-crt'
  | 'amber-noir'
  | 'ultraviolet'
  | 'silver-halide'
  | 'cyber-crimson';

export type OverlayAnchor = 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right' | 'bottom-center';

/**
 * Branding / HUD overlay settings: plain serializable values, saved with the patch. The logo
 * image itself is never saved; it lives only in the browser session (studioStore.overlayLogo).
 */
export interface OverlayConfig {
  /** Show Overlay: drawn on the live preview and baked into exports. */
  enabled: boolean;
  /** Export Only: keep the live viewport clean, still bake the overlay into exports. */
  exportOnly: boolean;
  title: string;
  artist: string;
  /** BPM + frame-accurate mm:ss.ms timecode readout. */
  showHud: boolean;
  anchor: OverlayAnchor;
  /** Logo opacity, 0.1..1. */
  opacity: number;
  /** Logo size: its longer side as a fraction of the frame's short edge, 0.05..0.35. */
  scale: number;
}

/** Timeline macros that keyframe lanes can automate. */
export type TimelineMacroId =
  | 'reactivityGain'
  | 'bloomIntensity'
  | 'geometryScale'
  | 'colorGradeIntensity'
  | 'chromaticAberration'
  | 'cameraShake'
  | 'vignette';
export type TimelineCurve = 'linear' | 'smooth';

/** How a scene cue blends from the outgoing scene into the incoming one. */
export type CueTransition = 'crossfade' | 'flash-bloom' | 'glitch-tear';

/** Switches the scene on a bar line (bar 1 = the grid's first downbeat). */
export interface SceneCue {
  id: string;
  /** Whole bar number, 1-based. */
  bar: number;
  sceneId: ShaderSceneId;
  /** Crossfade from the previous scene, starting on the downbeat: 0 = hard cut .. 2 s. */
  fadeSec: number;
  /** Blend style during the fade; missing in patches from before Milestone 8 (= crossfade). */
  transition: CueTransition;
}

export interface MacroKeyframe {
  id: string;
  /** Bar position in beat steps: 1, 1.25 (beat 2), 1.5 ... */
  bar: number;
  value: number;
  /** Interpolation from the previous keyframe into this one. */
  curve: TimelineCurve;
}

export interface MacroLane {
  macro: TimelineMacroId;
  keyframes: MacroKeyframe[];
}

/**
 * Bar-locked scene cues and macro automation. Stored as bar numbers only, so the same patch
 * follows the beat grid of whichever stem is loaded.
 */
export interface TimelineConfig {
  enabled: boolean;
  cues: SceneCue[];
  lanes: MacroLane[];
}

/** Beat-locked camera moves (cameraRig.ts). */
export type CameraMode = 'static' | 'slow-orbit' | 'dolly-push' | 'handheld-drift' | 'drop-whip';

export interface CameraConfig {
  mode: CameraMode;
  /** Size of the mode's motion, 0..1. */
  intensity: number;
  /** Camera shake (uCameraShake), 0..1; adds to any mode, static included. */
  shake: number;
}

/** Post-process settings as stored in presets; grade and overlay are missing from older patches. */
export interface StoredPostProcessConfig {
  bloomIntensity: number;
  bloomThreshold: number;
  chromaticAberration: number;
  grainAmount: number;
  feedbackDecay: number;
  strobeLimiter: boolean;
  colorGrade?: ColorGradeId;
  gradeIntensity?: number;
  overlay?: OverlayConfig;
  /** Kept in the post_process jsonb with the grade and overlay, so it needs no migration. */
  timeline?: TimelineConfig;
  /** Camera rig and lens vignette (Milestone 8); missing from older patches. */
  camera?: CameraConfig;
  vignette?: number;
}

/** Complete post-process settings, as the store and renderers use them. */
export interface PostProcessConfig extends StoredPostProcessConfig {
  colorGrade: ColorGradeId;
  /** 0 = ungraded .. 1 = full preset. */
  gradeIntensity: number;
  overlay: OverlayConfig;
  timeline: TimelineConfig;
  camera: CameraConfig;
  /** Lens vignette (uVignette), 0..1, on top of the fixed studio vignette. */
  vignette: number;
}

export interface ShaderParameterDef {
  key: string;
  label: string;
  type: 'float' | 'color';
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  defaultValue: number | [number, number, number];
  modulatable?: boolean;
}

export interface ShaderSceneModule {
  id: ShaderSceneId;
  name: string;
  category: string;
  description: string;
  fragmentSource: string;
  parameters: ShaderParameterDef[];
}

export interface StudioPreset {
  id: string;
  slug?: string;
  version: string;
  name: string;
  description?: string;
  authorName?: string;
  userUid?: string;
  /** Checked at runtime wherever a preset arrives from storage or the network (see loadPreset). */
  shaderId: ShaderSceneId;
  /** Normalized to a full DspConfig when loaded (see normalizeDspConfig). */
  dspConfig: StoredDspConfig;
  uniforms: Record<string, number | number[]>;
  modulations: ModulationRoute[];
  /** Normalized to a full PostProcessConfig when loaded (see normalizePostProcess). */
  postProcess: StoredPostProcessConfig;
  thumbnailDataUrl?: string | null;
  forkedFromSlug?: string | null;
  forkCount?: number;
  isPublic?: boolean;
  isFactory?: boolean;
  createdAt?: string;
}

export interface AudioDeviceOption {
  deviceId: string;
  label: string;
}

/**
 * Mutable, zero-allocation telemetry bridge shared between Web Audio DSP,
 * the 60/120Hz WebGL2 render loop, and 30Hz canvas meters.
 */
export interface LiveTelemetryState {
  uTime: number;
  uDeltaTime: number;
  uSub: number;
  uBass: number;
  uLowMid: number;
  uMid: number;
  uHighMid: number;
  uAir: number;
  uRms: number;
  uPeak: number;
  uBeatPulse: number;
  /** Adaptive spectral-flux transient envelope, 0..1. */
  uTransient: number;
  /** Side energy relative to Mid + Side, scaled so uncorrelated stereo reads 1; 0 for mono. */
  uStereoWidth: number;
  /** Smoothed L/R phase correlation, -1 (anti-phase) .. +1 (mono). */
  uPhaseCorrelation: number;
  /** Sidechain stems (energy + onset, 0..1); 0 when the slot is empty. See stemSidechain.ts. */
  stemDrums: number;
  stemBass: number;
  stemVocals: number;
  stemOther: number;
  lfoSine: number;
  lfoSaw: number;
  rmsDb: number;
  peakDb: number;
  lufsApprox: number;
  clipHold: boolean;
  clipTimestamp: number;
  fps: number;
  frameTimeMs: number;
  renderScale: number;
  gpuRenderer: string;
  contextLost: boolean;
}

/** Hardware MIDI message kinds a binding can listen to. */
export type MidiMessageType = 'cc' | 'note';

/**
 * One hardware control bound to one target. Hardware-specific: stored in localStorage only,
 * never in patches (so shared /p/:slug patches stay controller-agnostic).
 *
 * targetId: `macro:<TimelineMacroId>`, `route:<ModulationRoute.id>` (Patch Matrix depth) or
 * `scene:<1..7>` (scene trigger).
 */
export interface MidiBinding {
  id: string;
  /** MIDIInput.id, or 'any' to accept the control from every connected device. */
  deviceId: string;
  /** Human-readable device name at learn time (display only). */
  deviceName: string;
  /** 0..15 (shown as 1..16). */
  channel: number;
  type: MidiMessageType;
  /** CC number or note number, 0..127. */
  number: number;
  targetId: string;
  /** Output range the 0..127 control maps onto. */
  min: number;
  max: number;
  invert: boolean;
}
