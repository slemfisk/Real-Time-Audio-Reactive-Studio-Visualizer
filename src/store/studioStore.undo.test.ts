// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type StoreModule = typeof import('./studioStore');
let useStudioStore: StoreModule['useStudioStore'];
let clock = 0;

/** A fresh store per test: the undo stacks are module state. */
beforeEach(async () => {
  window.localStorage.clear();
  vi.resetModules();
  clock = 10_000;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  ({ useStudioStore } = await import('./studioStore'));
});

afterEach(() => {
  vi.restoreAllMocks();
});

const state = () => useStudioStore.getState();
/** Moves the history clock past the 750 ms coalescing window. */
const later = () => {
  clock += 1_000;
};

describe('undo / redo', () => {
  it('starts with nothing to undo or redo', () => {
    expect(state().canUndo).toBe(false);
    expect(state().canRedo).toBe(false);
    state().undo();
    state().redo();
    expect(state().canUndo).toBe(false);
  });

  it('undoes and redoes a uniform edit', () => {
    const before = state().uniforms.uGeometryScale;
    state().setUniform('uGeometryScale', 1.7);
    expect(state().canUndo).toBe(true);

    state().undo();
    expect(state().uniforms.uGeometryScale).toEqual(before);
    expect(state().canUndo).toBe(false);
    expect(state().canRedo).toBe(true);

    state().redo();
    expect(state().uniforms.uGeometryScale).toBe(1.7);
    expect(state().canRedo).toBe(false);
  });

  it('coalesces one knob drag into a single step', () => {
    const before = state().uniforms.uGeometryScale;
    for (const v of [1.1, 1.2, 1.3, 1.4]) {
      state().setUniform('uGeometryScale', v);
      clock += 100;
    }
    state().undo();
    expect(state().uniforms.uGeometryScale).toEqual(before);
    expect(state().canUndo).toBe(false);
  });

  it('keeps separate steps for pauses longer than the coalescing window', () => {
    state().setUniform('uGeometryScale', 1.1);
    later();
    state().setUniform('uGeometryScale', 1.2);
    state().undo();
    expect(state().uniforms.uGeometryScale).toBe(1.1);
  });

  it('keeps separate steps for different controls', () => {
    state().setUniform('uGeometryScale', 1.1);
    state().setUniform('uFeedbackMix', 0.3);
    state().undo();
    expect(state().uniforms.uGeometryScale).toBe(1.1);
  });

  it('clears the redo stack on a new edit', () => {
    state().setUniform('uGeometryScale', 1.1);
    state().undo();
    expect(state().canRedo).toBe(true);
    later();
    state().setUniform('uGeometryScale', 1.5);
    expect(state().canRedo).toBe(false);
  });

  it('restores scene changes and post-process edits', () => {
    const scene = state().shaderId;
    const other = scene === 'phosphor_vectorfield' ? 'monolith_grid' : 'phosphor_vectorfield';
    const bloom = state().postProcess.bloomIntensity;

    state().setShaderScene(other);
    state().setPostProcess({ bloomIntensity: 0.123 });
    state().undo();
    expect(state().postProcess.bloomIntensity).toBe(bloom);
    expect(state().shaderId).toBe(other);
    state().undo();
    expect(state().shaderId).toBe(scene);
  });

  it('never undoes the Safe Mode (strobe limiter) setting', () => {
    state().setUniform('uGeometryScale', 1.9);
    later();
    state().setPostProcess({ strobeLimiter: !state().postProcess.strobeLimiter });
    const safeMode = state().postProcess.strobeLimiter;
    state().undo();
    expect(state().postProcess.strobeLimiter).toBe(safeMode);
  });

  it('keeps at most 50 steps', () => {
    for (let i = 0; i < 60; i++) {
      state().setUniform('uGeometryScale', 1 + i / 100);
      later();
    }
    let steps = 0;
    while (state().canUndo) {
      state().undo();
      steps++;
    }
    expect(steps).toBe(50);
    expect(state().uniforms.uGeometryScale).toBe(1.09); // the state before the 11th edit
  });

  it('is locked while an offline render runs', () => {
    state().setUniform('uGeometryScale', 1.6);
    state().setOfflineRenderActive(true);
    state().undo();
    expect(state().uniforms.uGeometryScale).toBe(1.6);
    state().setOfflineRenderActive(false);
    state().undo();
    expect(state().uniforms.uGeometryScale).not.toBe(1.6);
  });

  it('persists the restored patch to the workspace', () => {
    const before = state().uniforms.uGeometryScale;
    state().setUniform('uGeometryScale', 1.8);
    state().undo();
    const saved = JSON.parse(window.localStorage.getItem('vektor_dsp_workspace_v1') ?? '{}');
    expect(saved.uniforms.uGeometryScale).toEqual(before);
  });
});
