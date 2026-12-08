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
  | 'uStereoWidth'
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

export interface DspConfig {
  fftSize: FftSizeOption;
  attackMs: number;
  releaseMs: number;
  inputGainDb: number;
}

export interface PostProcessConfig {
  bloomIntensity: number;
  bloomThreshold: number;
  chromaticAberration: number;
  grainAmount: number;
  feedbackDecay: number;
  strobeLimiter: boolean;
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
  dspConfig: DspConfig;
  uniforms: Record<string, number | number[]>;
  modulations: ModulationRoute[];
  postProcess: PostProcessConfig;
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
  uStereoWidth: number;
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
