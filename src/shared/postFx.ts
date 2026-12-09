import type {
  CameraConfig,
  CameraMode,
  ColorGradeId,
  OverlayAnchor,
  OverlayConfig,
  PostProcessConfig,
  StoredPostProcessConfig,
} from '../types/studio';
import { normalizeTimeline } from './timeline';
import { CAMERA_MODES, DEFAULT_CAMERA } from '../webgl/cameraRig';

/** Order matters: the index is the composite shader's uColorGrade value (0 = none). */
export const COLOR_GRADE_IDS = [
  'none',
  'obsidian-neon',
  'phosphor-crt',
  'amber-noir',
  'ultraviolet',
  'silver-halide',
  'cyber-crimson',
] as const satisfies readonly ColorGradeId[];

export const COLOR_GRADE_INDEX: Readonly<Record<ColorGradeId, number>> = {
  none: 0,
  'obsidian-neon': 1,
  'phosphor-crt': 2,
  'amber-noir': 3,
  ultraviolet: 4,
  'silver-halide': 5,
  'cyber-crimson': 6,
};

export const COLOR_GRADE_LABELS: Readonly<Record<ColorGradeId, string>> = {
  none: 'Neutral',
  'obsidian-neon': 'Obsidian Neon',
  'phosphor-crt': 'Phosphor CRT',
  'amber-noir': 'Amber Noir',
  ultraviolet: 'Ultraviolet',
  'silver-halide': 'Silver Halide',
  'cyber-crimson': 'Cyber Crimson',
};

export const COLOR_GRADE_DESCRIPTIONS: Readonly<Record<ColorGradeId, string>> = {
  none: 'No grade: the ACES tone-mapped image as rendered.',
  'obsidian-neon': 'Crushed blacks, cool slate shadows, electric cyan-green highlights.',
  'phosphor-crt': 'Emerald monochrome phosphor curve with a soft highlight roll-off.',
  'amber-noir': 'High contrast: warm gold highlights over deep charcoal shadows.',
  ultraviolet: 'Indigo shadows with crisp violet-magenta highlights.',
  'silver-halide': 'Monochrome film curve with gentle toe and shoulder compression.',
  'cyber-crimson': 'Cold obsidian shadows with red-orange peak accents.',
};

export const OVERLAY_ANCHORS = [
  'bottom-left',
  'bottom-right',
  'top-left',
  'top-right',
  'bottom-center',
] as const satisfies readonly OverlayAnchor[];

export const OVERLAY_ANCHOR_LABELS: Readonly<Record<OverlayAnchor, string>> = {
  'bottom-left': 'Bottom Left',
  'bottom-right': 'Bottom Right',
  'top-left': 'Top Left',
  'top-right': 'Top Right',
  'bottom-center': 'Bottom Center',
};

export const OVERLAY_TEXT_MAX_LENGTH = 80;
export const OVERLAY_SCALE_MIN = 0.05;
export const OVERLAY_SCALE_MAX = 0.35;
export const OVERLAY_OPACITY_MIN = 0.1;
export const OVERLAY_OPACITY_MAX = 1;

export const DEFAULT_OVERLAY: Readonly<OverlayConfig> = {
  enabled: false,
  exportOnly: false,
  title: '',
  artist: '',
  showHud: false,
  anchor: 'bottom-left',
  opacity: 0.9,
  scale: 0.16,
};

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

function isColorGradeId(value: unknown): value is ColorGradeId {
  return typeof value === 'string' && (COLOR_GRADE_IDS as readonly string[]).includes(value);
}

function isOverlayAnchor(value: unknown): value is OverlayAnchor {
  return typeof value === 'string' && (OVERLAY_ANCHORS as readonly string[]).includes(value);
}

/** Fills in and clamps overlay settings from storage, a shared link or an older patch. */
export function normalizeOverlay(raw: unknown): OverlayConfig {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof OverlayConfig, unknown>>;
  const text = (v: unknown) => (typeof v === 'string' ? v.slice(0, OVERLAY_TEXT_MAX_LENGTH) : '');
  return {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : DEFAULT_OVERLAY.enabled,
    exportOnly: typeof o.exportOnly === 'boolean' ? o.exportOnly : DEFAULT_OVERLAY.exportOnly,
    title: text(o.title),
    artist: text(o.artist),
    showHud: typeof o.showHud === 'boolean' ? o.showHud : DEFAULT_OVERLAY.showHud,
    anchor: isOverlayAnchor(o.anchor) ? o.anchor : DEFAULT_OVERLAY.anchor,
    opacity: clampNumber(o.opacity, OVERLAY_OPACITY_MIN, OVERLAY_OPACITY_MAX, DEFAULT_OVERLAY.opacity),
    scale: clampNumber(o.scale, OVERLAY_SCALE_MIN, OVERLAY_SCALE_MAX, DEFAULT_OVERLAY.scale),
  };
}

function isCameraMode(value: unknown): value is CameraMode {
  return typeof value === 'string' && (CAMERA_MODES as readonly string[]).includes(value);
}

/** Camera settings from storage or a patch; missing (older patches) = static, no shake. */
export function normalizeCamera(raw: unknown): CameraConfig {
  const c = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof CameraConfig, unknown>>;
  return {
    mode: isCameraMode(c.mode) ? c.mode : DEFAULT_CAMERA.mode,
    intensity: clampNumber(c.intensity, 0, 1, DEFAULT_CAMERA.intensity),
    shake: clampNumber(c.shake, 0, 1, DEFAULT_CAMERA.shake),
  };
}

/**
 * A complete PostProcessConfig from a stored one: patches saved before grading and overlays
 * existed load as Neutral with the overlay off, so they look exactly as they did.
 */
export function normalizePostProcess(pp: StoredPostProcessConfig): PostProcessConfig {
  return {
    ...pp,
    colorGrade: isColorGradeId(pp.colorGrade) ? pp.colorGrade : 'none',
    gradeIntensity: clampNumber(pp.gradeIntensity, 0, 1, 1),
    overlay: normalizeOverlay(pp.overlay),
    timeline: normalizeTimeline(pp.timeline),
    camera: normalizeCamera(pp.camera),
    vignette: clampNumber(pp.vignette, 0, 1, 0),
  };
}
