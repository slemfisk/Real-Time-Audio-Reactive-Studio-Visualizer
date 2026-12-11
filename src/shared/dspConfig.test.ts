import { describe, expect, it } from 'vitest';
import {
  CROSSOVER_COUNT,
  CROSSOVER_MAX_HZ,
  CROSSOVER_MIN_HZ,
  CROSSOVER_MIN_RATIO,
  DEFAULT_CROSSOVERS_HZ,
  DEFAULT_TRANSIENT_THRESHOLD,
  TRANSIENT_ATTACK_RANGE,
  formatHz,
  normalizeCrossovers,
  normalizeDspConfig,
  setCrossover,
} from './dspConfig';

/** Ascending, inside the allowed range, each at least the minimum ratio above the last. */
function expectValidCrossovers(xs: number[]): void {
  expect(xs).toHaveLength(CROSSOVER_COUNT);
  expect(xs[0]).toBeGreaterThanOrEqual(CROSSOVER_MIN_HZ);
  expect(xs[CROSSOVER_COUNT - 1]).toBeLessThanOrEqual(CROSSOVER_MAX_HZ);
  for (let i = 1; i < xs.length; i++) {
    // Rounding to whole Hz may shave a fraction off the ratio
    expect(xs[i]).toBeGreaterThanOrEqual(Math.floor(xs[i - 1] * CROSSOVER_MIN_RATIO) - 1);
  }
}

describe('normalizeCrossovers', () => {
  it('falls back to the defaults for missing or wrong-length input', () => {
    expect(normalizeCrossovers(undefined)).toEqual([...DEFAULT_CROSSOVERS_HZ]);
    expect(normalizeCrossovers([100, 200])).toEqual([...DEFAULT_CROSSOVERS_HZ]);
  });

  it('keeps valid crossovers unchanged', () => {
    expect(normalizeCrossovers([60, 250, 500, 2000, 6000])).toEqual([60, 250, 500, 2000, 6000]);
  });

  it('repairs out-of-order, out-of-range and non-finite values', () => {
    for (const raw of [
      [5000, 100, 100, 100, 100],
      [1, 2, 3, 4, 5],
      [20000, 30000, 40000, 50000, 60000],
      [Number.NaN, 250, Number.POSITIVE_INFINITY, 2000, 'x'],
    ]) {
      expectValidCrossovers(normalizeCrossovers(raw));
    }
  });
});

describe('setCrossover', () => {
  it('pushes higher neighbours up when a crossover is dragged past them', () => {
    const next = setCrossover(DEFAULT_CROSSOVERS_HZ, 1, 3000);
    expect(next[1]).toBe(3000);
    expect(next[2]).toBeGreaterThanOrEqual(3000 * CROSSOVER_MIN_RATIO - 1);
    expectValidCrossovers(next);
  });

  it('pushes lower neighbours down when a crossover is dragged below them', () => {
    const next = setCrossover(DEFAULT_CROSSOVERS_HZ, 3, 100);
    expect(next[3]).toBe(100);
    expect(next[2]).toBeLessThanOrEqual(100 / CROSSOVER_MIN_RATIO + 1);
    expectValidCrossovers(next);
  });

  it('ignores an invalid index or value', () => {
    expect(setCrossover(DEFAULT_CROSSOVERS_HZ, 9, 500)).toEqual([...DEFAULT_CROSSOVERS_HZ]);
    expect(setCrossover(DEFAULT_CROSSOVERS_HZ, 0, Number.NaN)).toEqual([...DEFAULT_CROSSOVERS_HZ]);
  });
});

describe('normalizeDspConfig', () => {
  it('fills in the fields older patches do not have', () => {
    const cfg = normalizeDspConfig({ fftSize: 2048, attackMs: 10, releaseMs: 200, inputGainDb: 0 });
    expect(cfg.crossoversHz).toEqual([...DEFAULT_CROSSOVERS_HZ]);
    expect(cfg.transientThreshold).toBe(DEFAULT_TRANSIENT_THRESHOLD);
  });

  it('clamps the transient settings', () => {
    const cfg = normalizeDspConfig({
      fftSize: 2048,
      attackMs: 10,
      releaseMs: 200,
      inputGainDb: 0,
      transientAttackMs: 1000,
    });
    expect(cfg.transientAttackMs).toBe(TRANSIENT_ATTACK_RANGE[1]);
  });
});

describe('formatHz', () => {
  it('formats Hz and kHz', () => {
    expect(formatHz(60)).toBe('60 Hz');
    expect(formatHz(2000)).toBe('2k Hz');
    expect(formatHz(2500)).toBe('2.5k Hz');
    expect(formatHz(12_345)).toBe('12k Hz');
  });
});
