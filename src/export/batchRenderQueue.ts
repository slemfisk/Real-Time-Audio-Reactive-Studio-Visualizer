import { studioAudioEngine } from '../audio/audioEngine';
import type { BeatGrid } from '../audio/beatGrid';
import type { ColorGradeId } from '../types/studio';
import {
  OFFLINE_RENDER_FPS,
  OFFLINE_RENDER_PRESETS,
  buildOfflineRenderFilename,
  computeClipFrames,
  computeLoopFadeFrames,
  discardEmptyOutputFile,
  isAbortError,
  pickOfflineRenderFile,
  renderOfflineVideo,
  type OfflinePatchSnapshot,
  type OfflineRenderDestination,
  type OfflineRenderHost,
  type OfflineRenderPresetId,
  type OfflineRenderResult,
} from './offlineVideoRenderer';

/**
 * Multi-format batch export: a queue of offline renders of one stem, run one after another
 * through renderOfflineVideo(). Every job is a full, isolated offline session (its own render
 * targets, encoders and muxer, all torn down before the next job starts); the queue only keeps
 * live playback and the live preview paused from the first job to the last.
 */

// ---------------------------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------------------------

export type BatchJobStatus = 'pending' | 'rendering' | 'done' | 'failed' | 'cancelled';
export type BatchQuickPresetId = 'spotifyCanvas' | 'squareTeaser' | 'youtubeMaster';

/** What one job renders: fixed when it is added (its grade and overlay can still be edited). */
export interface BatchJobSpec {
  id: string;
  label: string;
  presetId: OfflineRenderPresetId;
  startSec: number;
  endSec: number;
  seamlessLoop: boolean;
  loopFadeSec: number;
  colorGrade: ColorGradeId;
  gradeIntensity: number;
  overlayEnabled: boolean;
  filename: string;
  /** Whole bars on the grid, when the range was bar-snapped. */
  bars: number | null;
}

export interface BatchJob extends BatchJobSpec {
  status: BatchJobStatus;
  /** 0..1 while rendering; 1 when done. */
  progress: number;
  error: string | null;
  /** Name actually written (a folder may already hold `filename`), or null. */
  outputName: string | null;
  outputBytes: number | null;
}

export const BATCH_QUICK_PRESETS: Readonly<
  Record<BatchQuickPresetId, { label: string; hint: string; presetId: OfflineRenderPresetId }>
> = {
  spotifyCanvas: { label: 'Spotify Canvas', hint: '9:16 · loop · ≤ 8 s in whole bars', presetId: '9x16' },
  squareTeaser: { label: 'Square Teaser', hint: '1:1 · ≤ 15 s in whole bars', presetId: '1x1' },
  youtubeMaster: { label: 'YouTube Master', hint: '16:9 · the trim range (full track by default)', presetId: '16x9' },
};

export const SPOTIFY_CANVAS_BATCH_MAX_SECONDS = 8;
export const SQUARE_TEASER_MAX_SECONDS = 15;
export const BATCH_MAX_JOBS = 24;

let jobCounter = 0;
function makeJobId(): string {
  jobCounter = (jobCounter + 1) % 1_000_000;
  return `job_${Date.now().toString(36)}${jobCounter.toString(36)}`;
}

/**
 * The longest whole-bar range of at most `maxSec` starting at (the bar line at or after)
 * `fromSec`, kept inside the stem; without a grid, `maxSec` from `fromSec`.
 */
export function wholeBarRange(
  fromSec: number,
  maxSec: number,
  durationSec: number,
  grid: BeatGrid | null
): { startSec: number; endSec: number; bars: number | null } {
  if (grid && grid.barSec > 0) {
    const bars = Math.floor(maxSec / grid.barSec + 1e-9);
    const length = bars * grid.barSec;
    if (bars >= 1 && length <= durationSec + 1e-9) {
      // First downbeat at or after fromSec (snap back if it is within 1 ms)
      let k = Math.ceil((fromSec - grid.downbeatSec) / grid.barSec - 1e-3);
      let start = grid.downbeatSec + k * grid.barSec;
      while (start < -1e-9) start += grid.barSec;
      if (start + length > durationSec + 1e-9) {
        k = Math.floor((durationSec - length - grid.downbeatSec) / grid.barSec + 1e-9);
        start = grid.downbeatSec + k * grid.barSec;
        while (start < -1e-9) start += grid.barSec;
      }
      if (start + length <= durationSec + 1e-9) {
        start = Math.max(0, start);
        return { startSec: start, endSec: Math.min(durationSec, start + length), bars };
      }
    }
  }
  const length = Math.min(maxSec, durationSec);
  const start = Math.min(Math.max(0, fromSec), durationSec - length);
  return { startSec: start, endSec: start + length, bars: null };
}

export interface QuickJobContext {
  /** The panel's current trim (the queue adds ranges relative to it). */
  trimStartSec: number;
  trimEndSec: number;
  durationSec: number;
  grid: BeatGrid | null;
  loopFadeSec: number;
  colorGrade: ColorGradeId;
  gradeIntensity: number;
  overlayEnabled: boolean;
}

function describeRange(startSec: number, endSec: number, bars: number | null): string {
  const frames = computeClipFrames(startSec, endSec);
  const sec = (frames / OFFLINE_RENDER_FPS).toFixed(3).replace(/\.?0+$/, '');
  return bars !== null ? `${bars} bar${bars === 1 ? '' : 's'} · ${sec} s` : `${sec} s`;
}

/** A job for one of the quick-add presets, from the current trim, grid, grade and overlay. */
export function buildQuickJob(kind: BatchQuickPresetId, ctx: QuickJobContext): BatchJobSpec {
  const spec = BATCH_QUICK_PRESETS[kind];
  let range: { startSec: number; endSec: number; bars: number | null };
  let seamlessLoop = false;
  if (kind === 'spotifyCanvas') {
    range = wholeBarRange(ctx.trimStartSec, SPOTIFY_CANVAS_BATCH_MAX_SECONDS, ctx.durationSec, ctx.grid);
    seamlessLoop = true;
  } else if (kind === 'squareTeaser') {
    // The trim when it already fits a teaser, else 15 s of whole bars from its start
    const trimLen = ctx.trimEndSec - ctx.trimStartSec;
    range =
      trimLen <= SQUARE_TEASER_MAX_SECONDS + 1e-9
        ? { startSec: ctx.trimStartSec, endSec: ctx.trimEndSec, bars: null }
        : wholeBarRange(ctx.trimStartSec, SQUARE_TEASER_MAX_SECONDS, ctx.durationSec, ctx.grid);
  } else {
    range = { startSec: ctx.trimStartSec, endSec: ctx.trimEndSec, bars: null };
  }
  const frames = computeClipFrames(range.startSec, range.endSec);
  const loop = seamlessLoop && computeLoopFadeFrames(ctx.loopFadeSec, frames) > 0;
  const fullTrack = range.startSec <= 1e-6 && range.endSec >= ctx.durationSec - 1e-6;
  return {
    id: makeJobId(),
    label: `${spec.label} · ${fullTrack ? 'full track' : describeRange(range.startSec, range.endSec, range.bars)}`,
    presetId: spec.presetId,
    startSec: range.startSec,
    endSec: range.endSec,
    seamlessLoop: loop,
    loopFadeSec: ctx.loopFadeSec,
    colorGrade: ctx.colorGrade,
    gradeIntensity: ctx.gradeIntensity,
    overlayEnabled: ctx.overlayEnabled,
    filename: buildOfflineRenderFilename(OFFLINE_RENDER_PRESETS[spec.presetId], {
      durationSec: frames / OFFLINE_RENDER_FPS,
      bpm: ctx.grid ? ctx.grid.bpm : null,
      loop,
    }).replace(/^vektor-dsp-/, `vektor-dsp-${kind === 'spotifyCanvas' ? 'canvas' : kind === 'squareTeaser' ? 'teaser' : 'master'}-`),
    bars: range.bars,
  };
}

export function createBatchJob(spec: BatchJobSpec): BatchJob {
  return { ...spec, status: 'pending', progress: 0, error: null, outputName: null, outputBytes: null };
}

/** Keeps a file name safe for any file system and ending in .mp4. */
export function sanitizeMp4Filename(name: string): string {
  const base = name
    .trim()
    .replace(/\.mp4$/i, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/^\.+/, '')
    .slice(0, 120);
  return `${base || 'vektor-dsp-render'}.mp4`;
}

/** `name.mp4`, `name-2.mp4`, … : the first that is not in `taken` (compared case-insensitively). */
export function uniqueFilename(name: string, taken: Set<string>): string {
  const stem = name.replace(/\.mp4$/i, '');
  let candidate = `${stem}.mp4`;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${stem}-${n}.mp4`;
  return candidate;
}

// ---------------------------------------------------------------------------------------------
// Output target
// ---------------------------------------------------------------------------------------------

interface DirectoryPickerOptions {
  id?: string;
  mode?: 'read' | 'readwrite';
  startIn?: 'desktop' | 'documents' | 'downloads' | 'music' | 'pictures' | 'videos';
}

declare global {
  interface Window {
    /** File System Access API: Chromium only, secure contexts only. */
    showDirectoryPicker?: (options?: DirectoryPickerOptions) => Promise<FileSystemDirectoryHandle>;
  }
}

export function isDirectoryPickerSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

/**
 * Where the batch writes. `directory`: one folder for every job. `files`: one save dialog per
 * job, all opened up front (a dialog needs the click's user activation, which a render would
 * outlast); a null entry, or `memory`, means that job downloads from memory when it finishes.
 */
export type BatchOutputTarget =
  | { kind: 'directory'; directory: FileSystemDirectoryHandle }
  | { kind: 'files'; handles: (FileSystemFileHandle | null)[] }
  | { kind: 'memory' };

/**
 * Asks where to save, from the click handler (call it before any other await). Prefers one
 * folder; without showDirectoryPicker, opens a save dialog per job in turn. Returns null when
 * the user dismisses the first dialog (nothing starts). A job whose dialog is dismissed later is
 * skipped; if the browser refuses a later dialog (expired user activation), that job and the
 * rest download from memory instead.
 */
export async function pickBatchOutput(
  jobs: readonly BatchJobSpec[]
): Promise<{ target: BatchOutputTarget; note: string | null; skipped: Set<string> } | null> {
  const skipped = new Set<string>();
  if (isDirectoryPickerSupported()) {
    try {
      const directory = await window.showDirectoryPicker!({
        id: 'vektor-batch-render',
        mode: 'readwrite',
        startIn: 'videos',
      });
      return { target: { kind: 'directory', directory }, note: null, skipped };
    } catch (err: unknown) {
      if (isAbortError(err)) return null;
      // Fall through to per-file dialogs
    }
  }
  if (typeof window.showSaveFilePicker !== 'function') {
    return {
      target: { kind: 'memory' },
      note: 'This browser cannot save to a folder, so each finished video downloads from memory.',
      skipped,
    };
  }
  const handles: (FileSystemFileHandle | null)[] = [];
  let note: string | null = null;
  let refused = false;
  for (let i = 0; i < jobs.length; i++) {
    if (refused) {
      handles.push(null);
      continue;
    }
    try {
      handles.push(await pickOfflineRenderFile(jobs[i].filename));
    } catch (err: unknown) {
      if (isAbortError(err)) {
        if (i === 0) return null;
        handles.push(null);
        skipped.add(jobs[i].id);
        continue;
      }
      refused = true;
      handles.push(null);
      note = 'The browser stopped opening save dialogs, so the remaining videos download from memory.';
    }
  }
  return { target: { kind: 'files', handles }, note, skipped };
}

/** Files already in the folder, so a batch never overwrites one. */
async function listDirectoryNames(directory: FileSystemDirectoryHandle): Promise<Set<string>> {
  const names = new Set<string>();
  try {
    const iterable = directory as FileSystemDirectoryHandle & {
      keys?: () => AsyncIterableIterator<string>;
    };
    if (typeof iterable.keys === 'function') {
      for await (const name of iterable.keys()) names.add(name.toLowerCase());
    }
  } catch {
    // Listing is best effort: getFileHandle below still never truncates an existing name we saw
  }
  return names;
}

// ---------------------------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------------------------

/** Cancel the job that is rendering (the queue continues) or the whole batch. */
export class BatchRunController {
  private current: AbortController | null = null;
  private all = false;

  get cancelledAll(): boolean {
    return this.all;
  }

  /** @internal The runner registers each job's abort controller. */
  beginJob(): AbortSignal {
    this.current = new AbortController();
    if (this.all) this.current.abort();
    return this.current.signal;
  }

  /** @internal */
  endJob(): void {
    this.current = null;
  }

  cancelCurrent(): void {
    this.current?.abort();
  }

  cancelAll(): void {
    this.all = true;
    this.current?.abort();
  }
}

export interface BatchRunOptions {
  host: OfflineRenderHost;
  audioBuffer: AudioBuffer;
  /** Captured once when the batch starts; each job overrides only its grade and overlay. */
  patch: OfflinePatchSnapshot;
  jobs: readonly BatchJobSpec[];
  grid: { bpm: number; downbeatSec: number } | null;
  output: BatchOutputTarget;
  /** Jobs whose save dialog was dismissed: marked cancelled without rendering. */
  skipped?: ReadonlySet<string>;
  controller: BatchRunController;
  onJobUpdate: (id: string, update: Partial<BatchJob>) => void;
  /** A job rendered to memory (no folder / file): the caller downloads the blob. */
  onMemoryOutput: (filename: string, blob: Blob) => void;
}

export interface BatchRunSummary {
  done: number;
  failed: number;
  cancelled: number;
  results: OfflineRenderResult[];
}

function jobPatch(base: OfflinePatchSnapshot, job: BatchJobSpec): OfflinePatchSnapshot {
  return {
    ...base,
    postProcess: {
      ...base.postProcess,
      colorGrade: job.colorGrade,
      gradeIntensity: job.gradeIntensity,
      overlay: { ...base.postProcess.overlay, enabled: job.overlayEnabled },
    },
  };
}

/**
 * Renders the jobs in order. Between jobs each offline session has already flushed its encoders,
 * finalized or aborted its muxer and released its render targets, and restored the canvas size
 * and DPR. Live playback stays paused for the whole batch and resumes (if it was playing) only
 * after the last job; the live preview likewise. A cancelled or failed job's partial file is
 * discarded and the queue moves on; Cancel All also cancels every pending job.
 */
export async function runBatchQueue(opts: BatchRunOptions): Promise<BatchRunSummary> {
  const { host, audioBuffer, patch, jobs, grid, output, controller, onJobUpdate } = opts;
  const summary: BatchRunSummary = { done: 0, failed: 0, cancelled: 0, results: [] };

  // One pause for the whole batch: each job's own suspend / resume then finds playback already
  // paused and silent, so nothing plays between jobs
  host.pauseLivePreview();
  const restorePlayback = studioAudioEngine.suspendPlaybackForOfflineRender();
  const jobHost: OfflineRenderHost = {
    renderer: host.renderer,
    canvas: host.canvas,
    pauseLivePreview: () => {},
    resumeLivePreview: () => {},
  };
  const taken = output.kind === 'directory' ? await listDirectoryNames(output.directory) : new Set<string>();

  try {
    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i];
      const fileHandle = output.kind === 'files' ? output.handles[i] : null;
      if (controller.cancelledAll || opts.skipped?.has(job.id)) {
        summary.cancelled++;
        onJobUpdate(job.id, { status: 'cancelled', progress: 0 });
        if (fileHandle) await discardEmptyOutputFile(fileHandle);
        continue;
      }

      const signal = controller.beginJob();
      onJobUpdate(job.id, { status: 'rendering', progress: 0, error: null });
      let destination: OfflineRenderDestination = { kind: 'memory' };
      let saved = false;
      try {
        if (output.kind === 'directory') {
          const name = uniqueFilename(sanitizeMp4Filename(job.filename), taken);
          taken.add(name.toLowerCase());
          destination = { kind: 'disk', handle: await output.directory.getFileHandle(name, { create: true }) };
        } else if (fileHandle) {
          destination = { kind: 'disk', handle: fileHandle };
        }
        const result = await renderOfflineVideo(
          jobHost,
          audioBuffer,
          jobPatch(patch, job),
          OFFLINE_RENDER_PRESETS[job.presetId],
          {
            startSec: job.startSec,
            endSec: job.endSec,
            seamlessLoop: job.seamlessLoop,
            loopFadeSec: job.loopFadeSec,
            bpm: grid ? grid.bpm : null,
            downbeatSec: grid ? grid.downbeatSec : null,
          },
          destination,
          (p) => onJobUpdate(job.id, { progress: p.phase === 'finalizing' ? 0.999 : Math.min(0.999, p.ratio) }),
          signal
        );
        saved = true;
        summary.done++;
        summary.results.push(result);
        if (result.output.kind === 'memory') {
          const filename = sanitizeMp4Filename(job.filename);
          opts.onMemoryOutput(filename, result.output.blob);
        }
        onJobUpdate(job.id, {
          status: 'done',
          progress: 1,
          outputName: result.output.kind === 'memory' ? sanitizeMp4Filename(job.filename) : result.output.filename,
          outputBytes: result.output.bytes,
        });
      } catch (err: unknown) {
        if (signal.aborted || isAbortError(err)) {
          summary.cancelled++;
          onJobUpdate(job.id, { status: 'cancelled' });
        } else {
          summary.failed++;
          onJobUpdate(job.id, {
            status: 'failed',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        controller.endJob();
        // A cancelled or failed job's stream was aborted (nothing committed): drop the empty file
        if (!saved && destination.kind === 'disk') await discardEmptyOutputFile(destination.handle);
      }
    }
  } finally {
    restorePlayback();
    host.resumeLivePreview();
  }
  return summary;
}
