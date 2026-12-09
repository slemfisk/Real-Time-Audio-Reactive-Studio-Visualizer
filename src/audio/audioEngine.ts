import type {
  AudioDeviceOption,
  AudioSourceType,
  DspConfig,
  FftSizeOption,
  LiveTelemetryState,
  TestSignalMode,
} from '../types/studio';
import {
  ReactivityCore,
  SPECTRUM_SMOOTHING_TIME_CONSTANT,
  createTelemetryState,
} from './reactivityCore';
import { liveStemBank } from './stemSidechain';

const WORKLET_MODULE_CODE = `
class StudioMeterProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._frameCounter = 0;
    this._peakHold = 0;
    this._sumSq = 0;
    this._samples = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (input && input.length > 0) {
      const ch0 = input[0];
      const ch1 = input.length > 1 ? input[1] : ch0;
      const len = ch0.length;
      for (let i = 0; i < len; i++) {
        const l = ch0[i];
        const r = ch1[i];
        const m = 0.5 * (l + r);
        this._sumSq += m * m;
        const absMax = Math.max(Math.abs(l), Math.abs(r));
        if (absMax > this._peakHold) this._peakHold = absMax;
      }
      this._samples += len;
      this._frameCounter++;
      if (this._frameCounter >= 6 && this._samples > 0) {
        const rms = Math.sqrt(this._sumSq / this._samples);
        this.port.postMessage({ rms, peak: this._peakHold });
        this._frameCounter = 0;
        this._peakHold = 0;
        this._sumSq = 0;
        this._samples = 0;
      }
    }
    return true;
  }
}

class StudioPcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._recording = false;
    this._chunkSize = 1024;
    this._leftBuf = new Float32Array(1024);
    this._rightBuf = new Float32Array(1024);
    this._cursor = 0;
    this.port.onmessage = (e) => {
      if (e.data && typeof e.data.recording === 'boolean') {
        this._recording = e.data.recording;
        if (!this._recording && this._cursor > 0) {
          const remL = this._leftBuf.slice(0, this._cursor);
          const remR = this._rightBuf.slice(0, this._cursor);
          this.port.postMessage({ left: remL, right: remR }, [remL.buffer, remR.buffer]);
          this._cursor = 0;
        }
      }
    };
  }
  process(inputs) {
    if (!this._recording) return true;
    const input = inputs[0];
    const ch0 = input && input.length > 0 ? input[0] : null;
    const ch1 = input && input.length > 1 ? input[1] : ch0;
    const len = ch0 ? ch0.length : 128;

    for (let i = 0; i < len; i++) {
      this._leftBuf[this._cursor] = ch0 ? ch0[i] : 0;
      this._rightBuf[this._cursor] = ch1 ? ch1[i] : 0;
      this._cursor++;
      if (this._cursor >= this._chunkSize) {
        const outL = this._leftBuf.slice(0);
        const outR = this._rightBuf.slice(0);
        this.port.postMessage({ left: outL, right: outR }, [outL.buffer, outR.buffer]);
        this._cursor = 0;
      }
    }
    return true;
  }
}

registerProcessor('studio-meter-processor', StudioMeterProcessor);
registerProcessor('studio-pcm-capture-processor', StudioPcmCaptureProcessor);
`;

type FftViewMap = Record<FftSizeOption, Float32Array<ArrayBuffer>>;

export class StudioAudioEngine {
  private ctx: AudioContext | null = null;

  /**
   * Strict Dual-Bus Topology for Hardware Feedback Protection:
   * - analysisBus: Receives Live Input, File Player, or Test Synth -> routes ONLY to AnalyserNodes & Worklets (NEVER to ctx.destination).
   * - playbackMonitorGain: Receives ONLY File Player or Test Synth -> routes to ctx.destination.
   * - liveZeroSink: Dedicated muted GainNode (gain = 0) keeping Web Audio pull graph active when needed, NEVER unmuted.
   */
  private analysisBus: GainNode | null = null;
  private playbackMonitorGain: GainNode | null = null;
  private liveZeroSink: GainNode | null = null;
  /** False while Live Input is active: the monitor bus is then disconnected from the speakers. */
  private monitorConnectedToSpeakers: boolean = false;

  private splitter: ChannelSplitterNode | null = null;
  private stereoUpmix: GainNode | null = null;
  private analyserMono: AnalyserNode | null = null;
  private analyserLeft: AnalyserNode | null = null;
  private analyserRight: AnalyserNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private pcmCaptureWorklet: AudioWorkletNode | null = null;
  private hasWorkletModule: boolean = false;

  // Active sources
  private sourceType: AudioSourceType = 'synth';
  private testMode: TestSignalMode = 'mastering_groove';
  private activeFftSize: FftSizeOption = 2048;
  private liveStream: MediaStream | null = null;
  private liveSourceNode: MediaStreamAudioSourceNode | null = null;
  private activeDeviceId: string = 'default';

  private audioElement: HTMLAudioElement | null = null;
  private mediaElementSource: MediaElementAudioSourceNode | null = null;
  private uploadedBlobUrl: string | null = null;
  private readonly waveformPeaks: Float32Array = new Float32Array(160);

  // Loaded stem, kept so the offline renderer can analyse and encode the exact PCM
  private sourceFile: File | null = null;
  private decodedFileBuffer: AudioBuffer | null = null;
  private decodePromise: Promise<AudioBuffer> | null = null;

  // Test Synth state
  private synthOutputGain: GainNode | null = null;
  private synthCleanupFns: Array<() => void> = [];
  private synthSchedulerId: number | null = null;
  private isPlaying: boolean = false;

  // Worklet off-thread readings
  private workletPeak: number = 0;
  private workletRms: number = 0;
  private hasWorkletReadings: boolean = false;

  // Pre-allocated max-capacity backing buffers (allocated ONCE at construction; zero runtime allocations)
  private readonly maxFftBacking: Float32Array<ArrayBuffer> = new Float32Array(2048);
  private readonly maxMonoBacking: Float32Array<ArrayBuffer> = new Float32Array(4096);
  private readonly maxLeftBacking: Float32Array<ArrayBuffer> = new Float32Array(4096);
  private readonly maxRightBacking: Float32Array<ArrayBuffer> = new Float32Array(4096);

  private readonly fftViews: FftViewMap;
  private readonly monoViews: FftViewMap;
  private readonly leftViews: FftViewMap;
  private readonly rightViews: FftViewMap;

  // Band / onset / dynamics math shared with the offline renderer
  private readonly reactivity: ReactivityCore = new ReactivityCore();

  // 1024 x 2 GPU texture upload buffers (Row 0: Spectrum [0..1], Row 1: Waveform [0..1])
  public readonly audioTextureData: Float32Array = this.reactivity.audioTextureData;
  public readonly audioTextureByteFallback: Uint8Array = this.reactivity.audioTextureByteFallback;

  public readonly telemetry: LiveTelemetryState = createTelemetryState();

  private onStateCallbacks: Set<() => void> = new Set();

  constructor() {
    // Pre-build fixed subarray views once at initialization so applyFftSize() allocates zero arrays
    this.fftViews = {
      1024: this.maxFftBacking.subarray(0, 512),
      2048: this.maxFftBacking.subarray(0, 1024),
      4096: this.maxFftBacking.subarray(0, 2048),
    };
    this.monoViews = {
      1024: this.maxMonoBacking.subarray(0, 1024),
      2048: this.maxMonoBacking.subarray(0, 2048),
      4096: this.maxMonoBacking.subarray(0, 4096),
    };
    this.leftViews = {
      1024: this.maxLeftBacking.subarray(0, 1024),
      2048: this.maxLeftBacking.subarray(0, 2048),
      4096: this.maxLeftBacking.subarray(0, 4096),
    };
    this.rightViews = {
      1024: this.maxRightBacking.subarray(0, 1024),
      2048: this.maxRightBacking.subarray(0, 2048),
      4096: this.maxRightBacking.subarray(0, 4096),
    };
  }

  public subscribeState(cb: () => void): () => void {
    this.onStateCallbacks.add(cb);
    return () => this.onStateCallbacks.delete(cb);
  }

  private notifyState(): void {
    this.onStateCallbacks.forEach((cb) => cb());
  }

  public getContextState(): AudioContextState | 'uninitialized' {
    return this.ctx ? this.ctx.state : 'uninitialized';
  }

  public getSampleRate(): number {
    return this.ctx ? this.ctx.sampleRate : 48000;
  }

  public getIsPlaying(): boolean {
    return this.isPlaying;
  }

  public getSourceType(): AudioSourceType {
    return this.sourceType;
  }

  public getTestMode(): TestSignalMode {
    return this.testMode;
  }

  public isLiveFeedbackProtected(): boolean {
    return this.sourceType === 'live';
  }

  public getWaveformPeaks(): Float32Array {
    return this.waveformPeaks;
  }

  public getAudioElement(): HTMLAudioElement | null {
    return this.audioElement;
  }

  /**
   * Must be invoked inside a user gesture (pointerdown / keydown) for Autoplay compliance.
   */
  public async initializeOrResume(dspConfig: DspConfig): Promise<void> {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx({
        latencyHint: 'interactive',
      });

      this.analysisBus = this.ctx.createGain();
      this.analysisBus.gain.value = Math.pow(10, dspConfig.inputGainDb / 20);

      // Playback monitor bus is strictly for local stems and test synth — NEVER connected from live input
      this.playbackMonitorGain = this.ctx.createGain();
      this.playbackMonitorGain.gain.value = 0.85;
      this.playbackMonitorGain.connect(this.ctx.destination);
      this.monitorConnectedToSpeakers = true;

      // Zero-gain sink ensures Web Audio graph pulls AudioWorklet nodes even when speaker output is silent
      this.liveZeroSink = this.ctx.createGain();
      this.liveZeroSink.gain.setValueAtTime(0.0, this.ctx.currentTime);
      this.liveZeroSink.connect(this.ctx.destination);

      this.splitter = this.ctx.createChannelSplitter(2);
      // The splitter splits discretely: fed a mono stem or mic directly, its right output is
      // silence and the stem reads as fully wide. Up-mixing to stereo first ('speakers' copies
      // mono to L and R) gives mono sources 0 width and +1 correlation, as offline analysis does.
      this.stereoUpmix = this.ctx.createGain();
      this.stereoUpmix.channelCount = 2;
      this.stereoUpmix.channelCountMode = 'explicit';
      this.stereoUpmix.channelInterpretation = 'speakers';
      this.analyserMono = this.ctx.createAnalyser();
      this.analyserLeft = this.ctx.createAnalyser();
      this.analyserRight = this.ctx.createAnalyser();

      this.applyFftSize(dspConfig.fftSize);

      this.analyserMono.smoothingTimeConstant = SPECTRUM_SMOOTHING_TIME_CONSTANT;
      this.analyserLeft.smoothingTimeConstant = 0.2;
      this.analyserRight.smoothingTimeConstant = 0.2;

      // Analysis graph topology: analysisBus -> AnalyserMono + ChannelSplitter(L/R) -> liveZeroSink(0.0)
      this.analysisBus.connect(this.analyserMono);
      this.analysisBus.connect(this.stereoUpmix);
      this.stereoUpmix.connect(this.splitter);
      this.splitter.connect(this.analyserLeft, 0);
      this.splitter.connect(this.analyserRight, 1);
      this.analyserMono.connect(this.liveZeroSink);

      if (this.ctx.audioWorklet) {
        let blobUrl = '';
        try {
          const blob = new Blob([WORKLET_MODULE_CODE], { type: 'application/javascript' });
          blobUrl = URL.createObjectURL(blob);
          await this.ctx.audioWorklet.addModule(blobUrl);
          this.hasWorkletModule = true;

          this.workletNode = new AudioWorkletNode(this.ctx, 'studio-meter-processor');
          this.workletNode.port.onmessage = (evt: MessageEvent<{ rms: number; peak: number }>) => {
            this.workletRms = evt.data.rms;
            this.workletPeak = evt.data.peak;
            this.hasWorkletReadings = true;
          };
          this.analysisBus.connect(this.workletNode);
          this.workletNode.connect(this.liveZeroSink);
        } catch {
          this.hasWorkletModule = false;
          this.hasWorkletReadings = false;
        } finally {
          if (blobUrl) URL.revokeObjectURL(blobUrl);
        }
      }

      this.ctx.onstatechange = () => this.notifyState();
    }

    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    if (this.sourceType === 'synth' && !this.isPlaying) {
      this.startTestSynth(this.testMode);
    }

    this.notifyState();
  }

  /**
   * Attaches a sample-accurate stereo PCM tap to analysisBus for WebCodecs AudioEncoder muxing.
   * Works cleanly across 44.1 kHz and 48 kHz AudioContext sample rates.
   */
  public startPcmCaptureTap(
    onStereoChunk: (left: Float32Array, right: Float32Array) => void
  ): () => void {
    if (!this.ctx || !this.analysisBus || !this.liveZeroSink) {
      return () => {};
    }

    if (this.hasWorkletModule) {
      if (!this.pcmCaptureWorklet) {
        this.pcmCaptureWorklet = new AudioWorkletNode(this.ctx, 'studio-pcm-capture-processor');
        this.analysisBus.connect(this.pcmCaptureWorklet);
        this.pcmCaptureWorklet.connect(this.liveZeroSink);
      }
      const node = this.pcmCaptureWorklet;
      node.port.onmessage = (e: MessageEvent<{ left: Float32Array; right: Float32Array }>) => {
        if (e.data?.left && e.data?.right) {
          onStereoChunk(e.data.left, e.data.right);
        }
      };
      node.port.postMessage({ recording: true });

      return () => {
        node.port.postMessage({ recording: false });
        node.port.onmessage = null;
      };
    }

    // Fallback ScriptProcessorNode for older engines without AudioWorklet
    const proc = this.ctx.createScriptProcessor(1024, 2, 2);
    proc.onaudioprocess = (e: AudioProcessingEvent) => {
      const inBuf = e.inputBuffer;
      const ch0 = inBuf.getChannelData(0);
      const ch1 = inBuf.numberOfChannels > 1 ? inBuf.getChannelData(1) : ch0;
      onStereoChunk(new Float32Array(ch0), new Float32Array(ch1));
      // Ensure output buffer of processor stays strictly 0.0
      for (let ch = 0; ch < e.outputBuffer.numberOfChannels; ch++) {
        e.outputBuffer.getChannelData(ch).fill(0);
      }
    };
    this.analysisBus.connect(proc);
    proc.connect(this.liveZeroSink);

    return () => {
      proc.onaudioprocess = null;
      proc.disconnect();
    };
  }

  public createExportAudioStream(): MediaStream | null {
    if (!this.ctx || !this.analysisBus) return null;
    const dest = this.ctx.createMediaStreamDestination();
    this.analysisBus.connect(dest);
    return dest.stream;
  }

  public applyFftSize(fftSize: FftSizeOption): void {
    this.activeFftSize = fftSize;
    if (!this.analyserMono || !this.analyserLeft || !this.analyserRight) return;
    this.analyserMono.fftSize = fftSize;
    this.analyserLeft.fftSize = fftSize;
    this.analyserRight.fftSize = fftSize;
  }

  public setInputGainDb(gainDb: number): void {
    if (!this.analysisBus || !this.ctx) return;
    const linear = Math.pow(10, gainDb / 20);
    this.analysisBus.gain.setTargetAtTime(linear, this.ctx.currentTime, 0.015);
  }

  public async listAudioInputDevices(): Promise<AudioDeviceOption[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices
        .filter((d) => d.kind === 'audioinput')
        .map((d, idx) => ({
          deviceId: d.deviceId || 'default',
          label: d.label || `Studio Input ${idx + 1}`,
        }));
    } catch {
      return [];
    }
  }

  /**
   * Connects Live Microphone / Audio Interface strictly to analysisBus ONLY.
   * MediaStreamAudioSourceNode NEVER connects to playbackMonitorGain or ctx.destination.
   */
  public async switchToLiveInput(deviceId?: string): Promise<void> {
    if (!this.ctx || !this.analysisBus) return;
    if (this.ctx.state === 'suspended') await this.ctx.resume();

    this.teardownCurrentSource();
    this.sourceType = 'live';

    // Immediately zero the speaker playback bus and cut it from the speakers
    this.muteMonitorForLiveInput();
    if (this.liveZeroSink) {
      this.liveZeroSink.gain.cancelScheduledValues(this.ctx.currentTime);
      this.liveZeroSink.gain.setValueAtTime(0.0, this.ctx.currentTime);
    }

    const selectedDevice = deviceId || this.activeDeviceId;
    this.activeDeviceId = selectedDevice;

    const audioConstraints: MediaTrackConstraints = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 2,
      sampleRate: 48000,
    };
    if (selectedDevice && selectedDevice !== 'default') {
      audioConstraints.deviceId = { exact: selectedDevice };
    }

    const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
    this.liveStream = stream;
    this.liveSourceNode = this.ctx.createMediaStreamSource(stream);
    // Connect EXCLUSIVELY to analysisBus -> AnalyserNodes (zero path to speakers)
    this.liveSourceNode.connect(this.analysisBus);
    this.isPlaying = true;

    stream.getAudioTracks().forEach((track) => {
      track.onended = () => {
        if (this.sourceType === 'live') {
          this.switchToTestSynth(this.testMode);
        }
      };
    });

    this.notifyState();
  }

  public async loadAudioFile(file: File): Promise<void> {
    if (!this.ctx || !this.analysisBus || !this.playbackMonitorGain) return;
    if (this.ctx.state === 'suspended') await this.ctx.resume();

    this.teardownCurrentSource();
    this.sourceType = 'file';
    this.restoreMonitorForPlayback();

    if (this.uploadedBlobUrl) {
      URL.revokeObjectURL(this.uploadedBlobUrl);
      this.uploadedBlobUrl = null;
    }

    const blobUrl = URL.createObjectURL(file);
    this.uploadedBlobUrl = blobUrl;

    const audio = new Audio();
    audio.src = blobUrl;
    audio.loop = true;
    audio.crossOrigin = 'anonymous';
    audio.preload = 'auto';

    this.audioElement = audio;
    this.mediaElementSource = this.ctx.createMediaElementSource(audio);
    this.mediaElementSource.connect(this.analysisBus);
    this.mediaElementSource.connect(this.playbackMonitorGain);

    this.sourceFile = file;
    // Eagerly decode moderate files for the transport waveform; larger stems are decoded
    // on demand when an offline render is requested.
    if (file.size <= 45 * 1024 * 1024) {
      this.decodeSourceFile(file).catch(() => {});
    }

    await audio.play();
    this.isPlaying = true;
    audio.onpause = () => {
      this.isPlaying = false;
      this.notifyState();
    };
    audio.onplay = () => {
      this.isPlaying = true;
      this.notifyState();
    };
    audio.ondurationchange = () => this.notifyState();

    this.notifyState();
  }

  /** True when a local stem is the active source, i.e. there is PCM the offline renderer can step through. */
  public hasOfflineRenderableSource(): boolean {
    return this.sourceType === 'file' && this.sourceFile !== null;
  }

  /**
   * Decodes an analysis-only sidechain stem at the AudioContext sample rate (the rate the
   * Master is decoded at). Throws until studio audio has been initialized.
   */
  public async decodeSidechainStem(data: ArrayBuffer): Promise<AudioBuffer> {
    if (!this.ctx) throw new Error('Start studio audio before loading stems.');
    return this.ctx.decodeAudioData(data);
  }

  /** Duration of the active stem in seconds, or null while it is still unknown. */
  public getSourceDurationSeconds(): number | null {
    if (this.decodedFileBuffer) return this.decodedFileBuffer.duration;
    const el = this.audioElement;
    return el && Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null;
  }

  /**
   * Returns the active stem decoded to PCM (at the AudioContext sample rate), decoding it on
   * first use. Resolves to null when the active source is not a local file.
   */
  public async getDecodedSourceBuffer(): Promise<AudioBuffer | null> {
    if (this.sourceType !== 'file' || !this.sourceFile) return null;
    if (this.decodedFileBuffer) return this.decodedFileBuffer;
    return this.decodeSourceFile(this.sourceFile);
  }

  private decodeSourceFile(file: File): Promise<AudioBuffer> {
    if (this.decodePromise) return this.decodePromise;
    const ctx = this.ctx;
    if (!ctx) return Promise.reject(new Error('Studio audio is not initialized.'));

    const pending = file
      .arrayBuffer()
      .then((buf) => ctx.decodeAudioData(buf))
      .then((decoded) => {
        if (this.sourceFile === file) {
          this.decodedFileBuffer = decoded;
          this.writeWaveformPeaks(decoded);
          this.notifyState();
        }
        return decoded;
      });
    this.decodePromise = pending;
    // Let a later request retry if this decode fails
    pending.catch(() => {
      if (this.decodePromise === pending) this.decodePromise = null;
    });
    return pending;
  }

  private writeWaveformPeaks(decoded: AudioBuffer): void {
    const ch0 = decoded.getChannelData(0);
    const buckets = this.waveformPeaks.length;
    const step = Math.max(1, Math.floor(ch0.length / buckets));
    for (let b = 0; b < buckets; b++) {
      let max = 0;
      const offset = b * step;
      const limit = Math.min(ch0.length, offset + step);
      for (let i = offset; i < limit; i += 4) {
        const v = Math.abs(ch0[i]);
        if (v > max) max = v;
      }
      this.waveformPeaks[b] = Math.min(1, max);
    }
  }

  /**
   * Silences live playback for the duration of an offline render: pauses the stem and
   * zeroes the monitor bus. Returns a function that restores the exact previous state
   * (including the live-input feedback-protection mute, which is never lifted here).
   */
  public suspendPlaybackForOfflineRender(): () => void {
    const ctx = this.ctx;
    const monitor = this.playbackMonitorGain;
    const el = this.audioElement;
    const wasPlaying = el !== null && !el.paused;
    if (el && wasPlaying) el.pause();

    const previousGain = monitor ? monitor.gain.value : null;
    if (ctx && monitor) {
      monitor.gain.cancelScheduledValues(ctx.currentTime);
      monitor.gain.setValueAtTime(0, ctx.currentTime);
    }

    return () => {
      if (ctx && monitor && previousGain !== null && this.playbackMonitorGain === monitor) {
        monitor.gain.cancelScheduledValues(ctx.currentTime);
        monitor.gain.setValueAtTime(previousGain, ctx.currentTime);
      }
      if (wasPlaying && el && this.audioElement === el) {
        el.play().catch(() => {});
      }
    };
  }

  public switchToTestSynth(mode: TestSignalMode): void {
    if (!this.ctx || !this.analysisBus || !this.playbackMonitorGain) {
      this.testMode = mode;
      this.sourceType = 'synth';
      return;
    }
    this.teardownCurrentSource();
    this.sourceType = 'synth';
    this.testMode = mode;
    this.restoreMonitorForPlayback();
    this.startTestSynth(mode);
    this.notifyState();
  }

  public async togglePlayPause(): Promise<void> {
    if (!this.ctx) return;
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    if (this.sourceType === 'file' && this.audioElement) {
      if (this.audioElement.paused) {
        await this.audioElement.play();
        this.isPlaying = true;
      } else {
        this.audioElement.pause();
        this.isPlaying = false;
      }
      this.notifyState();
      return;
    }

    if (this.sourceType === 'synth') {
      if (this.isPlaying) {
        this.stopSynthNodes();
        this.isPlaying = false;
      } else {
        this.startTestSynth(this.testMode);
      }
      this.notifyState();
    }
  }

  public seekFile(normalizedProgress: number): void {
    if (
      this.audioElement &&
      Number.isFinite(this.audioElement.duration) &&
      this.audioElement.duration > 0
    ) {
      this.audioElement.currentTime = Math.max(
        0,
        Math.min(this.audioElement.duration, normalizedProgress * this.audioElement.duration)
      );
    }
  }

  private startTestSynth(mode: TestSignalMode): void {
    if (!this.ctx || !this.analysisBus || !this.playbackMonitorGain) return;
    this.stopSynthNodes();

    const out = this.ctx.createGain();
    out.gain.value = 0.55;
    out.connect(this.analysisBus);
    out.connect(this.playbackMonitorGain);
    this.synthOutputGain = out;

    const ctx = this.ctx;

    if (mode === 'ref_1khz') {
      const oscL = ctx.createOscillator();
      const oscR = ctx.createOscillator();
      const merger = ctx.createChannelMerger(2);
      oscL.type = 'sine';
      oscR.type = 'sine';
      oscL.frequency.value = 1000;
      oscR.frequency.value = 1000;
      const refGain = ctx.createGain();
      refGain.gain.value = 0.2;
      oscL.connect(merger, 0, 0);
      oscR.connect(merger, 0, 1);
      merger.connect(refGain);
      refGain.connect(out);
      oscL.start();
      oscR.start();
      this.synthCleanupFns.push(() => {
        oscL.stop();
        oscR.stop();
        oscL.disconnect();
        oscR.disconnect();
        refGain.disconnect();
      });
    } else if (mode === 'sine_sweep') {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      const sweepGain = ctx.createGain();
      sweepGain.gain.value = 0.35;
      osc.connect(sweepGain);
      sweepGain.connect(out);
      osc.start();

      const scheduleSweep = () => {
        if (!this.ctx) return;
        const t = this.ctx.currentTime;
        osc.frequency.cancelScheduledValues(t);
        osc.frequency.setValueAtTime(24, t);
        osc.frequency.exponentialRampToValueAtTime(16000, t + 8.0);
      };
      scheduleSweep();
      this.synthSchedulerId = window.setInterval(scheduleSweep, 8000);
      this.synthCleanupFns.push(() => {
        osc.stop();
        osc.disconnect();
        sweepGain.disconnect();
      });
    } else if (mode === 'pink_noise') {
      const length = ctx.sampleRate * 4;
      const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
      for (let ch = 0; ch < 2; ch++) {
        const data = buffer.getChannelData(ch);
        let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
        for (let i = 0; i < length; i++) {
          const white = Math.random() * 2 - 1;
          b0 = 0.99886 * b0 + white * 0.0555179;
          b1 = 0.99332 * b1 + white * 0.0750759;
          b2 = 0.96900 * b2 + white * 0.1538520;
          b3 = 0.86650 * b3 + white * 0.3104856;
          b4 = 0.55000 * b4 + white * 0.5329522;
          b5 = -0.7616 * b5 - white * 0.0168980;
          data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.045;
          b6 = white * 0.115926;
        }
      }
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = true;
      src.connect(out);
      src.start();
      this.synthCleanupFns.push(() => {
        src.stop();
        src.disconnect();
      });
    } else if (mode === 'sub_pulse') {
      const triggerPulse = () => {
        if (!this.ctx || !this.synthOutputGain) return;
        const now = this.ctx.currentTime;
        const osc = this.ctx.createOscillator();
        const env = this.ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(110, now);
        osc.frequency.exponentialRampToValueAtTime(38, now + 0.09);
        env.gain.setValueAtTime(0.001, now);
        env.gain.linearRampToValueAtTime(0.75, now + 0.008);
        env.gain.exponentialRampToValueAtTime(0.001, now + 0.45);
        osc.connect(env);
        env.connect(this.synthOutputGain);
        osc.start(now);
        osc.stop(now + 0.48);
      };
      triggerPulse();
      this.synthSchedulerId = window.setInterval(triggerPulse, 500);
    } else {
      const noiseLen = Math.floor(ctx.sampleRate * 0.25);
      const noiseBuf = ctx.createBuffer(2, noiseLen, ctx.sampleRate);
      for (let ch = 0; ch < 2; ch++) {
        const d = noiseBuf.getChannelData(ch);
        for (let i = 0; i < noiseLen; i++) d[i] = Math.random() * 2 - 1;
      }

      let step = 0;
      const bassNotes = [55, 55, 65.41, 55, 73.42, 65.41, 49, 55];
      const chordSets = [
        [220, 261.63, 329.63, 392.0],
        [174.61, 220, 261.63, 329.63],
        [196.0, 246.94, 293.66, 392.0],
        [164.81, 196.0, 246.94, 329.63],
      ];

      const tickStep = () => {
        if (!this.ctx || !this.synthOutputGain) return;
        const now = this.ctx.currentTime;
        const sixteenth = step % 16;

        if (sixteenth % 4 === 0 || sixteenth === 14) {
          const kickOsc = ctx.createOscillator();
          const kickEnv = ctx.createGain();
          const vel = sixteenth === 14 ? 0.38 : 0.72;
          kickOsc.type = 'sine';
          kickOsc.frequency.setValueAtTime(135, now);
          kickOsc.frequency.exponentialRampToValueAtTime(41.2, now + 0.065);
          kickEnv.gain.setValueAtTime(0.001, now);
          kickEnv.gain.linearRampToValueAtTime(vel, now + 0.005);
          kickEnv.gain.exponentialRampToValueAtTime(0.001, now + 0.26);
          kickOsc.connect(kickEnv);
          kickEnv.connect(this.synthOutputGain);
          kickOsc.start(now);
          kickOsc.stop(now + 0.28);
        }

        if (sixteenth === 4 || sixteenth === 12) {
          const snSrc = ctx.createBufferSource();
          snSrc.buffer = noiseBuf;
          const bp = ctx.createBiquadFilter();
          bp.type = 'bandpass';
          bp.frequency.value = 1850;
          bp.Q.value = 0.9;
          const snEnv = ctx.createGain();
          snEnv.gain.setValueAtTime(0.32, now);
          snEnv.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
          snSrc.connect(bp);
          bp.connect(snEnv);
          snEnv.connect(this.synthOutputGain);
          snSrc.start(now);
          snSrc.stop(now + 0.18);
        }

        const hatSrc = ctx.createBufferSource();
        hatSrc.buffer = noiseBuf;
        const hp = ctx.createBiquadFilter();
        hp.type = 'highpass';
        hp.frequency.value = 7500;
        const panner = ctx.createStereoPanner();
        panner.pan.value = sixteenth % 2 === 0 ? -0.35 : 0.35;
        const hatEnv = ctx.createGain();
        const isOpen = sixteenth % 4 === 2;
        hatEnv.gain.setValueAtTime(isOpen ? 0.16 : 0.07, now);
        hatEnv.gain.exponentialRampToValueAtTime(0.001, now + (isOpen ? 0.11 : 0.035));
        hatSrc.connect(hp);
        hp.connect(panner);
        panner.connect(hatEnv);
        hatEnv.connect(this.synthOutputGain);
        hatSrc.start(now);
        hatSrc.stop(now + 0.13);

        if (sixteenth % 2 === 1) {
          const freq = bassNotes[Math.floor(step / 2) % bassNotes.length];
          const bOsc = ctx.createOscillator();
          bOsc.type = 'sawtooth';
          bOsc.frequency.setValueAtTime(freq, now);
          const lp = ctx.createBiquadFilter();
          lp.type = 'lowpass';
          lp.frequency.setValueAtTime(680, now);
          lp.frequency.exponentialRampToValueAtTime(160, now + 0.14);
          lp.Q.value = 3.5;
          const bEnv = ctx.createGain();
          bEnv.gain.setValueAtTime(0.001, now);
          bEnv.gain.linearRampToValueAtTime(0.24, now + 0.01);
          bEnv.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
          bOsc.connect(lp);
          lp.connect(bEnv);
          bEnv.connect(this.synthOutputGain);
          bOsc.start(now);
          bOsc.stop(now + 0.18);
        }

        if (sixteenth === 0) {
          const chord = chordSets[Math.floor(step / 16) % chordSets.length];
          for (let idx = 0; idx < chord.length; idx++) {
            const noteHz = chord[idx];
            const pOsc = ctx.createOscillator();
            pOsc.type = 'triangle';
            pOsc.frequency.value = noteHz;
            pOsc.detune.value = idx % 2 === 0 ? -7 : 7;
            const pan = ctx.createStereoPanner();
            pan.pan.value = idx % 2 === 0 ? -0.55 : 0.55;
            const pEnv = ctx.createGain();
            pEnv.gain.setValueAtTime(0.001, now);
            pEnv.gain.linearRampToValueAtTime(0.065, now + 0.35);
            pEnv.gain.exponentialRampToValueAtTime(0.001, now + 1.85);
            pOsc.connect(pan);
            pan.connect(pEnv);
            pEnv.connect(this.synthOutputGain);
            pOsc.start(now);
            pOsc.stop(now + 1.9);
          }
        }

        step++;
      };

      tickStep();
      this.synthSchedulerId = window.setInterval(tickStep, 121);
    }

    this.isPlaying = true;
  }

  private stopSynthNodes(): void {
    if (this.synthSchedulerId !== null) {
      clearInterval(this.synthSchedulerId);
      this.synthSchedulerId = null;
    }
    for (let i = 0; i < this.synthCleanupFns.length; i++) {
      try {
        this.synthCleanupFns[i]();
      } catch {
        // Ignore already-stopped oscillator nodes
      }
    }
    this.synthCleanupFns.length = 0;
    if (this.synthOutputGain) {
      this.synthOutputGain.disconnect();
      this.synthOutputGain = null;
    }
  }

  /**
   * Live Input feedback protection, enforced two ways: the gain is set to 0 at once (the
   * `value` setter, not only an automation event: Chrome skips an input-less GainNode, so a
   * scheduled 0 is not processed and `gain.value` kept reporting 0.85), and the bus is
   * disconnected from the speakers, so no path to them exists while live input runs.
   */
  private muteMonitorForLiveInput(): void {
    const ctx = this.ctx;
    const monitor = this.playbackMonitorGain;
    if (!ctx || !monitor) return;
    monitor.gain.cancelScheduledValues(ctx.currentTime);
    monitor.gain.value = 0;
    if (this.monitorConnectedToSpeakers) {
      monitor.disconnect(ctx.destination);
      this.monitorConnectedToSpeakers = false;
    }
  }

  /** Stem or test synth: reconnects the monitor bus to the speakers at the playback level. */
  private restoreMonitorForPlayback(): void {
    const ctx = this.ctx;
    const monitor = this.playbackMonitorGain;
    if (!ctx || !monitor) return;
    monitor.gain.cancelScheduledValues(ctx.currentTime);
    monitor.gain.value = 0.85;
    if (!this.monitorConnectedToSpeakers) {
      monitor.connect(ctx.destination);
      this.monitorConnectedToSpeakers = true;
    }
  }

  private teardownCurrentSource(): void {
    this.stopSynthNodes();

    if (this.liveSourceNode) {
      this.liveSourceNode.disconnect();
      this.liveSourceNode = null;
    }
    if (this.liveStream) {
      this.liveStream.getTracks().forEach((t) => t.stop());
      this.liveStream = null;
    }
    if (this.audioElement) {
      this.audioElement.pause();
      this.audioElement.src = '';
      this.audioElement = null;
    }
    if (this.mediaElementSource) {
      this.mediaElementSource.disconnect();
      this.mediaElementSource = null;
    }
    // Release the decoded PCM (can be hundreds of MB) once the stem is no longer active
    this.sourceFile = null;
    this.decodedFileBuffer = null;
    this.decodePromise = null;
    this.isPlaying = false;
  }

  /**
   * Executed once per animation frame (60/120Hz).
   * Strictly zero heap allocations: reuses pre-allocated views, LUT, and dynamicsScratch in place.
   */
  public stepFrame(
    elapsedSeconds: number,
    dtSeconds: number,
    dspConfig: DspConfig,
    strobeLimiter: boolean
  ): void {
    const t = this.telemetry;
    this.reactivity.beginFrame(t, elapsedSeconds, dtSeconds);

    // Sidechain stems follow the Master's playback position (no audio nodes: they are never
    // heard), so seeks, pauses and loops apply to them automatically
    const el = this.audioElement;
    const stemTime =
      this.sourceType === 'file' && el !== null && !el.paused && this.ctx?.state === 'running'
        ? el.currentTime
        : -1;
    liveStemBank.process(t, stemTime, dtSeconds, strobeLimiter);

    if (
      !this.ctx ||
      !this.analyserMono ||
      !this.analyserLeft ||
      !this.analyserRight ||
      this.ctx.state !== 'running'
    ) {
      this.reactivity.decayToSilence(t, dtSeconds, dspConfig);
      return;
    }

    const fftSize = this.activeFftSize;
    const fftBuf = this.fftViews[fftSize];
    const monoBuf = this.monoViews[fftSize];
    const leftBuf = this.leftViews[fftSize];
    const rightBuf = this.rightViews[fftSize];

    this.analyserMono.getFloatFrequencyData(fftBuf);
    this.analyserMono.getFloatTimeDomainData(monoBuf);
    this.analyserLeft.getFloatTimeDomainData(leftBuf);
    this.analyserRight.getFloatTimeDomainData(rightBuf);

    this.reactivity.process(
      t,
      fftBuf,
      monoBuf,
      leftBuf,
      rightBuf,
      fftSize,
      this.ctx.sampleRate,
      dtSeconds,
      dspConfig,
      strobeLimiter,
      this.hasWorkletReadings ? this.workletPeak : -1,
      this.hasWorkletReadings ? this.workletRms : -1
    );

    const nowMs = performance.now();
    if (t.peakDb >= -0.3) {
      t.clipHold = true;
      t.clipTimestamp = nowMs;
    } else if (t.clipHold && nowMs - t.clipTimestamp > 2500) {
      t.clipHold = false;
    }
  }

  public clearClipIndicator(): void {
    this.telemetry.clipHold = false;
  }

  public dispose(): void {
    this.teardownCurrentSource();
    if (this.uploadedBlobUrl) {
      URL.revokeObjectURL(this.uploadedBlobUrl);
      this.uploadedBlobUrl = null;
    }
    if (this.pcmCaptureWorklet) {
      this.pcmCaptureWorklet.disconnect();
      this.pcmCaptureWorklet = null;
    }
    if (this.workletNode) {
      this.workletNode.disconnect();
      this.workletNode = null;
    }
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}

export const studioAudioEngine = new StudioAudioEngine();
