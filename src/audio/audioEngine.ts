import type {
  AudioDeviceOption,
  AudioSourceType,
  DspConfig,
  FftSizeOption,
  LiveTelemetryState,
  TestSignalMode,
} from '../types/studio';
import {
  computeLogarithmicBands,
  computeSpectralFluxOnset,
  computeStereoAndDynamics,
  normalizeDbToUnit,
  stepEnvelopeFollower,
  type StereoDynamicsScratch,
} from './dspMath';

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

  private splitter: ChannelSplitterNode | null = null;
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
  };
  private readonly logNormLut: Float32Array = new Float32Array(1024);

  // 1024 x 2 GPU texture upload buffers (Row 0: Spectrum [0..1], Row 1: Waveform [0..1])
  public readonly audioTextureData: Float32Array = new Float32Array(1024 * 2);
  public readonly audioTextureByteFallback: Uint8Array = new Uint8Array(1024 * 2);

  public readonly telemetry: LiveTelemetryState = {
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
    uStereoWidth: 0,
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

    for (let x = 0; x < 1024; x++) {
      this.logNormLut[x] = Math.pow(x / 1023, 2.1);
    }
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

      // Zero-gain sink ensures Web Audio graph pulls AudioWorklet nodes even when speaker output is silent
      this.liveZeroSink = this.ctx.createGain();
      this.liveZeroSink.gain.setValueAtTime(0.0, this.ctx.currentTime);
      this.liveZeroSink.connect(this.ctx.destination);

      this.splitter = this.ctx.createChannelSplitter(2);
      this.analyserMono = this.ctx.createAnalyser();
      this.analyserLeft = this.ctx.createAnalyser();
      this.analyserRight = this.ctx.createAnalyser();

      this.applyFftSize(dspConfig.fftSize);

      this.analyserMono.smoothingTimeConstant = 0.25;
      this.analyserLeft.smoothingTimeConstant = 0.2;
      this.analyserRight.smoothingTimeConstant = 0.2;

      // Analysis graph topology: analysisBus -> AnalyserMono + ChannelSplitter(L/R) -> liveZeroSink(0.0)
      this.analysisBus.connect(this.analyserMono);
      this.analysisBus.connect(this.splitter);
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

    // Immediately zero speaker playback bus so zero transient bleed is possible
    if (this.playbackMonitorGain) {
      this.playbackMonitorGain.gain.cancelScheduledValues(this.ctx.currentTime);
      this.playbackMonitorGain.gain.setValueAtTime(0.0, this.ctx.currentTime);
    }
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
    this.playbackMonitorGain.gain.setValueAtTime(0.85, this.ctx.currentTime);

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

    if (file.size <= 45 * 1024 * 1024) {
      file
        .arrayBuffer()
        .then((buf) => this.ctx?.decodeAudioData(buf.slice(0)))
        .then((decoded) => {
          if (!decoded) return;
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
          this.notifyState();
        })
        .catch(() => {});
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

    this.notifyState();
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
    this.playbackMonitorGain.gain.setValueAtTime(0.85, this.ctx.currentTime);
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
    t.uTime = elapsedSeconds;
    t.uDeltaTime = dtSeconds;
    t.lfoSine = 0.5 + 0.5 * Math.sin(elapsedSeconds * 1.8);
    t.lfoSaw = (elapsedSeconds * 0.35) % 1;

    if (
      !this.ctx ||
      !this.analyserMono ||
      !this.analyserLeft ||
      !this.analyserRight ||
      this.ctx.state !== 'running'
    ) {
      for (let b = 0; b < 6; b++) {
        this.smoothedBands[b] = stepEnvelopeFollower(
          this.smoothedBands[b],
          0,
          dtSeconds,
          dspConfig.attackMs,
          dspConfig.releaseMs
        );
      }
      t.uSub = this.smoothedBands[0];
      t.uBass = this.smoothedBands[1];
      t.uLowMid = this.smoothedBands[2];
      t.uMid = this.smoothedBands[3];
      t.uHighMid = this.smoothedBands[4];
      t.uAir = this.smoothedBands[5];
      t.uRms *= 0.92;
      t.uPeak *= 0.9;
      t.uBeatPulse *= 0.88;
      return;
    }

    const fftSize = this.activeFftSize;
    const fftBuf = this.fftViews[fftSize];
    const monoBuf = this.monoViews[fftSize];
    const leftBuf = this.leftViews[fftSize];
    const rightBuf = this.rightViews[fftSize];
    const binLen = fftBuf.length;

    this.analyserMono.getFloatFrequencyData(fftBuf);
    this.analyserMono.getFloatTimeDomainData(monoBuf);
    this.analyserLeft.getFloatTimeDomainData(leftBuf);
    this.analyserRight.getFloatTimeDomainData(rightBuf);

    computeLogarithmicBands(fftBuf, binLen, this.ctx.sampleRate, fftSize, this.rawBands);

    for (let b = 0; b < 6; b++) {
      this.smoothedBands[b] = stepEnvelopeFollower(
        this.smoothedBands[b],
        this.rawBands[b],
        dtSeconds,
        dspConfig.attackMs,
        dspConfig.releaseMs
      );
    }

    t.uSub = this.smoothedBands[0];
    t.uBass = this.smoothedBands[1];
    t.uLowMid = this.smoothedBands[2];
    t.uMid = this.smoothedBands[3];
    t.uHighMid = this.smoothedBands[4];
    t.uAir = this.smoothedBands[5];

    t.uBeatPulse = computeSpectralFluxOnset(
      fftBuf,
      binLen,
      this.prevMagBuffer,
      this.fluxHistory,
      this.fluxCursor,
      t.uBeatPulse,
      dtSeconds,
      strobeLimiter
    );

    const dyn = this.dynamicsScratch;
    computeStereoAndDynamics(leftBuf, rightBuf, fftSize, dyn);

    const instantPeak = this.hasWorkletReadings ? Math.max(dyn.peak, this.workletPeak) : dyn.peak;
    const instantRms = this.hasWorkletReadings
      ? Math.max(
          dyn.rms,
          Math.min(1, Math.max(0, (20 * Math.log10(Math.max(0.000015, this.workletRms)) + 60) / 56))
        )
      : dyn.rms;

    t.uRms = stepEnvelopeFollower(t.uRms, instantRms, dtSeconds, 15, 160);
    t.uPeak = stepEnvelopeFollower(t.uPeak, instantPeak, dtSeconds, 4, 220);
    t.uStereoWidth = stepEnvelopeFollower(t.uStereoWidth, dyn.stereoWidth, dtSeconds, 35, 250);
    t.rmsDb = dyn.rmsDb;
    t.peakDb = instantPeak > 0.000015 ? Math.max(-96, 20 * Math.log10(instantPeak)) : -96;
    t.lufsApprox = Math.max(-70, dyn.rmsDb - 0.691);

    const nowMs = performance.now();
    if (t.peakDb >= -0.3) {
      t.clipHold = true;
      t.clipTimestamp = nowMs;
    } else if (t.clipHold && nowMs - t.clipTimestamp > 2500) {
      t.clipHold = false;
    }

    const maxBinIndex = binLen - 1;
    const maxTimeIndex = fftSize - 1;
    for (let x = 0; x < 1024; x++) {
      const binIdx = Math.min(maxBinIndex, Math.max(1, (this.logNormLut[x] * maxBinIndex) | 0));
      const specVal = normalizeDbToUnit(fftBuf[binIdx]);

      const timeIdx = ((x * maxTimeIndex) / 1023) | 0;
      const rawWave = 0.5 + 0.5 * monoBuf[timeIdx];
      const waveVal = rawWave < 0 ? 0 : rawWave > 1 ? 1 : rawWave;

      this.audioTextureData[x] = specVal;
      this.audioTextureData[1024 + x] = waveVal;

      this.audioTextureByteFallback[x] = (specVal * 255 + 0.5) | 0;
      this.audioTextureByteFallback[1024 + x] = (waveVal * 255 + 0.5) | 0;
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
