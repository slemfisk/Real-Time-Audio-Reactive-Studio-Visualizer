import type { DspConfig, LiveTelemetryState } from '../types/studio';
import {
  computeBandSpectralFlux,
  computeLogarithmicBands,
  computeSpectralFluxOnset,
  computeStereoAndDynamics,
  createTransientDetectorState,
  normalizeDbToUnit,
  resetTransientDetector,
  stepEnvelopeFollower,
  stepTransientDetector,
  stepTransientEnvelope,
  writeBandEdges,
  type StereoDynamicsScratch,
} from './dspMath';

/** Smoothing of the phase-correlation readout (one-pole, seconds). */
const CORRELATION_TAU_SEC = 0.12;
/** Strobe limiter caps the transient envelope like it caps the beat pulse. */
const STROBE_TRANSIENT_CAP = 0.45;
const STROBE_TRANSIENT_MIN_RELEASE_MS = 220;

/** Width of the 1024 x 2 audio texture (Row 0: spectrum, Row 1: waveform). */
export const AUDIO_TEXTURE_WIDTH = 1024;

/**
 * smoothingTimeConstant of the live mono AnalyserNode. The offline analyzer applies the same
 * per-frame magnitude smoothing so both paths produce the same spectrum dynamics.
 */
export const SPECTRUM_SMOOTHING_TIME_CONSTANT = 0.25;

export function createTelemetryState(): LiveTelemetryState {
  return {
    uTime: 0,
    uDeltaTime: 0.016,
    uSub: 0,
    uBass: 0,
    uLowMid: 0,
    uMid: 0,
    uHighMid: 0,
    uAir: 0,
    uRms: 0,
    uPeak: 0,
    uBeatPulse: 0,
    uTransient: 0,
    uStereoWidth: 0,
    uPhaseCorrelation: 1,
    stemDrums: 0,
    stemBass: 0,
    stemVocals: 0,
    stemOther: 0,
    lfoSine: 0,
    lfoSaw: 0,
    rmsDb: -96,
    peakDb: -96,
    lufsApprox: -70,
    clipHold: false,
    clipTimestamp: 0,
    fps: 60,
    frameTimeMs: 16.6,
    renderScale: 1,
    gpuRenderer: 'WebGL2 Hardware Pipeline',
    contextLost: false,
  };
}

/**
 * The single source of truth for audio reactivity: band extraction, spectral-flux onsets,
 * RMS / peak / stereo-width envelopes, and the GPU audio texture.
 *
 * The live engine feeds it from AnalyserNodes on every animation frame; the offline renderer
 * feeds it from a decoded AudioBuffer at a fixed dt. Both run this exact code, so an offline
 * export reacts the same way as the live preview.
 *
 * All state is pre-allocated; every per-frame method is zero-allocation.
 */
export class ReactivityCore {
  public readonly audioTextureData: Float32Array = new Float32Array(AUDIO_TEXTURE_WIDTH * 2);
  public readonly audioTextureByteFallback: Uint8Array = new Uint8Array(AUDIO_TEXTURE_WIDTH * 2);

  private readonly prevMagBuffer: Float32Array = new Float32Array(2048);
  private readonly fluxHistory: Float32Array = new Float32Array(42);
  private readonly fluxCursor = { index: 0 };
  private readonly rawBands: Float32Array = new Float32Array(6);
  private readonly smoothedBands: Float32Array = new Float32Array(6);
  private readonly dynamicsScratch: StereoDynamicsScratch = {
    rms: 0,
    peak: 0,
    rmsDb: -96,
    peakDb: -96,
    stereoWidth: 0,
    phaseCorrelation: 1,
  };
  /** Band edges in Hz (20, five crossovers, 20000), refreshed from dspConfig every frame. */
  private readonly bandEdges: Float32Array = new Float32Array(7);
  private readonly transientPrevMag: Float32Array = new Float32Array(2048);
  private readonly transientState = createTransientDetectorState();
  private readonly logNormLut: Float32Array = new Float32Array(AUDIO_TEXTURE_WIDTH);

  constructor() {
    for (let x = 0; x < AUDIO_TEXTURE_WIDTH; x++) {
      this.logNormLut[x] = Math.pow(x / (AUDIO_TEXTURE_WIDTH - 1), 2.1);
    }
  }

  /** Clears every smoothing filter, onset history and texture so the next frame starts from silence. */
  public reset(t: LiveTelemetryState): void {
    this.prevMagBuffer.fill(0);
    this.fluxHistory.fill(0);
    this.fluxCursor.index = 0;
    this.rawBands.fill(0);
    this.smoothedBands.fill(0);
    this.audioTextureData.fill(0);
    this.audioTextureByteFallback.fill(0);

    const dyn = this.dynamicsScratch;
    dyn.rms = 0;
    dyn.peak = 0;
    dyn.rmsDb = -96;
    dyn.peakDb = -96;
    dyn.stereoWidth = 0;
    dyn.phaseCorrelation = 1;
    this.transientPrevMag.fill(0);
    resetTransientDetector(this.transientState);

    t.uSub = 0;
    t.uBass = 0;
    t.uLowMid = 0;
    t.uMid = 0;
    t.uHighMid = 0;
    t.uAir = 0;
    t.uRms = 0;
    t.uPeak = 0;
    t.uBeatPulse = 0;
    t.uTransient = 0;
    t.uStereoWidth = 0;
    t.uPhaseCorrelation = 1;
    t.rmsDb = -96;
    t.peakDb = -96;
    t.lufsApprox = -70;
  }

  /**
   * Writes the clock and the LFOs. The LFOs are pure functions of elapsed time (no
   * accumulated phase), so restarting the clock at 0 restarts them as well.
   */
  public beginFrame(t: LiveTelemetryState, elapsedSeconds: number, dtSeconds: number): void {
    t.uTime = elapsedSeconds;
    t.uDeltaTime = dtSeconds;
    t.lfoSine = 0.5 + 0.5 * Math.sin(elapsedSeconds * 1.8);
    // Wrapped into [0, 1) also for negative time (a loop lead-in before the start of the stem)
    const saw = (elapsedSeconds * 0.35) % 1;
    t.lfoSaw = saw < 0 ? saw + 1 : saw;
  }

  /** Releases every envelope towards silence when no audio graph is running. */
  public decayToSilence(t: LiveTelemetryState, dtSeconds: number, dspConfig: DspConfig): void {
    for (let b = 0; b < 6; b++) {
      this.smoothedBands[b] = stepEnvelopeFollower(
        this.smoothedBands[b],
        0,
        dtSeconds,
        dspConfig.attackMs,
        dspConfig.releaseMs
      );
    }
    this.writeBands(t);
    t.uRms *= 0.92;
    t.uPeak *= 0.9;
    t.uBeatPulse *= 0.88;
    t.uTransient = stepTransientEnvelope(t.uTransient, 0, dtSeconds, 1, dspConfig.transientReleaseMs);
    t.uStereoWidth = stepEnvelopeFollower(t.uStereoWidth, 0, dtSeconds, 35, 250);
    t.uPhaseCorrelation += (1 - t.uPhaseCorrelation) * (1 - Math.exp(-dtSeconds / CORRELATION_TAU_SEC));
  }

  /**
   * Runs band extraction, onset detection, dynamics and the audio-texture fill for one frame.
   *
   * @param spectrumDb   dB magnitudes, `fftSize / 2` bins (AnalyserNode.getFloatFrequencyData semantics)
   * @param monoTime     mono time-domain samples, `fftSize` long
   * @param leftTime     left channel time-domain samples, `fftSize` long
   * @param rightTime    right channel time-domain samples, `fftSize` long
   * @param meterPeak    optional off-thread meter peak (pass a negative value when unavailable)
   * @param meterRms     optional off-thread meter RMS (pass a negative value when unavailable)
   */
  public process(
    t: LiveTelemetryState,
    spectrumDb: Float32Array,
    monoTime: Float32Array,
    leftTime: Float32Array,
    rightTime: Float32Array,
    fftSize: number,
    sampleRate: number,
    dtSeconds: number,
    dspConfig: DspConfig,
    strobeLimiter: boolean,
    meterPeak: number,
    meterRms: number
  ): void {
    const binLen = fftSize >> 1;

    writeBandEdges(dspConfig.crossoversHz, this.bandEdges);
    computeLogarithmicBands(spectrumDb, binLen, sampleRate, fftSize, this.bandEdges, this.rawBands);

    for (let b = 0; b < 6; b++) {
      this.smoothedBands[b] = stepEnvelopeFollower(
        this.smoothedBands[b],
        this.rawBands[b],
        dtSeconds,
        dspConfig.attackMs,
        dspConfig.releaseMs
      );
    }
    this.writeBands(t);

    t.uBeatPulse = computeSpectralFluxOnset(
      spectrumDb,
      binLen,
      this.prevMagBuffer,
      this.fluxHistory,
      this.fluxCursor,
      t.uBeatPulse,
      dtSeconds,
      strobeLimiter
    );

    // Transient: per-band flux against the adaptive median threshold, then attack / release
    const flux = computeBandSpectralFlux(
      spectrumDb,
      binLen,
      sampleRate,
      fftSize,
      this.bandEdges,
      this.transientPrevMag
    );
    let strength = stepTransientDetector(this.transientState, flux, dspConfig.transientThreshold);
    let releaseMs = dspConfig.transientReleaseMs;
    if (strobeLimiter) {
      strength = Math.min(STROBE_TRANSIENT_CAP, strength * 0.65);
      if (releaseMs < STROBE_TRANSIENT_MIN_RELEASE_MS) releaseMs = STROBE_TRANSIENT_MIN_RELEASE_MS;
    }
    t.uTransient = stepTransientEnvelope(
      t.uTransient,
      strength,
      dtSeconds,
      dspConfig.transientAttackMs,
      releaseMs
    );

    const dyn = this.dynamicsScratch;
    computeStereoAndDynamics(leftTime, rightTime, fftSize, dyn);

    const instantPeak = meterPeak >= 0 ? Math.max(dyn.peak, meterPeak) : dyn.peak;
    const instantRms =
      meterRms >= 0
        ? Math.max(
            dyn.rms,
            Math.min(1, Math.max(0, (20 * Math.log10(Math.max(0.000015, meterRms)) + 60) / 56))
          )
        : dyn.rms;

    t.uRms = stepEnvelopeFollower(t.uRms, instantRms, dtSeconds, 15, 160);
    t.uPeak = stepEnvelopeFollower(t.uPeak, instantPeak, dtSeconds, 4, 220);
    t.uStereoWidth = stepEnvelopeFollower(t.uStereoWidth, dyn.stereoWidth, dtSeconds, 35, 250);
    t.uPhaseCorrelation +=
      (dyn.phaseCorrelation - t.uPhaseCorrelation) * (1 - Math.exp(-dtSeconds / CORRELATION_TAU_SEC));
    t.rmsDb = dyn.rmsDb;
    t.peakDb = instantPeak > 0.000015 ? Math.max(-96, 20 * Math.log10(instantPeak)) : -96;
    t.lufsApprox = Math.max(-70, dyn.rmsDb - 0.691);

    const maxBinIndex = binLen - 1;
    const maxTimeIndex = fftSize - 1;
    const width = AUDIO_TEXTURE_WIDTH;
    for (let x = 0; x < width; x++) {
      const binIdx = Math.min(maxBinIndex, Math.max(1, (this.logNormLut[x] * maxBinIndex) | 0));
      const specVal = normalizeDbToUnit(spectrumDb[binIdx]);

      const timeIdx = ((x * maxTimeIndex) / (width - 1)) | 0;
      const rawWave = 0.5 + 0.5 * monoTime[timeIdx];
      const waveVal = rawWave < 0 ? 0 : rawWave > 1 ? 1 : rawWave;

      this.audioTextureData[x] = specVal;
      this.audioTextureData[width + x] = waveVal;

      this.audioTextureByteFallback[x] = (specVal * 255 + 0.5) | 0;
      this.audioTextureByteFallback[width + x] = (waveVal * 255 + 0.5) | 0;
    }
  }

  private writeBands(t: LiveTelemetryState): void {
    t.uSub = this.smoothedBands[0];
    t.uBass = this.smoothedBands[1];
    t.uLowMid = this.smoothedBands[2];
    t.uMid = this.smoothedBands[3];
    t.uHighMid = this.smoothedBands[4];
    t.uAir = this.smoothedBands[5];
  }
}
