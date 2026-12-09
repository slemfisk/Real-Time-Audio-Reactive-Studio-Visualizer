import type { CameraConfig, CameraMode } from '../types/studio';

/**
 * Beat-locked 2D camera rig over the finished frame (applied in the composite pass, so it
 * moves every scene the same way, live and offline).
 *
 * evaluateCameraRig() is a pure function of the stem time, the beat grid, the camera settings
 * and a few audio signals: the same inputs always give the same camera, so the live preview, the
 * offline pre-roll, the loop lead-in and every encoded frame agree. No Math.random(), no
 * accumulated state, no allocation.
 *
 * Units: offsets, shake and blur are in frame heights (1 = the frame's height), roll in radians.
 */

export const CAMERA_MODES = ['static', 'slow-orbit', 'dolly-push', 'handheld-drift', 'drop-whip'] as const satisfies readonly CameraMode[];

export const CAMERA_MODE_LABELS: Readonly<Record<CameraMode, string>> = {
  static: 'Static',
  'slow-orbit': 'Slow Orbit',
  'dolly-push': 'Dolly Push',
  'handheld-drift': 'Handheld Drift',
  'drop-whip': 'Drop Whip',
};

export const CAMERA_MODE_DESCRIPTIONS: Readonly<Record<CameraMode, string>> = {
  static: 'Locked off: the exact framing of earlier versions.',
  'slow-orbit': 'Circles and banks once every 8 bars.',
  'dolly-push': 'Pushes in across each 4-bar phrase, resetting on the phrase downbeat.',
  'handheld-drift': 'Organic beat-paced sway from layered sines (deterministic).',
  'drop-whip': 'Whips and punches in on every downbeat, alternating direction per bar.',
};

export const DEFAULT_CAMERA: Readonly<CameraConfig> = { mode: 'static', intensity: 0.5, shake: 0 };

/** Grid used when the stem has no trusted grid (synth, live input): motion still beat-paced. */
const FALLBACK_BPM = 120;

export interface CameraGrid {
  bpm: number;
  downbeatSec: number;
}

/** Audio signals the rig reads (0..1). `shake` is the evaluated uCameraShake (routes included). */
export interface CameraModSignals {
  beatPulse: number;
  transient: number;
  shake: number;
}

export interface CameraState {
  /** False only when nothing moves: the composite then samples the frame untouched. */
  active: boolean;
  offsetX: number;
  offsetY: number;
  /** Zoom from the camera move itself (>= 1), before overscan. */
  zoom: number;
  roll: number;
  shakeX: number;
  shakeY: number;
  /** Shake motion over the last 1/60 s, for the directional shake blur. */
  blurX: number;
  blurY: number;
}

export function createCameraState(): CameraState {
  return { active: false, offsetX: 0, offsetY: 0, zoom: 1, roll: 0, shakeX: 0, shakeY: 0, blurX: 0, blurY: 0 };
}

const TAU = Math.PI * 2;
/** Shake amplitude at uCameraShake = 1: offset in frame heights, roll in radians. */
const SHAKE_OFFSET = 0.018;
const SHAKE_ROLL = 0.012;
/** The blur covers one frame of shake motion at 60 fps (fixed, so it is the same live and offline). */
const SHAKE_BLUR_DT = 1 / 60;

function smooth01(x: number): number {
  const c = x < 0 ? 0 : x > 1 ? 1 : x;
  return c * c * (3 - 2 * c);
}

/** Fractional part, also for negative values (time before the first downbeat). */
function fract(x: number): number {
  return x - Math.floor(x);
}

/** Camera shake, a pure function of time: three incommensurate sines per axis (~6-24 Hz). */
function shakeX(t: number): number {
  return 0.5 * Math.sin(TAU * 7.31 * t + 1.7) + 0.3 * Math.sin(TAU * 13.17 * t + 4.1) + 0.2 * Math.sin(TAU * 23.71 * t + 0.6);
}
function shakeY(t: number): number {
  return 0.5 * Math.sin(TAU * 6.13 * t + 2.9) + 0.3 * Math.sin(TAU * 11.83 * t + 0.3) + 0.2 * Math.sin(TAU * 19.37 * t + 5.2);
}
function shakeR(t: number): number {
  return 0.6 * Math.sin(TAU * 5.07 * t + 3.3) + 0.4 * Math.sin(TAU * 9.91 * t + 1.1);
}

/** Slow handheld sway in beats: periods of ~16, ~7 and ~3 beats, fixed phases. */
function drift(beat: number, a: number, b: number, c: number): number {
  return 0.55 * Math.sin((TAU * beat) / 16.3 + a) + 0.3 * Math.sin((TAU * beat) / 7.1 + b) + 0.15 * Math.sin((TAU * beat) / 3.07 + c);
}

/**
 * The camera at stem time `timeSec`, written into `out`. `grid` null = 120 BPM from 0 s.
 * Intensity scales the mode's motion; `mod.shake` adds shake in every mode (static included).
 */
export function evaluateCameraRig(
  timeSec: number,
  grid: CameraGrid | null,
  config: CameraConfig,
  mod: CameraModSignals,
  out: CameraState
): CameraState {
  const bpm = grid && grid.bpm > 0 ? grid.bpm : FALLBACK_BPM;
  const downbeat = grid ? grid.downbeatSec : 0;
  const beat = ((timeSec - downbeat) * bpm) / 60;
  const bar = beat / 4;
  const k = config.intensity < 0 ? 0 : config.intensity > 1 ? 1 : config.intensity;

  let ox = 0;
  let oy = 0;
  let zoom = 1;
  let roll = 0;

  switch (config.mode) {
    case 'slow-orbit': {
      const a = (TAU * bar) / 8;
      ox = k * 0.045 * Math.cos(a);
      oy = k * 0.03 * Math.sin(a);
      roll = k * 0.07 * Math.sin(a);
      zoom = 1 + k * 0.04;
      break;
    }
    case 'dolly-push': {
      // One push per 4-bar phrase; the reset lands on the phrase downbeat as a cut
      const p = fract(bar / 4);
      zoom = 1 + k * 0.2 * smooth01(p);
      oy = -k * 0.012 * smooth01(p);
      break;
    }
    case 'handheld-drift': {
      ox = k * 0.03 * drift(beat, 0.4, 2.2, 4.9);
      oy = k * 0.022 * drift(beat, 1.9, 5.1, 0.7);
      roll = k * 0.03 * drift(beat, 3.6, 0.9, 2.8);
      zoom = 1 + k * 0.02;
      break;
    }
    case 'drop-whip': {
      // Fast attack, ~1 beat decay from every downbeat; direction alternates bar to bar
      const u = beat - 4 * Math.floor(bar);
      const env = (1 - Math.exp(-u * 30)) * Math.exp(-u * 3.2);
      const dir = Math.floor(bar) % 2 === 0 ? 1 : -1;
      ox = dir * k * 0.07 * env;
      roll = dir * k * 0.13 * env;
      zoom = 1 + k * (0.1 * env + 0.04 * (mod.transient < 0 ? 0 : mod.transient > 1 ? 1 : mod.transient));
      break;
    }
    case 'static':
    default:
      break;
  }

  const s = mod.shake < 0 ? 0 : mod.shake > 1 ? 1 : mod.shake;
  let sx = 0;
  let sy = 0;
  let bx = 0;
  let by = 0;
  if (s > 0) {
    // Shake swells slightly with the beat so it reads as impact, not jitter
    const amp = s * (0.75 + 0.25 * (mod.beatPulse < 0 ? 0 : mod.beatPulse > 1 ? 1 : mod.beatPulse));
    sx = amp * SHAKE_OFFSET * shakeX(timeSec);
    sy = amp * SHAKE_OFFSET * shakeY(timeSec);
    roll += amp * SHAKE_ROLL * shakeR(timeSec);
    const tPrev = timeSec - SHAKE_BLUR_DT;
    bx = sx - amp * SHAKE_OFFSET * shakeX(tPrev);
    by = sy - amp * SHAKE_OFFSET * shakeY(tPrev);
  }

  out.offsetX = ox;
  out.offsetY = oy;
  out.zoom = zoom;
  out.roll = roll;
  out.shakeX = sx;
  out.shakeY = sy;
  out.blurX = bx;
  out.blurY = by;
  out.active = config.mode !== 'static' || s > 0;
  return out;
}

/** Largest share of the half frame an offset may use, so overscan stays bounded. */
const MAX_OFFSET_SHARE = 0.4;

/**
 * Total zoom for a frame of `aspect` (width / height) such that the rotated, offset and zoomed
 * view never samples outside the rendered frame: no black or smeared edges at any roll or shake,
 * in 16:9, 9:16 and 1:1 alike. Exact for the four view corners, which bound the whole view.
 *
 * The view maps output point p (centred, height units) to source point R(roll) p / z + offset;
 * it stays inside [-a/2, a/2] x [-1/2, 1/2] when
 *   z >= (a/2 |cos| + 1/2 |sin|) / (a/2 - |ox|)   and   z >= (a/2 |sin| + 1/2 |cos|) / (1/2 - |oy|).
 * The shake blur taps reach 1.5 blur steps either side, so they count as offset too.
 */
export function computeOverscanZoom(state: CameraState, aspect: number): number {
  const hx = aspect * 0.5;
  const hy = 0.5;
  const c = Math.abs(Math.cos(state.roll));
  const s = Math.abs(Math.sin(state.roll));
  const ox = Math.min(MAX_OFFSET_SHARE * hx, Math.abs(state.offsetX + state.shakeX) + 1.5 * Math.abs(state.blurX));
  const oy = Math.min(MAX_OFFSET_SHARE * hy, Math.abs(state.offsetY + state.shakeY) + 1.5 * Math.abs(state.blurY));
  const zx = (hx * c + hy * s) / (hx - ox);
  const zy = (hx * s + hy * c) / (hy - oy);
  let z = state.zoom;
  if (zx > z) z = zx;
  if (zy > z) z = zy;
  return z < 1 ? 1 : z;
}

/**
 * Offset actually applied: the camera offset plus shake, clamped to what computeOverscanZoom
 * accounted for.
 */
export function clampedCameraOffset(state: CameraState, aspect: number, axis: 0 | 1): number {
  const half = axis === 0 ? aspect * 0.5 : 0.5;
  const v = axis === 0 ? state.offsetX + state.shakeX : state.offsetY + state.shakeY;
  const blur = 1.5 * Math.abs(axis === 0 ? state.blurX : state.blurY);
  const lim = Math.max(0, MAX_OFFSET_SHARE * half - blur);
  return v < -lim ? -lim : v > lim ? lim : v;
}
