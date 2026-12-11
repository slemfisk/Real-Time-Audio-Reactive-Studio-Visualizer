import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OFFLINE_RENDER_QUALITY,
  OFFLINE_RENDER_PRESET_IDS,
  OFFLINE_RENDER_PRESETS,
  isOfflineRenderBitrate,
  resolveOfflineRenderPreset,
} from './renderPresets';

describe('resolveOfflineRenderPreset', () => {
  it('keeps the 1080p size and applies the chosen bitrate', () => {
    const p = resolveOfflineRenderPreset('16x9', { resolution: '1080p', bitrateMbps: 30 });
    expect([p.width, p.height]).toEqual([1920, 1080]);
    expect(p.videoBitrate).toBe(30_000_000);
    expect(p.resolution).toBe('1080p');
  });

  it.each([
    ['16x9', 3840, 2160],
    ['9x16', 2160, 3840],
    ['1x1', 2160, 2160],
  ] as const)('doubles %s to %ix%i at 4K', (id, w, h) => {
    const p = resolveOfflineRenderPreset(id, { resolution: '4k', bitrateMbps: 50 });
    expect([p.width, p.height]).toEqual([w, h]);
    expect(p.videoBitrate).toBe(50_000_000);
  });

  it('never mutates the base presets', () => {
    resolveOfflineRenderPreset('9x16', { resolution: '4k', bitrateMbps: 50 });
    expect(OFFLINE_RENDER_PRESETS['9x16'].width).toBe(1080);
    expect(OFFLINE_RENDER_PRESETS['9x16'].resolution).toBeUndefined();
  });

  it('gives encoder-friendly sizes (multiples of 8) for every preset and quality', () => {
    for (const id of OFFLINE_RENDER_PRESET_IDS) {
      for (const resolution of ['1080p', '4k'] as const) {
        const p = resolveOfflineRenderPreset(id, { ...DEFAULT_OFFLINE_RENDER_QUALITY, resolution });
        expect(p.width % 8).toBe(0);
        expect(p.height % 8).toBe(0);
      }
    }
  });
});

describe('isOfflineRenderBitrate', () => {
  it('accepts only the offered bitrates', () => {
    expect([15, 30, 50].every(isOfflineRenderBitrate)).toBe(true);
    for (const v of [0, 16, '30', null, undefined]) expect(isOfflineRenderBitrate(v)).toBe(false);
  });
});
