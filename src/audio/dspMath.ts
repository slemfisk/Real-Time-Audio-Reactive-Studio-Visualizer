import type { ModulationCurve } from '../types/studio';

export interface BandDefinition {
  key: 'uSub' | 'uBass' | 'uLowMid' | 'uMid' | 'uHighMid' | 'uAir';
  label: string;
  shortLabel: string;
  minHz: number;
  maxHz: number;
}

export interface StereoDynamicsScratch {
  rms: number;
  peak: number;
  rmsDb: number;
  peakDb: number;
  stereoWidth: number;
}

export const PERCEPTUAL_BANDS: readonly BandDefinition[] = [
  { key: 'uSub', label: 'Sub', shortLabel: 'SUB', minHz: 20, maxHz: 60 },
  { key: 'uBass', label: 'Bass', shortLabel: 'BAS', minHz: 60, maxHz: 250 },
  { key: 'uLowMid', label: 'Low-Mid', shortLabel: 'LMD', minHz: 250, maxHz: 500 },
  { key: 'uMid', label: 'Mid', shortLabel: 'MID', minHz: 500, maxHz: 2000 },
  { key: 'uHighMid', label: 'High-Mid', shortLabel: 'HMD', minHz: 2000, maxHz: 6000 },
  { key: 'uAir', label: 'Air', shortLabel: 'AIR', minHz: 6000, maxHz: 20000 },
] as const;

const MIN_DB = -92;
const MAX_DB = -10;
const INV_DB_RANGE = 1 / (MAX_DB - MIN_DB);

export function normalizeDbToUnit(db: number): number {
  if (!Number.isFinite(db) || db <= MIN_DB) return 0;
  if (db >= MAX_DB) return 1;
  return (db - MIN_DB) * INV_DB_RANGE;
}

export function freqToBinIndex(freqHz: number, sampleRate: number, fftSize: number): number {
  const nyquist = sampleRate * 0.5;
  const binCount = fftSize >> 1;
  const raw = Math.round((freqHz / nyquist) * binCount);
  if (raw < 0) return 0;
  if (raw >= binCount) return binCount - 1;
  return raw;
}

/**
 * Computes raw normalized [0..1] energy for each of the 6 perceptual bands
 * into a pre-allocated 6-element Float32Array (zero GC allocations).
 */
export function computeLogarithmicBands(
  fftDbBuffer: Float32Array,
  binCount: number,
  sampleRate: number,
  fftSize: number,
  outRawBands: Float32Array
): void {
  for (let b = 0; b < 6; b++) {
    const band = PERCEPTUAL_BANDS[b];
    let startBin = freqToBinIndex(band.minHz, sampleRate, fftSize);
    let endBin = freqToBinIndex(band.maxHz, sampleRate, fftSize);
    if (startBin < 1 && b === 0) startBin = 1; // skip DC offset bin 0
    if (endBin < startBin) endBin = startBin;
    if (endBin >= binCount) endBin = binCount - 1;

    let energySum = 0;
    let peakEnergy = 0;
    let count = 0;
    for (let i = startBin; i <= endBin; i++) {
      const norm = normalizeDbToUnit(fftDbBuffer[i]);
      const weighted = norm * (1 + b * 0.06);
      energySum += weighted;
      if (weighted > peakEnergy) peakEnergy = weighted;
      count++;
    }

    const avg = count > 0 ? energySum / count : 0;
    const blended = avg * 0.65 + peakEnergy * 0.35;
    outRawBands[b] = blended > 1 ? 1 : blended < 0 ? 0 : blended;
  }
}

/**
 * Asymmetric Attack/Release envelope follower:
 * y[n] = alpha * x[n] + (1 - alpha) * y[n - 1], where alpha = 1 - exp(-dt / tau)
 */
export function stepEnvelopeFollower(
  currentValue: number,
  targetValue: number,
  dtSeconds: number,
  attackMs: number,
  releaseMs: number
): number {
  const tauSeconds =
    targetValue > currentValue
      ? Math.max(0.001, attackMs * 0.001)
      : Math.max(0.005, releaseMs * 0.001);
  const alpha = 1 - Math.exp(-dtSeconds / tauSeconds);
  const next = alpha * targetValue + (1 - alpha) * currentValue;
  return next < 0.0001 ? 0 : next > 1 ? 1 : next;
}

/**
 * Positive half-wave rectified Spectral Flux onset detector.
 * Zero allocations: mutates prevMagBuffer and fluxHistory in place.
 */
export function computeSpectralFluxOnset(
  fftDbBuffer: Float32Array,
  binCount: number,
  prevMagBuffer: Float32Array,
  fluxHistory: Float32Array,
  historyCursorRef: { index: number },
  currentPulse: number,
  dtSeconds: number,
  strobeLimiter: boolean
): number {
  const maxBin = binCount < 384 ? binCount : 384; // Focus up to ~9kHz for rhythmic transients
  let flux = 0;

  for (let k = 1; k < maxBin; k++) {
    const mag = normalizeDbToUnit(fftDbBuffer[k]);
    const diff = mag - prevMagBuffer[k];
    if (diff > 0) {
      flux += diff;
    }
    prevMagBuffer[k] = mag;
  }

  flux /= maxBin > 0 ? maxBin : 1;

  const histLen = fluxHistory.length;
  fluxHistory[historyCursorRef.index] = flux;
  historyCursorRef.index = (historyCursorRef.index + 1) % histLen;

  let localAvg = 0;
  for (let i = 0; i < histLen; i++) {
    localAvg += fluxHistory[i];
  }
  localAvg /= histLen;

  const threshold = localAvg * 1.45 + 0.008;
  const decayRate = strobeLimiter ? 4.5 : 8.5;
  let nextPulse = currentPulse * Math.exp(-dtSeconds * decayRate);

  if (flux > threshold) {
    const impulse = Math.min(1, (flux - threshold) * 18);
    if (impulse > nextPulse) {
      nextPulse = strobeLimiter ? Math.min(0.45, impulse * 0.65) : impulse;
    }
  }

  return nextPulse < 0.001 ? 0 : nextPulse;
}

/**
 * Computes Stereo Width [0..1], RMS [0..1], Peak [0..1], and dBFS
 * from Left and Right time-domain Float32Arrays into a pre-allocated scratch struct.
 * Zero heap allocations per frame.
 */
export function computeStereoAndDynamics(
  leftTime: Float32Array,
  rightTime: Float32Array,
  sampleCount: number,
  out: StereoDynamicsScratch
): void {
  const len = Math.min(sampleCount, leftTime.length, rightTime.length);
  if (len === 0) {
    out.rms = 0;
    out.peak = 0;
    out.rmsDb = -96;
    out.peakDb = -96;
    out.stereoWidth = 0;
    return;
  }

  let sumSq = 0;
  let peak = 0;
  let midEnergy = 0;
  let sideEnergy = 0;

  for (let i = 0; i < len; i++) {
    const l = leftTime[i];
    const r = rightTime[i];
    const mono = 0.5 * (l + r);
    const side = 0.5 * (l - r);

    sumSq += mono * mono;
    midEnergy += mono * mono;
    sideEnergy += side * side;

    const absL = l < 0 ? -l : l;
    const absR = r < 0 ? -r : r;
    const maxCh = absL > absR ? absL : absR;
    if (maxCh > peak) peak = maxCh;
  }

  const rmsRaw = Math.sqrt(sumSq / len);
  const rmsDb = rmsRaw > 0.000015 ? Math.max(-96, 20 * Math.log10(rmsRaw)) : -96;
  const peakDb = peak > 0.000015 ? Math.max(-96, 20 * Math.log10(peak)) : -96;

  const totalMS = midEnergy + sideEnergy;
  const stereoWidth = totalMS > 0.000001 ? Math.min(1, Math.sqrt(sideEnergy / totalMS) * 1.6) : 0;

  out.rms = Math.min(1, Math.max(0, (rmsDb + 60) / 56));
  out.peak = Math.min(1, peak);
  out.rmsDb = rmsDb;
  out.peakDb = peakDb;
  out.stereoWidth = stereoWidth;
}

/**
 * Evaluates a Patch Matrix modulation curve without allocations.
 */
export function evaluateModulationCurve(
  rawInput: number,
  sensitivity: number,
  curve: ModulationCurve
): number {
  const scaled = Math.min(1, Math.max(0, rawInput * sensitivity));
  switch (curve) {
    case 'exp':
      return scaled * scaled;
    case 'log':
      return Math.sqrt(scaled);
    case 'gate':
      return scaled > 0.42 ? (scaled - 0.42) / 0.58 : 0;
    case 'linear':
    default:
      return scaled;
  }
}
