import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import { studioAudioEngine } from '../audio/audioEngine';

export interface VideoExportOptions {
  canvas: HTMLCanvasElement;
  durationSeconds: number;
  fps: 30 | 60;
  bitrateMbps: number;
  onProgress: (ratio: number, statusText: string) => void;
}

export interface VideoExportResult {
  blob: Blob;
  filename: string;
  engineUsed: string;
}

interface SupportedVideoChoice {
  webCodecsCodec: string;
  muxerCodec: 'avc' | 'vp9';
}

interface SupportedAudioChoice {
  webCodecsCodec: string;
  muxerCodec: 'aac' | 'opus';
  targetSampleRate: number;
}

const MAX_VIDEO_QUEUE_DEPTH = 5;
const MAX_AUDIO_QUEUE_DEPTH = 12;

/**
 * Resamples planar stereo Float32 channels from srcRate (e.g. 44100 Hz) to dstRate (e.g. 48000 Hz)
 * when an environment's AudioEncoder supports Opus (48kHz) instead of native-rate AAC.
 */
function resampleStereoLinear(
  left: Float32Array,
  right: Float32Array,
  srcRate: number,
  dstRate: number
): { left: Float32Array; right: Float32Array } {
  if (srcRate === dstRate) {
    return { left, right };
  }
  const srcLen = left.length;
  const dstLen = Math.max(1, Math.round((srcLen * dstRate) / srcRate));
  const outL = new Float32Array(dstLen);
  const outR = new Float32Array(dstLen);
  const ratio = (srcLen - 1) / Math.max(1, dstLen - 1);

  for (let i = 0; i < dstLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const nextIdx = Math.min(srcLen - 1, idx + 1);
    outL[i] = left[idx] * (1 - frac) + left[nextIdx] * frac;
    outR[i] = right[idx] * (1 - frac) + right[nextIdx] * frac;
  }
  return { left: outL, right: outR };
}

/**
 * Hardware-accelerated MP4 exporter using WebCodecs VideoEncoder + AudioEncoder + mp4-muxer.
 * Verifies both VideoEncoder.isConfigSupported() and AudioEncoder.isConfigSupported() upfront,
 * enforces immediate frame.close() / audioData.close(), applies encodeQueueSize backpressure,
 * aligns microsecond timestamps across 44.1kHz and 48kHz sample rates, and flushes both tracks.
 */
export async function recordStudioCanvasVideo(
  options: VideoExportOptions,
  abortSignal: AbortSignal
): Promise<VideoExportResult> {
  const { canvas, durationSeconds, fps, bitrateMbps, onProgress } = options;

  if (
    typeof window === 'undefined' ||
    typeof VideoEncoder === 'undefined' ||
    typeof AudioEncoder === 'undefined' ||
    typeof VideoFrame === 'undefined' ||
    typeof AudioData === 'undefined'
  ) {
    throw new Error(
      'WebCodecs API (VideoEncoder / AudioEncoder) is not supported in this browser. Please use Chrome, Edge, or a WebCodecs-enabled Chromium browser.'
    );
  }

  // Ensure even dimensions required by hardware H.264 / YUV420 encoders
  const encW = Math.max(64, canvas.width & ~1);
  const encH = Math.max(64, canvas.height & ~1);
  const videoBitrate = bitrateMbps * 1_000_000;

  // 1. Verify VideoEncoder.isConfigSupported() before allocating encoders
  const videoCandidates: SupportedVideoChoice[] = [
    { webCodecsCodec: 'avc1.640028', muxerCodec: 'avc' },
    { webCodecsCodec: 'avc1.4d002a', muxerCodec: 'avc' },
    { webCodecsCodec: 'avc1.42001f', muxerCodec: 'avc' },
    { webCodecsCodec: 'vp09.00.10.08', muxerCodec: 'vp9' },
  ];

  let chosenVideo: SupportedVideoChoice | null = null;
  for (const cand of videoCandidates) {
    const support = await VideoEncoder.isConfigSupported({
      codec: cand.webCodecsCodec,
      width: encW,
      height: encH,
      bitrate: videoBitrate,
      framerate: fps,
    });
    if (support.supported) {
      chosenVideo = cand;
      break;
    }
  }

  if (!chosenVideo) {
    throw new Error(
      `Unsupported video encoder configuration (${encW}x${encH} @ ${fps} FPS). Try lowering resolution or framerate.`
    );
  }

  // 2. Verify AudioEncoder.isConfigSupported() for actual AudioContext sample rate (44.1 kHz or 48 kHz)
  const contextSampleRate = Math.round(studioAudioEngine.getSampleRate() || 48000);
  const audioCandidates: SupportedAudioChoice[] = [
    {
      webCodecsCodec: 'mp4a.40.2',
      muxerCodec: 'aac',
      targetSampleRate: contextSampleRate,
    },
    {
      webCodecsCodec: 'opus',
      muxerCodec: 'opus',
      targetSampleRate: 48000,
    },
  ];

  let chosenAudio: SupportedAudioChoice | null = null;
  for (const cand of audioCandidates) {
    const support = await AudioEncoder.isConfigSupported({
      codec: cand.webCodecsCodec,
      sampleRate: cand.targetSampleRate,
      numberOfChannels: 2,
      bitrate: 192_000,
    });
    if (support.supported) {
      chosenAudio = cand;
      break;
    }
  }

  if (!chosenAudio) {
    throw new Error(
      `Unsupported audio encoder configuration (AAC / Opus stereo @ ${contextSampleRate} Hz is unavailable in this browser).`
    );
  }

  const encodeSampleRate = chosenAudio.targetSampleRate;
  const totalVideoFrames = Math.max(1, Math.round(durationSeconds * fps));
  const targetTotalAudioSamples = Math.round(durationSeconds * encodeSampleRate);

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: chosenVideo.muxerCodec,
      width: encW,
      height: encH,
      frameRate: fps,
    },
    audio: {
      codec: chosenAudio.muxerCodec,
      numberOfChannels: 2,
      sampleRate: encodeSampleRate,
    },
    fastStart: 'in-memory',
    firstTimestampBehavior: 'strict',
  });

  let fatalEncoderError: Error | null = null;

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => {
      muxer.addVideoChunk(chunk, meta);
    },
    error: (err) => {
      fatalEncoderError = err instanceof Error ? err : new Error(String(err));
    },
  });

  const audioEncoder = new AudioEncoder({
    output: (chunk, meta) => {
      muxer.addAudioChunk(chunk, meta);
    },
    error: (err) => {
      fatalEncoderError = err instanceof Error ? err : new Error(String(err));
    },
  });

  videoEncoder.configure({
    codec: chosenVideo.webCodecsCodec,
    width: encW,
    height: encH,
    bitrate: videoBitrate,
    framerate: fps,
  });

  audioEncoder.configure({
    codec: chosenAudio.webCodecsCodec,
    sampleRate: encodeSampleRate,
    numberOfChannels: 2,
    bitrate: 192_000,
  });

  // Queue incoming PCM blocks so we can apply AudioEncoder backpressure cleanly
  const pendingPcmQueue: Array<{ left: Float32Array; right: Float32Array }> = [];
  let encodedAudioSamples = 0;

  const drainAudioQueue = async () => {
    while (pendingPcmQueue.length > 0 && encodedAudioSamples < targetTotalAudioSamples) {
      if (abortSignal.aborted || fatalEncoderError) return;

      // AudioEncoder backpressure throttle
      while (audioEncoder.encodeQueueSize > MAX_AUDIO_QUEUE_DEPTH) {
        if (abortSignal.aborted || fatalEncoderError) return;
        await new Promise((r) => window.setTimeout(r, 4));
      }

      const rawBlock = pendingPcmQueue.shift()!;
      const resampled = resampleStereoLinear(
        rawBlock.left,
        rawBlock.right,
        contextSampleRate,
        encodeSampleRate
      );

      const remaining = targetTotalAudioSamples - encodedAudioSamples;
      const frameCount = Math.min(resampled.left.length, remaining);
      if (frameCount <= 0) break;

      const planarData = new Float32Array(frameCount * 2);
      planarData.set(resampled.left.subarray(0, frameCount), 0);
      planarData.set(resampled.right.subarray(0, frameCount), frameCount);

      // Drift-free microsecond timestamp aligned to t = 0 µs across 44.1 kHz and 48 kHz
      const timestampUs = Math.round((encodedAudioSamples * 1_000_000) / encodeSampleRate);
      encodedAudioSamples += frameCount;

      const audioData = new AudioData({
        format: 'f32-planar',
        sampleRate: encodeSampleRate,
        numberOfFrames: frameCount,
        numberOfChannels: 2,
        timestamp: timestampUs,
        data: planarData,
      });

      try {
        audioEncoder.encode(audioData);
      } finally {
        audioData.close();
      }
    }
  };

  const stopPcmTap = studioAudioEngine.startPcmCaptureTap((left, right) => {
    if (encodedAudioSamples < targetTotalAudioSamples && !abortSignal.aborted) {
      pendingPcmQueue.push({ left, right });
    }
  });

  const needsScale = canvas.width !== encW || canvas.height !== encH;
  const stageCanvas = needsScale ? document.createElement('canvas') : null;
  const stageCtx = stageCanvas ? stageCanvas.getContext('2d') : null;
  if (stageCanvas) {
    stageCanvas.width = encW;
    stageCanvas.height = encH;
  }

  const captureStartMs = performance.now();
  const frameDurationUs = Math.round(1_000_000 / fps);

  try {
    for (let frameIdx = 0; frameIdx < totalVideoFrames; frameIdx++) {
      if (abortSignal.aborted) {
        throw new Error('Export cancelled');
      }
      if (fatalEncoderError) {
        throw fatalEncoderError;
      }

      // Backpressure throttle on videoEncoder.encodeQueueSize so frames never pile up in VRAM
      while (videoEncoder.encodeQueueSize > MAX_VIDEO_QUEUE_DEPTH) {
        if (abortSignal.aborted) throw new Error('Export cancelled');
        if (fatalEncoderError) throw fatalEncoderError;
        await drainAudioQueue();
        await new Promise((r) => window.setTimeout(r, 4));
      }

      const timestampUs = Math.round((frameIdx * 1_000_000) / fps);

      let sourceEl: HTMLCanvasElement = canvas;
      if (stageCanvas && stageCtx) {
        stageCtx.drawImage(canvas, 0, 0, encW, encH);
        sourceEl = stageCanvas;
      }

      const frame = new VideoFrame(sourceEl, {
        timestamp: timestampUs,
        duration: frameDurationUs,
      });

      // Enforce frame.close() immediately after videoEncoder.encode(frame)
      try {
        videoEncoder.encode(frame, { keyFrame: frameIdx % (fps * 2) === 0 });
      } finally {
        frame.close();
      }

      await drainAudioQueue();

      onProgress(
        (frameIdx + 1) / totalVideoFrames,
        `Encoding frame ${frameIdx + 1} / ${totalVideoFrames} (${chosenVideo.muxerCodec.toUpperCase()} + ${chosenAudio.muxerCodec.toUpperCase()} @ ${(encodeSampleRate / 1000).toFixed(1)}kHz)`
      );

      // Pace capture to real-time wallclock so live WebGL visuals & audio stream stay synchronized
      const nextFrameTargetMs = captureStartMs + ((frameIdx + 1) * 1000) / fps;
      const waitMs = nextFrameTargetMs - performance.now();
      if (waitMs > 1.5) {
        await new Promise((r) => window.setTimeout(r, waitMs));
      } else {
        await new Promise((r) => window.setTimeout(r, 0));
      }
    }

    stopPcmTap();
    await drainAudioQueue();

    // Pad remaining sub-quantum tail silence if needed so audio & video tracks end cleanly aligned
    while (encodedAudioSamples < targetTotalAudioSamples) {
      const padFrames = Math.min(1024, targetTotalAudioSamples - encodedAudioSamples);
      const silentPlanar = new Float32Array(padFrames * 2);
      const timestampUs = Math.round((encodedAudioSamples * 1_000_000) / encodeSampleRate);
      encodedAudioSamples += padFrames;

      const padAudio = new AudioData({
        format: 'f32-planar',
        sampleRate: encodeSampleRate,
        numberOfFrames: padFrames,
        numberOfChannels: 2,
        timestamp: timestampUs,
        data: silentPlanar,
      });
      try {
        audioEncoder.encode(padAudio);
      } finally {
        padAudio.close();
      }
    }

    onProgress(0.99, 'Flushing video & audio encoders and finalizing MP4...');
    await Promise.all([videoEncoder.flush(), audioEncoder.flush()]);

    if (fatalEncoderError) {
      throw fatalEncoderError;
    }

    videoEncoder.close();
    audioEncoder.close();
    muxer.finalize();

    const blob = new Blob([target.buffer], { type: 'video/mp4' });
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    return {
      blob,
      filename: `vektor-dsp-render-${stamp}.mp4`,
      engineUsed: `WebCodecs MP4 (${chosenVideo.muxerCodec.toUpperCase()} + ${chosenAudio.muxerCodec.toUpperCase()})`,
    };
  } catch (err) {
    stopPcmTap();
    if (videoEncoder.state !== 'closed') {
      try {
        videoEncoder.close();
      } catch {}
    }
    if (audioEncoder.state !== 'closed') {
      try {
        audioEncoder.close();
      } catch {}
    }
    throw err;
  }
}
