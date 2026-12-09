/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Eye, Info, Volume2, VolumeX, X } from 'lucide-react';
import { studioAudioEngine } from './audio/audioEngine';
import { BEAT_GRID_MIN_CONFIDENCE, analyzeBeatGrid } from './audio/beatGrid';
import {
  compileTimeline,
  createTimelineFrame,
  evaluateTimelineAtTime,
  liveTimelineState,
  type CompiledTimeline,
  type TimelineGrid,
} from './audio/timelineEvaluator';
import { SceneTimeline } from './components/SceneTimeline';
import { liveMidiMacros } from './midi/liveMidiMacros';
import { midiController } from './midi/midiController';
import { popoutStage } from './webgl/popoutStage';
import { AuthProvider, useAuth } from './context/AuthContext';
import type { OfflineRenderBridge } from './components/OfflineRenderPanel';
import { OFFLINE_RENDER_PRESETS } from './export/offlineVideoRenderer';
import { PresetDrawer } from './components/PresetDrawer';
import { RightStudioDrawer } from './components/RightStudioDrawer';
import { StudioModals } from './components/StudioModals';
import { TransportTelemetryBar } from './components/TransportTelemetryBar';
import { FACTORY_PRESETS, useStudioStore } from './store/studioStore';
import type { StudioPreset } from './types/studio';
import { StudioWebGLRenderer } from './webgl/renderer';
import { SHADER_SCENE_BY_ID } from './webgl/shaders';

function StudioWorkspace() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<StudioWebGLRenderer | null>(null);
  const exportLockRef = useRef<boolean>(false);
  const liveLoopRef = useRef<{ pause: () => void; resume: () => void } | null>(null);
  /** Tempo for the live HUD overlay: the stem's override or trusted detected BPM, else null. */

  const [audioReady, setAudioReady] = useState(
    () => studioAudioEngine.getContextState() === 'running'
  );
  const [isLiveInput, setIsLiveInput] = useState(
    () => studioAudioEngine.getSourceType() === 'live'
  );
  const [webglSupported, setWebglSupported] = useState(true);
  const [forkTarget, setForkTarget] = useState<StudioPreset | null>(null);

  const performanceMode = useStudioStore((s) => s.performanceMode);
  const leftDrawerOpen = useStudioStore((s) => s.leftDrawerOpen);
  const rightDrawerOpen = useStudioStore((s) => s.rightDrawerOpen);
  const rightTab = useStudioStore((s) => s.rightTab);
  const toasts = useStudioStore((s) => s.toasts);
  const uploadedTrackName = useStudioStore((s) => s.uploadedTrackName);
  const beatOverride = useStudioStore((s) => s.offlineBeatOverride);
  const hudWanted = useStudioStore((s) => s.postProcess.overlay.enabled && s.postProcess.overlay.showHud);
  const timelineWanted = useStudioStore((s) => s.postProcess.timeline.enabled);
  const setStemGrid = useStudioStore((s) => s.setStemGrid);

  const setPerformanceMode = useStudioStore((s) => s.setPerformanceMode);
  const togglePerformanceMode = useStudioStore((s) => s.togglePerformanceMode);
  const setLeftDrawerOpen = useStudioStore((s) => s.setLeftDrawerOpen);
  const setRightDrawerOpen = useStudioStore((s) => s.setRightDrawerOpen);
  const setRightTab = useStudioStore((s) => s.setRightTab);
  const setActiveModal = useStudioStore((s) => s.setActiveModal);
  const loadPreset = useStudioStore((s) => s.loadPreset);
  const pushToast = useStudioStore((s) => s.pushToast);
  const dismissToast = useStudioStore((s) => s.dismissToast);

  const { user, signInWithGoogle, getFreshIdToken } = useAuth();

  // Sync AudioContext & Live Input state
  useEffect(() => {
    const sync = () => {
      setAudioReady(studioAudioEngine.getContextState() === 'running');
      setIsLiveInput(studioAudioEngine.getSourceType() === 'live');
    };
    sync();
    return studioAudioEngine.subscribeState(sync);
  }, []);

  // Notify WebGL2 FBO pipeline immediately on Performance Mode (`H`) or drawer layout changes
  useEffect(() => {
    rendererRef.current?.notifyLayoutChange();
  }, [performanceMode, leftDrawerOpen, rightDrawerOpen]);

  // Hydrate shared preset directly from Cloud SQL PostgreSQL when visiting /p/:slug
  useEffect(() => {
    const match = window.location.pathname.match(/^\/p\/([a-zA-Z0-9_-]+)$/);
    if (!match) return;
    const slug = match[1];
    let cancelled = false;

    (async () => {
      try {
        const token = user ? await getFreshIdToken() : null;
        const res = await fetch(`/api/presets/${encodeURIComponent(slug)}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok || !data?.preset) {
          pushToast(
            'error',
            data?.error || `Failed to load preset "/p/${slug}" from Cloud SQL (HTTP ${res.status}).`
          );
          return;
        }
        if (!loadPreset(data.preset)) return;
        studioAudioEngine.applyFftSize(data.preset.dspConfig.fftSize);
        studioAudioEngine.setInputGainDb(data.preset.dspConfig.inputGainDb);
      } catch (err: unknown) {
        if (!cancelled) {
          pushToast(
            'error',
            err instanceof Error
              ? `Database connection error loading /p/${slug}: ${err.message}`
              : `Database connection error loading /p/${slug}.`
          );
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [loadPreset, pushToast, user, getFreshIdToken]);

  // Trusted beat grid of the stem: the same grid the offline export uses (analysis cached per
  // decoded stem), with the user's tempo override for this stem taking precedence. Feeds the
  // live HUD tempo and the timeline; only decoded and analysed while one of them needs it.
  useEffect(() => {
    if (!(hudWanted || timelineWanted) || !uploadedTrackName) {
      setStemGrid(null);
      return;
    }
    let stale = false;
    studioAudioEngine
      .getDecodedSourceBuffer()
      .then(async (buffer) => {
        if (stale) return;
        if (!buffer) {
          setStemGrid(null);
          return;
        }
        const key = `${uploadedTrackName}|${buffer.length}|${buffer.sampleRate}`;
        if (beatOverride && beatOverride.key === key) {
          setStemGrid({
            key,
            bpm: beatOverride.bpm,
            downbeatSec: beatOverride.downbeatSec,
            durationSec: buffer.duration,
            overridden: true,
          });
          return;
        }
        const analysis = await analyzeBeatGrid(buffer);
        if (stale) return;
        setStemGrid(
          analysis.confidence >= BEAT_GRID_MIN_CONFIDENCE
            ? {
                key,
                bpm: analysis.bpm,
                downbeatSec: analysis.firstDownbeatSec,
                durationSec: buffer.duration,
                overridden: false,
              }
            : null
        );
      })
      .catch(() => {
        // No tempo: the HUD shows "--- BPM" and the timeline stays inactive
        if (!stale) setStemGrid(null);
      });
    return () => {
      stale = true;
    };
  }, [hudWanted, timelineWanted, uploadedTrackName, beatOverride, setStemGrid]);

  // Decoupled zero-allocation 60/120Hz WebGL2 + DSP render loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const renderer = new StudioWebGLRenderer(canvas);
    rendererRef.current = renderer;

    if (!renderer.isWebGL2Available()) {
      setWebglSupported(false);
      return () => renderer.dispose();
    }

    studioAudioEngine.telemetry.gpuRenderer = renderer.getGpuRendererInfo();

    // Timeline: recompiled only when the timeline, the stem grid or the base scene changes (by
    // reference), then evaluated every frame into one reused frame object
    let compiled: CompiledTimeline | null = null;
    let compiledFrom: unknown = null;
    let compiledGridFrom: unknown = null;
    let compiledSceneId = '';
    let timelineGrid: TimelineGrid | null = null;
    const timelineFrame = createTimelineFrame(SHADER_SCENE_BY_ID[useStudioStore.getState().shaderId]);

    let rafId = 0;
    let prevTimeMs = performance.now();
    let elapsedSec = 0;
    let lastPresetLoadSerial = useStudioStore.getState().presetLoadSerial;
    let paused = false;

    const loop = (nowMs: number) => {
      if (paused) return;
      rafId = requestAnimationFrame(loop);

      // Pause rendering when background tab is hidden unless an active video export is running
      if (document.hidden && !exportLockRef.current) {
        prevTimeMs = nowMs;
        return;
      }

      const rawDt = (nowMs - prevTimeMs) * 0.001;
      prevTimeMs = nowMs;
      // Fixed/Clamped Delta Time to prevent feedback explosions on tab switch
      const dt = Math.min(Math.max(rawDt, 0.001), 0.05);
      elapsedSec += dt;

      // Read store state directly without subscribing React components
      const state = useStudioStore.getState();
      studioAudioEngine.stepFrame(
        elapsedSec,
        dt,
        state.dspConfig,
        state.postProcess.strobeLimiter
      );

      // The store only ever holds registered scene IDs, so this lookup always finds the scene
      const scene = SHADER_SCENE_BY_ID[state.shaderId];

      // Frame guide: preview the offline export's framing. Off during real-time capture, which
      // records the canvas as it is and must not record the guide bars.
      const framePreset = OFFLINE_RENDER_PRESETS[state.offlineRenderPresetId];
      renderer.setPreviewFrameAspect(
        state.showFrameGuide && !exportLockRef.current && framePreset
          ? framePreset.width / framePreset.height
          : 0
      );

      // Overlay: the session logo, and the HUD's stem position (wall-clock time otherwise)
      renderer.setOverlayLogo(state.overlayLogo ? state.overlayLogo.bitmap : null);
      const audioEl =
        studioAudioEngine.getSourceType() === 'file' ? studioAudioEngine.getAudioElement() : null;
      const stemGrid = state.stemGrid;
      renderer.setOverlayFrameInfo(audioEl ? audioEl.currentTime : elapsedSec, stemGrid ? stemGrid.bpm : null);

      // Timeline: driven by the stem's playhead on its trusted grid
      const timeline = state.postProcess.timeline;
      if (timeline !== compiledFrom || stemGrid !== compiledGridFrom || state.shaderId !== compiledSceneId) {
        compiledFrom = timeline;
        compiledGridFrom = stemGrid;
        compiledSceneId = state.shaderId;
        timelineGrid = stemGrid ? { bpm: stemGrid.bpm, downbeatSec: stemGrid.downbeatSec } : null;
        compiled = compileTimeline(timeline, timelineGrid, scene, (id) =>
          SHADER_SCENE_BY_ID[id as keyof typeof SHADER_SCENE_BY_ID]
        );
        if (compiled.active) renderer.prepareScenes(compiled.cueScenes);
        liveTimelineState.compiled = compiled;
        liveTimelineState.grid = timelineGrid;
      }
      const timelineLive = compiled !== null && compiled.active && audioEl !== null;
      if (timelineLive) {
        const t = audioEl!.currentTime;
        evaluateTimelineAtTime(t, compiled!, timelineGrid, timelineFrame);
        liveTimelineState.timeSec = t;
      }
      liveTimelineState.active = timelineLive;
      liveTimelineState.frame = timelineLive ? timelineFrame : null;
      renderer.setTimelineFrame(timelineLive ? timelineFrame : null);
      // Camera rig: the same stem clock and grid as the timeline (no allocation: the grid object
      // is rebuilt only when the stem grid changes)
      renderer.setCameraClock(audioEl ? audioEl.currentTime : elapsedSec, timelineGrid);

      // A freshly loaded preset starts from a clean feedback history (no ghost of the old look)
      if (state.presetLoadSerial !== lastPresetLoadSerial) {
        lastPresetLoadSerial = state.presetLoadSerial;
        renderer.resetLiveFeedback();
      }

      // MIDI: glide controller values toward their targets (pre-allocated, live frames only)
      liveMidiMacros.step(dt);
      renderer.setLiveMacros(liveMidiMacros.anyActive ? liveMidiMacros : null);

      renderer.renderFrame(
        scene,
        studioAudioEngine.telemetry,
        studioAudioEngine.audioTextureData,
        studioAudioEngine.audioTextureByteFallback,
        state.uniforms,
        state.modulations,
        state.postProcess
      );
    };

    rafId = requestAnimationFrame(loop);

    // Lets the offline renderer take exclusive ownership of the canvas and GL pipeline
    liveLoopRef.current = {
      pause: () => {
        if (paused) return;
        paused = true;
        cancelAnimationFrame(rafId);
      },
      resume: () => {
        if (!paused) return;
        paused = false;
        // Restart the dt clock so the gap is not fed into envelopes or DRS
        prevTimeMs = performance.now();
        rafId = requestAnimationFrame(loop);
      },
    };

    return () => {
      paused = true;
      cancelAnimationFrame(rafId);
      liveLoopRef.current = null;
      renderer.dispose();
      rendererRef.current = null;
    };
  }, []);

  // WebMIDI: reconnect on load when it was enabled before (no prompt once permission is granted)
  useEffect(() => {
    midiController.autoStart();
  }, []);

  // Pop-out stage: mirror its open state into the store, close it with this window, and pause
  // its stream while an offline render owns (and resizes) the canvas
  useEffect(() => {
    const unsubscribeStage = popoutStage.onChange((open) => {
      useStudioStore.getState().setStageOutputActive(open);
    });
    const unsubscribeRender = useStudioStore.subscribe((state, prev) => {
      if (state.offlineRenderActive === prev.offlineRenderActive) return;
      if (state.offlineRenderActive) popoutStage.suspend();
      else popoutStage.resume();
    });
    const closeStage = () => popoutStage.close();
    window.addEventListener('pagehide', closeStage);
    window.addEventListener('beforeunload', closeStage);
    return () => {
      unsubscribeStage();
      unsubscribeRender();
      window.removeEventListener('pagehide', closeStage);
      window.removeEventListener('beforeunload', closeStage);
      popoutStage.close();
    };
  }, []);

  const handleOpenStage = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const error = popoutStage.open(canvas, {
      suspended: useStudioStore.getState().offlineRenderActive,
    });
    if (error) useStudioStore.getState().pushToast('error', error);
  }, []);

  const offlineRenderBridge = useMemo<OfflineRenderBridge>(
    () => ({
      getRenderer: () => rendererRef.current,
      getCanvas: () => canvasRef.current,
      pauseLivePreview: () => liveLoopRef.current?.pause(),
      resumeLivePreview: () => liveLoopRef.current?.resume(),
    }),
    []
  );

  const handleEnsureAudioStarted = useCallback(async () => {
    const cfg = useStudioStore.getState().dspConfig;
    await studioAudioEngine.initializeOrResume(cfg);
    setAudioReady(studioAudioEngine.getContextState() === 'running');
  }, []);

  // Studio Keyboard Shortcuts (Space, H, F, 1–7 factory presets, Escape)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // An offline render owns the canvas and audio: only its Cancel button may interrupt it
      if (useStudioStore.getState().offlineRenderActive) return;

      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.getAttribute('role') === 'slider')
      ) {
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        if (studioAudioEngine.getContextState() !== 'running') {
          handleEnsureAudioStarted();
        } else {
          studioAudioEngine.togglePlayPause();
        }
      } else if (e.key === 'h' || e.key === 'H') {
        e.preventDefault();
        togglePerformanceMode();
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        if (!document.fullscreenElement) {
          document.documentElement.requestFullscreen?.().catch(() => {});
        } else {
          document.exitFullscreen?.().catch(() => {});
        }
      } else if (e.key === 'Escape') {
        setActiveModal('none');
        setPerformanceMode(false);
        useStudioStore.getState().setMidiLearnTarget(null);
      } else if (e.key.length === 1 && e.key >= '1' && e.key <= '9') {
        const preset = FACTORY_PRESETS[Number(e.key) - 1];
        if (preset && loadPreset(preset)) {
          studioAudioEngine.applyFftSize(preset.dspConfig.fftSize);
          studioAudioEngine.setInputGainDb(preset.dspConfig.inputGainDb);
          if (window.location.pathname.startsWith('/p/')) {
            window.history.replaceState(null, '', '/');
          }
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleEnsureAudioStarted, loadPreset, setActiveModal, setPerformanceMode, togglePerformanceMode]);

  const handleCaptureThumbnail = useCallback(async () => {
    if (!rendererRef.current) return '';
    return rendererRef.current.requestThumbnailCapture();
  }, []);

  const handleSetExportLock = useCallback((locked: boolean) => {
    exportLockRef.current = locked;
    rendererRef.current?.setLockFixedResolution(locked);
    rendererRef.current?.setRealtimeCaptureActive(locked);
  }, []);

  const handleForkPreset = useCallback(
    (preset: StudioPreset) => {
      if (!loadPreset(preset)) return;
      setForkTarget(preset);
      setActiveModal('save');
    },
    [loadPreset, setActiveModal]
  );

  return (
    <div className="relative w-screen h-screen overflow-hidden bg-[#09090B] select-none">
      {/* Full-Viewport WebGL2 Generative Canvas */}
      <canvas
        ref={canvasRef}
        onDoubleClick={togglePerformanceMode}
        className="block w-full h-full cursor-crosshair"
      />

      {/* WebGL2 Unavailable Graceful Studio Fallback */}
      {!webglSupported && (
        <div className="fixed inset-0 z-10 flex items-center justify-center p-6 bg-[#09090B]">
          <div className="max-w-md p-6 bg-[#121215] border border-white/10 rounded-xl text-center space-y-2">
            <h2 className="text-lg font-semibold text-white">WebGL2 Context Unavailable</h2>
            <p className="text-sm text-[#8A8A93]">
              Hardware-accelerated WebGL2 is required for GLSL 300 es multi-pass audio shaders. Please enable hardware acceleration in your browser settings.
            </p>
          </div>
        </div>
      )}

      {/* Top Bar Contract: Strictly 1-Row, 3-Zone Navigation */}
      {!performanceMode && (
        <header className="fixed top-0 left-0 right-0 z-20 flex items-center justify-between gap-8 px-6 h-12 bg-[#09090B]/80 backdrop-blur-md border-b border-white/8">
          {/* Zone 1: Single-line Brand Wordmark */}
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              window.history.replaceState(null, '', '/');
            }}
            className="text-base font-bold tracking-tight text-white whitespace-nowrap shrink-0"
          >
            Vektor DSP
          </a>

          {/* Zone 2: 5 Concise Single-Line Navigation Links */}
          <nav className="hidden md:flex items-center gap-6 text-xs font-medium text-[#A1A1AA]">
            <button
              type="button"
              onClick={() => setLeftDrawerOpen(!leftDrawerOpen)}
              className={`hover:text-white underline-offset-4 hover:underline transition-colors whitespace-nowrap shrink-0 ${
                leftDrawerOpen ? 'text-white underline decoration-cyan-400' : ''
              }`}
            >
              Presets
            </button>
            <button
              type="button"
              onClick={() => {
                if (rightDrawerOpen && rightTab === 'inspector') {
                  setRightDrawerOpen(false);
                } else {
                  setRightTab('inspector');
                }
              }}
              className={`hover:text-white underline-offset-4 hover:underline transition-colors whitespace-nowrap shrink-0 ${
                rightDrawerOpen && rightTab === 'inspector'
                  ? 'text-white underline decoration-cyan-400'
                  : ''
              }`}
            >
              Inspector
            </button>
            <button
              type="button"
              onClick={() => {
                if (rightDrawerOpen && rightTab === 'matrix') {
                  setRightDrawerOpen(false);
                } else {
                  setRightTab('matrix');
                }
              }}
              className={`hover:text-white underline-offset-4 hover:underline transition-colors whitespace-nowrap shrink-0 ${
                rightDrawerOpen && rightTab === 'matrix'
                  ? 'text-white underline decoration-cyan-400'
                  : ''
              }`}
            >
              Patch Matrix
            </button>
            <button
              type="button"
              onClick={() => setActiveModal('audio')}
              className="hover:text-white underline-offset-4 hover:underline transition-colors whitespace-nowrap shrink-0"
            >
              Audio Routing
            </button>
            <button
              type="button"
              onClick={() => setActiveModal('export')}
              className="hover:text-white underline-offset-4 hover:underline transition-colors whitespace-nowrap shrink-0"
            >
              Export Video
            </button>
          </nav>

          {/* Zone 3: 1 Primary Action */}
          <div className="flex items-center shrink-0">
            {user ? (
              <button
                type="button"
                onClick={() => setActiveModal('save')}
                className="px-3.5 py-1.5 text-xs font-semibold bg-cyan-500 hover:bg-cyan-400 text-[#09090B] rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                Save Patch
              </button>
            ) : (
              <button
                type="button"
                onClick={() => signInWithGoogle()}
                className="px-3.5 py-1.5 text-xs font-semibold bg-white hover:bg-white/90 text-[#09090B] rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                Sign In
              </button>
            )}
          </div>
        </header>
      )}

      {/* Autoplay Gesture Gate Banner (non-blocking ambient shader continues behind it) */}
      {!audioReady && !performanceMode && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-30">
          <button
            type="button"
            onClick={handleEnsureAudioStarted}
            className="inline-flex items-center gap-2.5 px-5 py-2.5 bg-[#121215]/95 hover:bg-[#19191F] text-white border border-cyan-400/50 rounded-xl shadow-lg transition-colors whitespace-nowrap"
          >
            <Volume2 className="w-4 h-4 text-cyan-400 shrink-0" />
            <span className="text-xs font-semibold">Initialize Studio Audio</span>
            <span className="text-xs text-[#8A8A93]">Press Space or click to start 48 kHz DSP</span>
          </button>
        </div>
      )}

      {/* Performance Mode Minimal Recall Control + Live Feedback Protection Status */}
      {performanceMode && (
        <div className="fixed top-4 right-4 z-30 flex items-center gap-2">
          {isLiveInput && (
            <div
              role="status"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-black/65 text-emerald-300 backdrop-blur-sm border border-emerald-400/35 rounded-lg"
            >
              <VolumeX className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span>Monitor Muted (Feedback Protection)</span>
            </div>
          )}
          <button
            type="button"
            onClick={() => setPerformanceMode(false)}
            aria-label="Show Studio HUD"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-black/50 hover:bg-black/80 text-white/80 hover:text-white backdrop-blur-sm border border-white/10 rounded-lg transition-colors"
          >
            <Eye className="w-3.5 h-3.5" />
            Show HUD (H)
          </button>
        </div>
      )}

      {/* Explicit Toast Notification Stack (Cloud SQL / WebCodecs / Audio Alerts) */}
      {toasts.length > 0 && (
        <div
          aria-live="assertive"
          className="fixed top-16 right-4 z-50 flex flex-col gap-2 w-full max-w-sm pointer-events-none"
        >
          {toasts.map((toast) => (
            <div
              key={toast.id}
              role="alert"
              className={`pointer-events-auto flex items-start justify-between gap-3 px-3.5 py-2.5 rounded-xl backdrop-blur-md border shadow-lg text-xs ${
                toast.kind === 'error'
                  ? 'bg-[#1A1012]/95 border-rose-500/45 text-rose-200'
                  : toast.kind === 'success'
                  ? 'bg-[#0E1915]/95 border-emerald-500/40 text-emerald-200'
                  : 'bg-[#121215]/95 border-white/15 text-[#E4E4E7]'
              }`}
            >
              <div className="flex items-start gap-2 min-w-0">
                {toast.kind === 'error' ? (
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                ) : toast.kind === 'success' ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                ) : (
                  <Info className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
                )}
                <span className="leading-relaxed break-words">{toast.message}</span>
              </div>
              <button
                type="button"
                onClick={() => dismissToast(toast.id)}
                aria-label="Dismiss notification"
                className="p-0.5 text-white/60 hover:text-white rounded shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Studio Drawers & Transport */}
      <PresetDrawer onForkPreset={handleForkPreset} />
      <RightStudioDrawer />
      {!performanceMode && <SceneTimeline />}
      <TransportTelemetryBar
        audioReady={audioReady}
        onEnsureAudioStarted={handleEnsureAudioStarted}
        onOpenStage={handleOpenStage}
      />

      {/* Audio Setup, Cloud Save & MP4 Export Modals */}
      <StudioModals
        canvasRef={canvasRef}
        captureThumbnail={handleCaptureThumbnail}
        forkTarget={forkTarget}
        onClearForkTarget={() => setForkTarget(null)}
        onSetExportLockResolution={handleSetExportLock}
        offlineRenderBridge={offlineRenderBridge}
      />
    </div>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <StudioWorkspace />
    </AuthProvider>
  );
}
