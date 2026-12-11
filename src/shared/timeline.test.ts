import { describe, expect, it } from 'vitest';
import {
  CUE_FADE_MAX_SEC,
  TIMELINE_MACROS,
  TIMELINE_MAX_BAR,
  TIMELINE_MAX_CUES,
  formatBarPosition,
  normalizeTimeline,
} from './timeline';

describe('normalizeTimeline', () => {
  it('gives an empty, disabled timeline for missing or malformed input', () => {
    for (const raw of [undefined, null, 42, 'timeline', []]) {
      expect(normalizeTimeline(raw)).toEqual({ enabled: false, cues: [], lanes: [] });
    }
  });

  it('drops cues with unknown scenes or non-finite bars', () => {
    const t = normalizeTimeline({
      enabled: true,
      cues: [
        { id: 'a', bar: 1, sceneId: 'monolith_grid', fadeSec: 0 },
        { id: 'b', bar: 5, sceneId: 'not_a_scene', fadeSec: 0 },
        { id: 'c', bar: Number.NaN, sceneId: 'monolith_grid', fadeSec: 0 },
        { id: 'd', bar: 9, sceneId: 'harmonic_ferrofluid' },
        null,
      ],
    });
    expect(t.enabled).toBe(true);
    expect(t.cues.map((c) => c.id)).toEqual(['a', 'd']);
  });

  it('rounds and clamps cue bars and fades, and defaults the transition', () => {
    const t = normalizeTimeline({
      enabled: true,
      cues: [
        { id: 'low', bar: -3, sceneId: 'monolith_grid', fadeSec: -1, transition: 'nope' },
        { id: 'mid', bar: 4.6, sceneId: 'phosphor_vectorfield', fadeSec: 0.123, transition: 'glitch-tear' },
        { id: 'high', bar: 5000, sceneId: 'harmonic_ferrofluid', fadeSec: 99 },
      ],
    });
    expect(t.cues).toEqual([
      { id: 'low', bar: 1, sceneId: 'monolith_grid', fadeSec: 0, transition: 'crossfade' },
      { id: 'mid', bar: 5, sceneId: 'phosphor_vectorfield', fadeSec: 0.12, transition: 'glitch-tear' },
      { id: 'high', bar: TIMELINE_MAX_BAR, sceneId: 'harmonic_ferrofluid', fadeSec: CUE_FADE_MAX_SEC, transition: 'crossfade' },
    ]);
  });

  it('sorts cues by bar and lets a later cue on an occupied bar replace the earlier one', () => {
    const t = normalizeTimeline({
      enabled: true,
      cues: [
        { id: 'x', bar: 9, sceneId: 'monolith_grid' },
        { id: 'y', bar: 1, sceneId: 'monolith_grid' },
        { id: 'z', bar: 9, sceneId: 'phosphor_vectorfield' },
      ],
    });
    expect(t.cues.map((c) => [c.id, c.bar])).toEqual([
      ['y', 1],
      ['z', 9],
    ]);
  });

  it(`keeps at most ${TIMELINE_MAX_CUES} cues`, () => {
    const cues = Array.from({ length: TIMELINE_MAX_CUES + 10 }, (_, i) => ({
      id: `c${i}`,
      bar: i + 1,
      sceneId: 'monolith_grid',
    }));
    expect(normalizeTimeline({ enabled: true, cues }).cues).toHaveLength(TIMELINE_MAX_CUES);
  });

  it('snaps keyframes to beats, clamps values to the macro range and drops unknown macros', () => {
    const spec = TIMELINE_MACROS.reactivityGain;
    const t = normalizeTimeline({
      enabled: true,
      lanes: [
        {
          macro: 'reactivityGain',
          keyframes: [
            { id: 'k2', bar: 3.13, value: 99, curve: 'smooth' },
            { id: 'k1', bar: 1, value: -5, curve: 'bogus' },
          ],
        },
        { macro: 'notAMacro', keyframes: [{ id: 'k', bar: 1, value: 1 }] },
        { macro: 'vignette', keyframes: [] },
      ],
    });
    expect(t.lanes).toEqual([
      {
        macro: 'reactivityGain',
        keyframes: [
          { id: 'k1', bar: 1, value: spec.min, curve: 'linear' },
          { id: 'k2', bar: 3.25, value: spec.max, curve: 'smooth' },
        ],
      },
    ]);
  });

  it('is idempotent and survives a JSON round trip', () => {
    const once = normalizeTimeline({
      enabled: true,
      cues: [{ id: 'a', bar: 2.2, sceneId: 'monolith_grid', fadeSec: 1.234, transition: 'flash-bloom' }],
      lanes: [{ macro: 'bloomIntensity', keyframes: [{ id: 'k', bar: 2.6, value: 0.5 }] }],
    });
    expect(normalizeTimeline(once)).toEqual(once);
    expect(normalizeTimeline(JSON.parse(JSON.stringify(once)))).toEqual(once);
  });

  it('generates ids for cues and keyframes that have none', () => {
    const t = normalizeTimeline({
      enabled: true,
      cues: [{ bar: 1, sceneId: 'monolith_grid' }],
      lanes: [{ macro: 'vignette', keyframes: [{ bar: 1, value: 0.5 }] }],
    });
    expect(t.cues[0].id).toMatch(/^cue_/);
    expect(t.lanes[0].keyframes[0].id).toMatch(/^kf_/);
  });
});

describe('formatBarPosition', () => {
  it('names the bar, and the beat when it is not the first', () => {
    expect(formatBarPosition(15)).toBe('Bar 15');
    expect(formatBarPosition(9.5)).toBe('Bar 9 · beat 3');
    expect(formatBarPosition(2.25)).toBe('Bar 2 · beat 2');
  });
});
