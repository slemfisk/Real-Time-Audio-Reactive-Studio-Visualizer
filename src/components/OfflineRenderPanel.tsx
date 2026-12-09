import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Clapperboard,
  Download,
  HardDrive,
  Loader2,
  MemoryStick,
  TriangleAlert,
  Upload,
} from 'lucide-react';
import { studioAudioEngine } from '../audio/audioEngine';
import {
  BEAT_GRID_MIN_CONFIDENCE,
  analyzeBeatGrid,
  buildBeatGrid,
  type BeatGridAnalysis,
} from '../audio/beatGrid';
import {
  LARGE_IN_MEMORY_RENDER_BYTES,
  OFFLINE_AUDIO_BITRATE,
  OFFLINE_RENDER_FPS,
  OFFLINE_RENDER_BITRATES_MBPS,
  OFFLINE_RENDER_PRESETS,
  OFFLINE_RENDER_PRESET_IDS,
  buildOfflineRenderFilename,
  checkOfflineEncoderSupport,
  resolveOfflineRenderPreset,
  computeClipFrames,
  computeLoopFadeFrames,
  discardEmptyOutputFile,
  estimateOfflineRenderBytes,
  isAbortError,
  isDirectToDiskSupported,
  isOfflineRenderSupported,
  pickOfflineRenderFile,
  renderOfflineVideo,
  type OfflineClipOptions,
  type OfflineEncoderSupport,
  type OfflineRenderDestination,
  type OfflineRenderQuality,
  type OfflineRenderPresetId,
  type OfflineRenderProgress,
  type OfflineRenderResult,
} from '../export/offlineVideoRenderer';
import { useStudioStore } from '../store/studioStore';
import type { AudioSourceType } from '../types/studio';
import type { StudioWebGLRenderer } from '../webgl/renderer';
import { SHADER_SCENE_BY_ID } from '../webgl/shaders';
import { describeGradeAndOverlay } from './GradeOverlayControls';
import { BatchQueueSection } from './BatchQueueSection';
import {
  OfflineTrimSection,
  TrimScrubber,
  computeSpotifyCanvasRange,
  formatTimecode,
  type TempoState,
  type TrimSeconds,
} from './OfflineTrimControls';

/** What the offline renderer needs from the workspace that owns the canvas and live loop. */
export interface OfflineRenderBridge {
  getRenderer: () => StudioWebGLRenderer | null;
  getCanvas: () => HTMLCanvasElement | null;
  pauseLivePreview: () => void;
  resumeLivePreview: () => void;
}

type PanelStatus = 'idle' | 'running' | 'done' | 'cancelled' | 'error';
type OutputMode = 'disk' | 'memory';

function formatBytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
}

function formatClock(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function triggerDownload(url: string, filename: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function getDisabledReason(
  supported: boolean,
  hasRenderer: boolean,
  sourceReady: boolean,
  sourceType: AudioSourceType,
  decoded: boolean
): string | null {
  if (!supported) {
    return 'Offline rendering needs WebCodecs (VideoEncoder / AudioEncoder). Use a current Chrome or Edge.';
  }
  if (!hasRenderer) return 'WebGL2 is unavailable, so there is no pipeline to render.';
  if (sourceReady) return decoded ? null : 'Decoding the stem…';
  if (sourceType === 'live') {
    return 'Live Input has no fixed timeline, so it cannot be rendered offline. Load a local stem (WAV, FLAC, MP3, OGG or M4A) in Audio Routing.';
  }
  return 'Offline rendering steps through a decoded audio file. Load a local stem (WAV, FLAC, MP3, OGG or M4A) in Audio Routing.';
}

const PHASE_LABEL: Record<OfflineRenderProgress['phase'], string> = {
  preparing: 'Decoding stem & probing encoders…',
  rendering: 'Rendering frames',
  finalizing: 'Flushing encoders & finalizing MP4…',
};

const OutputModeBadge: React.FC<{ mode: OutputMode }> = ({ mode }) =>
  mode === 'disk' ? (
    <span
      title="Encoded video is written straight to the file you choose, so memory use stays flat however long the track is."
      className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-300 border border-emerald-500/25 whitespace-nowrap"
    >
      <HardDrive className="w-3 h-3" />
      Direct to Disk
    </span>
  ) : (
    <span
      title="The MP4 is assembled in memory and downloaded when the render finishes."
      className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium bg-white/5 text-[#A1A1AA] border border-white/10 whitespace-nowrap"
    >
      <MemoryStick className="w-3 h-3" />
      In-Memory Fallback
    </span>
  );

/** A small outline of the frame shape, 24 px on its long side. */
const AspectGlyph: React.FC<{ width: number; height: number }> = ({ width, height }) => {
  const scale = 24 / Math.max(width, height);
  return (
    <span className="flex items-center justify-center w-7 h-7" aria-hidden="true">
      <span
        className="block rounded-[3px] border-[1.5px] border-current"
        style={{ width: Math.round(width * scale), height: Math.round(height * scale) }}
      />
    </span>
  );
};

const PresetSelector: React.FC<{
  value: OfflineRenderPresetId;
  onChange: (id: OfflineRenderPresetId) => void;
  disabled: boolean;
}> = ({ value, onChange, disabled }) => (
  <div role="group" aria-label="Export format" className="grid grid-cols-3 gap-2">
    {OFFLINE_RENDER_PRESET_IDS.map((id) => {
      const preset = OFFLINE_RENDER_PRESETS[id];
      const selected = id === value;
      return (
        <button
          key={id}
          type="button"
          aria-pressed={selected}
          disabled={disabled}
          onClick={() => onChange(id)}
          title={`${preset.name} · ${preset.usage}`}
          className={`flex flex-col items-center gap-0.5 px-2 pt-2 pb-2.5 rounded-lg border text-center transition-colors disabled:cursor-not-allowed ${
            selected
              ? 'bg-cyan-500/10 border-cyan-400/60 text-cyan-200'
              : 'bg-[#09090B] border-white/10 text-[#A1A1AA] hover:border-white/25 hover:text-white disabled:hover:border-white/10 disabled:hover:text-[#A1A1AA]'
          } ${disabled && !selected ? 'opacity-45' : ''}`}
        >
          <AspectGlyph width={preset.width} height={preset.height} />
          <span className="text-sm font-semibold leading-tight">{preset.aspectLabel}</span>
          <span className="font-mono tabular-nums text-[11px] leading-tight">
            {preset.width}×{preset.height}
          </span>
          <span className="text-[10px] leading-snug text-[#8A8A93]">{preset.usage}</span>
        </button>
      );
    })}
  </div>
);

/** On/off switch for the live preview frame guide, styled like the studio's other toggles. */
const FrameGuideToggle: React.FC<{
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled: boolean;
  aspectLabel: string;
}> = ({ checked, onChange, disabled, aspectLabel }) => (
  <div className="flex items-center justify-between gap-3 px-3 py-2.5 bg-[#09090B] border border-white/8 rounded-lg">
    <div className="min-w-0">
      <div id="frame-guide-label" className="text-xs font-medium text-[#E4E4E7]">
        Show Frame Guide
      </div>
      <p className="mt-0.5 text-[11px] leading-snug text-[#8A8A93]">
        Previews the {aspectLabel} framing on the live canvas, with dark bars outside it. Stays on
        after you close this dialog, so you can frame the patch before rendering.
      </p>
    </div>
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby="frame-guide-label"
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 disabled:cursor-not-allowed disabled:opacity-45 ${
        checked
          ? 'bg-cyan-500/15 border-cyan-400/50 text-cyan-200'
          : 'bg-[#09090B] border-white/12 text-[#8A8A93] hover:text-white disabled:hover:text-[#8A8A93]'
      }`}
    >
      {checked ? 'On' : 'Off'}
    </button>
  </div>
);

/** Pre-flight state of the requested size: null while the encoder probe runs. */
type EncoderCheck = OfflineEncoderSupport | null;

const QualitySelector: React.FC<{
  presetId: OfflineRenderPresetId;
  quality: OfflineRenderQuality;
  onChange: (patch: Partial<OfflineRenderQuality>) => void;
  check: EncoderCheck;
  disabled: boolean;
}> = ({ presetId, quality, onChange, check, disabled }) => {
  const base = OFFLINE_RENDER_PRESETS[presetId];
  const options: ReadonlyArray<{ id: OfflineRenderQuality['resolution']; label: string; size: string }> = [
    { id: '1080p', label: '1080p (Standard)', size: `${base.width}×${base.height}` },
    { id: '4k', label: '4K UHD', size: `${base.width * 2}×${base.height * 2}` },
  ];
  const segment = (active: boolean) =>
    `rounded-lg border text-center transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
      active
        ? 'bg-cyan-500/10 border-cyan-400/60 text-cyan-200'
        : 'bg-[#09090B] border-white/10 text-[#A1A1AA] hover:border-white/25 hover:text-white'
    }`;
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-[1fr_auto] gap-2">
        <div role="group" aria-label="Export resolution" className="grid grid-cols-2 gap-2">
          {options.map((o) => (
            <button
              key={o.id}
              type="button"
              aria-pressed={quality.resolution === o.id}
              disabled={disabled}
              onClick={() => onChange({ resolution: o.id })}
              className={`px-2 py-1.5 ${segment(quality.resolution === o.id)}`}
            >
              <span className="block text-xs font-semibold leading-tight">{o.label}</span>
              <span className="block font-mono tabular-nums text-[10px] leading-tight text-[#8A8A93]">{o.size}</span>
            </button>
          ))}
        </div>
        <div role="group" aria-label="Video bitrate" className="grid grid-cols-3 gap-1">
          {OFFLINE_RENDER_BITRATES_MBPS.map((mbps) => (
            <button
              key={mbps}
              type="button"
              aria-pressed={quality.bitrateMbps === mbps}
              disabled={disabled}
              onClick={() => onChange({ bitrateMbps: mbps })}
              className={`px-2 ${segment(quality.bitrateMbps === mbps)}`}
            >
              <span className="block font-mono tabular-nums text-xs font-semibold leading-tight">{mbps}</span>
              <span className="block text-[10px] leading-tight text-[#8A8A93]">Mbps</span>
            </button>
          ))}
        </div>
      </div>
      {quality.resolution === '4k' &&
        (check === null ? (
          <p className="flex items-center gap-1.5 text-[11px] text-[#8A8A93]" role="status">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            Checking 4K encoder support…
          </p>
        ) : check.supported ? (
          <p className="flex items-center gap-1.5 text-[11px] text-emerald-300" role="status">
            <CheckCircle2 className="w-3.5 h-3.5" />
            4K encoder ready · {check.codec} · {check.acceleration === 'prefer-hardware' ? 'hardware' : 'software'}
          </p>
        ) : (
          <div
            role="alert"
            className="flex items-start gap-2 px-3 py-2 text-[11px] leading-snug text-amber-200 bg-amber-500/10 border border-amber-400/30 rounded-lg"
          >
            <TriangleAlert className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-300" />
            <span>
              This browser or GPU can't encode the 4K profile. {check.reason} Renders fall back to 1080p at the
              same bitrate.
            </span>
          </div>
        ))}
    </div>
  );
};

export const OfflineRenderPanel: React.FC<{ bridge: OfflineRenderBridge }> = ({ bridge }) => {
  const uploadedTrackName = useStudioStore((s) => s.uploadedTrackName);
  const postProcess = useStudioStore((s) => s.postProcess);
  const hasOverlayLogo = useStudioStore((s) => s.overlayLogo !== null);
  const gradeSummary = describeGradeAndOverlay(postProcess, hasOverlayLogo);
  const setOfflineRenderActive = useStudioStore((s) => s.setOfflineRenderActive);
  const setActiveModal = useStudioStore((s) => s.setActiveModal);
  const pushToast = useStudioStore((s) => s.pushToast);
  const presetId = useStudioStore((s) => s.offlineRenderPresetId);
  const setPresetId = useStudioStore((s) => s.setOfflineRenderPresetId);
  const showFrameGuide = useStudioStore((s) => s.showFrameGuide);
  const setShowFrameGuide = useStudioStore((s) => s.setShowFrameGuide);
  const storedTrim = useStudioStore((s) => s.offlineTrim);
  const setStoredTrim = useStudioStore((s) => s.setOfflineTrim);
  const storedOverride = useStudioStore((s) => s.offlineBeatOverride);
  const setBeatOverride = useStudioStore((s) => s.setOfflineBeatOverride);
  const snapPreference = useStudioStore((s) => s.offlineSnapToBar);
  const setSnapPreference = useStudioStore((s) => s.setOfflineSnapToBar);
  const seamlessLoop = useStudioStore((s) => s.offlineSeamlessLoop);
  const setSeamlessLoop = useStudioStore((s) => s.setOfflineSeamlessLoop);
  const loopFadeSec = useStudioStore((s) => s.offlineLoopFadeSec);
  const setLoopFadeSec = useStudioStore((s) => s.setOfflineLoopFadeSec);
  const quality = useStudioStore((s) => s.offlineRenderQuality);
  const setQuality = useStudioStore((s) => s.setOfflineRenderQuality);
  const requestedPreset = resolveOfflineRenderPreset(presetId, quality);

  // Encoder pre-flight for the requested size and bitrate (re-run when either changes)
  const checkKey = `${requestedPreset.width}x${requestedPreset.height}@${requestedPreset.videoBitrate}`;
  const [encoderCheck, setEncoderCheck] = useState<{ key: string; result: EncoderCheck }>({ key: '', result: null });
  useEffect(() => {
    let stale = false;
    const canvas = bridge.getCanvas();
    const gl = canvas ? (canvas.getContext('webgl2') as WebGL2RenderingContext | null) : null;
    void checkOfflineEncoderSupport(requestedPreset, gl).then((result) => {
      if (!stale) setEncoderCheck({ key: checkKey, result });
    });
    return () => {
      stale = true;
    };
    // requestedPreset is fully described by checkKey
  }, [checkKey, bridge]);
  const check: EncoderCheck = encoderCheck.key === checkKey ? encoderCheck.result : null;
  const uhdChecking = quality.resolution === '4k' && check === null;
  const uhdFallback = quality.resolution === '4k' && check !== null && !check.supported;
  // What a render started now encodes: 4K, or 1080p when the 4K profile is unsupported here
  const preset = uhdFallback ? resolveOfflineRenderPreset(presetId, { ...quality, resolution: '1080p' }) : requestedPreset;

  const [sourceReady, setSourceReady] = useState(() =>
    studioAudioEngine.hasOfflineRenderableSource()
  );
  const [sourceType, setSourceType] = useState<AudioSourceType>(() =>
    studioAudioEngine.getSourceType()
  );
  const [sourceDuration, setSourceDuration] = useState<number | null>(() =>
    studioAudioEngine.getSourceDurationSeconds()
  );
  const [status, setStatus] = useState<PanelStatus>('idle');
  const [progress, setProgress] = useState<OfflineRenderProgress | null>(null);
  const [result, setResult] = useState<OfflineRenderResult | null>(null);
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Output of the current / last render: its format, the mode, the file name on disk, and any
  // fallback note
  const [activeOutput, setActiveOutput] = useState<{
    presetId: OfflineRenderPresetId;
    mode: OutputMode;
    filename: string | null;
    note: string | null;
  } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const pickingRef = useRef(false);
  const mountedRef = useRef(true);
  // The decoded stem and its one-time beat analysis (cached per AudioBuffer, never in rAF)
  const [stem, setStem] = useState<AudioBuffer | null>(null);
  const [analysis, setAnalysis] = useState<BeatGridAnalysis | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  // Clip of the current render, frozen at its start, for the locked view and its playhead
  const [renderClip, setRenderClip] = useState<{ trim: TrimSeconds; label: string } | null>(null);
  // Single render, or the multi-format batch queue
  const [mode, setMode] = useState<'single' | 'queue'>('single');
  const [batchRunning, setBatchRunning] = useState(false);

  useEffect(() => {
    const sync = () => {
      setSourceReady(studioAudioEngine.hasOfflineRenderableSource());
      setSourceType(studioAudioEngine.getSourceType());
      setSourceDuration(studioAudioEngine.getSourceDurationSeconds());
    };
    sync();
    return studioAudioEngine.subscribeState(sync);
  }, []);

  // Decode the stem (once; the render reuses it) and analyse its beat grid off the frame loop
  useEffect(() => {
    if (!sourceReady) {
      setStem(null);
      setAnalysis(null);
      setAnalysisError(null);
      return;
    }
    let stale = false;
    studioAudioEngine
      .getDecodedSourceBuffer()
      .then((buffer) => {
        if (stale) return null;
        setStem((prev) => (prev === buffer ? prev : buffer));
        if (!buffer) return null;
        setAnalysis((prev) => (prev && prev.durationSec === buffer.duration ? prev : null));
        setAnalysisError(null);
        return analyzeBeatGrid(buffer);
      })
      .then((result) => {
        if (!stale && result) setAnalysis(result);
      })
      .catch((err: unknown) => {
        if (stale) return;
        setAnalysisError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      stale = true;
    };
  }, [sourceReady, sourceDuration, uploadedTrackName]);

  // Never leave a render running without its UI: cancelling restores the live preview
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    };
  }, [downloadUrl]);

  const running = status === 'running';
  const disabledReason = getDisabledReason(
    isOfflineRenderSupported(),
    bridge.getRenderer() !== null,
    sourceReady,
    sourceType,
    stem !== null
  );
  const startBlockedReason = disabledReason ?? (uhdChecking ? 'Checking 4K encoder support…' : null);
  const directToDisk = isDirectToDiskSupported();

  // Trim and tempo state belongs to one stem: a different stem starts from its full length
  const stemKey = stem ? `${uploadedTrackName ?? 'stem'}|${stem.length}|${stem.sampleRate}` : null;
  const stemDuration = stem ? stem.duration : 0;
  const trim: TrimSeconds | null = stem
    ? storedTrim && storedTrim.key === stemKey
      ? { startSec: storedTrim.startSec, endSec: storedTrim.endSec }
      : { startSec: 0, endSec: stemDuration }
    : null;
  const override = storedOverride && storedOverride.key === stemKey ? storedOverride : null;
  const analysisReady = analysis !== null && stem !== null && analysis.durationSec === stem.duration;
  const tempo: TempoState = {
    bpm: override ? override.bpm : analysisReady ? analysis.bpm : null,
    downbeatSec: override ? override.downbeatSec : analysisReady ? analysis.firstDownbeatSec : 0,
    confidence: analysisReady ? analysis.confidence : null,
    trusted: override !== null || (analysisReady && analysis.confidence >= BEAT_GRID_MIN_CONFIDENCE),
    overridden: override !== null,
    analyzing: stem !== null && !analysisReady && analysisError === null,
    error: analysisError,
  };
  const grid = useMemo(
    () =>
      tempo.trusted && tempo.bpm !== null && stem
        ? buildBeatGrid(tempo.bpm, tempo.downbeatSec, stem.duration, tempo.confidence ?? 1)
        : null,
    [tempo.trusted, tempo.bpm, tempo.downbeatSec, tempo.confidence, stem]
  );
  // On by default when the grid is trusted; the user's choice wins after that
  const snapToBar = grid !== null && (snapPreference ?? true);

  // A new stem starts with Snap following its own grid again
  const lastStemKey = useRef<string | null>(null);
  useEffect(() => {
    if (stemKey && lastStemKey.current && lastStemKey.current !== stemKey) setSnapPreference(null);
    if (stemKey) lastStemKey.current = stemKey;
  }, [stemKey, setSnapPreference]);

  const clipFrames = trim ? computeClipFrames(trim.startSec, trim.endSec) : null;
  const loopActive =
    seamlessLoop && clipFrames !== null && computeLoopFadeFrames(loopFadeSec, clipFrames) > 0;
  const filenameBpm = grid ? grid.bpm : null;
  const plannedFilename =
    clipFrames !== null
      ? buildOfflineRenderFilename(preset, {
          durationSec: clipFrames / OFFLINE_RENDER_FPS,
          bpm: filenameBpm,
          loop: loopActive,
        })
      : null;

  // Estimates follow the trimmed clip
  const estimatedFrames =
    clipFrames ?? (sourceDuration !== null ? Math.ceil(sourceDuration * OFFLINE_RENDER_FPS) : null);
  const estimatedBytes =
    estimatedFrames !== null
      ? estimateOfflineRenderBytes(estimatedFrames / OFFLINE_RENDER_FPS, preset.videoBitrate)
      : null;
  const largeInMemoryRender =
    !directToDisk && estimatedBytes !== null && estimatedBytes > LARGE_IN_MEMORY_RENDER_BYTES;

  const updateTrim = (next: TrimSeconds) => {
    if (stemKey) setStoredTrim({ key: stemKey, ...next });
  };

  const handleSpotifyCanvas = () => {
    if (!trim || !stemKey) return;
    setPresetId('9x16');
    setSeamlessLoop(true);
    const range = computeSpotifyCanvasRange(trim.startSec, stemDuration, grid, snapToBar);
    updateTrim({ startSec: range.startSec, endSec: range.endSec });
    const frames = computeClipFrames(range.startSec, range.endSec);
    pushToast(
      'success',
      range.bars !== null && grid
        ? `Spotify Canvas: ${range.bars} bar${range.bars === 1 ? '' : 's'} at ${grid.bpm} BPM = ${(
            frames / OFFLINE_RENDER_FPS
          ).toFixed(3)} s (${frames} frames), 9:16, Seamless Loop on.`
        : `Spotify Canvas: ${(frames / OFFLINE_RENDER_FPS).toFixed(3)} s (${frames} frames), 9:16, Seamless Loop on.`
    );
  };

  const handleStart = async () => {
    const renderer = bridge.getRenderer();
    const canvas = bridge.getCanvas();
    if (!renderer || !canvas || running || startBlockedReason || pickingRef.current) return;

    if (!trim || !stem) return;

    // The format and clip are fixed at click time: their controls are locked until this render ends
    const renderPreset = preset;
    const fallbackNote =
      uhdFallback && check
        ? `4K is not available here (${check.reason?.replace(/\.$/, '') ?? 'encoder refused'}), so this render is 1080p.`
        : null;
    const clip: OfflineClipOptions = {
      startSec: trim.startSec,
      endSec: trim.endSec,
      seamlessLoop,
      loopFadeSec,
      bpm: filenameBpm,
      downbeatSec: grid ? grid.downbeatSec : null,
    };
    const frames = computeClipFrames(clip.startSec, clip.endSec);
    const suggestedName = buildOfflineRenderFilename(renderPreset, {
      durationSec: frames / OFFLINE_RENDER_FPS,
      bpm: clip.bpm,
      loop: seamlessLoop && computeLoopFadeFrames(loopFadeSec, frames) > 0,
    });
    // The save dialog must open before the first await, while the click's user activation lasts
    const picking = directToDisk ? pickOfflineRenderFile(suggestedName) : null;
    let destination: OfflineRenderDestination = { kind: 'memory' };
    let note: string | null = fallbackNote;
    if (picking) {
      pickingRef.current = true;
      try {
        destination = { kind: 'disk', handle: await picking };
      } catch (err: unknown) {
        // Dismissing the dialog backs out cleanly: nothing has been muted, started or written
        if (isAbortError(err)) return;
        const reason = (err instanceof Error ? err.message : String(err)).replace(/\.$/, '');
        note = `${fallbackNote ? `${fallbackNote} ` : ''}The save dialog could not open (${reason}), so this render is kept in memory and downloaded when it finishes.`;
      } finally {
        pickingRef.current = false;
      }
      if (!mountedRef.current) {
        if (destination.kind === 'disk') void discardEmptyOutputFile(destination.handle);
        return;
      }
    }

    setError(null);
    setResult(null);
    setProgress(null);
    setActiveOutput({
      presetId: renderPreset.id,
      mode: destination.kind,
      filename: destination.kind === 'disk' ? destination.handle.name : null,
      note,
    });
    if (downloadUrl) {
      URL.revokeObjectURL(downloadUrl);
      setDownloadUrl(null);
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setRenderClip({
      trim: { startSec: clip.startSec, endSec: clip.endSec },
      label: `${formatTimecode(clip.startSec)} → ${formatTimecode(clip.endSec)} · ${(
        frames / OFFLINE_RENDER_FPS
      ).toFixed(3)} s${clip.bpm !== null ? ` · ${clip.bpm} BPM` : ''}${
        seamlessLoop ? ` · Seamless Loop ${loopFadeSec.toFixed(2)} s` : ''
      }`,
    });
    setStatus('running');
    setOfflineRenderActive(true);
    let saved = false;

    try {
      const audioBuffer = await studioAudioEngine.getDecodedSourceBuffer();
      if (!audioBuffer) {
        throw new Error('Load a local audio stem in Audio Routing before rendering offline.');
      }
      if (controller.signal.aborted) throw new DOMException('Cancelled', 'AbortError');

      // Snapshot the patch: the render is reproducible even if the store changes meanwhile
      const state = useStudioStore.getState();
      const rendered = await renderOfflineVideo(
        {
          renderer,
          canvas,
          pauseLivePreview: bridge.pauseLivePreview,
          resumeLivePreview: bridge.resumeLivePreview,
        },
        audioBuffer,
        {
          scene: SHADER_SCENE_BY_ID[state.shaderId],
          uniforms: state.uniforms,
          modulations: state.modulations,
          postProcess: state.postProcess,
          dspConfig: state.dspConfig,
        },
        renderPreset,
        clip,
        destination,
        setProgress,
        controller.signal
      );
      saved = true;

      const { output } = rendered;
      setResult(rendered);
      setStatus('done');
      const summary = `${renderPreset.aspectLabel} ${renderPreset.width}×${renderPreset.height}, ${
        rendered.totalFrames
      } frames (${rendered.durationSeconds.toFixed(3)} s${
        rendered.clip.seamlessLoop ? ', seamless loop' : ''
      }) @ 60 fps in ${formatClock(rendered.wallSeconds * 1000)}${fallbackNote ? `. ${fallbackNote.replace(/\.$/, '')}` : ''}`;
      if (output.kind === 'memory') {
        const url = URL.createObjectURL(output.blob);
        setDownloadUrl(url);
        triggerDownload(url, output.filename);
        pushToast('success', `Offline render complete: ${summary}.`);
      } else {
        pushToast('success', `Saved ${output.filename} (${formatBytes(output.bytes)}): ${summary}.`);
      }
    } catch (err: unknown) {
      if (controller.signal.aborted || isAbortError(err)) {
        setStatus('cancelled');
      } else {
        const msg = err instanceof Error ? err.message : 'Offline render failed.';
        setError(msg);
        setStatus('error');
        pushToast('error', msg);
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setOfflineRenderActive(false);
      // The partial file was already aborted; this drops the empty file the dialog created
      if (!saved && destination.kind === 'disk') void discardEmptyOutputFile(destination.handle);
    }
  };

  const handleCancel = () => {
    abortRef.current?.abort();
  };

  if (running) {
    const p = progress;
    const pct = p ? Math.min(100, p.ratio * 100) : 0;
    const realtimeFactor = p && p.renderFps > 0 ? p.renderFps / OFFLINE_RENDER_FPS : 0;
    return (
      <div className="space-y-5" aria-live="polite">
        {/* Shown locked, so the format being rendered stays visible */}
        <PresetSelector
          value={activeOutput?.presetId ?? presetId}
          onChange={setPresetId}
          disabled
        />

        {renderClip && stem && (
          <div className="space-y-1.5">
            <TrimScrubber
              duration={stem.duration}
              waveform={analysisReady ? analysis.waveform : null}
              trim={renderClip.trim}
              grid={grid}
              snapToBar={false}
              disabled
              onChange={() => {}}
              playheadSec={
                p && p.phase !== 'preparing'
                  ? renderClip.trim.startSec + p.frame / OFFLINE_RENDER_FPS
                  : null
              }
            />
            <p className="font-mono tabular-nums text-[11px] text-[#A1A1AA]">Clip {renderClip.label}</p>
          </div>
        )}

        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-sm font-medium text-[#E4E4E7] min-w-0">
            <Loader2 className="w-4 h-4 text-cyan-400 animate-spin shrink-0" />
            <span>{p ? PHASE_LABEL[p.phase] : PHASE_LABEL.preparing}</span>
          </div>
          {activeOutput && <OutputModeBadge mode={activeOutput.mode} />}
        </div>

        <div className="space-y-2">
          <div className="flex items-end justify-between">
            <span className="font-mono tabular-nums text-sm text-[#F4F4F6]">
              Frame {p ? p.frame.toLocaleString() : 0} / {p ? p.totalFrames.toLocaleString() : '…'}
            </span>
            <span className="font-mono tabular-nums text-lg font-semibold text-cyan-300">
              {pct.toFixed(1)}%
            </span>
          </div>
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(pct)}
            aria-label="Offline render progress"
            className="h-2 w-full bg-[#09090B] rounded-full overflow-hidden border border-white/8"
          >
            <div
              className="h-full bg-cyan-400 origin-left"
              style={{ transform: `scaleX(${pct / 100})` }}
            />
          </div>
        </div>

        <dl className="grid grid-cols-3 gap-3 text-xs">
          <div className="px-3 py-2 bg-[#09090B] border border-white/8 rounded-lg">
            <dt className="text-[#8A8A93]">Elapsed</dt>
            <dd className="mt-0.5 font-mono tabular-nums text-[#F4F4F6]">
              {formatClock(p ? p.elapsedMs : 0)}
            </dd>
          </div>
          <div className="px-3 py-2 bg-[#09090B] border border-white/8 rounded-lg">
            <dt className="text-[#8A8A93]">Remaining</dt>
            <dd className="mt-0.5 font-mono tabular-nums text-[#F4F4F6]">
              {p && p.etaMs !== null ? `~${formatClock(p.etaMs)}` : 'Estimating…'}
            </dd>
          </div>
          <div className="px-3 py-2 bg-[#09090B] border border-white/8 rounded-lg">
            <dt className="text-[#8A8A93]">Speed</dt>
            <dd className="mt-0.5 font-mono tabular-nums text-[#F4F4F6]">
              {p && p.renderFps > 0
                ? `${p.renderFps.toFixed(1)} fps · ${realtimeFactor.toFixed(2)}×`
                : '—'}
            </dd>
          </div>
        </dl>

        {activeOutput?.note && (
          <p className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
            {activeOutput.note}
          </p>
        )}

        {p?.note && (
          <p className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
            {p.note}
          </p>
        )}

        <p className="text-[11px] text-[#8A8A93] leading-relaxed">
          Live preview and playback are paused. Every frame is rendered and encoded at a locked 60 fps, so a slow GPU only makes the export take longer.
          {activeOutput?.filename &&
            ` Frames are written to ${activeOutput.filename} as they encode; cancelling discards the unfinished file.`}
        </p>

        <div className="flex justify-end">
          <button
            type="button"
            onClick={handleCancel}
            className="px-4 py-2 text-xs font-medium bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 border border-rose-500/40 rounded-lg transition-colors"
          >
            Cancel Render
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <p className="text-xs text-[#8A8A93] leading-relaxed">
        Steps through the decoded stem one frame at a time and encodes every frame with WebCodecs, so exports never drop frames, even on heavy raymarched scenes. Audio reactivity is computed from the file itself, so the same patch always renders the same video.
      </p>

      <div role="tablist" aria-label="Offline render mode" className="grid grid-cols-2 gap-1 p-1 bg-[#09090B] border border-white/8 rounded-lg">
        {(['single', 'queue'] as const).map((m) => (
          <button
            key={m}
            type="button"
            role="tab"
            aria-selected={mode === m}
            disabled={batchRunning}
            onClick={() => setMode(m)}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors disabled:cursor-not-allowed ${
              mode === m ? 'bg-white/10 text-white' : 'text-[#8A8A93] hover:text-white'
            }`}
          >
            {m === 'single' ? 'Single Render' : 'Batch Queue'}
          </button>
        ))}
      </div>

      {mode === 'single' && (
        <div className="space-y-2">
          <PresetSelector value={presetId} onChange={setPresetId} disabled={false} />
          <QualitySelector
            presetId={presetId}
            quality={quality}
            onChange={setQuality}
            check={check}
            disabled={batchRunning}
          />
          <FrameGuideToggle
            checked={showFrameGuide}
            onChange={setShowFrameGuide}
            disabled={false}
            aspectLabel={preset.aspectLabel}
          />
        </div>
      )}

      {sourceReady && trim && stem && (
        <OfflineTrimSection
          duration={stem.duration}
          waveform={analysisReady ? analysis.waveform : null}
          trim={trim}
          grid={grid}
          tempo={tempo}
          snapToBar={snapToBar}
          seamlessLoop={seamlessLoop}
          loopFadeSec={loopFadeSec}
          locked={batchRunning}
          playheadSec={null}
          onTrimChange={updateTrim}
          onSnapChange={(snap) => setSnapPreference(snap)}
          onTempoChange={(bpm, downbeatSec) => {
            if (stemKey) setBeatOverride({ key: stemKey, bpm, downbeatSec });
          }}
          onTempoReset={() => setBeatOverride(null)}
          onSeamlessLoopChange={setSeamlessLoop}
          onLoopFadeChange={setLoopFadeSec}
          onSpotifyCanvas={handleSpotifyCanvas}
        />
      )}

      {/* Stays mounted in single mode too, so the queue survives switching tabs */}
      <div hidden={mode !== 'queue'}>
        <BatchQueueSection
          bridge={bridge}
          stem={stem}
          grid={grid}
          trim={trim}
          loopFadeSec={loopFadeSec}
          disabledReason={disabledReason}
          onRunningChange={setBatchRunning}
        />
      </div>

      {mode === 'single' && (
        <>
          <dl className="grid grid-cols-3 gap-3 text-xs">
            <div className="px-3 py-2 bg-[#09090B] border border-white/8 rounded-lg">
              <dt className="text-[#8A8A93]">Video</dt>
              <dd className="mt-0.5 font-mono tabular-nums text-[#F4F4F6]">
                {preset.width}×{preset.height} · 60.00 fps
              </dd>
            </div>
            <div className="px-3 py-2 bg-[#09090B] border border-white/8 rounded-lg">
              <dt className="text-[#8A8A93]">Codec</dt>
              <dd className="mt-0.5 font-mono tabular-nums text-[#F4F4F6]">
                H.264 · {preset.videoBitrate / 1_000_000} Mbps
              </dd>
            </div>
            <div className="px-3 py-2 bg-[#09090B] border border-white/8 rounded-lg">
              <dt className="text-[#8A8A93]">Audio</dt>
              <dd className="mt-0.5 font-mono tabular-nums text-[#F4F4F6]">
                AAC · {OFFLINE_AUDIO_BITRATE / 1000} kbps
              </dd>
            </div>
          </dl>

          <dl
            className="grid grid-cols-2 gap-3 text-xs"
            title="Set in Inspector → Grading. Baked into the export exactly as previewed."
          >
            <div className="px-3 py-2 bg-[#09090B] border border-white/8 rounded-lg min-w-0">
              <dt className="text-[#8A8A93]">Color Grade</dt>
              <dd className="mt-0.5 truncate text-[#F4F4F6]">{gradeSummary.grade}</dd>
            </div>
            <div className="px-3 py-2 bg-[#09090B] border border-white/8 rounded-lg min-w-0">
              <dt className="text-[#8A8A93]">Overlay</dt>
              <dd className="mt-0.5 truncate text-[#F4F4F6]" title={gradeSummary.overlay}>
                {gradeSummary.overlay}
              </dd>
            </div>
          </dl>

          {sourceReady ? (
            <div className="flex items-center justify-between gap-3 px-3 py-2.5 bg-[#09090B] border border-white/10 rounded-lg text-xs">
              <span className="min-w-0">
                <span className="block truncate text-[#E4E4E7]">{uploadedTrackName || 'Local stem'}</span>
                {plannedFilename && (
                  <span className="block truncate font-mono text-[10px] text-[#71717A]" title="File name">
                    {plannedFilename}
                  </span>
                )}
              </span>
              <span className="font-mono tabular-nums text-[#A1A1AA] whitespace-nowrap shrink-0 text-right">
                {estimatedFrames !== null
                  ? `${(estimatedFrames / OFFLINE_RENDER_FPS).toFixed(3)} s · ${estimatedFrames.toLocaleString()} frames`
                  : sourceDuration !== null
                  ? formatClock(sourceDuration * 1000)
                  : '—'}
                {estimatedBytes !== null && (
                  <span className="block text-[10px] text-[#71717A]">~{formatBytes(estimatedBytes)}</span>
                )}
              </span>
            </div>
          ) : (
            <div
              id="offline-render-disabled-reason"
              className="flex items-start justify-between gap-3 px-3 py-2.5 bg-amber-500/10 border border-amber-500/30 rounded-lg text-xs text-amber-200"
            >
              <span className="leading-relaxed">{disabledReason}</span>
              {isOfflineRenderSupported() && (
                <button
                  type="button"
                  onClick={() => setActiveModal('audio')}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 font-medium bg-white/10 hover:bg-white/15 text-white rounded-md whitespace-nowrap shrink-0"
                >
                  <Upload className="w-3.5 h-3.5" />
                  Load Stem
                </button>
              )}
            </div>
          )}

          {sourceReady && largeInMemoryRender && estimatedBytes !== null && (
            <div className="flex items-start gap-2 text-xs text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2.5">
              <TriangleAlert className="w-4 h-4 text-amber-400 shrink-0 mt-px" />
              <span className="leading-relaxed">
                This browser can't stream renders to disk, so the whole MP4 (~{formatBytes(estimatedBytes)}) is held in RAM until the render finishes. Long renders here use a lot of memory; Chrome or Edge on an https or localhost page write straight to disk instead.
              </span>
            </div>
          )}

          {status === 'error' && error && (
            <p className="text-xs text-amber-400 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
              {error}
            </p>
          )}

          {status === 'cancelled' && (
            <p className="text-xs text-[#A1A1AA] bg-white/5 border border-white/10 rounded-lg px-3 py-2">
              Render cancelled.
              {activeOutput?.filename && ` The unfinished ${activeOutput.filename} was discarded.`} Encoders were closed and the live preview has been restored.
            </p>
          )}

          {status === 'done' && result && (
            <div className="flex items-start gap-2 text-xs text-emerald-200 bg-emerald-500/10 border border-emerald-500/30 rounded-lg px-3 py-2.5">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-px" />
              <span className="leading-relaxed">
                {result.output.kind === 'disk' && (
                  <>
                    Saved <span className="font-medium text-emerald-100">{result.output.filename}</span> (
                    {formatBytes(result.output.bytes)}).{' '}
                  </>
                )}
                {result.preset.aspectLabel} {result.preset.width}×{result.preset.height},{' '}
                {result.totalFrames.toLocaleString()} frames ({result.durationSeconds.toFixed(3)} s
                {result.clip.seamlessLoop ? ', seamless loop' : ''}) rendered in{' '}
                {formatClock(result.wallSeconds * 1000)} · {result.videoCodec}{' '}
                {result.acceleration === 'prefer-hardware' ? 'hardware' : 'software'} + {result.audioCodec}
              </span>
            </div>
          )}

          <div className="pt-1 flex items-center justify-between gap-2">
            <OutputModeBadge mode={directToDisk ? 'disk' : 'memory'} />
            <div className="flex items-center gap-2">
              {status === 'done' && result?.output.kind === 'memory' && downloadUrl && (
                <a
                  href={downloadUrl}
                  download={result.output.filename}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-emerald-500 hover:bg-emerald-400 text-[#09090B] rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  Download MP4
                </a>
              )}
              {/* Disabled buttons swallow hover, so the tooltip lives on a focusable wrapper */}
              <span
                title={startBlockedReason ?? undefined}
                tabIndex={startBlockedReason ? 0 : undefined}
                className="inline-flex rounded-lg"
              >
                <button
                  type="button"
                  onClick={handleStart}
                  disabled={startBlockedReason !== null}
                  aria-describedby={disabledReason ? 'offline-render-disabled-reason' : undefined}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-cyan-500 hover:bg-cyan-400 disabled:bg-white/10 disabled:text-[#71717A] disabled:cursor-not-allowed disabled:pointer-events-none text-[#09090B] rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  <Clapperboard className="w-3.5 h-3.5" />
                  {status === 'done' ? 'Render Again' : 'Start Offline Render'}
                  {/* An ellipsis says a dialog (the save picker) comes next */}
                  {directToDisk && '…'}
                </button>
              </span>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
