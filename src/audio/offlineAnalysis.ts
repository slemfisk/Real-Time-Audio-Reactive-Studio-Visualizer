import type { DspConfig, FftSizeOption, LiveTelemetryState } from '../types/studio';
import {
  ReactivityCore,
  SPECTRUM_SMOOTHING_TIME_CONSTANT,
  createTelemetryState,
} from './reactivityCore';
import { normalizeDspConfig } from '../shared/dspConfig';
import { StemSidechainBank } from './stemSidechain';

/**
 * The live AnalyserNode applies a Blackman window (coherent gain 0.42); the offline path uses a
 * Hann window (coherent gain 0.5). Scaling magnitudes by the ratio keeps a tone at the same dB
 * reading in both paths, so band levels and onset thresholds line up with the live preview.
 */
const WINDOW_GAIN_MATCH = 0.42 / 0.5;
const SILENCE_DB = -240;

/**
 * Iterative in-place radix-2 Cooley-Tukey FFT over pre-allocated Float32Array buffers.
 * Twiddles and the bit-reversal permutation are tabulated once; `forward()` allocates nothing.
 */
export class RadixTwoFft {
  public readonly size: number;
  public readonly re: Float32Array;
  public readonly im: Float32Array;
  private readonly bitReversed: Uint32Array;
  private readonly cosTable: Float64Array;
  private readonly sinTable: Float64Array;

  constructor(size: number) {
    if (size < 2 || (size & (size - 1)) !== 0) {
      throw new RangeError(`FFT size must be a power of two (got ${size}).`);
    }
    this.size = size;
    this.re = new Float32Array(size);
    this.im = new Float32Array(size);

    const bits = 31 - Math.clz32(size);
    this.bitReversed = new Uint32Array(size);
    for (let i = 0; i < size; i++) {
      let reversed = 0;
      let v = i;
      for (let b = 0; b < bits; b++) {
        reversed = (reversed << 1) | (v & 1);
        v >>= 1;
      }
      this.bitReversed[i] = reversed;
    }

    const half = size >> 1;
    this.cosTable = new Float64Array(half);
    this.sinTable = new Float64Array(half);
    for (let k = 0; k < half; k++) {
      const angle = (2 * Math.PI * k) / size;
      this.cosTable[k] = Math.cos(angle);
      this.sinTable[k] = Math.sin(angle);
    }
  }

  /** In-place forward transform X[k] = sum x[n] * e^(-2*pi*i*k*n/N) of (re, im). */
  public forward(): void {
    const n = this.size;
    const re = this.re;
    const im = this.im;
    const rev = this.bitReversed;
    const cosT = this.cosTable;
    const sinT = this.sinTable;

    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let tmp = re[i];
        re[i] = re[j];
        re[j] = tmp;
        tmp = im[i];
        im[i] = im[j];
        im[j] = tmp;
      }
    }

    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const tableStep = n / len;
      for (let start = 0; start < n; start += len) {
        for (let k = 0; k < half; k++) {
          const tw = k * tableStep;
          const wr = cosT[tw];
          const wi = -sinT[tw];
          const a = start + k;
          const b = a + half;
          const br = re[b];
          const bi = im[b];
          const tr = br * wr - bi * wi;
          const ti = br * wi + bi * wr;
          const ar = re[a];
          const ai = im[a];
          re[b] = ar - tr;
          im[b] = ai - ti;
          re[a] = ar + tr;
          im[a] = ai + ti;
        }
      }
    }
  }
}

/**
 * Number of video frames needed to cover `lengthSamples` of audio, i.e.
 * ceil(duration * fps) computed in exact integer arithmetic (no float rounding at boundaries).
 */
export function computeTotalVideoFrames(lengthSamples: number, sampleRate: number, fps: number): number {
  return Math.max(1, Math.ceil((lengthSamples * fps) / sampleRate));
}

export interface OfflineAnalyzerOptions {
  /** Planar PCM (AudioBuffer.getChannelData). Channel 0 = left, 1 = right; mono reuses channel 0. */
  channels: ReadonlyArray<Float32Array>;
  sampleRate: number;
  fps: number;
  fftSize: FftSizeOption;
  dspConfig: DspConfig;
  strobeLimiter: boolean;
  /**
   * Trimmed renders: frame 0 is centred on this sample (floor(startSec * sampleRate)) and its
   * uTime is originSec, so clip frame i sees exactly the audio the encoder writes at i / fps.
   */
  originSample?: number;
  originSec?: number;
  /**
   * Sidechain stems to analyse alongside the Master (the live bank's slots, snapshotted). Each
   * analyzer keeps its own follower state, so a loop lead-in pipeline does not share it.
   */
  stems?: StemSidechainBank | null;
}

/**
 * Deterministic frame-stepped replacement for the live AnalyserNode pipeline.
 *
 * For frame i (t = i / fps) it takes an fftSize window centered on sample floor(t * sampleRate),
 * runs a Hann-windowed FFT, applies the AnalyserNode's 1/N scaling and temporal smoothing, and
 * hands the dB spectrum plus time-domain buffers to the same ReactivityCore the live engine
 * uses, with a fixed dt = 1 / fps. Identical inputs always give identical telemetry.
 *
 * Every buffer is allocated in the constructor; analyzeFrame() allocates nothing.
 */
export class OfflineAudioAnalyzer {
  public readonly telemetry: LiveTelemetryState = createTelemetryState();
  public readonly totalFrames: number;

  private readonly core: ReactivityCore = new ReactivityCore();
  private readonly stems: StemSidechainBank = new StemSidechainBank();
  private readonly fft: RadixTwoFft;
  private readonly window: Float32Array;
  private readonly monoTime: Float32Array;
  private readonly leftTime: Float32Array;
  private readonly rightTime: Float32Array;
  private readonly smoothedMagnitude: Float32Array;
  private readonly spectrumDb: Float32Array;

  private readonly left: Float32Array;
  private readonly right: Float32Array;
  private readonly length: number;
  private readonly sampleRate: number;
  private readonly fps: number;
  private readonly dt: number;
  private readonly fftSize: number;
  private readonly inputGain: number;
  private readonly dspConfig: DspConfig;
  private readonly strobeLimiter: boolean;
  private readonly originSample: number;
  private readonly originSec: number;

  constructor(options: OfflineAnalyzerOptions) {
    const { channels, sampleRate, fps, fftSize } = options;
    if (channels.length === 0) throw new Error('Offline analysis needs at least one audio channel.');

    this.left = channels[0];
    this.right = channels.length > 1 ? channels[1] : channels[0];
    this.length = this.left.length;
    this.sampleRate = sampleRate;
    this.fps = fps;
    this.dt = 1 / fps;
    this.fftSize = fftSize;
    // The live analysers sit after the analysis-bus input gain, so apply it here too
    this.inputGain = Math.pow(10, options.dspConfig.inputGainDb / 20);
    // Snapshot (crossovers included) so a store edit mid-render cannot change the analysis
    this.dspConfig = normalizeDspConfig(options.dspConfig);
    this.strobeLimiter = options.strobeLimiter;
    this.originSample = Math.max(0, Math.floor(options.originSample ?? 0));
    this.originSec = options.originSec ?? 0;
    this.totalFrames = computeTotalVideoFrames(this.length, sampleRate, fps);
    if (options.stems) this.stems.copySourcesFrom(options.stems);

    this.fft = new RadixTwoFft(fftSize);
    this.window = new Float32Array(fftSize);
    for (let n = 0; n < fftSize; n++) {
      this.window[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (fftSize - 1));
    }
    this.monoTime = new Float32Array(fftSize);
    this.leftTime = new Float32Array(fftSize);
    this.rightTime = new Float32Array(fftSize);
    this.smoothedMagnitude = new Float32Array(fftSize >> 1);
    this.spectrumDb = new Float32Array(fftSize >> 1);

    this.telemetry.fps = fps;
    this.telemetry.frameTimeMs = 1000 / fps;
    this.telemetry.renderScale = 1;
    this.reset();
  }

  public get audioTextureData(): Float32Array {
    return this.core.audioTextureData;
  }

  public get audioTextureByteFallback(): Uint8Array {
    return this.core.audioTextureByteFallback;
  }

  /** Returns every filter to its frame-0 state so repeated renders are bit-identical. */
  public reset(): void {
    this.core.reset(this.telemetry);
    this.stems.reset(this.telemetry);
    this.smoothedMagnitude.fill(0);
    this.spectrumDb.fill(SILENCE_DB);
    this.core.beginFrame(this.telemetry, 0, this.dt);
  }

  /**
   * Computes telemetry and the audio texture for video frame `frameIndex`, relative to the
   * origin. Frames must be visited in order (the smoothing filters carry state between frames),
   * starting at 0 or at a negative index for a pre-roll warm-up. Before the start of the stem
   * the window reads silence.
   */
  public analyzeFrame(frameIndex: number): LiveTelemetryState {
    const t = this.telemetry;
    const n = this.fftSize;
    const half = n >> 1;
    const dt = this.dt;

    this.core.beginFrame(t, this.originSec + frameIndex / this.fps, dt);

    // Integer form of floor((i / fps) * sampleRate): exact, so no frame lands one sample off
    const center = this.originSample + Math.floor((frameIndex * this.sampleRate) / this.fps);
    const start = center - half;
    const left = this.left;
    const right = this.right;
    const length = this.length;
    const gain = this.inputGain;
    const win = this.window;
    const re = this.fft.re;
    const im = this.fft.im;

    for (let k = 0; k < n; k++) {
      const idx = start + k;
      let l = 0;
      let r = 0;
      if (idx >= 0 && idx < length) {
        l = left[idx] * gain;
        r = right[idx] * gain;
      }
      const mono = 0.5 * (l + r);
      this.leftTime[k] = l;
      this.rightTime[k] = r;
      this.monoTime[k] = mono;
      re[k] = mono * win[k];
      im[k] = 0;
    }

    this.fft.forward();

    const scale = WINDOW_GAIN_MATCH / n;
    const tau = SPECTRUM_SMOOTHING_TIME_CONSTANT;
    const smoothed = this.smoothedMagnitude;
    const db = this.spectrumDb;
    for (let k = 0; k < half; k++) {
      const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]) * scale;
      const s = tau * smoothed[k] + (1 - tau) * mag;
      smoothed[k] = s;
      db[k] = s > 1e-12 ? 20 * Math.log10(s) : SILENCE_DB;
    }

    this.core.process(
      t,
      db,
      this.monoTime,
      this.leftTime,
      this.rightTime,
      n,
      this.sampleRate,
      dt,
      this.dspConfig,
      this.strobeLimiter,
      -1,
      -1
    );
    // Same follower code as the live preview, at this frame's stem time (silence before 0)
    this.stems.process(t, t.uTime, dt, this.strobeLimiter);
    return t;
  }
}
