import type { LiveTelemetryState, ModulationSource } from '../types/studio';
import { stepEnvelopeFollower } from './dspMath';

/**
 * Multi-stem sidechain: four optional, silent analysis stems (drums, bass, vocals, other) that
 * drive the Patch Matrix while the Master track stays the only audio anyone hears or exports.
 *
 * Stems never get an audio node. Each frame, StemSidechainBank reads the decoded stem PCM
 * directly at a stem time: the Master's playback position live, `startSec + i / 60` offline.
 * Live and offline run this same code on the same samples, so an export reacts exactly like the
 * preview, and seeks, pauses and loops follow the Master without any scheduling.
 */

export const STEM_SLOTS = ['drums', 'bass', 'vocals', 'other'] as const;
export type StemSlot = (typeof STEM_SLOTS)[number];

export const STEM_SLOT_LABELS: Record<StemSlot, string> = {
  drums: 'Drums',
  bass: 'Bass',
  vocals: 'Vocals',
  other: 'Other',
};

/** Patch Matrix source that each slot drives. */
export const STEM_SOURCE_BY_SLOT = {
  drums: 'stemDrums',
  bass: 'stemBass',
  vocals: 'stemVocals',
  other: 'stemOther',
} as const satisfies Record<StemSlot, ModulationSource>;

export type StemModulationSource = (typeof STEM_SOURCE_BY_SLOT)[StemSlot];

export const STEM_SLOT_BY_SOURCE: Record<StemModulationSource, StemSlot> = {
  stemDrums: 'drums',
  stemBass: 'bass',
  stemVocals: 'vocals',
  stemOther: 'other',
};

export function isStemSource(source: ModulationSource): source is StemModulationSource {
  return source in STEM_SLOT_BY_SOURCE;
}

/** Analysis window per frame, centred on the stem time (about 21 ms at 48 kHz). */
export const STEM_WINDOW_SAMPLES = 1024;
/** Window RMS in dBFS mapped onto 0..1: -54 dB reads 0, -6 dB reads 1. */
const LEVEL_FLOOR_DB = -54;
const LEVEL_SPAN_DB = 48;
/** Energy follower (ms). */
const ENERGY_ATTACK_MS = 10;
const ENERGY_RELEASE_MS = 180;
/** Slow reference level that onsets are measured against (ms). */
const REFERENCE_MS = 150;
/** Level rise above the reference that counts as an onset, and its gain. */
const ONSET_MARGIN = 0.04;
const ONSET_GAIN = 4;
const TRANSIENT_RELEASE_SEC = 0.12;
/** Strobe limiter: the same cap and minimum release as the Master transient. */
const STROBE_TRANSIENT_CAP = 0.45;
const STROBE_TRANSIENT_MIN_RELEASE_SEC = 0.22;

interface StemPcm {
  left: Float32Array;
  right: Float32Array;
  length: number;
  sampleRate: number;
}

/**
 * Per-stem energy + transient followers for the four slots. Empty slots output a clean 0.
 * Sources are set outside the frame loop; process() allocates nothing.
 */
export class StemSidechainBank {
  private readonly pcm: Array<StemPcm | null> = [null, null, null, null];
  private readonly energy = new Float32Array(4);
  private readonly reference = new Float32Array(4);
  private readonly transient = new Float32Array(4);
  /** Last output per slot (drums, bass, vocals, other), 0..1: the panel meters read this. */
  public readonly output = new Float32Array(4);

  /** Points a slot at decoded PCM (channel 0 / 1; mono reuses channel 0), or empties it. */
  public setSource(slotIndex: number, buffer: AudioBuffer | null): void {
    this.pcm[slotIndex] = buffer
      ? {
          left: buffer.getChannelData(0),
          right: buffer.getChannelData(buffer.numberOfChannels > 1 ? 1 : 0),
          length: buffer.length,
          sampleRate: buffer.sampleRate,
        }
      : null;
    this.resetSlot(slotIndex);
  }

  /** Copies another bank's sources (an offline render snapshots the live slots). */
  public copySourcesFrom(other: StemSidechainBank): void {
    for (let s = 0; s < 4; s++) {
      this.pcm[s] = other.pcm[s];
      this.resetSlot(s);
    }
  }

  public hasSource(slotIndex: number): boolean {
    return this.pcm[slotIndex] !== null;
  }

  /** Returns every follower to silence and writes 0 to the stem telemetry. */
  public reset(t: LiveTelemetryState): void {
    for (let s = 0; s < 4; s++) this.resetSlot(s);
    this.write(t);
  }

  /**
   * Steps all four followers one frame.
   *
   * @param timeSec stem time of this frame; pass a negative value when the Master is not
   *                playing (every slot then releases towards 0). Before 0 or past the end of a
   *                stem the window reads silence.
   */
  public process(t: LiveTelemetryState, timeSec: number, dtSeconds: number, strobeLimiter: boolean): void {
    const half = STEM_WINDOW_SAMPLES >> 1;
    const transientDecay = Math.exp(
      -dtSeconds / (strobeLimiter ? Math.max(TRANSIENT_RELEASE_SEC, STROBE_TRANSIENT_MIN_RELEASE_SEC) : TRANSIENT_RELEASE_SEC)
    );
    for (let s = 0; s < 4; s++) {
      const src = this.pcm[s];
      let level = 0;
      if (src !== null && timeSec >= 0) {
        const start = Math.floor(timeSec * src.sampleRate) - half;
        const left = src.left;
        const right = src.right;
        const length = src.length;
        let sum = 0;
        for (let k = 0; k < STEM_WINDOW_SAMPLES; k++) {
          const idx = start + k;
          if (idx >= 0 && idx < length) {
            const mono = 0.5 * (left[idx] + right[idx]);
            sum += mono * mono;
          }
        }
        const rms = Math.sqrt(sum / STEM_WINDOW_SAMPLES);
        if (rms > 1e-6) {
          const db = 20 * Math.log10(rms);
          level = (db - LEVEL_FLOOR_DB) / LEVEL_SPAN_DB;
          level = level < 0 ? 0 : level > 1 ? 1 : level;
        }
      }

      const energy = stepEnvelopeFollower(this.energy[s], level, dtSeconds, ENERGY_ATTACK_MS, ENERGY_RELEASE_MS);
      this.energy[s] = energy;

      // Onset: the instantaneous level jumping above a slower reference of itself
      const reference = this.reference[s];
      const rise = level - reference - ONSET_MARGIN;
      let strength = rise > 0 ? Math.min(1, rise * ONSET_GAIN) : 0;
      if (strobeLimiter) strength = Math.min(STROBE_TRANSIENT_CAP, strength * 0.65);
      this.reference[s] = stepEnvelopeFollower(reference, level, dtSeconds, REFERENCE_MS, REFERENCE_MS);
      const decayed = this.transient[s] * transientDecay;
      const transient = strength > decayed ? strength : decayed < 0.0001 ? 0 : decayed;
      this.transient[s] = transient;

      // Energy with the onset punched on top, kept inside 0..1
      this.output[s] = 1 - (1 - energy) * (1 - transient);
    }
    this.write(t);
  }

  private resetSlot(s: number): void {
    this.energy[s] = 0;
    this.reference[s] = 0;
    this.transient[s] = 0;
    this.output[s] = 0;
  }

  private write(t: LiveTelemetryState): void {
    t.stemDrums = this.output[0];
    t.stemBass = this.output[1];
    t.stemVocals = this.output[2];
    t.stemOther = this.output[3];
  }
}

/** The live preview's bank. stemManager fills its slots; the audio engine steps it every frame. */
export const liveStemBank = new StemSidechainBank();
