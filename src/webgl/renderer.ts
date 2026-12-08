import type {
  LiveTelemetryState,
  ModulationRoute,
  PostProcessConfig,
  ShaderSceneModule,
} from '../types/studio';
import { evaluateModulationCurve } from '../audio/dspMath';
import {
  BLOOM_DOWNSAMPLE_FRAGMENT,
  BLOOM_UPSAMPLE_FRAGMENT,
  COMPOSITE_GRADING_FRAGMENT,
  FULLSCREEN_VERTEX_SHADER,
  LOOP_BLEND_FRAGMENT,
  SHADER_SCENES,
} from './shaders';

interface FboTarget {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  width: number;
  height: number;
}

interface CompiledSceneProgram {
  program: WebGLProgram;
  uniformLocations: Map<string, WebGLUniformLocation | null>;
}

/** Exact backbuffer size, in device pixels, of an offline render (DPR is always 1). */
export interface OfflineRenderSize {
  width: number;
  height: number;
  /**
   * Allocates the seamless-loop resources for the whole session: a second (lead-in) feedback
   * pair and two composite targets for the crossfade. Freed by endOfflineSession().
   */
  loopBlend?: boolean;
}

/**
 * Where an offline frame goes: the canvas backbuffer (captured by the encoder), nowhere (a
 * pre-roll warm-up frame: scene + feedback only, no bloom or composite), or one of the two
 * seamless-loop composite targets that composeOfflineLoopBlend() mixes into the canvas.
 */
export type OfflineFrameOutput = 'canvas' | 'none' | 'loopMain' | 'loopLead';

/** Which feedback history a frame advances: the clip's own, or the loop lead-in's. */
export type OfflineFeedbackPipeline = 'main' | 'lead';

interface LoopBlendResources {
  leadPing: FboTarget;
  leadPong: FboTarget;
  leadPingIndex: number;
  mainTarget: FboTarget;
  leadTarget: FboTarget;
}

interface OfflineSessionState {
  width: number;
  height: number;
  savedScale: number;
  savedDevicePixelRatio: number;
  savedLockFixedResolution: boolean;
}

// Live preview frame guide: bars match the studio background, the hairline is just visible on it
const GUIDE_BAR_RGB = [0.035, 0.035, 0.043] as const;
const GUIDE_LINE_RGB = [0.2, 0.21, 0.24] as const;

export class StudioWebGLRenderer {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private dummyVao: WebGLVertexArrayObject | null = null;
  private isContextCurrentlyLost: boolean = false;

  private uboBuffer: WebGLBuffer | null = null;
  private readonly uboFloatData: Float32Array = new Float32Array(16); // 64 bytes std140 aligned

  private audioTex: WebGLTexture | null = null;
  private supportsFloatAudioTex: boolean = false;
  private supportsHalfFloatColorBuffer: boolean = false;

  private scenePrograms: Map<string, CompiledSceneProgram> = new Map();
  /** Sources that failed to build, so a broken scene is not recompiled (and logged) every frame. */
  private failedSceneSources: Map<string, string> = new Map();
  private bloomDownProgram: CompiledSceneProgram | null = null;
  private bloomUpProgram: CompiledSceneProgram | null = null;
  private compositeProgram: CompiledSceneProgram | null = null;
  private loopBlendProgram: CompiledSceneProgram | null = null;

  // Ping-Pong feedback FBOs + 3-level Dual-Kawase Bloom mip chain
  private fboPing: FboTarget | null = null;
  private fboPong: FboTarget | null = null;
  private fboBloomHalf: FboTarget | null = null;
  private fboBloomQuarter: FboTarget | null = null;
  private fboBloomEighth: FboTarget | null = null;
  private pingIndex: number = 0;

  private currentScale: number = 1.0;
  private lockFixedResolution: boolean = false;
  private offlineSession: OfflineSessionState | null = null;
  /** Seamless-loop FBOs, allocated once per offline session that asks for them. */
  private loopBlend: LoopBlendResources | null = null;
  /** Pass 4 target: null = the canvas backbuffer; otherwise a loop composite target. */
  private compositeTargetFbo: WebGLFramebuffer | null = null;
  /** Pre-roll warm-up: advance scene feedback only, skip bloom and composite. */
  private skipPostPasses: boolean = false;
  private cachedCssWidth: number = 0;
  private cachedCssHeight: number = 0;
  private lastDevicePixelRatio: number = 1.0;
  private resizeDirty: boolean = true;

  /** Scene drawn by the last live frame; a change clears the feedback history. */
  private lastLiveSceneId: string | null = null;

  /** Width / height of the export frame previewed in the live canvas; 0 when the guide is off. */
  private previewFrameAspect: number = 0;
  // The live scene's viewport inside the canvas, in GL device pixels (origin bottom-left).
  // Equals the whole canvas unless the frame guide letterboxes or pillarboxes it.
  private frameX: number = 0;
  private frameY: number = 0;
  private frameW: number = 0;
  private frameH: number = 0;

  private readonly fpsSamples: Float32Array = new Float32Array(60);
  private fpsCursor: number = 0;
  private drsCooldown: number = 0;

  private pendingThumbnailResolve: ((dataUrl: string) => void) | null = null;
  private thumbCanvas: HTMLCanvasElement | null = null;
  private thumbCtx: CanvasRenderingContext2D | null = null;

  private resizeObserver: ResizeObserver | null = null;
  private windowResizeHandler: () => void;
  private contextLostHandler: (e: Event) => void;
  private contextRestoredHandler: () => void;

  // Pre-seeded scalar scratch table for Patch Matrix evaluation (zero per-frame allocations)
  private readonly evaluatedScalars: Record<string, number> = {
    uDisplacement: 0,
    uComplexity: 0,
    uSymmetry: 0,
    uHueShift: 0,
    uFeedbackMix: 0,
    uBloomIntensity: 0,
    uChromaticAberration: 0,
  };

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;

    for (let s = 0; s < SHADER_SCENES.length; s++) {
      const params = SHADER_SCENES[s].parameters;
      for (let p = 0; p < params.length; p++) {
        if (params[p].type === 'float') {
          this.evaluatedScalars[params[p].key] = params[p].defaultValue as number;
        }
      }
    }

    this.windowResizeHandler = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2.0);
      if (Math.abs(dpr - this.lastDevicePixelRatio) > 0.01) {
        this.lastDevicePixelRatio = dpr;
        this.currentScale = dpr;
      }
      this.measureCanvasCssBox();
      this.resizeDirty = true;
    };

    this.contextLostHandler = (e: Event) => {
      e.preventDefault();
      this.isContextCurrentlyLost = true;
      // Clear all invalidated WebGL object handles so restored context cleanly reallocates them
      this.scenePrograms.clear();
      this.failedSceneSources.clear();
      this.bloomDownProgram = null;
      this.bloomUpProgram = null;
      this.compositeProgram = null;
      this.loopBlendProgram = null;
      this.loopBlend = null;
      this.compositeTargetFbo = null;
      this.fboPing = null;
      this.fboPong = null;
      this.fboBloomHalf = null;
      this.fboBloomQuarter = null;
      this.fboBloomEighth = null;
      this.audioTex = null;
      this.uboBuffer = null;
      this.dummyVao = null;
    };

    this.contextRestoredHandler = () => {
      this.isContextCurrentlyLost = false;
      this.initGL();
      this.measureCanvasCssBox();
      const targetW = Math.max(64, Math.floor(this.cachedCssWidth * this.currentScale));
      const targetH = Math.max(64, Math.floor(this.cachedCssHeight * this.currentScale));
      this.layoutPreviewFrame(targetW, targetH);
      this.ensureFramebuffers(this.frameW, this.frameH);
    };

    this.canvas.addEventListener('webglcontextlost', this.contextLostHandler, false);
    this.canvas.addEventListener('webglcontextrestored', this.contextRestoredHandler, false);
    window.addEventListener('resize', this.windowResizeHandler, { passive: true });

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.measureCanvasCssBox();
        this.resizeDirty = true;
      });
      this.resizeObserver.observe(this.canvas);
    }

    this.measureCanvasCssBox();
    this.initGL();
  }

  private measureCanvasCssBox(): void {
    const w = this.canvas.clientWidth || window.innerWidth || 1280;
    const h = this.canvas.clientHeight || window.innerHeight || 720;
    if (w !== this.cachedCssWidth || h !== this.cachedCssHeight) {
      this.cachedCssWidth = w;
      this.cachedCssHeight = h;
      this.resizeDirty = true;
    }
  }

  public notifyLayoutChange(): void {
    this.measureCanvasCssBox();
    this.resizeDirty = true;
  }

  public isWebGL2Available(): boolean {
    return this.gl !== null;
  }

  public setLockFixedResolution(locked: boolean): void {
    this.lockFixedResolution = locked;
    if (locked) {
      this.currentScale = Math.min(window.devicePixelRatio || 1, 2.0);
    }
    this.resizeDirty = true;
  }

  /**
   * Frame guide for the live preview. With an aspect (width / height, e.g. 9 / 16), the scene is
   * rendered at that aspect in the largest centred rectangle that fits the canvas, and the rest
   * is drawn as dark letterbox / pillarbox bars. Because the shaders scale to the frame's short
   * side, only rendering at the target aspect shows the export's real framing; darkening the
   * edges of a full-canvas render would not. Pass 0 to turn the guide off. Cheap to call every
   * frame: only a changed value does anything.
   */
  public setPreviewFrameAspect(aspect: number): void {
    const next = Number.isFinite(aspect) && aspect > 0 ? aspect : 0;
    if (next === this.previewFrameAspect) return;
    this.previewFrameAspect = next;
    this.resizeDirty = true;
  }

  /** Places the live scene viewport inside a canvasW x canvasH backbuffer. */
  private layoutPreviewFrame(canvasW: number, canvasH: number): void {
    const aspect = this.previewFrameAspect;
    let w = canvasW;
    let h = canvasH;
    if (aspect > 0) {
      if (canvasW > canvasH * aspect) {
        w = Math.min(canvasW, Math.max(64, Math.round(canvasH * aspect)));
      } else {
        h = Math.min(canvasH, Math.max(64, Math.round(canvasW / aspect)));
      }
    }
    this.frameW = w;
    this.frameH = h;
    this.frameX = (canvasW - w) >> 1;
    this.frameY = (canvasH - h) >> 1;
  }

  public requestThumbnailCapture(): Promise<string> {
    return new Promise((resolve) => {
      this.pendingThumbnailResolve = resolve;
      window.setTimeout(() => {
        if (this.pendingThumbnailResolve === resolve) {
          this.pendingThumbnailResolve = null;
          resolve('');
        }
      }, 600);
    });
  }

  private initGL(): void {
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    });

    if (!gl) {
      this.gl = null;
      return;
    }

    this.gl = gl;
    this.lastDevicePixelRatio = Math.min(window.devicePixelRatio || 1, 2.0);
    this.currentScale = this.lastDevicePixelRatio;
    this.resizeDirty = true;

    const extColorFloat = gl.getExtension('EXT_color_buffer_float');
    const extHalfFloatLinear = gl.getExtension('OES_texture_half_float_linear');
    this.supportsHalfFloatColorBuffer = Boolean(extColorFloat);
    void extHalfFloatLinear;

    const extFloatLinear = gl.getExtension('OES_texture_float_linear');
    this.supportsFloatAudioTex = Boolean(extFloatLinear || extColorFloat);

    gl.getExtension('KHR_parallel_shader_compile');

    // Clean up any pre-existing GPU objects if re-initializing on an active context
    this.destroyAllFbos();
    if (this.audioTex) gl.deleteTexture(this.audioTex);
    if (this.uboBuffer) gl.deleteBuffer(this.uboBuffer);
    if (this.dummyVao) gl.deleteVertexArray(this.dummyVao);

    this.dummyVao = gl.createVertexArray();

    this.uboBuffer = gl.createBuffer();
    gl.bindBuffer(gl.UNIFORM_BUFFER, this.uboBuffer);
    gl.bufferData(gl.UNIFORM_BUFFER, this.uboFloatData.byteLength, gl.DYNAMIC_DRAW);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, this.uboBuffer);
    gl.bindBuffer(gl.UNIFORM_BUFFER, null);

    this.audioTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.audioTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    if (this.supportsFloatAudioTex) {
      gl.texParameteri(
        gl.TEXTURE_2D,
        gl.TEXTURE_MIN_FILTER,
        extFloatLinear ? gl.LINEAR : gl.NEAREST
      );
      gl.texParameteri(
        gl.TEXTURE_2D,
        gl.TEXTURE_MAG_FILTER,
        extFloatLinear ? gl.LINEAR : gl.NEAREST
      );
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, 1024, 2, 0, gl.RED, gl.FLOAT, null);
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1024, 2, 0, gl.RED, gl.UNSIGNED_BYTE, null);
    }
    gl.bindTexture(gl.TEXTURE_2D, null);

    this.scenePrograms.clear();
    this.failedSceneSources.clear();
    this.bloomDownProgram = this.compileProgram(
      FULLSCREEN_VERTEX_SHADER,
      BLOOM_DOWNSAMPLE_FRAGMENT,
      ['uInputTex', 'uTexelSize', 'uThreshold']
    );
    this.bloomUpProgram = this.compileProgram(FULLSCREEN_VERTEX_SHADER, BLOOM_UPSAMPLE_FRAGMENT, [
      'uInputTex',
      'uTexelSize',
    ]);
    this.compositeProgram = this.compileProgram(
      FULLSCREEN_VERTEX_SHADER,
      COMPOSITE_GRADING_FRAGMENT,
      [
        'uSceneTex',
        'uBloomTex',
        'uResolution',
        'uTime',
        'uBloomIntensity',
        'uChromaticAberration',
        'uGrainAmount',
        'uBeatPulse',
        'uStrobeLimiter',
      ]
    );
    this.loopBlendProgram = this.compileProgram(FULLSCREEN_VERTEX_SHADER, LOOP_BLEND_FRAGMENT, [
      'uMainTex',
      'uLeadTex',
      'uMix',
    ]);

    for (let i = 0; i < SHADER_SCENES.length; i++) {
      this.ensureSceneCompiled(SHADER_SCENES[i]);
    }
  }

  public getGpuRendererInfo(): string {
    if (!this.gl) return 'WebGL2 Unavailable';
    const dbg = this.gl.getExtension('WEBGL_debug_renderer_info');
    if (dbg) {
      const raw = this.gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
      if (typeof raw === 'string' && raw.length > 0) {
        return raw.replace(/ANGLE \((.+)\)/, '$1').slice(0, 42);
      }
    }
    return 'WebGL2 Hardware Pipeline';
  }

  private ensureSceneCompiled(scene: ShaderSceneModule): CompiledSceneProgram | null {
    const cached = this.scenePrograms.get(scene.id);
    if (cached) return cached;
    const gl = this.gl;
    if (!gl || gl.isContextLost()) return null;
    if (this.failedSceneSources.get(scene.id) === scene.fragmentSource) return null;

    const uniformKeys = ['uAudioTex', 'uPrevFrame', ...scene.parameters.map((p) => p.key)];
    const compiled = this.compileProgram(
      FULLSCREEN_VERTEX_SHADER,
      scene.fragmentSource,
      uniformKeys,
      true
    );
    if (compiled) {
      this.scenePrograms.set(scene.id, compiled);
      this.failedSceneSources.delete(scene.id);
    } else if (!gl.isContextLost()) {
      // The error is already logged once, and the same source would fail the same way again.
      // An edited source (hot reload) or a restored context gets a fresh attempt.
      this.failedSceneSources.set(scene.id, scene.fragmentSource);
    }
    return compiled;
  }

  /** Compile-time only (never per frame): logs a non-empty info log from a successful build. */
  private warnOnInfoLog(stage: string, log: string | null): void {
    if (log && log.trim().length > 0) {
      console.warn(`${stage} warnings:`, log.trim());
    }
  }

  private compileProgram(
    vsSource: string,
    fsSource: string,
    uniformNames: string[],
    bindAudioUbo = false
  ): CompiledSceneProgram | null {
    const gl = this.gl;
    if (!gl || gl.isContextLost()) return null;

    const vs = gl.createShader(gl.VERTEX_SHADER);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      return null;
    }

    gl.shaderSource(vs, vsSource);
    gl.compileShader(vs);
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
      console.error('Vertex shader error:', gl.getShaderInfoLog(vs));
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return null;
    }

    gl.shaderSource(fs, fsSource);
    gl.compileShader(fs);
    if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
      console.error('Fragment shader error:', gl.getShaderInfoLog(fs));
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return null;
    }
    // A shader can compile with warnings; surface them instead of discarding the log
    this.warnOnInfoLog('Vertex shader', gl.getShaderInfoLog(vs));
    this.warnOnInfoLog('Fragment shader', gl.getShaderInfoLog(fs));

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return null;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);

    gl.deleteShader(vs);
    gl.deleteShader(fs);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.error('Shader program link error:', gl.getProgramInfoLog(program));
      gl.deleteProgram(program);
      return null;
    }
    this.warnOnInfoLog('Shader program link', gl.getProgramInfoLog(program));

    if (bindAudioUbo) {
      const blockIdx = gl.getUniformBlockIndex(program, 'StudioAudioUBO');
      if (blockIdx !== gl.INVALID_INDEX) {
        gl.uniformBlockBinding(program, blockIdx, 0);
      }
    }

    const uniformLocations = new Map<string, WebGLUniformLocation | null>();
    for (let i = 0; i < uniformNames.length; i++) {
      const name = uniformNames[i];
      uniformLocations.set(name, gl.getUniformLocation(program, name));
    }

    return { program, uniformLocations };
  }

  private createFboTarget(width: number, height: number): FboTarget | null {
    const gl = this.gl;
    if (!gl || gl.isContextLost()) return null;

    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) {
      if (tex) gl.deleteTexture(tex);
      if (fbo) gl.deleteFramebuffer(fbo);
      return null;
    }

    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    if (this.supportsHalfFloatColorBuffer) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);

    let status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE && this.supportsHalfFloatColorBuffer) {
      this.supportsHalfFloatColorBuffer = false;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    }

    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      return null;
    }

    gl.viewport(0, 0, width, height);
    gl.clearColor(0.035, 0.035, 0.045, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);

    return { fbo, tex, width, height };
  }

  private destroyFbo(target: FboTarget | null): void {
    const gl = this.gl;
    if (!gl || !target || gl.isContextLost()) return;
    gl.deleteFramebuffer(target.fbo);
    gl.deleteTexture(target.tex);
  }

  private destroyAllFbos(): void {
    const gl = this.gl;
    if (gl && !gl.isContextLost()) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    this.destroyFbo(this.fboPing);
    this.destroyFbo(this.fboPong);
    this.destroyFbo(this.fboBloomHalf);
    this.destroyFbo(this.fboBloomQuarter);
    this.destroyFbo(this.fboBloomEighth);
    this.fboPing = null;
    this.fboPong = null;
    this.fboBloomHalf = null;
    this.fboBloomQuarter = null;
    this.fboBloomEighth = null;
  }

  private ensureFramebuffers(targetWidth: number, targetHeight: number): void {
    const w = Math.max(64, Math.floor(targetWidth));
    const h = Math.max(64, Math.floor(targetHeight));

    if (
      !this.resizeDirty &&
      this.fboPing &&
      this.fboPong &&
      this.fboBloomHalf &&
      this.fboBloomQuarter &&
      this.fboBloomEighth &&
      this.fboPing.width === w &&
      this.fboPing.height === h
    ) {
      return;
    }

    if (
      this.fboPing &&
      this.fboPong &&
      this.fboBloomHalf &&
      this.fboBloomQuarter &&
      this.fboBloomEighth &&
      this.fboPing.width === w &&
      this.fboPing.height === h
    ) {
      this.resizeDirty = false;
      return;
    }

    // Explicitly delete old VRAM textures and framebuffers before reallocating
    this.destroyAllFbos();

    this.fboPing = this.createFboTarget(w, h);
    this.fboPong = this.createFboTarget(w, h);
    this.fboBloomHalf = this.createFboTarget(Math.max(32, w >> 1), Math.max(32, h >> 1));
    this.fboBloomQuarter = this.createFboTarget(Math.max(16, w >> 2), Math.max(16, h >> 2));
    this.fboBloomEighth = this.createFboTarget(Math.max(8, w >> 3), Math.max(8, h >> 3));
    this.pingIndex = 0;
    this.resizeDirty = false;
  }

  private updateDynamicResolution(dtSeconds: number, telemetry: LiveTelemetryState): void {
    const currentDpr = Math.min(window.devicePixelRatio || 1, 2.0);
    if (Math.abs(currentDpr - this.lastDevicePixelRatio) > 0.01) {
      this.lastDevicePixelRatio = currentDpr;
      this.currentScale = currentDpr;
      this.resizeDirty = true;
    }

    const instantFps = dtSeconds > 0.0001 ? 1 / dtSeconds : 60;
    this.fpsSamples[this.fpsCursor] = instantFps;
    this.fpsCursor = (this.fpsCursor + 1) % this.fpsSamples.length;

    let sum = 0;
    let valid = 0;
    for (let i = 0; i < this.fpsSamples.length; i++) {
      if (this.fpsSamples[i] > 0) {
        sum += this.fpsSamples[i];
        valid++;
      }
    }
    const avgFps = valid > 0 ? sum / valid : 60;
    telemetry.fps = avgFps;
    telemetry.frameTimeMs = 1000 / Math.max(1, avgFps);

    if (this.lockFixedResolution) {
      telemetry.renderScale = this.currentScale;
      return;
    }

    this.drsCooldown -= dtSeconds;
    if (this.drsCooldown <= 0 && valid >= 45) {
      if (avgFps < 48 && this.currentScale > 0.75) {
        this.currentScale = Math.max(0.75, Math.round((this.currentScale - 0.2) * 100) / 100);
        this.drsCooldown = 2.5;
        this.resizeDirty = true;
      } else if (avgFps > 57.5 && this.currentScale < currentDpr) {
        this.currentScale = Math.min(currentDpr, Math.round((this.currentScale + 0.15) * 100) / 100);
        this.drsCooldown = 4.0;
        this.resizeDirty = true;
      }
    }
    telemetry.renderScale = this.currentScale;
  }

  private resolveSourceValue(source: ModulationRoute['source'], t: LiveTelemetryState): number {
    switch (source) {
      case 'uSub':
        return t.uSub;
      case 'uBass':
        return t.uBass;
      case 'uLowMid':
        return t.uLowMid;
      case 'uMid':
        return t.uMid;
      case 'uHighMid':
        return t.uHighMid;
      case 'uAir':
        return t.uAir;
      case 'uRms':
        return t.uRms;
      case 'uPeak':
        return t.uPeak;
      case 'uBeatPulse':
        return t.uBeatPulse;
      case 'uStereoWidth':
        return t.uStereoWidth;
      case 'lfoSine':
        return t.lfoSine;
      case 'lfoSaw':
        return t.lfoSaw;
    }
  }

  /**
   * Executes Multi-Pass WebGL2 pipeline.
   * Strictly zero per-frame heap allocations during steady-state rendering.
   */
  public renderFrame(
    scene: ShaderSceneModule,
    telemetry: LiveTelemetryState,
    audioFloatTex: Float32Array,
    audioByteTex: Uint8Array,
    baseUniforms: Record<string, number | number[]>,
    modulations: ModulationRoute[],
    postProcess: PostProcessConfig
  ): void {
    const gl = this.gl;
    if (!gl || this.isContextCurrentlyLost || gl.isContextLost()) {
      telemetry.contextLost = true;
      return;
    }
    // An offline render owns the canvas and FBOs until endOfflineSession()
    if (this.offlineSession) return;
    telemetry.contextLost = false;

    this.updateDynamicResolution(telemetry.uDeltaTime, telemetry);

    if (this.resizeDirty) {
      this.measureCanvasCssBox();
    }

    const canvasW = Math.max(64, Math.floor(this.cachedCssWidth * this.currentScale));
    const canvasH = Math.max(64, Math.floor(this.cachedCssHeight * this.currentScale));

    if (this.canvas.width !== canvasW || this.canvas.height !== canvasH) {
      this.canvas.width = canvasW;
      this.canvas.height = canvasH;
      this.resizeDirty = true;
    }

    // The scene, its feedback FBOs and its uResolution all use the frame size, so with the guide
    // on the preview composes exactly like an export at the guide's aspect
    this.layoutPreviewFrame(canvasW, canvasH);

    // A new scene must not read the previous scene's frames through uPrevFrame: with high
    // feedback (Phosphor 0.8) the old scene stayed visible under the new one for ~0.5 s
    if (scene.id !== this.lastLiveSceneId) {
      this.lastLiveSceneId = scene.id;
      this.clearFboTarget(this.fboPing);
      this.clearFboTarget(this.fboPong);
      this.pingIndex = 0;
    }
    const rendered = this.executePipeline(
      this.frameW,
      this.frameH,
      this.frameX,
      this.frameY,
      scene,
      telemetry,
      audioFloatTex,
      audioByteTex,
      baseUniforms,
      modulations,
      postProcess
    );
    if (rendered) {
      this.drawFrameGuide(canvasW, canvasH);
      this.serviceThumbnailRequest();
    }
  }

  /**
   * Fills the canvas outside the live scene's frame with dark bars and outlines the frame with a
   * 1 CSS px hairline drawn on the bars, so no pixel of the framed image is covered. Scissored
   * clears only: no extra program, texture or allocation.
   */
  private drawFrameGuide(canvasW: number, canvasH: number): void {
    const gl = this.gl;
    if (!gl) return;
    const x0 = this.frameX;
    const y0 = this.frameY;
    const x1 = x0 + this.frameW;
    const y1 = y0 + this.frameH;
    if (x0 <= 0 && y0 <= 0 && x1 >= canvasW && y1 >= canvasH) return;

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.enable(gl.SCISSOR_TEST);
    gl.clearColor(GUIDE_BAR_RGB[0], GUIDE_BAR_RGB[1], GUIDE_BAR_RGB[2], 1.0);
    // Pillarbox: left and right bars. Letterbox: bottom and top bars (GL origin is bottom-left).
    if (x0 > 0) this.clearRect(0, 0, x0, canvasH);
    if (x1 < canvasW) this.clearRect(x1, 0, canvasW - x1, canvasH);
    if (y0 > 0) this.clearRect(x0, 0, this.frameW, y0);
    if (y1 < canvasH) this.clearRect(x0, y1, this.frameW, canvasH - y1);

    const t = Math.max(1, Math.round(this.currentScale));
    gl.clearColor(GUIDE_LINE_RGB[0], GUIDE_LINE_RGB[1], GUIDE_LINE_RGB[2], 1.0);
    if (x0 >= t) this.clearRect(x0 - t, y0, t, this.frameH);
    if (canvasW - x1 >= t) this.clearRect(x1, y0, t, this.frameH);
    if (y0 >= t) this.clearRect(x0, y0 - t, this.frameW, t);
    if (canvasH - y1 >= t) this.clearRect(x0, y1, this.frameW, t);

    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0.035, 0.035, 0.045, 1.0);
  }

  private clearRect(x: number, y: number, w: number, h: number): void {
    const gl = this.gl;
    if (!gl || w <= 0 || h <= 0) return;
    gl.scissor(x, y, w, h);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /**
   * Starts a fixed-size offline render: freezes dynamic resolution, resizes the canvas
   * backbuffer to exactly width x height at DPR 1 (any aspect: 16:9, 9:16, 1:1...), and rebuilds
   * the ping-pong FBOs and the Dual-Kawase bloom mip chain at that size. The live frame guide
   * does not apply: the whole backbuffer is the frame. Live renderFrame() calls are ignored until
   * endOfflineSession(), which restores the live size and DPR. Returns false when the GPU
   * resources could not be created.
   */
  public beginOfflineSession({ width, height, loopBlend = false }: OfflineRenderSize): boolean {
    const gl = this.gl;
    if (!gl || this.isContextCurrentlyLost || gl.isContextLost() || this.offlineSession) {
      return false;
    }
    // The FBO textures and the backbuffer must hold the exact size, or the export would not match
    const maxSize = Math.min(
      gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
      gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number
    );
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 64 ||
      height < 64 ||
      width > maxSize ||
      height > maxSize
    ) {
      return false;
    }

    this.offlineSession = {
      width,
      height,
      savedScale: this.currentScale,
      savedDevicePixelRatio: this.lastDevicePixelRatio,
      savedLockFixedResolution: this.lockFixedResolution,
    };
    this.lockFixedResolution = true;
    this.currentScale = 1;

    this.canvas.width = width;
    this.canvas.height = height;
    this.destroyAllFbos();
    this.resizeDirty = true;
    this.ensureFramebuffers(width, height);

    if (!this.hasCompleteFramebuffers()) {
      this.endOfflineSession();
      return false;
    }
    if (loopBlend) {
      const leadPing = this.createFboTarget(width, height);
      const leadPong = this.createFboTarget(width, height);
      const mainTarget = this.createFboTarget(width, height);
      const leadTarget = this.createFboTarget(width, height);
      if (!leadPing || !leadPong || !mainTarget || !leadTarget || !this.loopBlendProgram) {
        this.destroyFbo(leadPing);
        this.destroyFbo(leadPong);
        this.destroyFbo(mainTarget);
        this.destroyFbo(leadTarget);
        this.endOfflineSession();
        return false;
      }
      this.loopBlend = { leadPing, leadPong, leadPingIndex: 0, mainTarget, leadTarget };
    }
    return true;
  }

  private destroyLoopBlend(): void {
    const loop = this.loopBlend;
    this.loopBlend = null;
    this.compositeTargetFbo = null;
    if (!loop) return;
    const gl = this.gl;
    if (gl && !gl.isContextLost()) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    this.destroyFbo(loop.leadPing);
    this.destroyFbo(loop.leadPong);
    this.destroyFbo(loop.mainTarget);
    this.destroyFbo(loop.leadTarget);
  }

  /**
   * Clears all feedback state (ping-pong history, bloom chain, backbuffer) and restarts the
   * ping-pong cycle, so frame 0 of every offline render starts from the same GPU state.
   */
  public resetOfflineFeedback(): void {
    const gl = this.gl;
    if (!gl || gl.isContextLost() || !this.offlineSession) return;
    this.clearFboTarget(this.fboPing);
    this.clearFboTarget(this.fboPong);
    this.clearFboTarget(this.fboBloomHalf);
    this.clearFboTarget(this.fboBloomQuarter);
    this.clearFboTarget(this.fboBloomEighth);
    const loop = this.loopBlend;
    if (loop) {
      this.clearFboTarget(loop.leadPing);
      this.clearFboTarget(loop.leadPong);
      this.clearFboTarget(loop.mainTarget);
      this.clearFboTarget(loop.leadTarget);
      loop.leadPingIndex = 0;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.offlineSession.width, this.offlineSession.height);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.pingIndex = 0;
  }

  /**
   * Renders one offline frame into the canvas backbuffer at the session size, with no dynamic
   * resolution or wall-clock dependence. The caller must capture the canvas in the same task
   * (before yielding to the event loop), while the drawing buffer still holds this frame.
   * Returns false if the context is lost or the pipeline is incomplete.
   *
   * `output` and `pipeline` serve the pre-roll warm-up ('none') and the seamless loop
   * ('loopMain' / 'loopLead', 'lead' feedback history); both need a session begun with loopBlend
   * except 'none' on the main pipeline.
   */
  public renderOfflineFrame(
    scene: ShaderSceneModule,
    telemetry: LiveTelemetryState,
    audioFloatTex: Float32Array,
    audioByteTex: Uint8Array,
    baseUniforms: Record<string, number | number[]>,
    modulations: ModulationRoute[],
    postProcess: PostProcessConfig,
    output: OfflineFrameOutput = 'canvas',
    pipeline: OfflineFeedbackPipeline = 'main'
  ): boolean {
    const gl = this.gl;
    const session = this.offlineSession;
    if (!gl || !session || this.isContextCurrentlyLost || gl.isContextLost()) {
      telemetry.contextLost = true;
      return false;
    }
    telemetry.contextLost = false;
    if (this.canvas.width !== session.width || this.canvas.height !== session.height) {
      this.canvas.width = session.width;
      this.canvas.height = session.height;
    }
    const loop = this.loopBlend;
    if ((output === 'loopMain' || output === 'loopLead' || pipeline === 'lead') && !loop) {
      return false;
    }

    this.skipPostPasses = output === 'none';
    this.compositeTargetFbo =
      output === 'loopMain' ? loop!.mainTarget.fbo : output === 'loopLead' ? loop!.leadTarget.fbo : null;
    // The lead-in has its own feedback history: swap it in for this frame, then swap it back
    const swapLead = pipeline === 'lead';
    if (swapLead) this.swapLeadFeedback(loop!);
    try {
      return this.executePipeline(
        session.width,
        session.height,
        0,
        0,
        scene,
        telemetry,
        audioFloatTex,
        audioByteTex,
        baseUniforms,
        modulations,
        postProcess
      );
    } finally {
      if (swapLead) this.swapLeadFeedback(loop!);
      this.skipPostPasses = false;
      this.compositeTargetFbo = null;
    }
  }

  private swapLeadFeedback(loop: LoopBlendResources): void {
    const ping = this.fboPing;
    const pong = this.fboPong;
    const index = this.pingIndex;
    this.fboPing = loop.leadPing;
    this.fboPong = loop.leadPong;
    this.pingIndex = loop.leadPingIndex;
    loop.leadPing = ping!;
    loop.leadPong = pong!;
    loop.leadPingIndex = index;
  }

  /**
   * Seamless loop: draws mix(loopMain, loopLead, weight) into the canvas backbuffer, after both
   * targets were rendered for this frame. weight 1 at the last frame shows only the lead-in
   * frame that directly precedes frame 0, so the clip wraps without a cut.
   */
  public composeOfflineLoopBlend(weight: number): boolean {
    const gl = this.gl;
    const session = this.offlineSession;
    const loop = this.loopBlend;
    const prog = this.loopBlendProgram;
    if (!gl || !session || !loop || !prog || this.isContextCurrentlyLost || gl.isContextLost()) {
      return false;
    }
    gl.bindVertexArray(this.dummyVao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, session.width, session.height);
    gl.useProgram(prog.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, loop.mainTarget.tex);
    gl.uniform1i(prog.uniformLocations.get('uMainTex') ?? null, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, loop.leadTarget.tex);
    gl.uniform1i(prog.uniformLocations.get('uLeadTex') ?? null, 1);
    gl.uniform1f(prog.uniformLocations.get('uMix') ?? null, weight < 0 ? 0 : weight > 1 ? 1 : weight);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    return true;
  }

  /**
   * Ends an offline render: restores the original DPR scale and dynamic-resolution lock,
   * resets the DRS history so the render's wall-clock gap is not mistaken for a slow frame,
   * and rebuilds the live-sized backbuffer and FBOs immediately.
   */
  public endOfflineSession(): void {
    const session = this.offlineSession;
    if (!session) return;
    this.offlineSession = null;
    this.destroyLoopBlend();

    const dpr = Math.min(window.devicePixelRatio || 1, 2.0);
    this.currentScale =
      Math.abs(dpr - session.savedDevicePixelRatio) > 0.01 ? dpr : session.savedScale;
    this.lastDevicePixelRatio = dpr;
    this.lockFixedResolution = session.savedLockFixedResolution;
    this.fpsSamples.fill(0);
    this.fpsCursor = 0;
    this.drsCooldown = 0;

    this.destroyAllFbos();
    this.measureCanvasCssBox();
    this.resizeDirty = true;
    const w = Math.max(64, Math.floor(this.cachedCssWidth * this.currentScale));
    const h = Math.max(64, Math.floor(this.cachedCssHeight * this.currentScale));
    this.canvas.width = w;
    this.canvas.height = h;
    this.layoutPreviewFrame(w, h);
    this.ensureFramebuffers(this.frameW, this.frameH);
  }

  public isOfflineSessionActive(): boolean {
    return this.offlineSession !== null;
  }

  private hasCompleteFramebuffers(): boolean {
    return Boolean(
      this.fboPing &&
        this.fboPong &&
        this.fboBloomHalf &&
        this.fboBloomQuarter &&
        this.fboBloomEighth
    );
  }

  private clearFboTarget(target: FboTarget | null): void {
    const gl = this.gl;
    if (!gl || !target) return;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.viewport(0, 0, target.width, target.height);
    gl.clearColor(0.035, 0.035, 0.045, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /**
   * Shared multi-pass pipeline (scene -> ping-pong FBO -> Dual-Kawase bloom -> ACES composite)
   * used by both the live loop and the offline renderer, so exports match the preview.
   * Strictly zero per-frame heap allocations. The scene renders at renderW x renderH and is
   * composited into the backbuffer at (outX, outY), bottom-left origin.
   */
  private executePipeline(
    renderW: number,
    renderH: number,
    outX: number,
    outY: number,
    scene: ShaderSceneModule,
    telemetry: LiveTelemetryState,
    audioFloatTex: Float32Array,
    audioByteTex: Uint8Array,
    baseUniforms: Record<string, number | number[]>,
    modulations: ModulationRoute[],
    postProcess: PostProcessConfig
  ): boolean {
    const gl = this.gl;
    if (!gl) return false;

    this.ensureFramebuffers(renderW, renderH);
    const sceneProg = this.ensureSceneCompiled(scene);
    if (
      !sceneProg ||
      !this.fboPing ||
      !this.fboPong ||
      !this.fboBloomHalf ||
      !this.fboBloomQuarter ||
      !this.fboBloomEighth ||
      !this.compositeProgram ||
      !this.bloomDownProgram ||
      !this.bloomUpProgram
    ) {
      return false;
    }

    // Evaluate Patch Matrix modulations into pre-seeded scalar table in place
    const params = scene.parameters;
    for (let i = 0; i < params.length; i++) {
      const param = params[i];
      if (param.type === 'float') {
        const raw = baseUniforms[param.key];
        this.evaluatedScalars[param.key] =
          typeof raw === 'number' ? raw : (param.defaultValue as number);
      }
    }
    this.evaluatedScalars['uBloomIntensity'] = postProcess.bloomIntensity;
    this.evaluatedScalars['uChromaticAberration'] = postProcess.chromaticAberration;
    this.evaluatedScalars['uFeedbackMix'] =
      typeof baseUniforms['uFeedbackMix'] === 'number'
        ? (baseUniforms['uFeedbackMix'] as number)
        : postProcess.feedbackDecay;

    for (let m = 0; m < modulations.length; m++) {
      const route = modulations[m];
      const srcVal = this.resolveSourceValue(route.source, telemetry);
      const shaped = evaluateModulationCurve(srcVal, route.sensitivity, route.curve);
      if (this.evaluatedScalars[route.target] !== undefined) {
        this.evaluatedScalars[route.target] += shaped * route.amount;
      }
    }

    // Pass 1: Upload 1024x2 Audio Texture + std140 StudioAudioUBO
    gl.bindTexture(gl.TEXTURE_2D, this.audioTex);
    if (this.supportsFloatAudioTex) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1024, 2, gl.RED, gl.FLOAT, audioFloatTex);
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1024, 2, gl.RED, gl.UNSIGNED_BYTE, audioByteTex);
    }

    const ubo = this.uboFloatData;
    ubo[0] = telemetry.uTime;
    ubo[1] = telemetry.uDeltaTime;
    ubo[2] = renderW;
    ubo[3] = renderH;
    ubo[4] = telemetry.uSub;
    ubo[5] = telemetry.uBass;
    ubo[6] = telemetry.uLowMid;
    ubo[7] = telemetry.uMid;
    ubo[8] = telemetry.uHighMid;
    ubo[9] = telemetry.uAir;
    ubo[10] = telemetry.uRms;
    ubo[11] = telemetry.uPeak;
    ubo[12] = postProcess.strobeLimiter
      ? Math.min(0.45, telemetry.uBeatPulse)
      : telemetry.uBeatPulse;
    ubo[13] = telemetry.uStereoWidth;
    ubo[14] = 0;
    ubo[15] = 0;

    gl.bindBuffer(gl.UNIFORM_BUFFER, this.uboBuffer);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, ubo);
    gl.bindBuffer(gl.UNIFORM_BUFFER, null);

    // Pass 2: Generative Scene + Ping-Pong FBO Feedback
    const readFbo = this.pingIndex === 0 ? this.fboPing : this.fboPong;
    const writeFbo = this.pingIndex === 0 ? this.fboPong : this.fboPing;
    this.pingIndex = 1 - this.pingIndex;

    gl.bindVertexArray(this.dummyVao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, writeFbo.fbo);
    gl.viewport(0, 0, writeFbo.width, writeFbo.height);
    gl.useProgram(sceneProg.program);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.audioTex);
    gl.uniform1i(sceneProg.uniformLocations.get('uAudioTex') ?? null, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, readFbo.tex);
    gl.uniform1i(sceneProg.uniformLocations.get('uPrevFrame') ?? null, 1);

    for (let i = 0; i < params.length; i++) {
      const param = params[i];
      const loc = sceneProg.uniformLocations.get(param.key) ?? null;
      if (!loc) continue;
      if (param.type === 'color') {
        const val =
          (baseUniforms[param.key] as number[] | undefined) || (param.defaultValue as number[]);
        gl.uniform3f(loc, val[0] ?? 0, val[1] ?? 0, val[2] ?? 0);
      } else {
        const min = param.min ?? -2;
        const max = param.max ?? 2;
        const rawEval = this.evaluatedScalars[param.key] ?? 0;
        const clamped = rawEval < min ? min : rawEval > max ? max : rawEval;
        gl.uniform1f(loc, clamped);
      }
    }

    gl.drawArrays(gl.TRIANGLES, 0, 3);

    if (this.skipPostPasses) {
      // Warm-up frame: only the feedback history matters, nothing is shown or encoded
      gl.bindVertexArray(null);
      return true;
    }

    // Pass 3a: Dual-Kawase 3-Level Bloom Downsample Chain (Full -> 1/2 -> 1/4 -> 1/8)
    gl.useProgram(this.bloomDownProgram.program);
    gl.uniform1i(this.bloomDownProgram.uniformLocations.get('uInputTex') ?? null, 0);
    gl.activeTexture(gl.TEXTURE0);

    // Full -> Half
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboBloomHalf.fbo);
    gl.viewport(0, 0, this.fboBloomHalf.width, this.fboBloomHalf.height);
    gl.bindTexture(gl.TEXTURE_2D, writeFbo.tex);
    gl.uniform2f(
      this.bloomDownProgram.uniformLocations.get('uTexelSize') ?? null,
      1 / writeFbo.width,
      1 / writeFbo.height
    );
    gl.uniform1f(
      this.bloomDownProgram.uniformLocations.get('uThreshold') ?? null,
      postProcess.bloomThreshold
    );
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Half -> Quarter
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboBloomQuarter.fbo);
    gl.viewport(0, 0, this.fboBloomQuarter.width, this.fboBloomQuarter.height);
    gl.bindTexture(gl.TEXTURE_2D, this.fboBloomHalf.tex);
    gl.uniform2f(
      this.bloomDownProgram.uniformLocations.get('uTexelSize') ?? null,
      1 / this.fboBloomHalf.width,
      1 / this.fboBloomHalf.height
    );
    gl.uniform1f(this.bloomDownProgram.uniformLocations.get('uThreshold') ?? null, 0.0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Quarter -> Eighth
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboBloomEighth.fbo);
    gl.viewport(0, 0, this.fboBloomEighth.width, this.fboBloomEighth.height);
    gl.bindTexture(gl.TEXTURE_2D, this.fboBloomQuarter.tex);
    gl.uniform2f(
      this.bloomDownProgram.uniformLocations.get('uTexelSize') ?? null,
      1 / this.fboBloomQuarter.width,
      1 / this.fboBloomQuarter.height
    );
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Pass 3b: Dual-Kawase Bloom Upsample Chain (1/8 -> 1/4 -> 1/2)
    gl.useProgram(this.bloomUpProgram.program);
    gl.uniform1i(this.bloomUpProgram.uniformLocations.get('uInputTex') ?? null, 0);

    // Eighth -> Quarter
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboBloomQuarter.fbo);
    gl.viewport(0, 0, this.fboBloomQuarter.width, this.fboBloomQuarter.height);
    gl.bindTexture(gl.TEXTURE_2D, this.fboBloomEighth.tex);
    gl.uniform2f(
      this.bloomUpProgram.uniformLocations.get('uTexelSize') ?? null,
      1 / this.fboBloomEighth.width,
      1 / this.fboBloomEighth.height
    );
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Quarter -> Half
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboBloomHalf.fbo);
    gl.viewport(0, 0, this.fboBloomHalf.width, this.fboBloomHalf.height);
    gl.bindTexture(gl.TEXTURE_2D, this.fboBloomQuarter.tex);
    gl.uniform2f(
      this.bloomUpProgram.uniformLocations.get('uTexelSize') ?? null,
      1 / this.fboBloomQuarter.width,
      1 / this.fboBloomQuarter.height
    );
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Pass 4: Studio Composite, Chromatic Aberration, ACES Filmic & Anti-Banding Grain Dither
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.compositeTargetFbo);
    gl.viewport(outX, outY, renderW, renderH);
    gl.useProgram(this.compositeProgram.program);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, writeFbo.tex);
    gl.uniform1i(this.compositeProgram.uniformLocations.get('uSceneTex') ?? null, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.fboBloomHalf.tex);
    gl.uniform1i(this.compositeProgram.uniformLocations.get('uBloomTex') ?? null, 1);

    gl.uniform2f(
      this.compositeProgram.uniformLocations.get('uResolution') ?? null,
      renderW,
      renderH
    );
    gl.uniform1f(this.compositeProgram.uniformLocations.get('uTime') ?? null, telemetry.uTime);
    gl.uniform1f(
      this.compositeProgram.uniformLocations.get('uBloomIntensity') ?? null,
      Math.max(0, Math.min(2.2, this.evaluatedScalars['uBloomIntensity']))
    );
    gl.uniform1f(
      this.compositeProgram.uniformLocations.get('uChromaticAberration') ?? null,
      Math.max(0, Math.min(1.2, this.evaluatedScalars['uChromaticAberration']))
    );
    gl.uniform1f(
      this.compositeProgram.uniformLocations.get('uGrainAmount') ?? null,
      postProcess.grainAmount
    );
    gl.uniform1f(
      this.compositeProgram.uniformLocations.get('uBeatPulse') ?? null,
      telemetry.uBeatPulse
    );
    gl.uniform1f(
      this.compositeProgram.uniformLocations.get('uStrobeLimiter') ?? null,
      postProcess.strobeLimiter ? 1.0 : 0.0
    );

    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    return true;
  }

  private serviceThumbnailRequest(): void {
    // On-demand thumbnail snapshot (only runs when user opens Save Modal)
    if (this.pendingThumbnailResolve) {
      const resolve = this.pendingThumbnailResolve;
      this.pendingThumbnailResolve = null;
      try {
        if (!this.thumbCanvas) {
          this.thumbCanvas = document.createElement('canvas');
          this.thumbCanvas.width = 480;
          this.thumbCanvas.height = 270;
          this.thumbCtx = this.thumbCanvas.getContext('2d');
        }
        if (this.thumbCanvas && this.thumbCtx) {
          if (this.previewFrameAspect > 0) {
            // Thumbnail the framed scene, not the guide bars: centre-crop the frame to 16:9.
            // drawImage measures from the top-left; the GL frame offset is from the bottom-left.
            let sw = this.frameW;
            let sh = this.frameH;
            if (sw * 270 > sh * 480) sw = (sh * 480) / 270;
            else sh = (sw * 270) / 480;
            const sx = this.frameX + (this.frameW - sw) / 2;
            const sy = this.canvas.height - this.frameY - this.frameH + (this.frameH - sh) / 2;
            this.thumbCtx.drawImage(this.canvas, sx, sy, sw, sh, 0, 0, 480, 270);
          } else {
            this.thumbCtx.drawImage(this.canvas, 0, 0, 480, 270);
          }
          resolve(this.thumbCanvas.toDataURL('image/jpeg', 0.82));
        } else {
          resolve('');
        }
      } catch {
        resolve('');
      }
    }
  }

  public dispose(): void {
    this.canvas.removeEventListener('webglcontextlost', this.contextLostHandler);
    this.canvas.removeEventListener('webglcontextrestored', this.contextRestoredHandler);
    window.removeEventListener('resize', this.windowResizeHandler);
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this.destroyLoopBlend();
    this.destroyAllFbos();
    if (this.gl && !this.gl.isContextLost()) {
      if (this.audioTex) this.gl.deleteTexture(this.audioTex);
      if (this.uboBuffer) this.gl.deleteBuffer(this.uboBuffer);
      if (this.dummyVao) this.gl.deleteVertexArray(this.dummyVao);
      this.scenePrograms.forEach((p) => this.gl?.deleteProgram(p.program));
      if (this.bloomDownProgram) this.gl.deleteProgram(this.bloomDownProgram.program);
      if (this.bloomUpProgram) this.gl.deleteProgram(this.bloomUpProgram.program);
      if (this.compositeProgram) this.gl.deleteProgram(this.compositeProgram.program);
      if (this.loopBlendProgram) this.gl.deleteProgram(this.loopBlendProgram.program);
    }
  }
}
