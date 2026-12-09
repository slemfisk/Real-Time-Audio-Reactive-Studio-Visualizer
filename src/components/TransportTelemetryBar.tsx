import React, { useEffect, useRef, useState } from 'react';
import {
  ExternalLink,
  EyeOff,
  Maximize2,
  MonitorPlay,
  X,
  Mic,
  Pause,
  Play,
  Radio,
  ShieldCheck,
  Upload,
  VolumeX,
} from 'lucide-react';
import { studioAudioEngine } from '../audio/audioEngine';
import { PERCEPTUAL_BANDS } from '../audio/dspMath';
import { useStudioStore } from '../store/studioStore';
import { popoutStage } from '../webgl/popoutStage';
import type { AudioSourceType, TestSignalMode } from '../types/studio';

interface TransportTelemetryBarProps {
  audioReady: boolean;
  onEnsureAudioStarted: () => Promise<void>;
  /** Opens the borderless pop-out stage window (must run in the click handler). */
  onOpenStage: () => void;
}

const TEST_SIGNAL_LABELS: Record<TestSignalMode, string> = {
  mastering_groove: '124 BPM Studio Groove',
  sine_sweep: 'Log Sweep (24Hz–16kHz)',
  sub_pulse: '808 Sub Transient',
  pink_noise: 'Pink Noise (-3dB/oct)',
  ref_1khz: '1 kHz Reference (-14dBFS)',
};

export const TransportTelemetryBar: React.FC<TransportTelemetryBarProps> = ({
  audioReady,
  onEnsureAudioStarted,
  onOpenStage,
}) => {
  const stageOutputActive = useStudioStore((s) => s.stageOutputActive);
  const performanceMode = useStudioStore((s) => s.performanceMode);
  const dspConfig = useStudioStore((s) => s.dspConfig);
  const postProcess = useStudioStore((s) => s.postProcess);
  const uploadedTrackName = useStudioStore((s) => s.uploadedTrackName);
  const setPostProcess = useStudioStore((s) => s.setPostProcess);
  const setPerformanceMode = useStudioStore((s) => s.setPerformanceMode);
  const setActiveModal = useStudioStore((s) => s.setActiveModal);
  const setUploadedTrackName = useStudioStore((s) => s.setUploadedTrackName);
  const pushToast = useStudioStore((s) => s.pushToast);

  const [isPlaying, setIsPlaying] = useState(false);
  const [sourceType, setSourceType] = useState<AudioSourceType>('synth');
  const [testMode, setTestMode] = useState<TestSignalMode>('mastering_groove');

  const meterCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const waveformCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lufsReadoutRef = useRef<HTMLSpanElement | null>(null);
  const peakReadoutRef = useRef<HTMLButtonElement | null>(null);
  const fpsReadoutRef = useRef<HTMLSpanElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // Lazy: useRef(new Float32Array(6)) would build a throwaway array on every re-render
  const [bandsScratch] = useState(() => new Float32Array(6));

  useEffect(() => {
    const sync = () => {
      setIsPlaying(studioAudioEngine.getIsPlaying());
      setSourceType(studioAudioEngine.getSourceType());
      setTestMode(studioAudioEngine.getTestMode());
    };
    sync();
    return studioAudioEngine.subscribeState(sync);
  }, []);

  // Throttled 30Hz direct Canvas/DOM telemetry updater (zero React re-renders!)
  useEffect(() => {
    if (performanceMode) return;
    let rafId = 0;
    let lastDraw = 0;

    const tickMeters = (now: number) => {
      rafId = requestAnimationFrame(tickMeters);
      if (now - lastDraw < 33) return; // 30Hz throttle
      lastDraw = now;

      const t = studioAudioEngine.telemetry;

      // Update text readouts directly via DOM refs
      if (lufsReadoutRef.current) {
        lufsReadoutRef.current.textContent =
          t.lufsApprox <= -68 ? '-∞ LUFS' : `${t.lufsApprox.toFixed(1)} LUFS`;
      }
      if (peakReadoutRef.current) {
        peakReadoutRef.current.textContent = t.clipHold
          ? 'CLIP'
          : t.peakDb <= -90
          ? '-∞ dB'
          : `${t.peakDb.toFixed(1)} dB`;
        peakReadoutRef.current.dataset.clipped = t.clipHold ? 'true' : 'false';
      }
      if (fpsReadoutRef.current) {
        fpsReadoutRef.current.textContent = `${Math.round(t.fps)} FPS · ${t.frameTimeMs.toFixed(1)}ms`;
      }

      // Draw 6-Band Perceptual Spectrum + RMS/Peak Bar
      const canvas = meterCanvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          const w = canvas.width;
          const h = canvas.height;
          ctx.clearRect(0, 0, w, h);

          const bands = bandsScratch;
          bands[0] = t.uSub;
          bands[1] = t.uBass;
          bands[2] = t.uLowMid;
          bands[3] = t.uMid;
          bands[4] = t.uHighMid;
          bands[5] = t.uAir;
          const colW = 18;
          const gap = 5;

          for (let i = 0; i < 6; i++) {
            const x = i * (colW + gap);
            const barMaxH = h - 11;
            const val = Math.min(1, Math.max(0, bands[i]));
            const barH = Math.max(2, val * barMaxH);

            ctx.fillStyle = 'rgba(255,255,255,0.07)';
            ctx.fillRect(x, 0, colW, barMaxH);

            ctx.fillStyle = val > 0.82 ? '#F59E0B' : '#06B6D4';
            ctx.fillRect(x, barMaxH - barH, colW, barH);

            ctx.fillStyle = '#8A8A93';
            ctx.font = '500 8px "JetBrains Mono", monospace';
            ctx.textAlign = 'center';
            ctx.fillText(PERCEPTUAL_BANDS[i].shortLabel, x + colW * 0.5, h - 1);
          }

          // Stereo Width mini bar on right
          const sx = 6 * (colW + gap) + 6;
          const sw = w - sx;
          if (sw > 12) {
            ctx.fillStyle = 'rgba(255,255,255,0.07)';
            ctx.fillRect(sx, 4, sw, 6);
            ctx.fillStyle = '#10B981';
            ctx.fillRect(sx, 4, sw * Math.min(1, t.uRms), 6);

            ctx.fillStyle = 'rgba(255,255,255,0.07)';
            ctx.fillRect(sx, 14, sw, 6);
            ctx.fillStyle = '#06B6D4';
            ctx.fillRect(sx, 14, sw * Math.min(1, t.uStereoWidth), 6);

            ctx.fillStyle = '#8A8A93';
            ctx.font = '500 8px "JetBrains Mono", monospace';
            ctx.textAlign = 'left';
            ctx.fillText('RMS / WID', sx, h - 1);
          }
        }
      }

      // Draw File Waveform Scrubber if file is active
      const wfCanvas = waveformCanvasRef.current;
      const audioEl = studioAudioEngine.getAudioElement();
      if (wfCanvas && audioEl) {
        const wctx = wfCanvas.getContext('2d');
        if (wctx) {
          const w = wfCanvas.width;
          const h = wfCanvas.height;
          wctx.clearRect(0, 0, w, h);
          const peaks = studioAudioEngine.getWaveformPeaks();
          const progress =
            audioEl.duration > 0 ? audioEl.currentTime / audioEl.duration : 0;
          const barCount = 64;
          const step = Math.floor(peaks.length / barCount);
          const bw = w / barCount;

          for (let i = 0; i < barCount; i++) {
            const p = Math.max(0.12, peaks[i * step] || 0.25);
            const bh = p * (h - 4);
            const x = i * bw;
            const passed = i / barCount <= progress;
            wctx.fillStyle = passed ? '#06B6D4' : 'rgba(255,255,255,0.18)';
            wctx.fillRect(x + 0.5, (h - bh) * 0.5, Math.max(1.5, bw - 1.5), bh);
          }
        }
      }
    };

    rafId = requestAnimationFrame(tickMeters);
    return () => cancelAnimationFrame(rafId);
  }, [performanceMode, sourceType]);

  const handlePlayToggle = async () => {
    if (!audioReady) {
      await onEnsureAudioStarted();
      return;
    }
    await studioAudioEngine.togglePlayPause();
  };

  const handleQuickFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      await studioAudioEngine.initializeOrResume(dspConfig);
      await studioAudioEngine.loadAudioFile(file);
      setUploadedTrackName(file.name);
    } catch {
      pushToast('error', 'Unsupported audio file format. Please choose WAV, FLAC, MP3, OGG, or M4A.');
    } finally {
      e.target.value = '';
    }
  };

  const handleSwitchLive = async () => {
    try {
      await studioAudioEngine.initializeOrResume(dspConfig);
      await studioAudioEngine.switchToLiveInput();
    } catch {
      // Open audio setup modal if permission or device selection needed
      setActiveModal('audio');
    }
  };

  const handleFullscreen = () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  };

  if (performanceMode) return null;

  return (
    <div
      role="region"
      aria-label="Studio Transport and Audio Telemetry"
      className="fixed bottom-4 left-4 right-4 z-20 flex items-center justify-between gap-4 px-4 py-2.5 bg-[#121215]/92 backdrop-blur-md border border-white/10 rounded-xl"
    >
      {/* Left Zone: Transport & Source Selector */}
      <div className="flex items-center gap-3 min-w-0">
        <button
          type="button"
          onClick={handlePlayToggle}
          aria-label={isPlaying ? 'Pause audio' : 'Play studio audio'}
          className="w-10 h-10 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-[#09090B] flex items-center justify-center transition-colors shrink-0"
        >
          {isPlaying ? <Pause className="w-4 h-4 fill-current" /> : <Play className="w-4 h-4 fill-current ml-0.5" />}
        </button>

        {/* Segmented Source Switcher */}
        <div className="flex items-center gap-1 p-1 bg-[#09090B] rounded-lg border border-white/8 shrink-0">
          <button
            type="button"
            onClick={async () => {
              await onEnsureAudioStarted();
              studioAudioEngine.switchToTestSynth(testMode);
            }}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              sourceType === 'synth'
                ? 'bg-[#1E1E24] text-white'
                : 'text-[#8A8A93] hover:text-white'
            }`}
          >
            <Radio className="w-3.5 h-3.5" />
            Synth
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              sourceType === 'file'
                ? 'bg-[#1E1E24] text-white'
                : 'text-[#8A8A93] hover:text-white'
            }`}
          >
            <Upload className="w-3.5 h-3.5" />
            Stem
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="audio/*,.wav,.flac,.mp3,.ogg,.m4a"
            onChange={handleQuickFileChange}
            className="hidden"
          />

          <button
            type="button"
            onClick={handleSwitchLive}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              sourceType === 'live'
                ? 'bg-emerald-500/20 text-emerald-300'
                : 'text-[#8A8A93] hover:text-white'
            }`}
          >
            <Mic className="w-3.5 h-3.5" />
            Live In
          </button>
        </div>

        {/* Contextual Source Detail */}
        {sourceType === 'synth' && (
          <select
            aria-label="Test Signal Generator Mode"
            value={testMode}
            onChange={async (e) => {
              const nextMode = e.target.value as TestSignalMode;
              await onEnsureAudioStarted();
              studioAudioEngine.switchToTestSynth(nextMode);
            }}
            className="hidden xl:block px-2.5 py-1.5 text-xs bg-[#09090B] text-[#D4D4D8] border border-white/10 rounded-lg focus:outline-none focus:border-cyan-400"
          >
            {(Object.keys(TEST_SIGNAL_LABELS) as TestSignalMode[]).map((k) => (
              <option key={k} value={k}>
                {TEST_SIGNAL_LABELS[k]}
              </option>
            ))}
          </select>
        )}

        {sourceType === 'file' && (
          <div className="hidden lg:flex items-center gap-2.5 min-w-0">
            <canvas
              ref={waveformCanvasRef}
              width={160}
              height={28}
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const norm = (e.clientX - rect.left) / Math.max(1, rect.width);
                studioAudioEngine.seekFile(norm);
              }}
              title="Click to seek audio stem"
              className="w-40 h-7 cursor-pointer rounded bg-[#09090B] px-1 border border-white/8 shrink-0"
            />
            <span className="text-xs text-[#A1A1AA] truncate max-w-[140px]">
              {uploadedTrackName || 'Audio Stem'}
            </span>
          </div>
        )}

        {sourceType === 'live' && (
          <div
            role="status"
            title="Live input routes exclusively to FFT analyzers and never connects to speaker output"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg bg-emerald-500/12 border border-emerald-400/35 text-emerald-300 whitespace-nowrap shrink-0"
          >
            <VolumeX className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span>Monitor Muted (Feedback Protection)</span>
          </div>
        )}
      </div>

      {/* Center Zone: 30Hz 6-Band Analyzer + LUFS / Peak Clip Strip */}
      <div className="hidden md:flex items-center gap-4 shrink-0">
        <canvas
          ref={meterCanvasRef}
          width={215}
          height={32}
          aria-label="Real-time 6-band frequency spectrum and RMS meter"
          className="w-[215px] h-8"
        />

        <div className="flex items-center gap-3 font-mono text-xs tabular-nums border-l border-white/10 pl-4">
          <span ref={lufsReadoutRef} className="text-[#D4D4D8] w-[84px] text-right">
            -∞ LUFS
          </span>
          <button
            ref={peakReadoutRef}
            type="button"
            onClick={() => studioAudioEngine.clearClipIndicator()}
            title="True Peak dBFS (Click to clear clip hold)"
            className="px-2 py-0.5 rounded bg-[#09090B] border border-white/10 text-[#E4E4E7] data-[clipped=true]:border-amber-500 data-[clipped=true]:text-amber-400 w-[68px] text-right transition-colors"
          >
            -∞ dB
          </button>
        </div>
      </div>

      {/* Right Zone: GPU Frame Telemetry, Safe Mode, Performance HUD & Fullscreen */}
      <div className="flex items-center gap-2 shrink-0">
        <span
          ref={fpsReadoutRef}
          className="hidden lg:inline-block font-mono text-[11px] text-[#8A8A93] tabular-nums pr-2"
        >
          60 FPS · 16.6ms
        </span>

        <button
          type="button"
          onClick={() => setPostProcess({ strobeLimiter: !postProcess.strobeLimiter })}
          title="Safe Mode / Strobe Limiter"
          className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 ${
            postProcess.strobeLimiter
              ? 'bg-emerald-500/15 border-emerald-400/40 text-emerald-300'
              : 'bg-[#09090B] border-white/10 text-[#8A8A93] hover:text-white'
          }`}
        >
          <ShieldCheck className="w-3.5 h-3.5" />
          Safe Mode
        </button>

        {stageOutputActive ? (
          <span
            role="status"
            aria-label="Stage Output Active"
            className="inline-flex items-center gap-1.5 pl-2.5 pr-1 py-1 text-xs font-medium rounded-lg border bg-violet-500/15 border-violet-400/40 text-violet-200 whitespace-nowrap shrink-0"
          >
            <MonitorPlay className="w-3.5 h-3.5" />
            Stage Output Active
            <button
              type="button"
              onClick={() => popoutStage.close()}
              aria-label="Close Stage"
              title="Close Stage"
              className="ml-0.5 p-1 rounded-md text-violet-200 hover:text-white hover:bg-white/10"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </span>
        ) : (
          <button
            type="button"
            onClick={onOpenStage}
            title="Open a borderless stage window for a second monitor or projector"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border bg-[#09090B] border-white/10 text-[#8A8A93] hover:text-white transition-colors whitespace-nowrap shrink-0"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            Pop-Out Stage
          </button>
        )}

        <button
          type="button"
          onClick={() => setPerformanceMode(true)}
          title="Hide HUD into Performance Mode (Press H)"
          aria-label="Enter Performance Mode"
          className="p-2 text-[#8A8A93] hover:text-white bg-[#09090B] border border-white/10 rounded-lg transition-colors"
        >
          <EyeOff className="w-4 h-4" />
        </button>

        <button
          type="button"
          onClick={handleFullscreen}
          title="Toggle Fullscreen (Press F)"
          aria-label="Toggle Fullscreen"
          className="p-2 text-[#8A8A93] hover:text-white bg-[#09090B] border border-white/10 rounded-lg transition-colors"
        >
          <Maximize2 className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
};
