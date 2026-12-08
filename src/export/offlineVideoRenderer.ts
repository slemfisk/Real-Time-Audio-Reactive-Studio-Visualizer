import { ArrayBufferTarget, Muxer, StreamTarget } from 'mp4-muxer';
import { studioAudioEngine } from '../audio/audioEngine';
import { OfflineAudioAnalyzer, computeTotalVideoFrames } from '../audio/offlineAnalysis';
import type {
  DspConfig,
  ModulationRoute,
  PostProcessConfig,
  ShaderSceneModule,
} from '../types/studio';
import type { StudioWebGLRenderer } from '../webgl/renderer';

export const OFFLINE_RENDER_FPS = 60;
export const OFFLINE_AUDIO_BITRATE = 192_000;

export type OfflineRenderPresetId = '16x9' | '9x16' | '1x1';

/** An export format. Every preset renders at DPR 1, 60 fps, H.264 High (avc1.64002a first). */
export interface OfflineRenderPreset {
  id: OfflineRenderPresetId;
  /** Aspect ratio as shown on the selector, e.g. "9:16". */
  aspectLabel: string;
  name: string;
  usage: string;
  /** Coded size in pixels: the canvas, the FBOs, the encoder and the MP4 track all use it. */
  width: number;
  height: number;
  videoBitrate: number;
}

export const OFFLINE_RENDER_PRESETS: Readonly<Record<OfflineRenderPresetId, OfflineRenderPreset>> = {
  '16x9': {
    id: '16x9',
    aspectLabel: '16:9',
    name: 'Landscape',
    usage: 'YouTube / Studio',
    width: 1920,
    height: 1080,
    videoBitrate: 16_000_000,
  },
  '9x16': {
    id: '9x16',
    aspectLabel: '9:16',
    name: 'Vertical',
    usage: 'Reels / TikTok / Spotify Canvas',
    width: 1080,
    height: 1920,
    videoBitrate: 16_000_000,
  },
  '1x1': {
    id: '1x1',
    aspectLabel: '1:1',
    name: 'Square',
    usage: 'Feed / Release Cover',
    width: 1080,
    height: 1080,
    videoBitrate: 12_000_000,
  },
};

/** Selector order. */
export const OFFLINE_RENDER_PRESET_IDS: readonly OfflineRenderPresetId[] = ['16x9', '9x16', '1x1'];

const KEYFRAME_INTERVAL_FRAMES = 120; // one IDR every 2 s
const MAX_VIDEO_ENCODE_QUEUE = 4;
const MAX_AUDIO_ENCODE_QUEUE = 8;
const AUDIO_CHUNK_FRAMES = 4096;
const FRAME_DURATION_US = Math.round(1_000_000 / OFFLINE_RENDER_FPS);
const PROGRESS_INTERVAL_MS = 100;
// Safety net for engines that predate the encoder 'dequeue' event
const DEQUEUE_FALLBACK_MS = 8;
// Disk writes are batched into chunks this large: about one write per 8 s of 16 Mbps video
const DISK_WRITE_CHUNK_BYTES = 16 * 1024 * 1024;
// The render waits when this much is queued but not yet on disk (slow USB or network drives)
const MAX_PENDING_DISK_BYTES = 2 * DISK_WRITE_CHUNK_BYTES;

/**
 * In-memory renders estimated above this size put the MP4 index at the end of the file, which
 * avoids a second copy of every chunk during finalize. The export modal warns about RAM use
 * above it too (a long track at 16 Mbps is ~120 MB/min).
 */
export const LARGE_IN_MEMORY_RENDER_BYTES = 384 * 1024 * 1024;

/** Expected MP4 size: the preset's video bitrate plus the audio bitrate, over the duration. */
export function estimateOfflineRenderBytes(durationSeconds: number, videoBitrate: number): number {
  return (durationSeconds * (videoBitrate + OFFLINE_AUDIO_BITRATE)) / 8;
}

/**
 * H.264 candidates, tried in order at the preset's exact size (hardware first, then software):
 * - High 4.2 (…2a): the lowest level that covers every preset at 60 fps. 1920x1080 and 1080x1920
 *   are both 8160 macroblocks (≤ 8704 per frame; × 60 = 489,600 ≤ 522,240 per second).
 * - High 5.0 (…32): for encoders that refuse 4.2 at a portrait size.
 * - High 4.0 (…28): its rate limit is below 1080p60, but some encoders accept it regardless.
 * - Main 4.2 (…2a): last resort for encoders without High profile.
 */
const VIDEO_CODEC_CANDIDATES = ['avc1.64002a', 'avc1.640032', 'avc1.640028', 'avc1.4d002a'] as const;

type AccelerationPreference = 'prefer-hardware' | 'prefer-software';

interface VideoEncodePlan {
  config: VideoEncoderConfig;
  acceleration: AccelerationPreference;
}

interface AudioEncodePlan {
  codec: string;
  muxerCodec: 'aac' | 'opus';
  sampleRate: number;
  numberOfChannels: number;
}

/** Everything the render reads from the patch, captured once so UI edits cannot leak in mid-render. */
export interface OfflinePatchSnapshot {
  scene: ShaderSceneModule;
  uniforms: Record<string, number | number[]>;
  modulations: ModulationRoute[];
  postProcess: PostProcessConfig;
  dspConfig: DspConfig;
}

export interface OfflineRenderHost {
  renderer: StudioWebGLRenderer;
  canvas: HTMLCanvasElement;
  pauseLivePreview: () => void;
  resumeLivePreview: () => void;
}

export type OfflineRenderPhase = 'preparing' | 'rendering' | 'finalizing';

export interface OfflineRenderProgress {
  phase: OfflineRenderPhase;
  /** Frames rendered and submitted to the encoder. */
  frame: number;
  totalFrames: number;
  ratio: number;
  elapsedMs: number;
  /** Null until enough frames have been rendered to estimate a rate. */
  etaMs: number | null;
  renderFps: number;
  note: string | null;
}

/** Where the MP4 goes: streamed into a file the user picked, or assembled in memory. */
export type OfflineRenderDestination =
  | { kind: 'disk'; handle: FileSystemFileHandle }
  | { kind: 'memory' };

export type OfflineRenderOutput =
  | { kind: 'disk'; filename: string; bytes: number }
  | { kind: 'memory'; filename: string; bytes: number; blob: Blob };

export interface OfflineRenderResult {
  output: OfflineRenderOutput;
  preset: OfflineRenderPreset;
  totalFrames: number;
  durationSeconds: number;
  videoCodec: string;
  audioCodec: string;
  acceleration: AccelerationPreference;
  wallSeconds: number;
  /** VideoFrame / AudioData handles still open after teardown (expected: 0). */
  openHandles: { videoFrames: number; audioData: number };
}

/** Raised when the video encoder fails, so the render can be retried with a software encoder. */
class VideoEncoderFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VideoEncoderFailure';
  }
}

export function isOfflineRenderSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof VideoEncoder !== 'undefined' &&
    typeof AudioEncoder !== 'undefined' &&
    typeof VideoFrame !== 'undefined' &&
    typeof AudioData !== 'undefined' &&
    typeof OfflineAudioContext !== 'undefined'
  );
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

interface SaveFilePickerOptions {
  suggestedName?: string;
  id?: string;
  startIn?: 'desktop' | 'documents' | 'downloads' | 'music' | 'pictures' | 'videos';
  excludeAcceptAllOption?: boolean;
  types?: { description?: string; accept: Record<string, string[]> }[];
}

declare global {
  interface Window {
    /** File System Access API: Chromium only, and only on secure (https / localhost) pages. */
    showSaveFilePicker?: (options?: SaveFilePickerOptions) => Promise<FileSystemFileHandle>;
  }
}

/** False in Firefox, Safari and insecure contexts, where renders fall back to memory. */
export function isDirectToDiskSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function';
}

/** E.g. `vektor-dsp-9x16-1080x1920-60fps.mp4`, for both the save dialog and the Blob download. */
export function buildOfflineRenderFilename(preset: OfflineRenderPreset): string {
  return `vektor-dsp-${preset.id}-${preset.width}x${preset.height}-${OFFLINE_RENDER_FPS}fps.mp4`;
}

/**
 * Opens the OS save dialog for the render. Call it synchronously from the click handler, before
 * any await: the dialog needs the click's transient user activation, which async setup such as
 * decoding the stem would outlast. Rejects with an AbortError if the user dismisses the dialog.
 */
export function pickOfflineRenderFile(preset: OfflineRenderPreset): Promise<FileSystemFileHandle> {
  if (!window.showSaveFilePicker) {
    return Promise.reject(new Error('This browser cannot save files directly to disk.'));
  }
  return window.showSaveFilePicker({
    suggestedName: buildOfflineRenderFilename(preset),
    id: 'vektor-offline-render',
    startIn: 'videos',
    excludeAcceptAllOption: true,
    types: [{ description: 'MP4 Video', accept: { 'video/mp4': ['.mp4'] } }],
  });
}

/**
 * After a cancelled or failed render, removes the empty file the save dialog created. Only an
 * empty file is removed, so existing content is never deleted. Best effort: `remove()` is
 * Chromium-only.
 */
export async function discardEmptyOutputFile(handle: FileSystemFileHandle): Promise<void> {
  const removable = handle as FileSystemFileHandle & { remove?: () => Promise<void> };
  if (typeof removable.remove !== 'function') return;
  try {
    if ((await handle.getFile()).size === 0) await removable.remove();
  } catch {
    // Already gone or no longer permitted: an empty file is harmless
  }
}

function createAbortError(): DOMException {
  return new DOMException('Offline render cancelled.', 'AbortError');
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw createAbortError();
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/** Resolves on the encoder's next 'dequeue' event, on abort, or after a short fallback timeout. */
function waitForDequeue(encoder: VideoEncoder | AudioEncoder, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let timer = 0;
    const finish = () => {
      window.clearTimeout(timer);
      encoder.removeEventListener('dequeue', finish);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    encoder.addEventListener('dequeue', finish);
    signal.addEventListener('abort', finish);
    timer = window.setTimeout(finish, DEQUEUE_FALLBACK_MS);
  });
}

/** Rejects with an AbortError as soon as the signal fires, otherwise settles like `work`. */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Unclamped macrotask yield via MessageChannel. setTimeout(0) is clamped to 4 ms after nesting
 * and throttled to 1 s in background tabs; a message round-trip is neither, so the render keeps
 * full speed while the UI still gets a turn to paint progress and handle the Cancel button.
 */
class MacrotaskYielder {
  private readonly channel = new MessageChannel();
  private pending: (() => void) | null = null;

  constructor() {
    this.channel.port1.onmessage = () => {
      const resolve = this.pending;
      this.pending = null;
      resolve?.();
    };
  }

  public yield(): Promise<void> {
    return new Promise((resolve) => {
      this.pending = resolve;
      this.channel.port2.postMessage(0);
    });
  }

  public dispose(): void {
    this.channel.port1.onmessage = null;
    this.channel.port1.close();
    this.channel.port2.close();
    const resolve = this.pending;
    this.pending = null;
    resolve?.();
  }
}

/**
 * Streams the muxer's output into a FileSystemWritableFileStream with positional writes.
 *
 * mp4-muxer's FileSystemWritableFileStreamTarget is this same chunked StreamTarget, but it drops
 * the promise each `stream.write()` returns: a failed write (disk full, file moved, permission
 * revoked) would only surface at `close()`, after the whole render. This sink keeps the first
 * write error so the render stops at once, and counts unwritten bytes for backpressure.
 *
 * Writes land in a swap file (Chromium: `<name>.crswap`). `close()` swaps it into place in one
 * step; `abort()` deletes it, so a cancelled render never leaves a partial MP4 on disk.
 */
class DiskWriteSink {
  /** First failed write, reported to the render loop by checkErrors(). */
  public error: Error | null = null;
  /** Bytes handed to the stream that are not on disk yet. */
  public pendingBytes = 0;
  /** File size: the furthest byte written. */
  public size = 0;
  private drainWaiters: (() => void)[] = [];

  private constructor(
    private readonly writable: FileSystemWritableFileStream,
    public readonly fileName: string
  ) {}

  public static async open(handle: FileSystemFileHandle): Promise<DiskWriteSink> {
    try {
      // keepExistingData defaults to false: every pass starts from an empty swap file
      return new DiskWriteSink(await handle.createWritable(), handle.name);
    } catch (err) {
      throw new Error(`Could not open "${handle.name}" for writing: ${toError(err).message}`);
    }
  }

  public createMuxerTarget(): StreamTarget {
    return new StreamTarget({ onData: this.write, chunked: true, chunkSize: DISK_WRITE_CHUNK_BYTES });
  }

  // Bound arrow function with both parameters: mp4-muxer warns when onData ignores `position`
  private readonly write = (data: Uint8Array, position: number): void => {
    if (this.error) return;
    const bytes = data.byteLength;
    this.pendingBytes += bytes;
    this.size = Math.max(this.size, position + bytes);
    // The muxer never touches a flushed chunk again, so its view is written without a copy
    this.writable.write({ type: 'write', position, data: data as Uint8Array<ArrayBuffer> }).then(
      () => this.settle(bytes),
      (err: unknown) => {
        this.error ??= new Error(`Writing "${this.fileName}" failed: ${toError(err).message}`);
        this.settle(bytes);
      }
    );
  };

  private settle(bytes: number): void {
    this.pendingBytes -= bytes;
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const resolve of waiters) resolve();
  }

  /** Resolves once no more than `limit` bytes are waiting for the disk, or a write has failed. */
  public async waitForDrain(limit: number, signal: AbortSignal): Promise<void> {
    while (this.pendingBytes > limit && !this.error) {
      await raceAbort(new Promise<void>((resolve) => this.drainWaiters.push(resolve)), signal);
    }
  }

  /** Waits for every queued write, then commits the file. */
  public async close(): Promise<void> {
    if (this.error) throw this.error;
    try {
      await this.writable.close();
    } catch (err) {
      throw this.error ?? new Error(`Saving "${this.fileName}" failed: ${toError(err).message}`);
    }
  }

  /** Discards everything this pass wrote; the file on disk keeps its previous content. */
  public async abort(): Promise<void> {
    try {
      await this.writable.abort();
    } catch {
      // Already closed or errored: nothing left to discard
    }
  }
}

/**
 * One plan per acceleration tier: the first candidate the browser accepts at the preset's size
 * and bitrate. If hardware 4.2 is refused (e.g. for 1080x1920), hardware 5.0 is next; a hardware
 * plan that fails while encoding is retried with the software plan.
 */
async function probeVideoEncoders(preset: OfflineRenderPreset): Promise<VideoEncodePlan[]> {
  const plans: VideoEncodePlan[] = [];
  const preferences: AccelerationPreference[] = ['prefer-hardware', 'prefer-software'];
  for (const acceleration of preferences) {
    for (const codec of VIDEO_CODEC_CANDIDATES) {
      const config: VideoEncoderConfig = {
        codec,
        width: preset.width,
        height: preset.height,
        bitrate: preset.videoBitrate,
        framerate: OFFLINE_RENDER_FPS,
        hardwareAcceleration: acceleration,
        latencyMode: 'quality',
        avc: { format: 'avc' },
      };
      try {
        const support = await VideoEncoder.isConfigSupported(config);
        if (support.supported) {
          plans.push({ config, acceleration });
          break;
        }
      } catch {
        // Invalid for this engine: try the next candidate
      }
    }
  }
  return plans;
}

async function probeAudioEncoder(buffer: AudioBuffer): Promise<AudioEncodePlan> {
  const numberOfChannels = Math.min(2, buffer.numberOfChannels);
  const candidates: AudioEncodePlan[] = [];
  const aacRates = [buffer.sampleRate, 48_000, 44_100].filter((r, i, all) => all.indexOf(r) === i);
  for (const sampleRate of aacRates) {
    candidates.push({ codec: 'mp4a.40.2', muxerCodec: 'aac', sampleRate, numberOfChannels });
  }
  candidates.push({ codec: 'opus', muxerCodec: 'opus', sampleRate: 48_000, numberOfChannels });

  for (const plan of candidates) {
    try {
      const support = await AudioEncoder.isConfigSupported({
        codec: plan.codec,
        sampleRate: plan.sampleRate,
        numberOfChannels: plan.numberOfChannels,
        bitrate: OFFLINE_AUDIO_BITRATE,
      });
      if (support.supported) return plan;
    } catch {
      // Try the next candidate
    }
  }
  throw new Error(
    `No supported audio encoder for this stem (AAC / Opus, ${numberOfChannels} ch @ ${buffer.sampleRate} Hz).`
  );
}

/**
 * Returns `buffer` unchanged when it already matches the encoder, otherwise resamples and/or
 * downmixes it once, up front, with the browser's own resampler (OfflineAudioContext).
 */
async function conformAudioBuffer(
  buffer: AudioBuffer,
  sampleRate: number,
  numberOfChannels: number
): Promise<AudioBuffer> {
  if (buffer.sampleRate === sampleRate && buffer.numberOfChannels === numberOfChannels) {
    return buffer;
  }
  const length = Math.max(1, Math.ceil((buffer.length * sampleRate) / buffer.sampleRate));
  const ctx = new OfflineAudioContext({ numberOfChannels, length, sampleRate });
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(ctx.destination);
  src.start(0);
  return ctx.startRendering();
}

function channelDataOf(buffer: AudioBuffer, count: number): Float32Array[] {
  const out: Float32Array[] = [];
  for (let c = 0; c < count; c++) out.push(buffer.getChannelData(c));
  return out;
}

function describeVideoPlan(plan: VideoEncodePlan): string {
  return `H.264 ${plan.config.codec} (${plan.acceleration === 'prefer-hardware' ? 'hardware' : 'software'})`;
}

interface EncodePassContext {
  host: OfflineRenderHost;
  analyzer: OfflineAudioAnalyzer;
  patch: OfflinePatchSnapshot;
  preset: OfflineRenderPreset;
  videoPlan: VideoEncodePlan;
  audioPlan: AudioEncodePlan;
  encodeAudio: AudioBuffer;
  totalFrames: number;
  destination: OfflineRenderDestination;
  signal: AbortSignal;
  handles: { videoFrames: number; audioData: number };
  yielder: MacrotaskYielder;
  onFrame: (framesDone: number, phase: OfflineRenderPhase, force: boolean) => void;
}

/**
 * One full encode from frame 0: resets every accumulator, then for each frame encodes the
 * audio that covers it, analyses, renders, captures and encodes the video frame.
 * Streams the MP4 into the destination file, or assembles it in memory.
 */
async function runEncodePass(ctx: EncodePassContext): Promise<OfflineRenderOutput> {
  const {
    host,
    analyzer,
    patch,
    preset,
    videoPlan,
    audioPlan,
    encodeAudio,
    totalFrames,
    destination,
    signal,
    handles,
  } = ctx;
  const fps = OFFLINE_RENDER_FPS;
  const sampleRate = audioPlan.sampleRate;
  const channels = audioPlan.numberOfChannels;
  const totalAudioFrames = encodeAudio.length;

  // A fresh writable per pass: a software retry reopens the same handle, with no second dialog
  const disk = destination.kind === 'disk' ? await DiskWriteSink.open(destination.handle) : null;

  let videoEncoder: VideoEncoder | null = null;
  let audioEncoder: AudioEncoder | null = null;
  let videoError: Error | null = null;
  let audioError: Error | null = null;
  let muxError: Error | null = null;

  const checkErrors = (): void => {
    if (videoError) throw new VideoEncoderFailure(videoError.message);
    if (audioError) throw audioError;
    if (muxError) throw muxError;
    if (disk?.error) throw disk.error;
  };

  const waitForQueue = async (encoder: VideoEncoder | AudioEncoder, max: number) => {
    while (encoder.encodeQueueSize > max) {
      await waitForDequeue(encoder, signal);
      throwIfAborted(signal);
      checkErrors();
    }
  };

  try {
    throwIfAborted(signal);
    const target = disk ? disk.createMuxerTarget() : new ArrayBufferTarget();
    const muxer = new Muxer({
      target,
      // frameRate makes the track timescale 60, so every sample is exactly one tick: true CFR 60.00.
      // The track size must equal the encoder's coded size, which is the preset's exact size.
      video: {
        codec: 'avc',
        width: preset.width,
        height: preset.height,
        frameRate: fps,
      },
      audio: { codec: audioPlan.muxerCodec, numberOfChannels: channels, sampleRate },
      // On disk, samples are written as they arrive and the index goes at the end, so only the
      // write buffers stay in RAM. In memory, the index goes first while the file is small.
      fastStart:
        !disk &&
        estimateOfflineRenderBytes(totalFrames / fps, preset.videoBitrate) <=
          LARGE_IN_MEMORY_RENDER_BYTES
          ? 'in-memory'
          : false,
      firstTimestampBehavior: 'strict',
    });

    const video = new VideoEncoder({
      output: (chunk, meta) => {
        try {
          muxer.addVideoChunk(chunk, meta);
        } catch (err) {
          muxError ??= toError(err);
        }
      },
      error: (err) => {
        videoError ??= toError(err);
      },
    });
    videoEncoder = video;
    const audio = new AudioEncoder({
      output: (chunk, meta) => {
        try {
          muxer.addAudioChunk(chunk, meta);
        } catch (err) {
          muxError ??= toError(err);
        }
      },
      error: (err) => {
        audioError ??= toError(err);
      },
    });
    audioEncoder = audio;

    try {
      video.configure(videoPlan.config);
    } catch (err) {
      throw new VideoEncoderFailure(toError(err).message);
    }
    audio.configure({
      codec: audioPlan.codec,
      sampleRate,
      numberOfChannels: channels,
      bitrate: OFFLINE_AUDIO_BITRATE,
    });

    // Every pass starts from identical state: empty feedback FBOs, zeroed filters, t = 0
    analyzer.reset();
    host.renderer.resetOfflineFeedback();

    // Everything the loop touches is allocated here, once
    const pcm = channelDataOf(encodeAudio, channels);
    const scratch = new Float32Array(AUDIO_CHUNK_FRAMES * channels);
    const tailFrames = totalAudioFrames % AUDIO_CHUNK_FRAMES;
    const tailView = tailFrames > 0 ? scratch.subarray(0, tailFrames * channels) : scratch;
    const audioInit: AudioDataInit = {
      format: 'f32-planar',
      sampleRate,
      numberOfChannels: channels,
      numberOfFrames: AUDIO_CHUNK_FRAMES,
      timestamp: 0,
      data: scratch,
    };
    const frameInit: VideoFrameInit = { timestamp: 0, duration: FRAME_DURATION_US };
    const keyFrameOptions: VideoEncoderEncodeOptions = { keyFrame: true };
    const deltaFrameOptions: VideoEncoderEncodeOptions = { keyFrame: false };
    const { scene, uniforms, modulations, postProcess } = patch;
    const canvas = host.canvas;
    const renderer = host.renderer;
    let audioCursor = 0;

    // Chunks start on multiples of AUDIO_CHUNK_FRAMES, so only the final one can be short
    const encodeAudioChunk = (): void => {
      const count = Math.min(AUDIO_CHUNK_FRAMES, totalAudioFrames - audioCursor);
      for (let c = 0; c < channels; c++) {
        const src = pcm[c];
        const base = c * count;
        for (let j = 0; j < count; j++) scratch[base + j] = src[audioCursor + j];
      }
      audioInit.numberOfFrames = count;
      audioInit.timestamp = Math.round((audioCursor * 1_000_000) / sampleRate);
      audioInit.data = count === AUDIO_CHUNK_FRAMES ? scratch : tailView;
      const audioData = new AudioData(audioInit);
      handles.audioData++;
      try {
        audio.encode(audioData);
      } finally {
        audioData.close();
        handles.audioData--;
      }
      audioCursor += count;
    };

    for (let i = 0; i < totalFrames; i++) {
      throwIfAborted(signal);
      checkErrors();

      // Backpressure: bound the frames in flight so GPU memory stays flat on slow encoders
      await waitForQueue(video, MAX_VIDEO_ENCODE_QUEUE);
      // ...and the bytes waiting for the disk, so RAM stays flat on slow drives
      if (disk && disk.pendingBytes > MAX_PENDING_DISK_BYTES) {
        await disk.waitForDrain(MAX_PENDING_DISK_BYTES, signal);
        checkErrors();
      }

      // Keep the audio track at least as far along as the frame about to be encoded
      const audioTarget = Math.min(totalAudioFrames, Math.ceil(((i + 1) * sampleRate) / fps));
      while (audioCursor < audioTarget) {
        await waitForQueue(audio, MAX_AUDIO_ENCODE_QUEUE);
        encodeAudioChunk();
      }

      // Analyse, render and capture without yielding: the drawing buffer only holds this frame
      // until the task ends. VideoFrame(canvas) snapshots it on the GPU in command order after
      // the draw calls, so no gl.finish() / readback stall is needed.
      const telemetry = analyzer.analyzeFrame(i);
      const rendered = renderer.renderOfflineFrame(
        scene,
        telemetry,
        analyzer.audioTextureData,
        analyzer.audioTextureByteFallback,
        uniforms,
        modulations,
        postProcess
      );
      if (!rendered) {
        throw new Error('The WebGL2 context was lost during the offline render.');
      }

      frameInit.timestamp = Math.round((i * 1_000_000) / fps);
      const frame = new VideoFrame(canvas, frameInit);
      handles.videoFrames++;
      try {
        video.encode(
          frame,
          i % KEYFRAME_INTERVAL_FRAMES === 0 ? keyFrameOptions : deltaFrameOptions
        );
      } finally {
        frame.close();
        handles.videoFrames--;
      }

      ctx.onFrame(i + 1, 'rendering', false);
      await ctx.yielder.yield();
    }

    // The final video frame can end a fraction of a frame before the audio does
    while (audioCursor < totalAudioFrames) {
      throwIfAborted(signal);
      await waitForQueue(audio, MAX_AUDIO_ENCODE_QUEUE);
      encodeAudioChunk();
    }

    ctx.onFrame(totalFrames, 'finalizing', true);
    const flushing = Promise.all([video.flush(), audio.flush()]);
    flushing.catch(() => {}); // a cancel closes the encoders, which rejects the pending flushes
    await raceAbort(flushing, signal);
    checkErrors();

    video.close();
    audio.close();
    // Every frame is encoded: from here the file is completed even if Cancel is pressed
    muxer.finalize();
    if (disk) {
      await disk.close();
      return { kind: 'disk', filename: disk.fileName, bytes: disk.size };
    }
    const { buffer } = target as ArrayBufferTarget;
    return {
      kind: 'memory',
      filename: buildOfflineRenderFilename(preset),
      bytes: buffer.byteLength,
      blob: new Blob([buffer], { type: 'video/mp4' }),
    };
  } catch (err) {
    // close() drops queued work and frees codec resources immediately
    if (videoEncoder && videoEncoder.state !== 'closed') {
      try {
        videoEncoder.close();
      } catch {}
    }
    if (audioEncoder && audioEncoder.state !== 'closed') {
      try {
        audioEncoder.close();
      } catch {}
    }
    // Never close() a partial file: abort() deletes this pass's swap file before any retry
    await disk?.abort();
    if (!signal.aborted && videoError && !(err instanceof VideoEncoderFailure)) {
      throw new VideoEncoderFailure((videoError as Error).message);
    }
    throw err;
  }
}

/**
 * Renders the whole stem to a 60 fps H.264 + AAC MP4 at the preset's exact size (1920x1080,
 * 1080x1920 or 1080x1080), frame by frame, independent of wall-clock speed: heavy shaders take
 * longer to export but never drop or duplicate frames.
 *
 * While it runs, the live rAF loop is paused, stem playback is silenced, and the canvas is
 * owned by the offline session. All of that, including the live canvas size and DPR scale, is
 * restored in `finally`, on success, error or cancel.
 *
 * A 'disk' destination is written through a writable this function opens and always closes
 * (success) or aborts (cancel, error). The handle itself stays the caller's: after a failed
 * render, pass it to `discardEmptyOutputFile()` to remove the save dialog's empty file.
 */
export async function renderOfflineVideo(
  host: OfflineRenderHost,
  audioBuffer: AudioBuffer,
  patch: OfflinePatchSnapshot,
  preset: OfflineRenderPreset,
  destination: OfflineRenderDestination,
  onProgress: (progress: OfflineRenderProgress) => void,
  signal: AbortSignal
): Promise<OfflineRenderResult> {
  if (!isOfflineRenderSupported()) {
    throw new Error(
      'Offline rendering needs WebCodecs (VideoEncoder / AudioEncoder). Use a current Chrome or Edge.'
    );
  }
  throwIfAborted(signal);

  const startedAt = performance.now();
  const fps = OFFLINE_RENDER_FPS;
  const totalFrames = computeTotalVideoFrames(audioBuffer.length, audioBuffer.sampleRate, fps);
  let note: string | null = null;
  let passStartedAt = startedAt;
  let lastReportAt = -Infinity;

  const report = (framesDone: number, phase: OfflineRenderPhase, force: boolean): void => {
    const now = performance.now();
    if (!force && now - lastReportAt < PROGRESS_INTERVAL_MS && framesDone < totalFrames) return;
    lastReportAt = now;
    const passMs = now - passStartedAt;
    const renderFps = framesDone > 0 && passMs > 0 ? (framesDone * 1000) / passMs : 0;
    const etaMs =
      phase === 'rendering' && framesDone >= 30 && renderFps > 0
        ? ((totalFrames - framesDone) * 1000) / renderFps
        : phase === 'finalizing'
        ? 0
        : null;
    onProgress({
      phase,
      frame: framesDone,
      totalFrames,
      ratio: totalFrames > 0 ? framesDone / totalFrames : 0,
      elapsedMs: now - startedAt,
      etaMs,
      renderFps,
      note,
    });
  };

  report(0, 'preparing', true);

  const size = `${preset.width}x${preset.height}`;
  const videoPlans = await probeVideoEncoders(preset);
  if (videoPlans.length === 0) {
    throw new Error(
      `This browser cannot encode ${size} @ 60 fps H.264 (hardware or software). Try a current Chrome or Edge.`
    );
  }
  const audioPlan = await probeAudioEncoder(audioBuffer);
  throwIfAborted(signal);
  const encodeAudio = await conformAudioBuffer(
    audioBuffer,
    audioPlan.sampleRate,
    audioPlan.numberOfChannels
  );
  throwIfAborted(signal);

  const analyzer = new OfflineAudioAnalyzer({
    channels: channelDataOf(audioBuffer, Math.min(2, audioBuffer.numberOfChannels)),
    sampleRate: audioBuffer.sampleRate,
    fps,
    fftSize: patch.dspConfig.fftSize,
    dspConfig: patch.dspConfig,
    strobeLimiter: patch.postProcess.strobeLimiter,
  });

  const handles = { videoFrames: 0, audioData: 0 };
  const yielder = new MacrotaskYielder();

  // Take over the canvas and the speakers
  host.pauseLivePreview();
  const restorePlayback = studioAudioEngine.suspendPlaybackForOfflineRender();

  try {
    if (!host.renderer.beginOfflineSession({ width: preset.width, height: preset.height })) {
      throw new Error(
        `Could not allocate the ${size} render targets (WebGL2 context lost or out of GPU memory).`
      );
    }

    for (let attempt = 0; attempt < videoPlans.length; attempt++) {
      const videoPlan = videoPlans[attempt];
      passStartedAt = performance.now();
      lastReportAt = -Infinity;
      try {
        const output = await runEncodePass({
          host,
          analyzer,
          patch,
          preset,
          videoPlan,
          audioPlan,
          encodeAudio,
          totalFrames,
          destination,
          signal,
          handles,
          yielder,
          onFrame: report,
        });

        if (handles.videoFrames !== 0 || handles.audioData !== 0) {
          console.warn('[OfflineRender] Leaked WebCodecs handles after render:', handles);
        }
        return {
          output,
          preset,
          totalFrames,
          durationSeconds: audioBuffer.duration,
          videoCodec: videoPlan.config.codec,
          audioCodec: audioPlan.codec,
          acceleration: videoPlan.acceleration,
          wallSeconds: (performance.now() - startedAt) / 1000,
          openHandles: { ...handles },
        };
      } catch (err) {
        if (signal.aborted) throw createAbortError();
        const fallback = videoPlans[attempt + 1];
        if (!(err instanceof VideoEncoderFailure) || !fallback) throw err;
        // Deterministic rendering makes a restart from frame 0 produce the same frames, and
        // runEncodePass has already aborted the partial file, so the retry rewrites it from scratch
        note = `${describeVideoPlan(videoPlan)} failed (${err.message}). Restarted from frame 0 with ${describeVideoPlan(fallback)}.`;
        console.warn(`[OfflineRender] ${note}`);
        report(0, 'rendering', true);
      }
    }
    throw new Error('Offline render failed: no usable video encoder.');
  } finally {
    yielder.dispose();
    host.renderer.endOfflineSession();
    restorePlayback();
    host.resumeLivePreview();
  }
}
