import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, CircleSlash, FolderOutput, ListPlus, Loader2, Trash2, TriangleAlert } from 'lucide-react';
import type { BeatGrid } from '../audio/beatGrid';
import { studioAudioEngine } from '../audio/audioEngine';
import {
  BATCH_MAX_JOBS,
  BATCH_QUICK_PRESETS,
  BatchRunController,
  buildQuickJob,
  createBatchJob,
  isDirectoryPickerSupported,
  pickBatchOutput,
  runBatchQueue,
  sanitizeMp4Filename,
  type BatchJob,
  type BatchJobStatus,
  type BatchQuickPresetId,
} from '../export/batchRenderQueue';
import { OFFLINE_RENDER_FPS, OFFLINE_RENDER_PRESETS, computeClipFrames } from '../export/offlineVideoRenderer';
import { COLOR_GRADE_IDS, COLOR_GRADE_LABELS } from '../shared/postFx';
import { useStudioStore } from '../store/studioStore';
import type { ColorGradeId } from '../types/studio';
import type { StudioWebGLRenderer } from '../webgl/renderer';
import { SHADER_SCENE_BY_ID } from '../webgl/shaders';

export interface BatchQueueBridge {
  getRenderer: () => StudioWebGLRenderer | null;
  getCanvas: () => HTMLCanvasElement | null;
  pauseLivePreview: () => void;
  resumeLivePreview: () => void;
}

interface BatchQueueSectionProps {
  bridge: BatchQueueBridge;
  stem: AudioBuffer | null;
  grid: BeatGrid | null;
  trim: { startSec: number; endSec: number } | null;
  loopFadeSec: number;
  /** Why rendering is unavailable (no stem, no WebCodecs, …), or null. */
  disabledReason: string | null;
  /** Reports whether the batch is running, so the panel can lock its other controls. */
  onRunningChange: (running: boolean) => void;
}

function formatBytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
}

function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Give the download a moment to start before the blob is released
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const STATUS_STYLE: Record<BatchJobStatus, string> = {
  pending: 'text-[#A1A1AA] bg-white/5 border-white/10',
  rendering: 'text-cyan-200 bg-cyan-500/15 border-cyan-400/40',
  done: 'text-emerald-200 bg-emerald-500/15 border-emerald-400/40',
  failed: 'text-amber-200 bg-amber-500/15 border-amber-400/40',
  cancelled: 'text-[#A1A1AA] bg-white/5 border-white/15',
};

function statusLabel(job: BatchJob): string {
  switch (job.status) {
    case 'pending':
      return 'Pending';
    case 'rendering':
      return `Rendering ${Math.floor(job.progress * 100)}%`;
    case 'done':
      return 'Done';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
  }
}

function jobFrames(job: BatchJob): number {
  return computeClipFrames(job.startSec, job.endSec);
}

const fieldClass =
  'bg-[#09090B] border border-white/12 rounded-md px-2 py-1 text-[11px] text-[#E4E4E7] focus:outline-none focus:border-cyan-400/60 disabled:opacity-50';

/**
 * Queue mode of the offline render panel: quick-add jobs for several formats, pick one output
 * folder, render them one after another with per-job and overall progress.
 */
export const BatchQueueSection: React.FC<BatchQueueSectionProps> = ({
  bridge,
  stem,
  grid,
  trim,
  loopFadeSec,
  disabledReason,
  onRunningChange,
}) => {
  const postProcess = useStudioStore((s) => s.postProcess);
  const setOfflineRenderActive = useStudioStore((s) => s.setOfflineRenderActive);
  const pushToast = useStudioStore((s) => s.pushToast);
  const [jobs, setJobs] = useState<BatchJob[]>([]);
  const [running, setRunning] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [folderName, setFolderName] = useState<string | null>(null);
  const controllerRef = useRef<BatchRunController | null>(null);
  const pickingRef = useRef(false);

  // Closing the dialog mid-batch cancels it (the live preview and playback are restored)
  useEffect(() => () => controllerRef.current?.cancelAll(), []);

  const setRunningBoth = (value: boolean) => {
    setRunning(value);
    onRunningChange(value);
  };

  const updateJob = (id: string, update: Partial<BatchJob>) =>
    setJobs((prev) => prev.map((j) => (j.id === id ? { ...j, ...update } : j)));

  const addQuick = (kind: BatchQuickPresetId) => {
    if (!stem || !trim || running) return;
    if (jobs.length >= BATCH_MAX_JOBS) {
      pushToast('error', `The queue holds at most ${BATCH_MAX_JOBS} jobs.`);
      return;
    }
    const spec = buildQuickJob(kind, {
      trimStartSec: trim.startSec,
      trimEndSec: trim.endSec,
      durationSec: stem.duration,
      grid,
      loopFadeSec,
      colorGrade: postProcess.colorGrade,
      gradeIntensity: postProcess.gradeIntensity,
      overlayEnabled: postProcess.overlay.enabled,
    });
    setJobs((prev) => [...prev, createBatchJob(spec)]);
  };

  const pending = jobs.filter((j) => j.status === 'pending');
  const totalFrames = jobs.reduce((sum, j) => sum + jobFrames(j), 0);
  const doneFrames = jobs.reduce(
    (sum, j) =>
      sum + (j.status === 'done' ? jobFrames(j) : j.status === 'rendering' ? j.progress * jobFrames(j) : 0),
    0
  );
  const settled = jobs.filter((j) => j.status !== 'pending' && j.status !== 'rendering').length;
  const overallPct = totalFrames > 0 ? (doneFrames / totalFrames) * 100 : 0;

  const handleStart = async () => {
    const renderer = bridge.getRenderer();
    const canvas = bridge.getCanvas();
    if (!renderer || !canvas || !stem || running || disabledReason || pickingRef.current) return;
    const queued = jobs.filter((j) => j.status === 'pending');
    if (queued.length === 0) return;

    // The folder / save dialogs must open before any other await (user activation)
    pickingRef.current = true;
    let picked: Awaited<ReturnType<typeof pickBatchOutput>>;
    try {
      picked = await pickBatchOutput(queued);
    } finally {
      pickingRef.current = false;
    }
    if (!picked) return;

    setNote(picked.note);
    setFolderName(picked.target.kind === 'directory' ? picked.target.directory.name : null);
    const controller = new BatchRunController();
    controllerRef.current = controller;
    setRunningBoth(true);
    setOfflineRenderActive(true);
    try {
      const audioBuffer = await studioAudioEngine.getDecodedSourceBuffer();
      if (!audioBuffer) throw new Error('Load a local audio stem before rendering.');
      // One snapshot of the patch for the whole batch: edits made meanwhile do not leak in
      const state = useStudioStore.getState();
      const summary = await runBatchQueue({
        host: {
          renderer,
          canvas,
          pauseLivePreview: bridge.pauseLivePreview,
          resumeLivePreview: bridge.resumeLivePreview,
        },
        audioBuffer,
        patch: {
          scene: SHADER_SCENE_BY_ID[state.shaderId],
          uniforms: state.uniforms,
          modulations: state.modulations,
          postProcess: state.postProcess,
          dspConfig: state.dspConfig,
        },
        jobs: queued,
        grid: grid ? { bpm: grid.bpm, downbeatSec: grid.downbeatSec } : null,
        output: picked.target,
        skipped: picked.skipped,
        controller,
        onJobUpdate: updateJob,
        onMemoryOutput: downloadBlob,
      });
      const parts = [`${summary.done} saved`];
      if (summary.failed) parts.push(`${summary.failed} failed`);
      if (summary.cancelled) parts.push(`${summary.cancelled} cancelled`);
      pushToast(
        summary.failed ? 'error' : summary.done === 0 ? 'info' : 'success',
        `Batch export finished: ${parts.join(', ')}.`
      );
    } catch (err: unknown) {
      pushToast('error', err instanceof Error ? err.message : 'Batch export failed.');
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
      setOfflineRenderActive(false);
      setRunningBoth(false);
    }
  };

  const canStart = !running && !disabledReason && pending.length > 0 && stem !== null;

  return (
    <div className="space-y-3" aria-label="Batch export queue">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-[#E4E4E7]">Batch Queue</h3>
        <span className="text-[11px] text-[#71717A]">
          Ranges start at the trim's Start{grid ? `, in whole bars at ${grid.bpm} BPM` : ''}
        </span>
      </div>

      <div className="grid grid-cols-3 gap-2">
        {(Object.keys(BATCH_QUICK_PRESETS) as BatchQuickPresetId[]).map((kind) => (
          <button
            key={kind}
            type="button"
            onClick={() => addQuick(kind)}
            disabled={running || !stem || !trim}
            aria-label={`Add ${BATCH_QUICK_PRESETS[kind].label} job`}
            className="flex flex-col items-start gap-0.5 px-2.5 py-2 text-left bg-[#09090B] border border-white/10 hover:border-cyan-400/50 rounded-lg transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
          >
            <span className="inline-flex items-center gap-1 text-xs font-medium text-[#E4E4E7]">
              <ListPlus className="w-3.5 h-3.5 text-cyan-300" />
              {BATCH_QUICK_PRESETS[kind].label}
            </span>
            <span className="text-[10px] leading-snug text-[#8A8A93]">{BATCH_QUICK_PRESETS[kind].hint}</span>
          </button>
        ))}
      </div>

      {jobs.length === 0 ? (
        <p className="text-[11px] text-[#71717A] px-3 py-3 bg-[#09090B] border border-dashed border-white/10 rounded-lg text-center">
          Add jobs above. Each keeps its own format, range, loop, grade, overlay and file name.
        </p>
      ) : (
        <ol className="space-y-2 max-h-72 overflow-y-auto pr-1">
          {jobs.map((job, index) => {
            const editable = !running && job.status === 'pending';
            const preset = OFFLINE_RENDER_PRESETS[job.presetId];
            return (
              <li
                key={job.id}
                aria-label={`Job ${index + 1}: ${job.label}`}
                className="px-3 py-2 bg-[#09090B] border border-white/10 rounded-lg space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-xs text-[#E4E4E7]">
                    {index + 1}. {job.label}
                  </span>
                  <span className="flex items-center gap-1.5 shrink-0">
                    <span
                      role="status"
                      aria-label={`Job ${index + 1} status`}
                      className={`px-1.5 py-0.5 text-[10px] font-medium rounded border font-mono tabular-nums ${STATUS_STYLE[job.status]}`}
                    >
                      {statusLabel(job)}
                    </span>
                    {editable && (
                      <button
                        type="button"
                        onClick={() => setJobs((prev) => prev.filter((j) => j.id !== job.id))}
                        aria-label={`Remove job ${index + 1}`}
                        className="p-1 text-[#71717A] hover:text-rose-300"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </span>
                </div>
                <div className="font-mono tabular-nums text-[10px] text-[#8A8A93]">
                  {preset.aspectLabel} {preset.width}×{preset.height} · {job.startSec.toFixed(3)}–{job.endSec.toFixed(3)} s ·{' '}
                  {jobFrames(job)} frames{job.seamlessLoop ? ' · loop' : ''}
                </div>
                {job.status === 'rendering' && (
                  <div className="h-1 w-full bg-white/5 rounded-full overflow-hidden">
                    <div className="h-full bg-cyan-400 origin-left" style={{ transform: `scaleX(${job.progress})` }} />
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={job.filename}
                    disabled={!editable}
                    aria-label={`Job ${index + 1} file name`}
                    onChange={(e) => updateJob(job.id, { filename: e.target.value })}
                    onBlur={(e) => updateJob(job.id, { filename: sanitizeMp4Filename(e.target.value) })}
                    className={`${fieldClass} flex-1 min-w-[10rem] font-mono`}
                  />
                  <select
                    value={job.colorGrade}
                    disabled={!editable}
                    aria-label={`Job ${index + 1} color grade`}
                    onChange={(e) => updateJob(job.id, { colorGrade: e.target.value as ColorGradeId })}
                    className={fieldClass}
                  >
                    {COLOR_GRADE_IDS.map((id) => (
                      <option key={id} value={id}>
                        {COLOR_GRADE_LABELS[id]}
                      </option>
                    ))}
                  </select>
                  <label className="inline-flex items-center gap-1 text-[11px] text-[#A1A1AA]">
                    <input
                      type="checkbox"
                      checked={job.overlayEnabled}
                      disabled={!editable}
                      aria-label={`Job ${index + 1} overlay`}
                      onChange={(e) => updateJob(job.id, { overlayEnabled: e.target.checked })}
                    />
                    Overlay
                  </label>
                </div>
                {job.status === 'done' && job.outputName && (
                  <p className="inline-flex items-center gap-1 text-[10px] text-emerald-300">
                    <CheckCircle2 className="w-3 h-3" />
                    {job.outputName}
                    {job.outputBytes !== null ? ` · ${formatBytes(job.outputBytes)}` : ''}
                  </p>
                )}
                {job.status === 'failed' && job.error && (
                  <p className="inline-flex items-start gap-1 text-[10px] text-amber-300">
                    <TriangleAlert className="w-3 h-3 mt-px shrink-0" />
                    {job.error}
                  </p>
                )}
              </li>
            );
          })}
        </ol>
      )}

      {jobs.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-end justify-between text-[11px]">
            <span className="text-[#A1A1AA]">
              Overall · {settled} / {jobs.length} jobs
              {folderName ? ` · to ${folderName}/` : ''}
            </span>
            <span className="font-mono tabular-nums text-cyan-300">{overallPct.toFixed(1)}%</span>
          </div>
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(overallPct)}
            aria-label="Batch export progress"
            className="h-2 w-full bg-[#09090B] rounded-full overflow-hidden border border-white/8"
          >
            <div className="h-full bg-cyan-400 origin-left" style={{ transform: `scaleX(${overallPct / 100})` }} />
          </div>
          <p className="text-[10px] text-[#71717A]">
            {(totalFrames / OFFLINE_RENDER_FPS).toFixed(1)} s of video in all, rendered at a locked 60 fps.
          </p>
        </div>
      )}

      {note && (
        <p className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">{note}</p>
      )}

      <div className="flex items-center justify-between gap-2 pt-1">
        {running ? (
          <span className="inline-flex items-center gap-1.5 text-xs text-[#A1A1AA]">
            <Loader2 className="w-3.5 h-3.5 animate-spin text-cyan-400" />
            Live preview and playback paused
          </span>
        ) : (
          <button
            type="button"
            onClick={() => setJobs((prev) => prev.filter((j) => j.status === 'pending'))}
            disabled={settled === 0}
            className="text-[11px] text-[#8A8A93] hover:text-white disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Clear finished
          </button>
        )}
        <div className="flex items-center gap-2">
          {running ? (
            <>
              <button
                type="button"
                onClick={() => controllerRef.current?.cancelCurrent()}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white/10 hover:bg-white/15 text-white rounded-lg"
              >
                <CircleSlash className="w-3.5 h-3.5" />
                Cancel Current
              </button>
              <button
                type="button"
                onClick={() => controllerRef.current?.cancelAll()}
                className="px-3 py-2 text-xs font-medium bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 border border-rose-500/40 rounded-lg"
              >
                Cancel All
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={handleStart}
              disabled={!canStart}
              title={disabledReason ?? undefined}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-cyan-500 hover:bg-cyan-400 disabled:bg-white/10 disabled:text-[#71717A] disabled:cursor-not-allowed text-[#09090B] rounded-lg transition-colors whitespace-nowrap"
            >
              <FolderOutput className="w-3.5 h-3.5" />
              Render Queue ({pending.length}){isDirectoryPickerSupported() ? '…' : ''}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
