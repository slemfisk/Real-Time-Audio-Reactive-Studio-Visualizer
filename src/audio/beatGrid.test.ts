import { describe, expect, it } from 'vitest';
import { BEAT_GRID_MIN_CONFIDENCE, BEATS_PER_BAR, buildBeatGrid, runAnalysis, type PcmSource } from './beatGrid';

const SAMPLE_RATE = 44_100;
/** One chord per bar (A, G, F, E), so bar 1 carries the harmonic change the downbeat search uses. */
const CHORDS_HZ = [
  [220, 277.2, 329.6],
  [196, 246.9, 293.7],
  [174.6, 220, 261.6],
  [164.8, 207.7, 246.9],
];

interface StemOptions {
  /** Sustained chord that changes on every bar line. */
  chords?: boolean;
  /** Gain of a closed hi-hat on every off-beat (half a beat after each kick). */
  hats?: number;
  /** Gain of a noise snare on beats 2 and 4. */
  snare?: number;
}

/** A mono test stem: a 55 Hz kick on every beat from `offsetSec`, plus optional hats, snare, chords. */
function synthStem(bpm: number, offsetSec: number, durationSec: number, opts: StemOptions = {}): PcmSource {
  const length = Math.round(durationSec * SAMPLE_RATE);
  const data = new Float32Array(length);
  const beatSec = 60 / bpm;
  let seed = 7;
  const noise = () => {
    seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
    return seed / 0x7fffffff - 0.5;
  };
  for (let k = 0; ; k++) {
    const kick = Math.round((offsetSec + k * beatSec) * SAMPLE_RATE);
    if (kick >= length) break;
    for (let i = 0; i < 0.18 * SAMPLE_RATE && kick + i < length; i++) {
      const t = i / SAMPLE_RATE;
      data[kick + i] += Math.sin(2 * Math.PI * 55 * t) * Math.exp(-t * 22);
    }
    if (opts.hats) {
      const hat = Math.round((offsetSec + (k + 0.5) * beatSec) * SAMPLE_RATE);
      let prev = 0;
      for (let i = 0; i < 0.04 * SAMPLE_RATE && hat + i < length; i++) {
        const n = noise();
        data[hat + i] += opts.hats * (n - prev) * Math.exp((-i / SAMPLE_RATE) * 120); // high-passed noise
        prev = n;
      }
    }
    if (opts.snare && k % 2 === 1) {
      for (let i = 0; i < 0.1 * SAMPLE_RATE && kick + i < length; i++) {
        data[kick + i] += opts.snare * noise() * Math.exp((-i / SAMPLE_RATE) * 35);
      }
    }
  }
  if (opts.chords) {
    const barSec = beatSec * BEATS_PER_BAR;
    for (let i = Math.ceil(offsetSec * SAMPLE_RATE); i < length; i++) {
      const t = i / SAMPLE_RATE;
      const chord = CHORDS_HZ[Math.floor((t - offsetSec) / barSec) % CHORDS_HZ.length];
      let s = 0;
      for (const f of chord) s += Math.sin(2 * Math.PI * f * t);
      data[i] += 0.08 * s;
    }
  }
  return { sampleRate: SAMPLE_RATE, length, numberOfChannels: 1, getChannelData: () => data };
}

/** Distance between two times on a circle of `period` seconds. */
function phaseError(a: number, b: number, period: number): number {
  const d = (((a - b) % period) + period) % period;
  return Math.min(d, period - d);
}

describe('buildBeatGrid', () => {
  it('lays beats and bars at the tempo from the downbeat', () => {
    const grid = buildBeatGrid(120, 0, 8, 0.9);
    expect(grid.beatSec).toBeCloseTo(0.5);
    expect(grid.barSec).toBeCloseTo(2);
    expect(grid.beatTimes).toHaveLength(17); // 0, 0.5 … 8.0 inclusive
    expect(grid.barTimes).toEqual([0, 2, 4, 6, 8]);
    expect(grid.barNumbers).toEqual([1, 2, 3, 4, 5]);
    expect(grid.confidence).toBe(0.9);
  });

  it('extends the grid backwards from a later downbeat, numbering earlier bars below 1', () => {
    const grid = buildBeatGrid(120, 5, 8, 1);
    expect(grid.beatTimes[0]).toBeCloseTo(0);
    expect(grid.barTimes.map((t) => +t.toFixed(6))).toEqual([1, 3, 5, 7]);
    expect(grid.barNumbers).toEqual([-1, 0, 1, 2]);
  });

  it('keeps every beat inside [0, duration] at an even spacing', () => {
    const grid = buildBeatGrid(97, 0.37, 12.3, 1);
    for (const t of grid.beatTimes) {
      expect(t).toBeGreaterThanOrEqual(0);
      expect(t).toBeLessThanOrEqual(12.3 + 1e-6);
    }
    for (let i = 1; i < grid.beatTimes.length; i++) {
      expect(grid.beatTimes[i] - grid.beatTimes[i - 1]).toBeCloseTo(60 / 97, 9);
    }
  });
});

describe('runAnalysis', () => {
  it.each([
    { bpm: 75, offset: 0.4 },
    { bpm: 92, offset: 0.6 },
    { bpm: 120, offset: 0.25 },
    { bpm: 128, offset: 0 },
    { bpm: 140, offset: 0.1 },
  ])('finds $bpm BPM and the bar-1 downbeat (offset $offset s)', async ({ bpm, offset }) => {
    const result = await runAnalysis(synthStem(bpm, offset, 20, { chords: true }));
    expect(result.durationSec).toBeCloseTo(20, 3);
    expect(result.bpm).toBe(bpm);
    expect(result.confidence).toBeGreaterThan(0.9);
    // On the chord change, not just on some beat: within 5 ms of a bar line
    expect(phaseError(result.firstDownbeatSec, offset, (60 / bpm) * BEATS_PER_BAR)).toBeLessThan(0.005);
  }, 30_000);

  // Regression: a downbeat accent kept the half-tempo beat contrast just above the old 0.25
  // trigger, so fast kick patterns were read at half speed.
  it.each([
    { bpm: 160, opts: { chords: true } },
    { bpm: 174, opts: { chords: true } },
    { bpm: 176, opts: { chords: true, snare: 0.3 } },
  ])('does not halve a $bpm BPM kick on every beat', async ({ bpm, opts }) => {
    const result = await runAnalysis(synthStem(bpm, 0.2, 20, opts));
    expect(result.bpm).toBe(bpm);
  }, 30_000);

  // Regression: off-beat hats made a half-time groove look like a doubled kick pattern.
  it.each([
    { bpm: 85, opts: { hats: 0.5, snare: 0.4, chords: true } },
    { bpm: 87, opts: { hats: 0.3, chords: true } },
    { bpm: 90, opts: { hats: 1 } },
  ])('does not double a $bpm BPM groove with off-beat hats', async ({ bpm, opts }) => {
    const result = await runAnalysis(synthStem(bpm, 0.3, 20, opts));
    expect(result.bpm).toBe(bpm);
  }, 30_000);

  it('returns a min/max waveform for the scrubber', async () => {
    const result = await runAnalysis(synthStem(120, 0, 6));
    expect(result.waveform.length % 2).toBe(0);
    let peak = 0;
    for (const v of result.waveform) peak = Math.max(peak, Math.abs(v));
    expect(peak).toBeGreaterThan(0.5);
    expect(peak).toBeLessThanOrEqual(1.5);
  }, 30_000);

  it('does not trust a grid on silence', async () => {
    const length = SAMPLE_RATE * 8;
    const silent: PcmSource = {
      sampleRate: SAMPLE_RATE,
      length,
      numberOfChannels: 1,
      getChannelData: () => new Float32Array(length),
    };
    const result = await runAnalysis(silent);
    expect(result.confidence).toBeLessThan(BEAT_GRID_MIN_CONFIDENCE);
  }, 30_000);
});
