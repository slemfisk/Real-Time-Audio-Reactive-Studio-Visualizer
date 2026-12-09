import type { ModulationCurve } from '../types/studio';

export interface StereoDynamicsScratch {
  rms: number;
  peak: number;
  rmsDb: number;
  peakDb: number;
  stereoWidth: number;
  /** Pearson L/R correlation, -1..+1; +1 for silence or a mono stem. */
  phaseCorrelation: number;
}

/**
 * Short labels for the six analysis bands. Their frequency edges are no longer fixed: they come
 * from DspConfig.crossoversHz (see writeBandEdges).
 */
export const PERCEPTUAL_BANDS: readonly { key: string; label: string; shortLabel: string }[] = [
  { key: 'uSub', label: 'Sub', shortLabel: 'SUB' },
  { key: 'uBass', label: 'Bass', shortLabel: 'BAS' },
  { key: 'uLowMid', label: 'Low-Mid', shortLabel: 'LMD' },
  { key: 'uMid', label: 'Mid', shortLabel: 'MID' },
  { key: 'uHighMid', label: 'High-Mid', shortLabel: 'HMD' },
  { key: 'uAir', label: 'Air', shortLabel: 'AIR' },
] as const;

/**
 * Writes the 7 band edges (20 Hz, five crossovers, 20 kHz) into a pre-allocated array.
 * Crossovers are expected normalized (normalizeCrossovers); no allocation.
 */
export function writeBandEdges(crossoversHz: ArrayLike<number>, outEdges: Float32Array): void {
  outEdges[0] = 20;
  for (let i = 0; i < 5; i++) outEdges[i + 1] = crossoversHz[i];
  outEdges[6] = 20000;
}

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
 * Computes raw normalized [0..1] energy for each of the 6 perceptual bands, split at
 * `bandEdges` (7 ascending edges in Hz, see writeBandEdges), into a pre-allocated 6-element Float32Array (zero GC allocations).
 */
export function computeLogarithmicBands(
  fftDbBuffer: Float32Array,
  binCount: number,
  sampleRate: number,
  fftSize: number,
  bandEdges: Float32Array,
  outRawBands: Float32Array
): void {
  for (let b = 0; b < 6; b++) {
    let startBin = freqToBinIndex(bandEdges[b], sampleRate, fftSize);
    let endBin = freqToBinIndex(bandEdges[b + 1], sampleRate, fftSize);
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
    out.phaseCorrelation = 1;
    return;
  }

  let sumSq = 0;
  let peak = 0;
  let midEnergy = 0;
  let sideEnergy = 0;
  let sumLL = 0;
  let sumRR = 0;
  let sumLR = 0;

  for (let i = 0; i < len; i++) {
    const l = leftTime[i];
    const r = rightTime[i];
    const mono = 0.5 * (l + r);
    const side = 0.5 * (l - r);

    sumSq += mono * mono;
    midEnergy += mono * mono;
    sideEnergy += side * side;
    sumLL += l * l;
    sumRR += r * r;
    sumLR += l * r;

    const absL = l < 0 ? -l : l;
    const absR = r < 0 ? -r : r;
    const maxCh = absL > absR ? absL : absR;
    if (maxCh > peak) peak = maxCh;
  }

  const rmsRaw = Math.sqrt(sumSq / len);
  const rmsDb = rmsRaw > 0.000015 ? Math.max(-96, 20 * Math.log10(rmsRaw)) : -96;
  const peakDb = peak > 0.000015 ? Math.max(-96, 20 * Math.log10(peak)) : -96;

  // Side / (Mid + Side) is 0 for mono, 0.5 for uncorrelated L/R and 1 for pure anti-phase. Real
  // mixes sit between 0 and 0.5, so the ratio is doubled: uncorrelated stereo reads full width.
  // For equal-level channels this equals 1 - correlation, clamped to [0, 1].
  const totalMS = midEnergy + sideEnergy;
  const sideRatio = totalMS > 1e-9 ? sideEnergy / totalMS : 0;
  const stereoWidth = sideRatio * 2 > 1 ? 1 : sideRatio * 2;

  const corrDen = Math.sqrt(sumLL * sumRR);
  const phaseCorrelation = corrDen > 1e-9 ? Math.max(-1, Math.min(1, sumLR / corrDen)) : 1;

  out.rms = Math.min(1, Math.max(0, (rmsDb + 60) / 56));
  out.peak = Math.min(1, peak);
  out.rmsDb = rmsDb;
  out.peakDb = peakDb;
  out.stereoWidth = stereoWidth;
  out.phaseCorrelation = phaseCorrelation;
}

/**
 * Per-band half-wave rectified spectral flux: in each of the six bands, the mean rise of the
 * normalized magnitude since the previous frame, averaged across bands. Averaging per band
 * (instead of per bin) gives the few Sub / Bass bins of a kick the same say as the hundreds of
 * high bins, so kicks register as clearly as snares and hats.
 * Zero allocations: updates prevMagBuffer in place.
 */
export function computeBandSpectralFlux(
  fftDbBuffer: Float32Array,
  binCount: number,
  sampleRate: number,
  fftSize: number,
  bandEdges: Float32Array,
  prevMagBuffer: Float32Array
): number {
  let total = 0;
  let bands = 0;
  let lastEnd = 0;
  for (let b = 0; b < 6; b++) {
    let startBin = freqToBinIndex(bandEdges[b], sampleRate, fftSize);
    let endBin = freqToBinIndex(bandEdges[b + 1], sampleRate, fftSize);
    // Bands do not share their boundary bin here, so each bin's previous value is read once
    if (startBin <= lastEnd && b > 0) startBin = lastEnd + 1;
    if (startBin < 1) startBin = 1;
    if (endBin >= binCount) endBin = binCount - 1;
    if (endBin < startBin) continue;
    let sum = 0;
    for (let k = startBin; k <= endBin; k++) {
      const mag = normalizeDbToUnit(fftDbBuffer[k]);
      const diff = mag - prevMagBuffer[k];
      if (diff > 0) sum += diff;
      prevMagBuffer[k] = mag;
    }
    total += sum / (endBin - startBin + 1);
    bands++;
    lastEnd = endBin;
  }
  return bands > 0 ? total / bands : 0;
}

/** Mutable state of the adaptive transient detector; every buffer is allocated once. */
export interface TransientDetectorState {
  /** Ring buffer of recent flux values (about 0.5 s at 60 fps). */
  history: Float32Array;
  /** Scratch copy of `history` sorted for the median. */
  sorted: Float32Array;
  cursor: number;
  /** How many history slots hold real values (the threshold warms up from silence). */
  filled: number;
}

export const TRANSIENT_HISTORY_FRAMES = 30;
/** Flux below this is treated as noise, whatever the history says. */
const TRANSIENT_FLUX_FLOOR = 0.004;

export function createTransientDetectorState(): TransientDetectorState {
  return {
    history: new Float32Array(TRANSIENT_HISTORY_FRAMES),
    sorted: new Float32Array(TRANSIENT_HISTORY_FRAMES),
    cursor: 0,
    filled: 0,
  };
}

export function resetTransientDetector(state: TransientDetectorState): void {
  state.history.fill(0);
  state.sorted.fill(0);
  state.cursor = 0;
  state.filled = 0;
}

/**
 * Adaptive onset strength in [0, 1] for one frame's flux.
 *
 * threshold = thresholdScale * median(history) + 0.5 * mean(history) + floor
 *
 * The median follows the steady level of busy passages without being dragged up by the hits
 * themselves; the mean term keeps sustained loud sections from re-triggering. The current flux is
 * compared before it joins the history, so a hit never raises its own threshold.
 * The strength is how far the flux clears the threshold, relative to it (3x threshold = 1.0),
 * so hard hits still read stronger than soft ones.
 * Allocation-free: insertion sort over the pre-allocated scratch copy (30 values).
 */
export function stepTransientDetector(
  state: TransientDetectorState,
  flux: number,
  thresholdScale: number
): number {
  const n = state.filled;
  let strength = 0;
  if (n > 0) {
    const sorted = state.sorted;
    let mean = 0;
    for (let i = 0; i < n; i++) {
      const v = state.history[i];
      mean += v;
      let j = i - 1;
      while (j >= 0 && sorted[j] > v) {
        sorted[j + 1] = sorted[j];
        j--;
      }
      sorted[j + 1] = v;
    }
    mean /= n;
    const median = n & 1 ? sorted[n >> 1] : 0.5 * (sorted[(n >> 1) - 1] + sorted[n >> 1]);
    const threshold = thresholdScale * median + 0.5 * mean + TRANSIENT_FLUX_FLOOR;
    if (flux > threshold) {
      const s = (flux - threshold) / (2 * threshold);
      strength = s > 1 ? 1 : s;
    }
  }

  const len = state.history.length;
  state.history[state.cursor] = flux;
  state.cursor = (state.cursor + 1) % len;
  if (state.filled < len) state.filled++;
  return strength;
}

/**
 * Transient envelope: rises towards a new hit with `attackMs`, otherwise decays exponentially
 * with `releaseMs`. A hit weaker than the current level does not pull it down.
 */
export function stepTransientEnvelope(
  current: number,
  strength: number,
  dtSeconds: number,
  attackMs: number,
  releaseMs: number
): number {
  let next = current * Math.exp(-dtSeconds / Math.max(0.005, releaseMs * 0.001));
  if (strength > next) {
    const a = 1 - Math.exp(-dtSeconds / Math.max(0.0005, attackMs * 0.001));
    next += (strength - next) * a;
  }
  return next < 0.001 ? 0 : next > 1 ? 1 : next;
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
