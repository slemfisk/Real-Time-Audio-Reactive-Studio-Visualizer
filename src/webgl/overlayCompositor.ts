import type { OverlayAnchor, OverlayConfig } from '../types/studio';

const SANS_FAMILY = "'Plus Jakarta Sans', system-ui, -apple-system, 'Segoe UI', sans-serif";
const MONO_FAMILY = "'JetBrains Mono', ui-monospace, SFMono-Regular, Consolas, monospace";
const TEXT_SHADOW = 'rgba(0, 0, 0, 0.6)';
const TITLE_COLOR = '#FFFFFF';
const ARTIST_COLOR = 'rgba(255, 255, 255, 0.84)';
const HUD_COLOR = 'rgba(255, 255, 255, 0.9)';
/** The fonts the overlay draws with, for document.fonts.load before an export. */
const FONT_PROBES = [
  `700 32px ${SANS_FAMILY}`,
  `500 32px ${SANS_FAMILY}`,
  `500 32px ${MONO_FAMILY}`,
];
const FONT_LOAD_TIMEOUT_MS = 3000;
/** Timecode glyphs, drawn one fillText each so a ticking timecode never builds a string. */
const DIGIT_GLYPHS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
/** Max timecode 99:59.999. */
const MAX_TIMECODE_MS = 99 * 60_000 + 59_999;
const LOGO_RASTER_LONG_SIDE = 1024;
export const OVERLAY_LOGO_MAX_BYTES = 8 * 1024 * 1024;

export interface OverlaySafeArea {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * Margins (px) that keep overlay content clear of the frame edges. Portrait frames (9:16) get
 * extra room at the top and bottom, where Spotify Canvas, Reels and TikTok draw their UI.
 */
export function computeOverlaySafeArea(width: number, height: number): OverlaySafeArea {
  const short = Math.min(width, height);
  if (width / height < 0.8) {
    const side = Math.round(width * 0.07);
    return { left: side, right: side, top: Math.round(height * 0.11), bottom: Math.round(height * 0.2) };
  }
  const m = Math.round(short * 0.055);
  return { left: m, right: m, top: m, bottom: m };
}

function formatBpm(bpm: number): string {
  const rounded = Math.round(bpm * 100) / 100;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : String(rounded)} BPM`;
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let end = text.length;
  while (end > 0 && ctx.measureText(`${text.slice(0, end).trimEnd()}…`).width > maxWidth) end--;
  return end > 0 ? `${text.slice(0, end).trimEnd()}…` : '';
}

function alignOf(anchor: OverlayAnchor): CanvasTextAlign {
  return anchor === 'bottom-center' ? 'center' : anchor.endsWith('right') ? 'right' : 'left';
}

/** Loads the overlay fonts (bounded wait) so the first drawn frame uses them, not a fallback. */
export async function loadOverlayFonts(): Promise<void> {
  if (typeof document === 'undefined' || !document.fonts) return;
  const loads = Promise.all(FONT_PROBES.map((font) => document.fonts.load(font).catch(() => [])));
  await Promise.race([loads, new Promise((resolve) => setTimeout(resolve, FONT_LOAD_TIMEOUT_MS))]);
}

/**
 * Decodes an uploaded PNG / SVG (or JPEG / WebP) logo into an ImageBitmap. SVGs are rasterized
 * at 1024 px on the long side, which stays sharp at the largest logo size (35% of 1080 px).
 * The object URL used to decode an SVG is revoked before this returns; the caller owns the
 * bitmap and must close() it when it is replaced or cleared.
 */
export async function decodeOverlayLogo(file: File): Promise<ImageBitmap> {
  if (file.size > OVERLAY_LOGO_MAX_BYTES) {
    throw new Error('The logo file is larger than 8 MB.');
  }
  const isSvg = file.type === 'image/svg+xml' || /\.svg$/i.test(file.name);
  if (!isSvg) return createImageBitmap(file);

  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    // An SVG without width / height reports no intrinsic size: give it a square raster
    const w0 = img.naturalWidth || LOGO_RASTER_LONG_SIDE;
    const h0 = img.naturalHeight || LOGO_RASTER_LONG_SIDE;
    const k = LOGO_RASTER_LONG_SIDE / Math.max(w0, h0);
    const raster = document.createElement('canvas');
    raster.width = Math.max(1, Math.round(w0 * k));
    raster.height = Math.max(1, Math.round(h0 * k));
    const rctx = raster.getContext('2d');
    if (!rctx) throw new Error('Could not rasterize the SVG logo.');
    rctx.drawImage(img, 0, 0, raster.width, raster.height);
    return await createImageBitmap(raster);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Draws the track title, artist, HUD readout and logo into an offscreen 2D canvas the size of
 * the frame, and keeps one WebGL2 RGBA texture (premultiplied) in step with it.
 *
 * Nothing is allocated per frame: the full canvas is redrawn and re-uploaded only when the
 * settings, logo, frame size or BPM change. A running HUD timecode redraws only its own small
 * canvas, glyph by glyph from cached one-character strings, and uploads it into its rectangle
 * of the texture with texSubImage2D. The layout keeps that rectangle clear of everything else.
 */
export class OverlayCompositor {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly hudCanvas: HTMLCanvasElement;
  private readonly hudCtx: CanvasRenderingContext2D | null;
  private tex: WebGLTexture | null = null;

  private logo: ImageBitmap | null = null;
  private drawnConfig: OverlayConfig | null = null;
  private drawnLogo: ImageBitmap | null = null;
  private drawnWidth = 0;
  private drawnHeight = 0;
  /** BPM the HUD label was built for; -1 = none, NaN = never drawn. */
  private drawnBpm = Number.NaN;
  private drawnHudMs = -1;
  private dirty = true;
  private hasContent = false;

  // HUD layout: its rectangle in the overlay canvas (top-left origin) and its text metrics
  private hudVisible = false;
  private hudX = 0;
  private hudY = 0;
  private hudLabel = '';
  private hudFont = '';
  private hudBlur = 0;
  private hudShadowY = 0;
  private hudBaseline = 0;
  private hudLabelX = 0;
  private hudTimeX = 0;
  private hudAdvance = 0;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = 1;
    this.canvas.height = 1;
    this.ctx = this.canvas.getContext('2d');
    this.hudCanvas = document.createElement('canvas');
    this.hudCanvas.width = 1;
    this.hudCanvas.height = 1;
    this.hudCtx = this.hudCanvas.getContext('2d');
    // Text drawn before the web fonts arrive uses a fallback: redraw once they are in
    void loadOverlayFonts().then(() => {
      this.dirty = true;
    });
  }

  /** Creates the overlay texture on a new or restored context. */
  public initGL(gl: WebGL2RenderingContext): void {
    if (this.tex) gl.deleteTexture(this.tex);
    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.dirty = true;
  }

  /** The context is gone, and the texture with it: rebuild everything on restore. */
  public onContextLost(): void {
    this.tex = null;
    this.dirty = true;
  }

  public dispose(gl: WebGL2RenderingContext | null): void {
    if (gl && this.tex && !gl.isContextLost()) gl.deleteTexture(this.tex);
    this.tex = null;
    this.logo = null;
    this.drawnLogo = null;
    this.drawnConfig = null;
    this.canvas.width = 1;
    this.canvas.height = 1;
    this.hudCanvas.width = 1;
    this.hudCanvas.height = 1;
  }

  /** The logo to draw (owned and closed by the caller), or null. */
  public setLogo(logo: ImageBitmap | null): void {
    this.logo = logo;
  }

  public getTexture(): WebGLTexture | null {
    return this.tex;
  }

  /**
   * Brings the texture up to date for a width x height frame at timeSec. Returns false when
   * there is nothing to draw (overlay off, empty, or no texture).
   */
  public prepare(
    gl: WebGL2RenderingContext,
    config: OverlayConfig,
    width: number,
    height: number,
    timeSec: number,
    bpm: number | null
  ): boolean {
    if (!this.tex || !this.ctx || !config.enabled || width < 2 || height < 2) return false;
    const bpmKey = bpm !== null && Number.isFinite(bpm) && bpm > 0 ? bpm : -1;
    if (
      this.dirty ||
      config !== this.drawnConfig ||
      this.logo !== this.drawnLogo ||
      width !== this.drawnWidth ||
      height !== this.drawnHeight ||
      (config.showHud && bpmKey !== this.drawnBpm)
    ) {
      this.redraw(gl, config, width, height, bpmKey);
    }
    if (!this.hasContent) return false;

    if (this.hudVisible) {
      const t = Number.isFinite(timeSec) ? timeSec : 0;
      const ms = Math.min(MAX_TIMECODE_MS, Math.max(0, Math.floor(t * 1000 + 1e-6)));
      if (ms !== this.drawnHudMs) {
        this.drawHud(ms);
        gl.bindTexture(gl.TEXTURE_2D, this.tex);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, this.hudX, this.hudY, gl.RGBA, gl.UNSIGNED_BYTE, this.hudCanvas);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.bindTexture(gl.TEXTURE_2D, null);
        this.drawnHudMs = ms;
      }
    }
    return true;
  }

  private redraw(
    gl: WebGL2RenderingContext,
    config: OverlayConfig,
    width: number,
    height: number,
    bpmKey: number
  ): void {
    const ctx = this.ctx!;
    this.dirty = false;
    this.drawnConfig = config;
    this.drawnLogo = this.logo;
    this.drawnWidth = width;
    this.drawnHeight = height;
    this.drawnBpm = bpmKey;
    this.drawnHudMs = -1;

    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    } else {
      ctx.clearRect(0, 0, width, height);
    }

    const short = Math.min(width, height);
    const safe = computeOverlaySafeArea(width, height);
    const align = alignOf(config.anchor);
    const anchorX = align === 'left' ? safe.left : align === 'right' ? width - safe.right : width / 2;
    const maxTextWidth = Math.max(1, width - safe.left - safe.right);
    const fromTop = config.anchor.startsWith('top');

    const titleSize = Math.max(10, Math.round(short * 0.052));
    const artistSize = Math.max(9, Math.round(short * 0.034));
    const hudSize = Math.max(9, Math.round(short * 0.026));
    const gap = Math.max(2, Math.round(short * 0.012));
    const hudPad = Math.ceil(hudSize * 0.45) + 2;

    const title = config.title.trim();
    const artist = config.artist.trim();
    const logo = this.logo;
    let logoW = 0;
    let logoH = 0;
    if (logo && logo.width > 0 && logo.height > 0) {
      const longSide = config.scale * short;
      const k = longSide / Math.max(logo.width, logo.height);
      logoW = Math.max(1, Math.round(logo.width * k));
      logoH = Math.max(1, Math.round(logo.height * k));
    }

    // Vertical stack, top to bottom: logo, title, artist, HUD
    const titleH = title ? Math.round(titleSize * 1.22) : 0;
    const artistH = artist ? Math.round(artistSize * 1.3) : 0;
    const hudH = config.showHud ? Math.round(hudSize * 1.3) : 0;
    const blocks = [logoH, titleH, artistH].filter((h) => h > 0);
    let total = blocks.reduce((a, b) => a + b, 0) + Math.max(0, blocks.length - 1) * gap;
    // The HUD keeps a shadow-sized gutter so its rectangle never overlaps another element
    const hudGap = blocks.length > 0 ? Math.max(gap, 2 * hudPad) : 0;
    if (hudH > 0) total += hudGap + hudH;

    this.hasContent = total > 0;
    this.hudVisible = false;
    if (!this.hasContent) return;

    let y = fromTop ? safe.top : height - safe.bottom - total;

    if (logoH > 0 && logo) {
      const x = align === 'left' ? anchorX : align === 'right' ? anchorX - logoW : anchorX - logoW / 2;
      ctx.save();
      ctx.globalAlpha = config.opacity;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(logo, Math.round(x), Math.round(y), logoW, logoH);
      ctx.restore();
      y += logoH + gap;
    }

    const drawLine = (text: string, size: number, weight: number, color: string, boxH: number) => {
      ctx.save();
      ctx.font = `${weight} ${size}px ${SANS_FAMILY}`;
      ctx.textAlign = align;
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = color;
      ctx.shadowColor = TEXT_SHADOW;
      ctx.shadowBlur = size * 0.32;
      ctx.shadowOffsetY = Math.max(1, Math.round(size * 0.05));
      ctx.fillText(fitText(ctx, text, maxTextWidth), anchorX, y + Math.round(size * 0.92));
      ctx.restore();
      y += boxH + gap;
    };
    if (titleH > 0) drawLine(title, titleSize, 700, TITLE_COLOR, titleH);
    if (artistH > 0) drawLine(artist, artistSize, 500, ARTIST_COLOR, artistH);

    if (hudH > 0) {
      if (blocks.length > 0) y += hudGap - gap;
      this.layoutHud(config, width, height, align, anchorX, y, hudSize, hudH, hudPad, bpmKey);
    }

    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.canvas);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  private layoutHud(
    config: OverlayConfig,
    width: number,
    height: number,
    align: CanvasTextAlign,
    anchorX: number,
    top: number,
    size: number,
    boxH: number,
    pad: number,
    bpmKey: number
  ): void {
    const hctx = this.hudCtx;
    if (!hctx) return;
    this.hudFont = `500 ${size}px ${MONO_FAMILY}`;
    this.hudLabel = bpmKey > 0 ? formatBpm(bpmKey) : '--- BPM';
    hctx.font = this.hudFont;
    const advance = hctx.measureText('0').width;
    const labelW = hctx.measureText(this.hudLabel).width;
    const spacing = advance * 1.5;
    const contentW = labelW + spacing + advance * 9; // mm:ss.mmm
    const rectW = Math.ceil(contentW) + 2 * pad;
    const rectH = boxH + 2 * pad;
    if (rectW > width || rectH > height) return;

    const contentX = align === 'left' ? anchorX : align === 'right' ? anchorX - contentW : anchorX - contentW / 2;
    this.hudX = Math.min(width - rectW, Math.max(0, Math.floor(contentX) - pad));
    this.hudY = Math.min(height - rectH, Math.max(0, Math.round(top) - pad));
    if (this.hudCanvas.width !== rectW || this.hudCanvas.height !== rectH) {
      this.hudCanvas.width = rectW;
      this.hudCanvas.height = rectH;
    }
    this.hudAdvance = advance;
    this.hudLabelX = contentX - this.hudX;
    this.hudTimeX = this.hudLabelX + labelW + spacing;
    this.hudBaseline = Math.round(top) - this.hudY + Math.round(size * 0.98);
    this.hudBlur = size * 0.32;
    this.hudShadowY = Math.max(1, Math.round(size * 0.05));
    this.hudVisible = config.showHud;
  }

  /** Redraws the HUD canvas: BPM label plus mm:ss.mmm, one cached glyph at a time. */
  private drawHud(totalMs: number): void {
    const ctx = this.hudCtx;
    if (!ctx) return;
    ctx.clearRect(0, 0, this.hudCanvas.width, this.hudCanvas.height);
    ctx.font = this.hudFont;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = HUD_COLOR;
    ctx.shadowColor = TEXT_SHADOW;
    ctx.shadowBlur = this.hudBlur;
    ctx.shadowOffsetY = this.hudShadowY;
    const baseline = this.hudBaseline;
    ctx.fillText(this.hudLabel, this.hudLabelX, baseline);

    const minutes = Math.floor(totalMs / 60_000);
    const seconds = Math.floor(totalMs / 1000) % 60;
    const millis = totalMs % 1000;
    const a = this.hudAdvance;
    let x = this.hudTimeX;
    ctx.fillText(DIGIT_GLYPHS[Math.floor(minutes / 10)], x, baseline);
    x += a;
    ctx.fillText(DIGIT_GLYPHS[minutes % 10], x, baseline);
    x += a;
    ctx.fillText(':', x, baseline);
    x += a;
    ctx.fillText(DIGIT_GLYPHS[Math.floor(seconds / 10)], x, baseline);
    x += a;
    ctx.fillText(DIGIT_GLYPHS[seconds % 10], x, baseline);
    x += a;
    ctx.fillText('.', x, baseline);
    x += a;
    ctx.fillText(DIGIT_GLYPHS[Math.floor(millis / 100)], x, baseline);
    x += a;
    ctx.fillText(DIGIT_GLYPHS[Math.floor(millis / 10) % 10], x, baseline);
    x += a;
    ctx.fillText(DIGIT_GLYPHS[millis % 10], x, baseline);
  }
}
