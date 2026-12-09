import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Film,
  Loader2,
  Lock,
  Mic,
  Radio,
  Upload,
  VolumeX,
  X,
} from 'lucide-react';
import { studioAudioEngine } from '../audio/audioEngine';
import { useAuth } from '../context/AuthContext';
import type { VideoExportResult } from '../export/videoExporter';
import { useStudioStore } from '../store/studioStore';
import type { AudioDeviceOption, StudioPreset, TestSignalMode } from '../types/studio';
import type { OfflineRenderBridge } from './OfflineRenderPanel';

// The exporters (WebCodecs + mp4-muxer) load when the export dialog first needs them
const OfflineRenderPanel = lazy(() => import('./OfflineRenderPanel').then((m) => ({ default: m.OfflineRenderPanel })));

interface StudioModalsProps {
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  captureThumbnail: () => Promise<string>;
  forkTarget: StudioPreset | null;
  onClearForkTarget: () => void;
  onSetExportLockResolution: (locked: boolean) => void;
  offlineRenderBridge: OfflineRenderBridge;
}

type ExportMode = 'realtime' | 'offline';

export const StudioModals: React.FC<StudioModalsProps> = ({
  canvasRef,
  captureThumbnail,
  forkTarget,
  onClearForkTarget,
  onSetExportLockResolution,
  offlineRenderBridge,
}) => {
  const activeModal = useStudioStore((s) => s.activeModal);
  const setActiveModal = useStudioStore((s) => s.setActiveModal);
  const offlineRenderActive = useStudioStore((s) => s.offlineRenderActive);
  const dspConfig = useStudioStore((s) => s.dspConfig);
  const shaderId = useStudioStore((s) => s.shaderId);
  const uniforms = useStudioStore((s) => s.uniforms);
  const modulations = useStudioStore((s) => s.modulations);
  const postProcess = useStudioStore((s) => s.postProcess);
  const activePresetName = useStudioStore((s) => s.activePresetName);
  const setUploadedTrackName = useStudioStore((s) => s.setUploadedTrackName);
  const setActivePresetMeta = useStudioStore((s) => s.setActivePresetMeta);
  const pushToast = useStudioStore((s) => s.pushToast);

  const { user, signInWithGoogle, getFreshIdToken, authError } = useAuth();

  // Audio Setup state
  const [devices, setDevices] = useState<AudioDeviceOption[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState('default');
  const [audioError, setAudioError] = useState<string | null>(null);

  // Save / Fork Preset state
  const [patchName, setPatchName] = useState('');
  const [patchDesc, setPatchDesc] = useState('');
  const [isPublic, setIsPublic] = useState(true);
  const [previewThumb, setPreviewThumb] = useState<string>('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedSlug, setSavedSlug] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);

  // Video Export state
  const [exportDuration, setExportDuration] = useState<number>(10);
  const [exportFps, setExportFps] = useState<30 | 60>(60);
  const [exportBitrate, setExportBitrate] = useState<number>(16);
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState(0);
  const [exportStatus, setExportStatus] = useState('');
  const [exportResult, setExportResult] = useState<VideoExportResult | null>(null);
  const [exportDownloadUrl, setExportDownloadUrl] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const abortExportRef = useRef<AbortController | null>(null);
  const [exportMode, setExportMode] = useState<ExportMode>('realtime');

  // Default to the offline renderer whenever a local stem is loaded
  useEffect(() => {
    if (activeModal !== 'export' || isExporting || offlineRenderActive) return;
    setExportMode(studioAudioEngine.hasOfflineRenderableSource() ? 'offline' : 'realtime');
  }, [activeModal]);

  // Device hot-swapping listener when Audio Setup modal opens
  useEffect(() => {
    if (activeModal !== 'audio') return;
    setAudioError(null);
    const refresh = () => {
      studioAudioEngine.listAudioInputDevices().then(setDevices);
    };
    refresh();
    navigator.mediaDevices?.addEventListener?.('devicechange', refresh);
    return () => {
      navigator.mediaDevices?.removeEventListener?.('devicechange', refresh);
    };
  }, [activeModal]);

  // Capture live WebGL2 snapshot when Save Preset modal opens
  useEffect(() => {
    if (activeModal !== 'save') return;
    setSaveError(null);
    setSavedSlug(null);
    setCopiedLink(false);
    setPatchName(
      forkTarget ? `${forkTarget.name} (Fork)` : activePresetName || 'Untitled Studio Patch'
    );
    setPatchDesc(forkTarget?.description || '');
    captureThumbnail().then((url) => setPreviewThumb(url));
  }, [activeModal, forkTarget, activePresetName, captureThumbnail]);

  // Revoke previous MP4 blob URL on unmount/close
  useEffect(() => {
    return () => {
      if (exportDownloadUrl) URL.revokeObjectURL(exportDownloadUrl);
    };
  }, [exportDownloadUrl]);

  const closeModal = () => {
    // An offline render can take minutes; only its explicit Cancel button may stop it
    if (offlineRenderActive) return;
    if (isExporting && abortExportRef.current) {
      abortExportRef.current.abort();
      setIsExporting(false);
      onSetExportLockResolution(false);
    }
    onClearForkTarget();
    setActiveModal('none');
  };

  const handleActivateLiveDevice = async () => {
    setAudioError(null);
    try {
      await studioAudioEngine.initializeOrResume(dspConfig);
      await studioAudioEngine.switchToLiveInput(selectedDeviceId);
      const updated = await studioAudioEngine.listAudioInputDevices();
      setDevices(updated);
    } catch (err: unknown) {
      setAudioError(
        err instanceof Error
          ? err.message
          : 'Microphone / audio interface permission was denied.'
      );
    }
  };

  const handleUploadStem = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setAudioError(null);
    if (file.size > 50 * 1024 * 1024) {
      setAudioError('Audio stem exceeds the 50 MB local buffer safety limit.');
      return;
    }
    try {
      await studioAudioEngine.initializeOrResume(dspConfig);
      await studioAudioEngine.loadAudioFile(file);
      setUploadedTrackName(file.name);
      closeModal();
    } catch {
      setAudioError('Unsupported audio codec. Please upload WAV, FLAC, MP3, OGG, or M4A.');
    }
  };

  const handleSaveCloudPreset = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaveError(null);
    if (!user) {
      const signedIn = await signInWithGoogle();
      if (!signedIn) return;
    }

    setSaving(true);
    try {
      const token = await getFreshIdToken();
      if (!token) throw new Error('Authentication session expired. Please sign in again.');

      const endpoint = forkTarget?.slug
        ? `/api/presets/${encodeURIComponent(forkTarget.slug)}/fork`
        : '/api/presets';

      const payload = forkTarget?.slug
        ? {
            name: patchName.trim(),
            description: patchDesc.trim(),
            thumbnailDataUrl: previewThumb || undefined,
            isPublic,
          }
        : {
            name: patchName.trim(),
            description: patchDesc.trim(),
            shaderId: forkTarget ? forkTarget.shaderId : shaderId,
            version: '1.0',
            dspConfig: forkTarget ? forkTarget.dspConfig : dspConfig,
            uniforms: forkTarget ? forkTarget.uniforms : uniforms,
            modulations: forkTarget ? forkTarget.modulations : modulations,
            postProcess: forkTarget ? forkTarget.postProcess : postProcess,
            thumbnailDataUrl: previewThumb || undefined,
            isPublic,
          };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.preset?.slug) {
        throw new Error(data.error || `Database save failed (HTTP ${res.status})`);
      }

      const slug = data.preset.slug as string;
      setSavedSlug(slug);
      setActivePresetMeta(data.preset.name, slug);
      window.history.replaceState(null, '', `/p/${slug}`);
      pushToast(
        'success',
        forkTarget ? `Forked patch saved to Cloud SQL (/p/${slug}).` : `Patch saved to Cloud SQL (/p/${slug}).`
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to save cloud preset to database';
      setSaveError(msg);
      pushToast('error', msg);
    } finally {
      setSaving(false);
    }
  };

  const handleStartVideoExport = async () => {
    if (!canvasRef.current) return;
    setExportError(null);
    setExportResult(null);
    if (exportDownloadUrl) {
      URL.revokeObjectURL(exportDownloadUrl);
      setExportDownloadUrl(null);
    }

    await studioAudioEngine.initializeOrResume(dspConfig);
    onSetExportLockResolution(true);
    setIsExporting(true);
    setExportProgress(0.02);
    setExportStatus('Verifying WebCodecs hardware encoders...');

    const abortController = new AbortController();
    abortExportRef.current = abortController;

    try {
      const { recordStudioCanvasVideo } = await import('../export/videoExporter');
      const result = await recordStudioCanvasVideo(
        {
          canvas: canvasRef.current,
          durationSeconds: exportDuration,
          fps: exportFps,
          bitrateMbps: exportBitrate,
          onProgress: (ratio, statusText) => {
            setExportProgress(ratio);
            setExportStatus(statusText);
          },
        },
        abortController.signal
      );

      const url = URL.createObjectURL(result.blob);
      setExportResult(result);
      setExportDownloadUrl(url);
      setExportProgress(1);
      setExportStatus(`Completed via ${result.engineUsed}`);
    } catch (err: unknown) {
      if (!abortController.signal.aborted) {
        const msg = err instanceof Error ? err.message : 'Video export failed';
        setExportError(msg);
        pushToast('error', msg);
      }
    } finally {
      setIsExporting(false);
      onSetExportLockResolution(false);
    }
  };

  if (activeModal === 'none') return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-40 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
      onClick={closeModal}
    >
      <div
        className="w-full max-w-lg max-h-full overflow-y-auto overscroll-contain bg-[#121215] border border-white/12 rounded-xl text-[#F4F4F6]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* AUDIO SETUP MODAL */}
        {activeModal === 'audio' && (
          <div>
            <div className="flex items-center justify-between px-6 py-4 border-b border-white/8">
              <div>
                <h2 className="text-base font-semibold">Studio Audio Routing</h2>
                <div className="mt-0.5 flex items-center gap-1.5 text-xs text-emerald-400">
                  <Lock className="w-3.5 h-3.5 shrink-0" />
                  <span>100% Local Audio Processing · Zero server audio streaming</span>
                </div>
              </div>
              <button
                type="button"
                onClick={closeModal}
                aria-label="Close modal"
                className="p-1.5 text-[#8A8A93] hover:text-white rounded-md"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 space-y-6">
              {audioError && (
                <p className="text-xs text-amber-400 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
                  {audioError}
                </p>
              )}

              {/* Live Hardware Input */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-sm font-medium">
                    <Mic className="w-4 h-4 text-emerald-400" />
                    <span>Live Audio Interface / Loopback</span>
                  </div>
                  <span className="text-xs text-[#8A8A93] font-mono tabular-nums">
                    48 kHz · Raw DSP
                  </span>
                </div>
                <p className="text-xs text-[#8A8A93] leading-relaxed">
                  Echo cancellation, noise suppression, and auto-gain are disabled to preserve mastering dynamic range.
                </p>

                <div className="flex items-center gap-2">
                  <select
                    value={selectedDeviceId}
                    onChange={(e) => setSelectedDeviceId(e.target.value)}
                    aria-label="Select Audio Input Interface"
                    className="flex-1 px-3 py-2 text-xs bg-[#09090B] border border-white/12 rounded-lg focus:outline-none focus:border-cyan-400"
                  >
                    <option value="default">System Default Audio Input</option>
                    {devices.map((d) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={handleActivateLiveDevice}
                    className="px-4 py-2 text-xs font-medium bg-emerald-500 hover:bg-emerald-400 text-[#09090B] rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    Connect Live
                  </button>
                </div>

                {/* Hardware Feedback Protection Notice */}
                <div className="flex items-center justify-between gap-2 pt-1 px-3 py-2 rounded-lg bg-emerald-500/10 border border-emerald-400/25">
                  <div className="flex items-center gap-2 text-xs text-emerald-300 font-medium">
                    <VolumeX className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <span>Monitor Muted (Feedback Protection)</span>
                  </div>
                  <span className="text-[11px] text-[#A1A1AA]">
                    Routes to FFT only · Never speakers
                  </span>
                </div>
              </div>

              <div className="border-t border-white/8" />

              {/* Upload Studio Stem */}
              <div className="space-y-2.5">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <Upload className="w-4 h-4 text-cyan-400" />
                  <span>Local Studio Stem / Master Track</span>
                </div>
                <label className="flex items-center justify-between px-4 py-3 bg-[#09090B] hover:bg-white/[0.03] border border-dashed border-white/15 rounded-lg cursor-pointer transition-colors">
                  <span className="text-xs text-[#A1A1AA]">
                    Select WAV, FLAC, MP3, OGG, or M4A file (up to 50 MB)
                  </span>
                  <span className="px-3 py-1 text-xs font-medium bg-white/10 text-white rounded-md">
                    Browse
                  </span>
                  <input
                    type="file"
                    accept="audio/*,.wav,.flac,.mp3,.ogg,.m4a"
                    onChange={handleUploadStem}
                    className="hidden"
                  />
                </label>
              </div>

              <div className="border-t border-white/8" />

              {/* Internal Reference Synth */}
              <div className="space-y-2.5">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <Radio className="w-4 h-4 text-amber-400" />
                  <span>Internal Calibration Generator</span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {(
                    [
                      ['mastering_groove', '124 BPM Studio Groove'],
                      ['sine_sweep', 'Log Sine Sweep'],
                      ['sub_pulse', '808 Sub Transient'],
                      ['pink_noise', 'Pink Noise (-3dB/oct)'],
                    ] as Array<[TestSignalMode, string]>
                  ).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={async () => {
                        await studioAudioEngine.initializeOrResume(dspConfig);
                        studioAudioEngine.switchToTestSynth(mode);
                        closeModal();
                      }}
                      className="px-3 py-2 text-xs text-left bg-[#09090B] hover:bg-white/8 border border-white/10 rounded-lg transition-colors"
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* SAVE / SHARE CLOUD PRESET MODAL */}
        {activeModal === 'save' && (
          <div>
            <div className="flex items-center justify-between px-6 py-4 border-b border-white/8">
              <h2 className="text-base font-semibold">
                {forkTarget ? `Fork "${forkTarget.name}"` : 'Save & Share Cloud Patch'}
              </h2>
              <button
                type="button"
                onClick={closeModal}
                aria-label="Close modal"
                className="p-1.5 text-[#8A8A93] hover:text-white rounded-md"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveCloudPreset} className="p-6 space-y-4">
              {previewThumb && (
                <div className="h-36 w-full rounded-lg overflow-hidden bg-[#09090B] border border-white/10">
                  <img
                    src={previewThumb}
                    alt="Captured WebGL2 canvas thumbnail"
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover"
                  />
                </div>
              )}

              {(saveError || authError) && (
                <p className="text-xs text-amber-400 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
                  {saveError || authError}
                </p>
              )}

              {savedSlug ? (
                <div className="space-y-4 py-2">
                  <p className="text-sm text-emerald-300 font-medium">
                    Patch published to Cloud Library.
                  </p>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      readOnly
                      value={`${window.location.origin}/p/${savedSlug}`}
                      className="flex-1 px-3 py-2 font-mono text-xs bg-[#09090B] text-[#E4E4E7] border border-white/12 rounded-lg"
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        await navigator.clipboard.writeText(
                          `${window.location.origin}/p/${savedSlug}`
                        );
                        setCopiedLink(true);
                      }}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-cyan-500 hover:bg-cyan-400 text-[#09090B] rounded-lg transition-colors whitespace-nowrap shrink-0"
                    >
                      {copiedLink ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      {copiedLink ? 'Copied' : 'Copy Link'}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div>
                    <label htmlFor="patch-name-input" className="block text-xs text-[#A1A1AA] mb-1">
                      Patch Name
                    </label>
                    <input
                      id="patch-name-input"
                      type="text"
                      required
                      minLength={2}
                      maxLength={64}
                      value={patchName}
                      onChange={(e) => setPatchName(e.target.value)}
                      className="w-full px-3 py-2 text-sm bg-[#09090B] border border-white/12 rounded-lg focus:outline-none focus:border-cyan-400"
                    />
                  </div>

                  <div>
                    <label htmlFor="patch-desc-input" className="block text-xs text-[#A1A1AA] mb-1">
                      Producer Notes (Optional)
                    </label>
                    <textarea
                      id="patch-desc-input"
                      rows={2}
                      maxLength={240}
                      value={patchDesc}
                      onChange={(e) => setPatchDesc(e.target.value)}
                      placeholder="Describe the reactivity, target genre, or stem routing..."
                      className="w-full px-3 py-2 text-xs bg-[#09090B] border border-white/12 rounded-lg focus:outline-none focus:border-cyan-400 resize-none"
                    />
                  </div>

                  <label className="flex items-center justify-between pt-1 cursor-pointer">
                    <span className="text-xs text-[#D4D4D8]">
                      List in public Cloud Feed & enable /p/:slug preview card
                    </span>
                    <input
                      type="checkbox"
                      checked={isPublic}
                      onChange={(e) => setIsPublic(e.target.checked)}
                      className="w-4 h-4 accent-cyan-500 rounded"
                    />
                  </label>

                  <div className="pt-2 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={closeModal}
                      className="px-4 py-2 text-xs font-medium text-[#A1A1AA] hover:text-white rounded-lg"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={saving}
                      className="px-4 py-2 text-xs font-medium bg-cyan-500 hover:bg-cyan-400 disabled:opacity-50 text-[#09090B] rounded-lg transition-colors whitespace-nowrap shrink-0"
                    >
                      {saving
                        ? 'Saving...'
                        : user
                        ? 'Save Cloud Patch'
                        : 'Sign In & Save Patch'}
                    </button>
                  </div>
                </>
              )}
            </form>
          </div>
        )}

        {/* VIDEO EXPORT MODAL */}
        {activeModal === 'export' && (
          <div>
            <div className="flex items-center justify-between px-6 py-4 border-b border-white/8">
              <div className="flex items-center gap-2">
                <Film className="w-4 h-4 text-cyan-400" />
                <h2 className="text-base font-semibold">Render Studio Video (WebCodecs MP4)</h2>
              </div>
              <button
                type="button"
                onClick={closeModal}
                disabled={offlineRenderActive}
                aria-label="Close modal"
                className="p-1.5 text-[#8A8A93] hover:text-white disabled:opacity-30 disabled:hover:text-[#8A8A93] rounded-md"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Export mode: wall-clock capture of the live preview vs. deterministic offline render */}
            <div className="px-6 pt-5">
              <div
                role="tablist"
                aria-label="Export mode"
                className="grid grid-cols-2 gap-1 p-1 bg-[#09090B] border border-white/10 rounded-lg"
              >
                {(
                  [
                    ['realtime', 'Real-time Capture'],
                    ['offline', 'Offline 60 fps Render'],
                  ] as Array<[ExportMode, string]>
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    role="tab"
                    aria-selected={exportMode === mode}
                    disabled={isExporting || offlineRenderActive}
                    onClick={() => setExportMode(mode)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors disabled:cursor-not-allowed ${
                      exportMode === mode
                        ? 'bg-white/10 text-white'
                        : 'text-[#8A8A93] hover:text-white disabled:hover:text-[#8A8A93]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {exportMode === 'offline' ? (
              <div className="p-6">
                <Suspense
                  fallback={
                    <p className="flex items-center gap-2 text-xs text-[#8A8A93]" role="status">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      Loading the offline renderer…
                    </p>
                  }
                >
                  <OfflineRenderPanel bridge={offlineRenderBridge} />
                </Suspense>
              </div>
            ) : (
              <div className="p-6 space-y-5">
                <p className="text-xs text-[#8A8A93] leading-relaxed">
                  Captures the full-resolution WebGL2 post-processed canvas and synchronized stereo PCM audio directly in your browser via hardware-accelerated WebCodecs H.264 + AAC/Opus MP4 muxing.
                </p>

                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs text-[#A1A1AA] mb-1">Duration</label>
                    <select
                      disabled={isExporting}
                      value={exportDuration}
                      onChange={(e) => setExportDuration(Number(e.target.value))}
                      className="w-full px-3 py-2 text-xs font-mono bg-[#09090B] border border-white/12 rounded-lg"
                    >
                      <option value={5}>5 Seconds</option>
                      <option value={10}>10 Seconds</option>
                      <option value={15}>15 Seconds</option>
                      <option value={30}>30 Seconds</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs text-[#A1A1AA] mb-1">Framerate</label>
                    <select
                      disabled={isExporting}
                      value={exportFps}
                      onChange={(e) => setExportFps(Number(e.target.value) as 30 | 60)}
                      className="w-full px-3 py-2 text-xs font-mono bg-[#09090B] border border-white/12 rounded-lg"
                    >
                      <option value={60}>60 FPS</option>
                      <option value={30}>30 FPS</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs text-[#A1A1AA] mb-1">Target Bitrate</label>
                    <select
                      disabled={isExporting}
                      value={exportBitrate}
                      onChange={(e) => setExportBitrate(Number(e.target.value))}
                      className="w-full px-3 py-2 text-xs font-mono bg-[#09090B] border border-white/12 rounded-lg"
                    >
                      <option value={8}>8 Mbps</option>
                      <option value={16}>16 Mbps</option>
                      <option value={24}>24 Mbps</option>
                    </select>
                  </div>
                </div>

                {exportError && (
                  <p className="text-xs text-amber-400 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
                    {exportError}
                  </p>
                )}

                {(isExporting || exportResult) && (
                  <div className="space-y-2 pt-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-[#D4D4D8]">{exportStatus}</span>
                      <span className="font-mono tabular-nums text-cyan-300">
                        {Math.round(exportProgress * 100)}%
                      </span>
                    </div>
                    <div className="h-2 w-full bg-[#09090B] rounded-full overflow-hidden border border-white/8">
                      <div
                        className="h-full bg-cyan-400 transition-transform duration-150 origin-left"
                        style={{ transform: `scaleX(${exportProgress})` }}
                      />
                    </div>
                  </div>
                )}

                <div className="pt-2 flex items-center justify-end gap-2">
                  {exportResult && exportDownloadUrl && (
                    <a
                      href={exportDownloadUrl}
                      download={exportResult.filename}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-emerald-500 hover:bg-emerald-400 text-[#09090B] rounded-lg transition-colors whitespace-nowrap shrink-0"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Download {exportResult.filename.split('.').pop()?.toUpperCase()}
                    </a>
                  )}

                  {isExporting ? (
                    <button
                      type="button"
                      onClick={() => abortExportRef.current?.abort()}
                      className="px-4 py-2 text-xs font-medium bg-rose-500/20 text-rose-300 border border-rose-500/40 rounded-lg"
                    >
                      Stop Capture
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handleStartVideoExport}
                      className="px-4 py-2 text-xs font-medium bg-cyan-500 hover:bg-cyan-400 text-[#09090B] rounded-lg transition-colors whitespace-nowrap shrink-0"
                    >
                      Start Render
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
