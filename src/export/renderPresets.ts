/**
 * Export formats and quality profiles. Kept apart from the encoder so the UI and the store can use
 * them without loading the exporter (and mp4-muxer) into the main bundle.
 */

export type OfflineRenderPresetId = '16x9' | '9x16' | '1x1';

/** An export format. Every preset renders at DPR 1, 60 fps, H.264 High (avc1.64002a first). */
export interface OfflineRenderPreset {
  id: OfflineRenderPresetId;
  /** Aspect ratio as shown on the selector, e.g. "9:16". */
  aspectLabel: string;
  name: string;
  usage: string;
  /** Coded size in pixels: the canvas, the FBOs, the encoder and the MP4 track all use it. */
  width: number;
  height: number;
  videoBitrate: number;
  /** '4k' doubles the base size; the filename then carries "-4k". Absent = 1080p. */
  resolution?: OfflineRenderResolution;
}

export const OFFLINE_RENDER_PRESETS: Readonly<Record<OfflineRenderPresetId, OfflineRenderPreset>> = {
  '16x9': {
    id: '16x9',
    aspectLabel: '16:9',
    name: 'Landscape',
    usage: 'YouTube / Studio',
    width: 1920,
    height: 1080,
    videoBitrate: 16_000_000,
  },
  '9x16': {
    id: '9x16',
    aspectLabel: '9:16',
    name: 'Vertical',
    usage: 'Reels / TikTok / Spotify Canvas',
    width: 1080,
    height: 1920,
    videoBitrate: 16_000_000,
  },
  '1x1': {
    id: '1x1',
    aspectLabel: '1:1',
    name: 'Square',
    usage: 'Feed / Release Cover',
    width: 1080,
    height: 1080,
    videoBitrate: 12_000_000,
  },
};

/** Selector order. */
export const OFFLINE_RENDER_PRESET_IDS: readonly OfflineRenderPresetId[] = ['16x9', '9x16', '1x1'];

/** Export resolution: 1080p (the presets above) or 4K UHD (each side doubled). */
export type OfflineRenderResolution = '1080p' | '4k';
export const OFFLINE_RENDER_BITRATES_MBPS = [15, 30, 50] as const;
export type OfflineRenderBitrateMbps = (typeof OFFLINE_RENDER_BITRATES_MBPS)[number];

export interface OfflineRenderQuality {
  resolution: OfflineRenderResolution;
  bitrateMbps: OfflineRenderBitrateMbps;
}

export const DEFAULT_OFFLINE_RENDER_QUALITY: Readonly<OfflineRenderQuality> = { resolution: '1080p', bitrateMbps: 15 };

export function isOfflineRenderBitrate(value: unknown): value is OfflineRenderBitrateMbps {
  return (OFFLINE_RENDER_BITRATES_MBPS as readonly unknown[]).includes(value);
}

/** The aspect preset at the chosen resolution and bitrate: what the render actually encodes. */
export function resolveOfflineRenderPreset(
  id: OfflineRenderPresetId,
  quality: OfflineRenderQuality
): OfflineRenderPreset {
  const base = OFFLINE_RENDER_PRESETS[id];
  const scale = quality.resolution === '4k' ? 2 : 1;
  return {
    ...base,
    width: base.width * scale,
    height: base.height * scale,
    videoBitrate: quality.bitrateMbps * 1_000_000,
    resolution: quality.resolution,
  };
}
