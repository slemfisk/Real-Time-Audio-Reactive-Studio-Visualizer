import type { DspConfig, StoredDspConfig } from '../types/studio';

/**
 * Crossover frequencies between the six analysis bands Sub | Bass | Low-Mid | Mid | High-Mid | Air.
 * The defaults are the band edges every patch used before crossovers became editable, so older
 * patches react exactly as they did.
 */
export const DEFAULT_CROSSOVERS_HZ: readonly number[] = [60, 250, 500, 2000, 6000];
export const CROSSOVER_COUNT = 5;
/** Outer edges of the analysed range: Sub starts here, Air ends here. */
export const BAND_FLOOR_HZ = 20;
export const BAND_CEILING_HZ = 20000;
export const CROSSOVER_MIN_HZ = 30;
export const CROSSOVER_MAX_HZ = 16000;
/** Neighbouring crossovers stay at least this ratio apart (about a third of an octave). */
export const CROSSOVER_MIN_RATIO = 1.25;

export const BAND_LABELS: readonly string[] = ['Sub', 'Bass', 'Low-Mid', 'Mid', 'High-Mid', 'Air'];
export const BAND_SHORT_LABELS: readonly string[] = ['SUB', 'BAS', 'LMD', 'MID', 'HMD', 'AIR'];

/** Transient detector defaults: near-instant attack, a short visual decay, 1.5x median threshold. */
export const DEFAULT_TRANSIENT_ATTACK_MS = 2;
export const DEFAULT_TRANSIENT_RELEASE_MS = 140;
export const DEFAULT_TRANSIENT_THRESHOLD = 1.5;
export const TRANSIENT_ATTACK_RANGE = [1, 40] as const;
export const TRANSIENT_RELEASE_RANGE = [30, 600] as const;
export const TRANSIENT_THRESHOLD_RANGE = [1, 3] as const;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function finiteOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/**
 * Five ascending crossovers inside [CROSSOVER_MIN_HZ, CROSSOVER_MAX_HZ], each at least
 * CROSSOVER_MIN_RATIO above the previous one. Missing or invalid input gives the defaults.
 */
export function normalizeCrossovers(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length !== CROSSOVER_COUNT) return [...DEFAULT_CROSSOVERS_HZ];
  const out = raw.map((v, i) => finiteOr(v, DEFAULT_CROSSOVERS_HZ[i]));
  // Lowest crossover leaves room above it for the other four
  const topRoom = Math.pow(CROSSOVER_MIN_RATIO, CROSSOVER_COUNT - 1);
  out[0] = clamp(out[0], CROSSOVER_MIN_HZ, CROSSOVER_MAX_HZ / topRoom);
  for (let i = 1; i < CROSSOVER_COUNT; i++) {
    const headroom = Math.pow(CROSSOVER_MIN_RATIO, CROSSOVER_COUNT - 1 - i);
    out[i] = clamp(out[i], out[i - 1] * CROSSOVER_MIN_RATIO, CROSSOVER_MAX_HZ / headroom);
  }
  return out.map((v) => Math.round(v));
}

/**
 * Moves one crossover and pushes its neighbours out of the way (instead of refusing the move),
 * so dragging a slider past a neighbour carries it along.
 */
export function setCrossover(current: readonly number[], index: number, hz: number): number[] {
  const next = normalizeCrossovers(current);
  if (index < 0 || index >= CROSSOVER_COUNT || !Number.isFinite(hz)) return next;
  const lo = CROSSOVER_MIN_HZ * Math.pow(CROSSOVER_MIN_RATIO, index);
  const hi = CROSSOVER_MAX_HZ / Math.pow(CROSSOVER_MIN_RATIO, CROSSOVER_COUNT - 1 - index);
  next[index] = clamp(hz, lo, hi);
  for (let i = index + 1; i < CROSSOVER_COUNT; i++) {
    next[i] = Math.max(next[i], next[i - 1] * CROSSOVER_MIN_RATIO);
  }
  for (let i = index - 1; i >= 0; i--) {
    next[i] = Math.min(next[i], next[i + 1] / CROSSOVER_MIN_RATIO);
  }
  return normalizeCrossovers(next);
}

/** Fills in the DSP fields older patches do not have, and clamps the new ones. */
export function normalizeDspConfig(raw: StoredDspConfig): DspConfig {
  return {
    fftSize: raw.fftSize,
    attackMs: raw.attackMs,
    releaseMs: raw.releaseMs,
    inputGainDb: raw.inputGainDb,
    crossoversHz: normalizeCrossovers(raw.crossoversHz),
    transientAttackMs: clamp(
      finiteOr(raw.transientAttackMs, DEFAULT_TRANSIENT_ATTACK_MS),
      TRANSIENT_ATTACK_RANGE[0],
      TRANSIENT_ATTACK_RANGE[1]
    ),
    transientReleaseMs: clamp(
      finiteOr(raw.transientReleaseMs, DEFAULT_TRANSIENT_RELEASE_MS),
      TRANSIENT_RELEASE_RANGE[0],
      TRANSIENT_RELEASE_RANGE[1]
    ),
    transientThreshold: clamp(
      finiteOr(raw.transientThreshold, DEFAULT_TRANSIENT_THRESHOLD),
      TRANSIENT_THRESHOLD_RANGE[0],
      TRANSIENT_THRESHOLD_RANGE[1]
    ),
  };
}

/** "60 Hz", "2k Hz", "2.5k Hz". */
export function formatHz(hz: number): string {
  if (hz >= 1000) {
    const k = hz / 1000;
    return `${k >= 10 || Number.isInteger(k) ? Math.round(k) : k.toFixed(1)}k Hz`;
  }
  return `${Math.round(hz)} Hz`;
}
