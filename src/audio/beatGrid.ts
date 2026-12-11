import { RadixTwoFft } from './offlineAnalysis';

/**
 * One-time offline tempo, beat and downbeat analysis of a decoded stem, for the offline
 * renderer's trim scrubber and its bar-snapped Spotify Canvas loops.
 *
 * Runs once per AudioBuffer (cached), never inside requestAnimationFrame, and yields to the
 * event loop between chunks so a long track does not freeze the UI.
 *
 * 1. Onset strength: log-compressed spectral flux (half-wave rectified, low end weighted up),
 *    at ~200 envelope frames per second, minus its local mean.
 * 2. Tempo: autocorrelation of the envelope, scored as a comb over the first 4 beat multiples
 *    for every 70-180 BPM candidate (0.05 BPM grid), with a mild prior around 120 BPM.
 * 3. Phase + fine tempo: the beat comb is laid over the whole envelope (+-0.3 BPM, 0.01 BPM
 *    steps); the BPM and phase whose beats land on the most onset energy win. The phase envelope
 *    weights the low band (the kick), so busy off-beat hats cannot pull the grid half a beat off.
 *    If off-beats are as busy as beats, the doubled tempo is tried (174 read as 87). A whole BPM
 *    within 0.3 that fits practically as well is preferred (short stems cannot resolve 0.1 BPM).
 * 4. Downbeat (4/4): of the four beat offsets, the one whose beats carry the most low-band onset
 *    energy plus the most spectral change across the beat (harmony tends to change on bar 1).
 */

export const BEAT_GRID_MIN_BPM = 70;
export const BEAT_GRID_MAX_BPM = 180;
export const BEATS_PER_BAR = 4;
/** Below this confidence the grid is shown but not trusted: Snap to Bar starts off. */
export const BEAT_GRID_MIN_CONFIDENCE = 0.35;

const FFT_SIZE = 1024;
const ENVELOPE_RATE_TARGET = 200; // envelope frames per second
const LOW_BAND_HZ = 180;
const MAX_TEMPO_SECONDS = 180; // autocorrelation window cap: bounds the cost on long tracks
const WAVEFORM_COLUMNS = 1200;
const YIELD_EVERY_FRAMES = 1500;
/**
 * The flux of a centred window peaks a little before the onset sample (the window sees the
 * attack before its centre reaches it). Measured on synthetic kick stems at 75-140 BPM: beats
 * landed 4.4-4.6 ms early without this correction.
 */
const ONSET_LATENCY_SEC = 0.0045;

/** What the analysis found. The grid itself is rebuilt from (bpm, downbeat) by buildBeatGrid. */
export interface BeatGridAnalysis {
  bpm: number;
  firstDownbeatSec: number;
  /** 0 (no beat) .. 1 (clear, steady beat). */
  confidence: number;
  durationSec: number;
  /** Min / max pairs over WAVEFORM_COLUMNS columns, for the scrubber. */
  waveform: Float32Array;
}

export interface BeatGrid {
  bpm: number;
  /** Any downbeat: bar lines fall on downbeatSec + k * barSec. */
  downbeatSec: number;
  beatSec: number;
  barSec: number;
  beatTimes: number[];
  barTimes: number[];
  /** 1-based bar number of each barTimes entry (bar 1 = the bar at downbeatSec). */
  barNumbers: number[];
  confidence: number;
}

/** Beat and bar times in [0, durationSec] for a tempo and any one downbeat. */
export function buildBeatGrid(
  bpm: number,
  downbeatSec: number,
  durationSec: number,
  confidence: number
): BeatGrid {
  const beatSec = 60 / bpm;
  const barSec = beatSec * BEATS_PER_BAR;
  const beatTimes: number[] = [];
  const barTimes: number[] = [];
  const barNumbers: number[] = [];
  const firstBeat = -Math.floor(downbeatSec / beatSec);
  for (let k = firstBeat; ; k++) {
    const t = downbeatSec + k * beatSec;
    if (t > durationSec + 1e-6) break;
    if (t < -1e-6) continue;
    const time = Math.max(0, t);
    beatTimes.push(time);
    if (((k % BEATS_PER_BAR) + BEATS_PER_BAR) % BEATS_PER_BAR === 0) {
      barTimes.push(time);
      barNumbers.push(Math.floor(k / BEATS_PER_BAR) + 1);
    }
  }
  return { bpm, downbeatSec, beatSec, barSec, beatTimes, barTimes, barNumbers, confidence };
}

const cache = new WeakMap<AudioBuffer, Promise<BeatGridAnalysis>>();

/** Cached per AudioBuffer: a stem is analysed once however often the panel opens. */
export function analyzeBeatGrid(buffer: AudioBuffer): Promise<BeatGridAnalysis> {
  let pending = cache.get(buffer);
  if (!pending) {
    pending = runAnalysis(buffer);
    cache.set(buffer, pending);
    pending.catch(() => cache.delete(buffer));
  }
  return pending;
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Linear interpolation into an envelope at a fractional frame (0 outside it). */
function sampleAt(env: Float32Array, x: number): number {
  if (x < 0) return 0;
  const i = Math.floor(x);
  if (i >= env.length - 1) return i === env.length - 1 ? env[i] : 0;
  const f = x - i;
  return env[i] * (1 - f) + env[i + 1] * f;
}

/** Minimal AudioBuffer shape, so the analysis also runs on plain PCM (tests, workers). */
export interface PcmSource {
  sampleRate: number;
  length: number;
  numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}

export async function runAnalysis(buffer: PcmSource): Promise<BeatGridAnalysis> {
  const sr = buffer.sampleRate;
  const length = buffer.length;
  const durationSec = length / sr;
  const channels = Math.min(2, buffer.numberOfChannels);
  const left = buffer.getChannelData(0);
  const right = channels > 1 ? buffer.getChannelData(1) : left;

  const waveform = new Float32Array(WAVEFORM_COLUMNS * 2);
  const perColumn = length / WAVEFORM_COLUMNS;
  for (let c = 0; c < WAVEFORM_COLUMNS; c++) {
    const from = Math.floor(c * perColumn);
    const to = Math.min(length, Math.max(from + 1, Math.floor((c + 1) * perColumn)));
    let lo = 0;
    let hi = 0;
    const step = Math.max(1, Math.floor((to - from) / 256));
    for (let i = from; i < to; i += step) {
      const v = 0.5 * (left[i] + right[i]);
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    waveform[c * 2] = lo;
    waveform[c * 2 + 1] = hi;
  }

  // ---- 1. Onset strength envelope ------------------------------------------------------------
  const hop = Math.max(1, Math.round(sr / ENVELOPE_RATE_TARGET));
  const rate = sr / hop;
  const frames = Math.max(1, Math.floor(length / hop));
  const fft = new RadixTwoFft(FFT_SIZE);
  const half = FFT_SIZE >> 1;
  const win = new Float32Array(FFT_SIZE);
  for (let n = 0; n < FFT_SIZE; n++) win[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (FFT_SIZE - 1));
  const lowBins = Math.max(2, Math.round((LOW_BAND_HZ * FFT_SIZE) / sr));
  const midFrom = lowBins;
  const midTo = Math.min(half, Math.round((4000 * FFT_SIZE) / sr));
  const prevLog = new Float32Array(half);
  const curLog = new Float32Array(half);
  const broad = new Float32Array(frames);
  const low = new Float32Array(frames);
  // Mid-band log spectrum, 16 bands per frame, for the harmonic-change cue of the downbeat
  const BANDS = 16;
  const bandSpec = new Float32Array(frames * BANDS);

  for (let f = 0; f < frames; f++) {
    const start = f * hop - half;
    for (let k = 0; k < FFT_SIZE; k++) {
      const idx = start + k;
      const v = idx >= 0 && idx < length ? 0.5 * (left[idx] + right[idx]) : 0;
      fft.re[k] = v * win[k];
      fft.im[k] = 0;
    }
    fft.forward();
    let fluxBroad = 0;
    let fluxLow = 0;
    for (let k = 1; k < half; k++) {
      const mag = Math.sqrt(fft.re[k] * fft.re[k] + fft.im[k] * fft.im[k]);
      const lg = Math.log1p(100 * mag);
      curLog[k] = lg;
      const d = lg - prevLog[k];
      if (d > 0) {
        if (k < lowBins) {
          fluxLow += d;
          fluxBroad += 1.5 * d;
        } else {
          fluxBroad += d;
        }
      }
    }
    for (let b = 0; b < BANDS; b++) {
      const from = midFrom + Math.floor(((midTo - midFrom) * b) / BANDS);
      const to = midFrom + Math.floor(((midTo - midFrom) * (b + 1)) / BANDS);
      let s = 0;
      for (let k = from; k < to; k++) s += curLog[k];
      bandSpec[f * BANDS + b] = s / Math.max(1, to - from);
    }
    prevLog.set(curLog);
    broad[f] = fluxBroad;
    low[f] = fluxLow;
    if (f % YIELD_EVERY_FRAMES === YIELD_EVERY_FRAMES - 1) await yieldToEventLoop();
  }

  const detrend = (env: Float32Array): Float32Array => {
    const radius = Math.max(1, Math.round(rate * 0.25));
    const out = new Float32Array(env.length);
    let sum = 0;
    let lo = 0;
    let hi = -1;
    for (let i = 0; i < env.length; i++) {
      while (hi < Math.min(env.length - 1, i + radius)) sum += env[++hi];
      while (lo < i - radius) sum -= env[lo++];
      const mean = sum / (hi - lo + 1);
      out[i] = Math.max(0, env[i] - mean);
    }
    // Light smoothing (3-tap) so the comb scores vary smoothly with fractional lags
    const smooth = new Float32Array(out.length);
    for (let i = 0; i < out.length; i++) {
      smooth[i] = 0.25 * (out[i - 1] ?? 0) + 0.5 * out[i] + 0.25 * (out[i + 1] ?? 0);
    }
    return smooth;
  };
  const onset = detrend(broad);
  const lowOnset = detrend(low);

  let onsetMean = 0;
  let lowMean = 0;
  for (let i = 0; i < onset.length; i++) {
    onsetMean += onset[i];
    lowMean += lowOnset[i];
  }
  onsetMean /= onset.length;
  lowMean /= lowOnset.length;
  // Beats are placed on this: the kick (low band) decides the phase, so off-beat hats and
  // snares cannot pull the grid half a beat off; broadband onsets only help when there is no kick
  const phaseEnv = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    phaseEnv[i] = onset[i] / (onsetMean || 1) + (lowMean > 1e-9 ? (2 * lowOnset[i]) / lowMean : 0);
  }
  if (onsetMean <= 1e-9 || durationSec < 2) {
    return { bpm: 120, firstDownbeatSec: 0, confidence: 0, durationSec, waveform };
  }

  // ---- 2. Coarse tempo: comb over the autocorrelation ----------------------------------------
  const tempoFrames = Math.min(frames, Math.round(MAX_TEMPO_SECONDS * rate));
  const tempoFrom = Math.max(0, Math.floor((frames - tempoFrames) / 2));
  const centred = new Float32Array(tempoFrames);
  let m = 0;
  for (let i = 0; i < tempoFrames; i++) m += onset[tempoFrom + i];
  m /= tempoFrames;
  for (let i = 0; i < tempoFrames; i++) centred[i] = onset[tempoFrom + i] - m;
  const maxLag = Math.min(tempoFrames - 2, Math.ceil((4 * 60 * rate) / BEAT_GRID_MIN_BPM) + 2);
  const ac = new Float32Array(maxLag + 1);
  for (let lag = 0; lag <= maxLag; lag++) {
    let s = 0;
    for (let i = 0; i + lag < tempoFrames; i++) s += centred[i] * centred[i + lag];
    ac[lag] = s / (tempoFrames - lag);
    if (lag % 200 === 199) await yieldToEventLoop();
  }
  const combWeights = [1, 0.8, 0.6, 0.5];
  /** Comb over the autocorrelation, normalised by ac[0]: ~0 for noise, towards 1 for a steady beat. */
  const combAc = (bpm: number): number => {
    const period = (60 * rate) / bpm;
    let s = 0;
    let w = 0;
    for (let k = 0; k < combWeights.length; k++) {
      const lag = period * (k + 1);
      if (lag <= maxLag) {
        s += combWeights[k] * sampleAt(ac, lag);
        w += combWeights[k];
      }
    }
    return ac[0] > 0 && w > 0 ? s / (w * ac[0]) : 0;
  };
  const scoreBpm = (bpm: number): number => {
    const octaves = Math.log2(bpm / 120);
    return combAc(bpm) * Math.exp(-0.5 * octaves * octaves);
  };
  let coarseBpm = 120;
  let best = -Infinity;
  for (let bpm = BEAT_GRID_MIN_BPM; bpm <= BEAT_GRID_MAX_BPM + 1e-9; bpm += 0.05) {
    const s = scoreBpm(bpm);
    if (s > best) {
      best = s;
      coarseBpm = bpm;
    }
  }

  // ---- 3. Phase + fine tempo: beat comb over the whole envelope ------------------------------
  // Frames whose window hangs over either end of the file see a false attack (silence -> signal),
  // so the comb skips them and averages over the beats it does count: every phase scores alike.
  const edge = Math.ceil(half / hop) + 1;
  const combAt = (period: number, phase: number): number => {
    let sum = 0;
    let count = 0;
    for (let x = phase; x < frames; x += period) {
      if (x < edge || x >= frames - edge) continue;
      sum += sampleAt(phaseEnv, x);
      count++;
    }
    return count > 0 ? sum / count : 0;
  };
  /** Best (bpm, phase) within +-0.3 BPM of `around`, phase refined to a fraction of a frame. */
  const fitBeats = async (around: number): Promise<{ bpm: number; phase: number }> => {
    let fitBpm = around;
    let fitPhase = 0;
    let fitScore = -Infinity;
    for (let bpm = around - 0.3; bpm <= around + 0.3 + 1e-9; bpm += 0.01) {
      const p = (60 * rate) / bpm;
      for (let phase = 0; phase < p; phase += 0.5) {
        const sum = combAt(p, phase);
        if (sum > fitScore) {
          fitScore = sum;
          fitBpm = bpm;
          fitPhase = phase;
        }
      }
      await yieldToEventLoop();
    }
    const p = (60 * rate) / fitBpm;
    const c0 = combAt(p, fitPhase - 0.5);
    const c1 = combAt(p, fitPhase);
    const c2 = combAt(p, fitPhase + 0.5);
    const denom = c0 - 2 * c1 + c2;
    if (denom < 0) fitPhase += (0.25 * (c0 - c2)) / denom;
    return { bpm: fitBpm, phase: fitPhase };
  };
  /** Share of onset energy on the beats rather than half a beat away: ~0 when off-beats are as busy. */
  const beatContrastOf = (bpm: number, phase: number): number => {
    const p = (60 * rate) / bpm;
    let on = 0;
    let off = 0;
    for (let x = phase; x < frames; x += p) {
      on += sampleAt(phaseEnv, x);
      off += sampleAt(phaseEnv, x + p / 2);
    }
    return on > 0 ? Math.max(0, (on - off) / on) : 0;
  };

  /**
   * Low-band (kick) onset on the weaker of alternate beats, relative to the stronger: ~1 when
   * every beat carries a kick, ~0 when only every other one does (kick + off-beat hats).
   */
  const kickBalanceOf = (bpm: number, phase: number): number => {
    const p = (60 * rate) / bpm;
    const sums = [0, 0];
    let n = 0;
    for (let x = phase; x < frames; x += p, n++) sums[n & 1] += sampleAt(lowOnset, x);
    const hi = Math.max(sums[0], sums[1]);
    return hi > 0 ? Math.min(sums[0], sums[1]) / hi : 0;
  };

  let fit = await fitBeats(coarseBpm);
  let beatContrast = beatContrastOf(fit.bpm, fit.phase);
  // Octave check: at half the real tempo the "off-beats" are beats too, so the contrast drops
  // (a 174 BPM kick pattern read as 87). The prior around 120 BPM picks the slower reading; switch
  // to the doubled tempo when it separates beats from off-beats clearly better AND the kick lands
  // on every doubled beat. Downbeat accents (a chord change, a crash) keep the half-tempo contrast
  // near 0.3, hence the loose trigger; the kick balance is what tells a 174 BPM kick on every beat
  // from an 87 BPM groove whose off-beat hats would otherwise pass for beats.
  if (beatContrast < 0.5 && fit.bpm * 2 <= BEAT_GRID_MAX_BPM + 0.5) {
    const doubled = await fitBeats(fit.bpm * 2);
    const doubledContrast = beatContrastOf(doubled.bpm, doubled.phase);
    const kickBalance = kickBalanceOf(doubled.bpm, doubled.phase);
    if (doubledContrast > Math.max(0.35, beatContrast * 2) && kickBalance > 0.5) {
      fit = doubled;
      beatContrast = doubledContrast;
    }
  }
  // Integer snap: produced music is almost always at a whole BPM, and on a short stem the comb
  // cannot tell 128.11 from 128.00 (a few beats only). Take the whole tempo when its beats land
  // on practically as much onset energy; bar lengths are then exact (4 bars at 128 = 7.500 s).
  const rounded = Math.round(fit.bpm);
  if (rounded !== fit.bpm && Math.abs(rounded - fit.bpm) <= 0.3) {
    const fitPeriod = (60 * rate) / fit.bpm;
    const roundedPeriod = (60 * rate) / rounded;
    const fitScore = combAt(fitPeriod, fit.phase);
    let roundedPhase = 0;
    let roundedScore = -Infinity;
    for (let phase = 0; phase < roundedPeriod; phase += 0.25) {
      const sum = combAt(roundedPeriod, phase);
      if (sum > roundedScore) {
        roundedScore = sum;
        roundedPhase = phase;
      }
    }
    if (roundedScore >= fitScore * 0.97) fit = { bpm: rounded, phase: roundedPhase };
  }
  const bestBpm = fit.bpm;
  const bestPhase = fit.phase;
  const period = (60 * rate) / bestBpm;

  // Confidence: how periodic the onsets are at this tempo (normalised autocorrelation comb, ~0 for
  // noise or a pad) and how clearly the onsets sit on the beats rather than between them
  const periodicity = combAc(Math.min(BEAT_GRID_MAX_BPM, bestBpm));
  const confidence = Math.max(0, Math.min(1, Math.sqrt(Math.min(1, periodicity * 2.5) * beatContrast)));

  // ---- 4. Downbeat: low-band onset + harmonic change on beat 1 -------------------------------
  const beatFrames = Math.max(1, Math.round(period));
  const offsetLow = [0, 0, 0, 0];
  const offsetChange = [0, 0, 0, 0];
  let b = 0;
  for (let x = bestPhase; x < frames; x += period, b++) {
    const o = b % BEATS_PER_BAR;
    offsetLow[o] += sampleAt(lowOnset, x);
    const center = Math.round(x);
    if (center - beatFrames >= 0 && center + beatFrames < frames) {
      let d = 0;
      for (let band = 0; band < BANDS; band++) {
        let before = 0;
        let after = 0;
        for (let j = 1; j <= beatFrames; j++) {
          before += bandSpec[(center - j) * BANDS + band];
          after += bandSpec[(center + j) * BANDS + band];
        }
        d += Math.abs(after - before) / beatFrames;
      }
      offsetChange[o] += d;
    }
  }
  const norm = (v: number[]): number[] => {
    const sum = v.reduce((a, c) => a + c, 0);
    return sum > 0 ? v.map((x) => x / sum) : v.map(() => 0.25);
  };
  const lowN = norm(offsetLow);
  const changeN = norm(offsetChange);
  let downOffset = 0;
  let downScore = -Infinity;
  for (let o = 0; o < BEATS_PER_BAR; o++) {
    const s = lowN[o] + changeN[o];
    if (s > downScore + 1e-9) {
      downScore = s;
      downOffset = o;
    }
  }
  const firstDownbeatFrame = bestPhase + downOffset * period;
  const firstDownbeatSec = Math.max(0, firstDownbeatFrame / rate + ONSET_LATENCY_SEC);

  return {
    bpm: Math.round(bestBpm * 100) / 100,
    firstDownbeatSec,
    confidence,
    durationSec,
    waveform,
  };
}
