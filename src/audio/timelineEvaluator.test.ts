import { describe, expect, it } from 'vitest';
import type { SceneCue, ShaderSceneModule, TimelineConfig } from '../types/studio';
import {
  barToSeconds,
  compileTimeline,
  createTimelineFrame,
  evaluateTimelineAtTime,
  isMacroAutomated,
  secondsToBar,
  type TimelineGrid,
} from './timelineEvaluator';

function scene(id: string): ShaderSceneModule {
  return { id, name: id, category: 'test', description: '', fragmentSource: '', parameters: [] } as unknown as ShaderSceneModule;
}

const BASE = scene('monolith_grid');
const SCENES: Record<string, ShaderSceneModule> = {
  monolith_grid: BASE,
  harmonic_ferrofluid: scene('harmonic_ferrofluid'),
  phosphor_vectorfield: scene('phosphor_vectorfield'),
};
const lookup = (id: string) => SCENES[id];

/** 120 BPM: one bar is 2 s, bar 1 starts at 0.5 s. */
const GRID: TimelineGrid = { bpm: 120, downbeatSec: 0.5 };

function timeline(partial: Partial<TimelineConfig>): TimelineConfig {
  return { enabled: true, cues: [], lanes: [], ...partial };
}

describe('bar <-> seconds', () => {
  it('maps 1-based bars onto the grid', () => {
    expect(barToSeconds(1, GRID)).toBe(0.5);
    expect(barToSeconds(3, GRID)).toBe(4.5);
    expect(barToSeconds(2.25, GRID)).toBe(3);
  });

  it('round-trips', () => {
    for (const bar of [1, 1.75, 7, 42.5]) {
      expect(secondsToBar(barToSeconds(bar, GRID), GRID)).toBeCloseTo(bar, 12);
    }
  });
});

describe('compileTimeline', () => {
  it('is inactive when disabled, without a grid, or empty', () => {
    const cues: SceneCue[] = [{ id: 'a', bar: 2, sceneId: 'harmonic_ferrofluid', fadeSec: 0, transition: 'crossfade' }];
    expect(compileTimeline(timeline({ enabled: false, cues }), GRID, BASE, lookup).active).toBe(false);
    expect(compileTimeline(timeline({ cues }), null, BASE, lookup).active).toBe(false);
    expect(compileTimeline(timeline({}), GRID, BASE, lookup).active).toBe(false);
    expect(compileTimeline(timeline({ cues }), GRID, BASE, lookup).active).toBe(true);
  });

  it('drops cues that would not change the scene', () => {
    const compiled = compileTimeline(
      timeline({
        cues: [
          { id: 'same-as-base', bar: 2, sceneId: 'monolith_grid', fadeSec: 0, transition: 'crossfade' },
          { id: 'a', bar: 3, sceneId: 'harmonic_ferrofluid', fadeSec: 0, transition: 'crossfade' },
          { id: 'repeat', bar: 4, sceneId: 'harmonic_ferrofluid', fadeSec: 0, transition: 'crossfade' },
          { id: 'b', bar: 5, sceneId: 'phosphor_vectorfield', fadeSec: 0, transition: 'glitch-tear' },
        ],
      }),
      GRID,
      BASE,
      lookup
    );
    expect(compiled.cueCount).toBe(2);
    expect([...compiled.cueTimes]).toEqual([4.5, 8.5]);
    expect(compiled.cuePrevScenes.map((s) => s.id)).toEqual(['monolith_grid', 'harmonic_ferrofluid']);
    expect([...compiled.cueStyles]).toEqual([0, 2]);
  });

  it('caps a fade so it ends before the next cue starts', () => {
    const compiled = compileTimeline(
      timeline({
        cues: [
          { id: 'a', bar: 2, sceneId: 'harmonic_ferrofluid', fadeSec: 2, transition: 'crossfade' },
          // 120 BPM: bar 2.5 is only 1 s after bar 2
          { id: 'b', bar: 2.5, sceneId: 'phosphor_vectorfield', fadeSec: 2, transition: 'crossfade' },
        ],
      }),
      GRID,
      BASE,
      lookup
    );
    expect([...compiled.cueFades]).toEqual([1, 2]);
  });
});

describe('evaluateTimelineAtTime', () => {
  const compiled = compileTimeline(
    timeline({
      cues: [{ id: 'a', bar: 2, sceneId: 'harmonic_ferrofluid', fadeSec: 1, transition: 'flash-bloom' }],
      lanes: [
        {
          macro: 'reactivityGain',
          keyframes: [
            { id: 'k1', bar: 1, value: 0, curve: 'linear' },
            { id: 'k2', bar: 2, value: 2, curve: 'linear' },
          ],
        },
        {
          macro: 'bloomIntensity',
          keyframes: [
            { id: 'k1', bar: 1, value: 0, curve: 'linear' },
            { id: 'k2', bar: 2, value: 1, curve: 'smooth' },
          ],
        },
      ],
    }),
    GRID,
    BASE,
    lookup
  );
  const frame = createTimelineFrame(BASE);

  it('shows the base scene before the first cue', () => {
    evaluateTimelineAtTime(1, compiled, GRID, frame);
    expect(frame.sceneA.id).toBe('monolith_grid');
    expect(frame.sceneB).toBeNull();
    expect(frame.mix).toBe(0);
  });

  it('crossfades with a smoothstep mix during the fade', () => {
    // Cue at bar 2 = 2.5 s, 1 s fade: halfway is 3.0 s
    evaluateTimelineAtTime(3, compiled, GRID, frame);
    expect(frame.sceneA.id).toBe('monolith_grid');
    expect(frame.sceneB?.id).toBe('harmonic_ferrofluid');
    expect(frame.progress).toBeCloseTo(0.5);
    expect(frame.mix).toBeCloseTo(0.5);
    expect(frame.transition).toBe(1); // flash-bloom

    evaluateTimelineAtTime(2.75, compiled, GRID, frame);
    expect(frame.mix).toBeCloseTo(0.15625); // smoothstep(0.25)
  });

  it('shows the new scene after the fade', () => {
    evaluateTimelineAtTime(4, compiled, GRID, frame);
    expect(frame.sceneA.id).toBe('harmonic_ferrofluid');
    expect(frame.sceneB).toBeNull();
    expect(frame.transition).toBe(0);
  });

  it('interpolates lanes linearly or with smoothstep, holding the end values', () => {
    evaluateTimelineAtTime(1.5, compiled, GRID, frame); // halfway between bar 1 (0.5 s) and bar 2 (2.5 s)
    expect(frame.reactivityGain).toBeCloseTo(1);
    expect(frame.bloomIntensity).toBeCloseTo(0.5);

    evaluateTimelineAtTime(1, compiled, GRID, frame); // a quarter of the way
    expect(frame.reactivityGain).toBeCloseTo(0.5);
    expect(frame.bloomIntensity).toBeCloseTo(0.15625);

    evaluateTimelineAtTime(0, compiled, GRID, frame);
    expect(frame.reactivityGain).toBe(0);
    evaluateTimelineAtTime(100, compiled, GRID, frame);
    expect(frame.reactivityGain).toBe(2);
  });

  it('leaves macros without a lane at their pass-through values', () => {
    evaluateTimelineAtTime(3, compiled, GRID, frame);
    expect(frame.geometryScale).toBe(1);
    expect(frame.vignette).toBeNaN();
    expect(frame.cameraShake).toBeNaN();
    expect(isMacroAutomated(compiled, 0)).toBe(true);
    expect(isMacroAutomated(compiled, 2)).toBe(false);
    expect(isMacroAutomated(null, 0)).toBe(false);
  });

  it('is pure: the same time always gives the same frame, whatever came before', () => {
    const a = { ...evaluateTimelineAtTime(2.9, compiled, GRID, createTimelineFrame(BASE)) };
    evaluateTimelineAtTime(50, compiled, GRID, frame);
    evaluateTimelineAtTime(0.1, compiled, GRID, frame);
    expect({ ...evaluateTimelineAtTime(2.9, compiled, GRID, frame) }).toEqual(a);
  });

  it('reports the fractional bar under the playhead', () => {
    evaluateTimelineAtTime(3.5, compiled, GRID, frame);
    expect(frame.bar).toBeCloseTo(2.5);
  });
});
