import { useEffect, useState } from 'react';
import { isMacroAutomated, liveTimelineState } from '../audio/timelineEvaluator';
import { liveMidiMacros } from '../midi/liveMidiMacros';
import { TIMELINE_MACRO_IDS, TIMELINE_MACROS } from '../shared/timeline';
import type { TimelineMacroId } from '../types/studio';

const POLL_MS = 66;

export interface AutomatedMacro {
  /** Effective value: a multiplier for reactivity / geometry, the value itself for bloom / grade. */
  value: number;
  /** What drives it: a MIDI controller wins over (absolute) or multiplies (multipliers) the timeline. */
  source: 'timeline' | 'midi';
}

function readTimeline(macro: TimelineMacroId): number {
  const { compiled, frame } = liveTimelineState;
  if (!frame || !isMacroAutomated(compiled, TIMELINE_MACRO_IDS.indexOf(macro))) return NaN;
  switch (macro) {
    case 'reactivityGain':
      return frame.reactivityGain;
    case 'geometryScale':
      return frame.geometryScale;
    case 'bloomIntensity':
      return frame.bloomIntensity;
    case 'colorGradeIntensity':
      return frame.gradeIntensity;
    case 'chromaticAberration':
      return frame.chromaticAberration;
    case 'cameraShake':
      return frame.cameraShake;
    case 'vignette':
      return frame.vignette;
  }
}

function readMacro(macro: TimelineMacroId): AutomatedMacro | null {
  const timeline = readTimeline(macro);
  // Target (not the smoothed value): the control shows where the hardware is
  const midi = liveMidiMacros.macroTarget(TIMELINE_MACRO_IDS.indexOf(macro));
  const hasTimeline = timeline === timeline;
  const hasMidi = midi === midi;
  if (!hasTimeline && !hasMidi) return null;
  if (TIMELINE_MACROS[macro].kind === 'multiplier') {
    return { value: (hasTimeline ? timeline : 1) * (hasMidi ? midi : 1), source: hasMidi ? 'midi' : 'timeline' };
  }
  return hasMidi ? { value: midi, source: 'midi' } : { value: timeline, source: 'timeline' };
}

/**
 * The macro's live value from timeline automation and / or a MIDI controller, or null when
 * neither drives it. Polls at ~15 Hz and re-renders only when the value moves by 0.005 or more
 * or its source changes. Read-only: the patch's base values are never changed.
 */
export function useAutomatedMacro(macro: TimelineMacroId): AutomatedMacro | null {
  const [value, setValue] = useState<AutomatedMacro | null>(() => readMacro(macro));
  useEffect(() => {
    const tick = () => {
      const next = readMacro(macro);
      setValue((prev) => {
        if (next === null || prev === null) return next === prev ? prev : next;
        return Math.abs(next.value - prev.value) >= 0.005 || next.source !== prev.source ? next : prev;
      });
    };
    tick();
    const id = window.setInterval(tick, POLL_MS);
    return () => window.clearInterval(id);
  }, [macro]);
  return value;
}

/**
 * Re-renders (at ~15 Hz, only after a change) while MIDI values move, so controls can read
 * liveMidiMacros.routeTarget() inline. Returns the current change counter.
 */
export function useLiveMidiVersion(): number {
  const [version, setVersion] = useState(liveMidiMacros.version);
  useEffect(() => {
    const id = window.setInterval(() => setVersion(liveMidiMacros.version), POLL_MS);
    return () => window.clearInterval(id);
  }, []);
  return version;
}
