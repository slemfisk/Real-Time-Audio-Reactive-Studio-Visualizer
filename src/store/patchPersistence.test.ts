// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FACTORY_PRESET_LIBRARY, toStudioPreset } from '../presets/factoryPresets';
import { CreatePresetPayloadSchema } from '../shared/validation';
import type { StudioPreset } from '../types/studio';

type StoreModule = typeof import('./studioStore');
let useStudioStore: StoreModule['useStudioStore'];

beforeEach(async () => {
  window.localStorage.clear();
  vi.resetModules();
  ({ useStudioStore } = await import('./studioStore'));
});

const state = () => useStudioStore.getState();

/** The patch fields a save sends and a load restores. */
function patchOf(s: ReturnType<typeof state>) {
  return {
    shaderId: s.shaderId,
    dspConfig: s.dspConfig,
    uniforms: s.uniforms,
    modulations: s.modulations,
    postProcess: s.postProcess,
  };
}

/**
 * What /p/:slug does to a patch: the client posts JSON, the server validates it with the same Zod
 * schema, the jsonb columns store it, and a reload fetches it back as JSON.
 */
function saveAndReload(name: string): StudioPreset {
  const body = JSON.parse(JSON.stringify({ name, ...patchOf(state()) }));
  const parsed = CreatePresetPayloadSchema.parse(body);
  const stored = JSON.parse(JSON.stringify(parsed));
  return { id: 'saved', slug: 'saved-slug', version: stored.version, ...stored } as StudioPreset;
}

describe('patch persistence', () => {
  it('accepts every factory preset through the save schema', () => {
    for (const def of FACTORY_PRESET_LIBRARY) {
      const preset = toStudioPreset(def);
      const result = CreatePresetPayloadSchema.safeParse(JSON.parse(JSON.stringify(preset)));
      expect(result.success, `${def.name}: ${result.success ? '' : result.error.message}`).toBe(true);
    }
  });

  it('restores a fully arranged patch exactly after save and reload', () => {
    expect(state().loadPreset(toStudioPreset(FACTORY_PRESET_LIBRARY[0]))).toBe(true);
    state().setUniform('uGeometryScale', 1.37);
    state().setCamera({ mode: 'slow-orbit', intensity: 0.8, shake: 0.2 });
    state().setOverlay({ enabled: true, title: 'Night Drive', artist: 'Test Artist', anchor: 'top-left' });
    state().setTimeline({
      enabled: true,
      cues: [{ id: 'c1', bar: 9, sceneId: 'phosphor_vectorfield', fadeSec: 1, transition: 'glitch-tear' }],
      lanes: [
        {
          macro: 'bloomIntensity',
          keyframes: [
            { id: 'k1', bar: 1, value: 0.2, curve: 'linear' },
            { id: 'k2', bar: 5, value: 0.9, curve: 'smooth' },
          ],
        },
      ],
    });
    const original = structuredClone(patchOf(state()));

    const reloaded = saveAndReload('Night Drive v2');

    // A hard refresh starts from a different patch, then loads the saved one
    state().loadPreset(toStudioPreset(FACTORY_PRESET_LIBRARY[1]));
    expect(patchOf(state())).not.toEqual(original);
    expect(state().loadPreset(reloaded)).toBe(true);

    expect(patchOf(state())).toEqual(original);
    expect(state().activePresetName).toBe('Night Drive v2');
    expect(state().activePresetSlug).toBe('saved-slug');
  });

  it('loads an older patch without grade, overlay, timeline or camera with their defaults', () => {
    const preset = toStudioPreset(FACTORY_PRESET_LIBRARY[0]);
    const { colorGrade, gradeIntensity, ...legacyPost } = preset.postProcess;
    void colorGrade;
    void gradeIntensity;
    expect(state().loadPreset({ ...preset, postProcess: legacyPost })).toBe(true);
    const pp = state().postProcess;
    expect(pp.timeline).toEqual({ enabled: false, cues: [], lanes: [] });
    expect(pp.overlay.enabled).toBe(false);
    expect(pp.camera.mode).toBe('static');
    expect(typeof pp.colorGrade).toBe('string');
  });

  it('refuses a patch with an unknown scene and keeps the current one', () => {
    const before = structuredClone(patchOf(state()));
    const bad = { ...toStudioPreset(FACTORY_PRESET_LIBRARY[0]), shaderId: 'deleted_scene' } as unknown as StudioPreset;
    expect(state().loadPreset(bad)).toBe(false);
    expect(patchOf(state())).toEqual(before);
    expect(CreatePresetPayloadSchema.safeParse({ ...bad, name: 'x2' }).success).toBe(false);
  });

  it('restores the workspace from localStorage on the next start', async () => {
    state().loadPreset(toStudioPreset(FACTORY_PRESET_LIBRARY[2]));
    state().setUniform('uFeedbackMix', 0.42);
    const saved = structuredClone(patchOf(state()));

    vi.resetModules();
    const fresh = (await import('./studioStore')).useStudioStore.getState();
    expect(patchOf(fresh)).toEqual(saved);
  });
});
