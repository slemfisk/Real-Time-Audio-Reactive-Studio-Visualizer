import { TIMELINE_MACROS, TIMELINE_MACRO_IDS } from '../shared/timeline';
import type { MidiBinding, MidiMessageType, ModulationRoute, TimelineMacroId } from '../types/studio';

/**
 * MIDI targets and the live, smoothed values hardware controls drive.
 *
 * Values are a performance layer on top of the patch: they reach the renderer only through
 * setLiveMacros() in the live loop, never the store's base values, and the offline renderer
 * never reads them (an export renders the patch, not whatever a controller was last set to).
 */

export const MIDI_SCENE_TRIGGER_COUNT = 7;
export const MIDI_MAX_BINDINGS = 128;
/** One-pole smoothing time constant: removes 7-bit zipper steps, still feels immediate. */
export const MIDI_SMOOTHING_TAU_SEC = 0.05;

const MACRO_SLOTS = TIMELINE_MACRO_IDS.length;
const ROUTE_SLOTS = 32;
const SLOT_COUNT = MACRO_SLOTS + ROUTE_SLOTS;

export type MidiTargetKind = 'macro' | 'route' | 'scene';

export interface ParsedMidiTarget {
  kind: MidiTargetKind;
  /** Macro index (TIMELINE_MACRO_IDS order), route id, or scene number 1..7. */
  macroIndex: number;
  routeId: string;
  sceneNumber: number;
}

export function macroTargetId(macro: TimelineMacroId): string {
  return `macro:${macro}`;
}
export function routeTargetId(routeId: string): string {
  return `route:${routeId}`;
}
export function sceneTargetId(sceneNumber: number): string {
  return `scene:${sceneNumber}`;
}

/** Parses a target ID; null for anything malformed. Allocates: call on bind / per message only. */
export function parseMidiTarget(targetId: string): ParsedMidiTarget | null {
  const colon = targetId.indexOf(':');
  if (colon <= 0) return null;
  const kind = targetId.slice(0, colon);
  const rest = targetId.slice(colon + 1);
  if (kind === 'macro') {
    const macroIndex = (TIMELINE_MACRO_IDS as readonly string[]).indexOf(rest);
    return macroIndex >= 0 ? { kind, macroIndex, routeId: '', sceneNumber: 0 } : null;
  }
  if (kind === 'route') {
    return rest.length > 0 && rest.length <= 64 ? { kind, macroIndex: -1, routeId: rest, sceneNumber: 0 } : null;
  }
  if (kind === 'scene') {
    const n = Number(rest);
    return Number.isInteger(n) && n >= 1 && n <= MIDI_SCENE_TRIGGER_COUNT
      ? { kind, macroIndex: -1, routeId: '', sceneNumber: n }
      : null;
  }
  return null;
}

/** The range a newly learned control maps onto. */
export function defaultRangeFor(targetId: string): { min: number; max: number } {
  const t = parseMidiTarget(targetId);
  if (t && t.kind === 'macro') {
    const spec = TIMELINE_MACROS[TIMELINE_MACRO_IDS[t.macroIndex]];
    return { min: spec.min, max: spec.max };
  }
  // Patch Matrix depth: 0 (no modulation) to full positive depth; edit min to -1 for bipolar
  return { min: 0, max: 1 };
}

/** Allowed range for min / max of a target (a route amount is -1..+1). */
export function rangeLimitsFor(targetId: string): { lo: number; hi: number } {
  const t = parseMidiTarget(targetId);
  if (t && t.kind === 'macro') {
    const spec = TIMELINE_MACROS[TIMELINE_MACRO_IDS[t.macroIndex]];
    return { lo: spec.min, hi: spec.max };
  }
  if (t && t.kind === 'route') return { lo: -1, hi: 1 };
  return { lo: 0, hi: 1 };
}

export function describeMidiTarget(
  targetId: string,
  modulations: readonly ModulationRoute[],
  sceneNames: readonly string[]
): string {
  const t = parseMidiTarget(targetId);
  if (!t) return targetId;
  if (t.kind === 'macro') return TIMELINE_MACROS[TIMELINE_MACRO_IDS[t.macroIndex]].label;
  if (t.kind === 'scene') return `Scene ${t.sceneNumber}${sceneNames[t.sceneNumber - 1] ? ` · ${sceneNames[t.sceneNumber - 1]}` : ''}`;
  const idx = modulations.findIndex((r) => r.id === t.routeId);
  return idx >= 0 ? `Route ${idx + 1} depth · ${modulations[idx].target}` : 'Route depth (route removed)';
}

export function describeMidiControl(b: Pick<MidiBinding, 'type' | 'number' | 'channel'>): string {
  return `${b.type === 'cc' ? 'CC' : 'Note'} ${b.number} · Ch ${b.channel + 1}`;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

let bindingCounter = 0;
export function makeMidiBindingId(): string {
  bindingCounter = (bindingCounter + 1) % 1_000_000;
  return `midi_${Date.now().toString(36)}${bindingCounter.toString(36)}`;
}

function normalizeBinding(raw: unknown): MidiBinding | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Partial<MidiBinding>;
  if (typeof b.targetId !== 'string' || !parseMidiTarget(b.targetId)) return null;
  const type: MidiMessageType | null = b.type === 'cc' || b.type === 'note' ? b.type : null;
  if (!type) return null;
  if (!Number.isInteger(b.number) || (b.number as number) < 0 || (b.number as number) > 127) return null;
  if (!Number.isInteger(b.channel) || (b.channel as number) < 0 || (b.channel as number) > 15) return null;
  const limits = rangeLimitsFor(b.targetId);
  const def = defaultRangeFor(b.targetId);
  const min = typeof b.min === 'number' && Number.isFinite(b.min) ? clamp(b.min, limits.lo, limits.hi) : def.min;
  const max = typeof b.max === 'number' && Number.isFinite(b.max) ? clamp(b.max, limits.lo, limits.hi) : def.max;
  return {
    id: typeof b.id === 'string' && b.id ? b.id.slice(0, 64) : makeMidiBindingId(),
    deviceId: typeof b.deviceId === 'string' && b.deviceId ? b.deviceId.slice(0, 256) : 'any',
    deviceName: typeof b.deviceName === 'string' ? b.deviceName.slice(0, 128) : '',
    channel: b.channel as number,
    type,
    number: b.number as number,
    targetId: b.targetId,
    min,
    max,
    invert: Boolean(b.invert),
  };
}

/** Valid bindings from anything (localStorage, an imported file); one binding per target. */
export function normalizeMidiBindings(raw: unknown): MidiBinding[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { bindings?: unknown }).bindings)
    ? (raw as { bindings: unknown[] }).bindings
    : [];
  const byTarget = new Map<string, MidiBinding>();
  for (const item of list) {
    const b = normalizeBinding(item);
    if (b) byTarget.set(b.targetId, b);
  }
  return [...byTarget.values()].slice(0, MIDI_MAX_BINDINGS);
}

/** Maps a 0..1 control position through a binding's range and invert flag. */
export function mapControlValue(binding: Pick<MidiBinding, 'min' | 'max' | 'invert'>, normalized: number): number {
  const n = binding.invert ? 1 - normalized : normalized;
  return binding.min + (binding.max - binding.min) * n;
}

/** What the renderer reads: NaN means "no MIDI value, use the patch / timeline". */
export interface LiveMacroLayer {
  /** By TIMELINE_MACRO_IDS index: a multiplier (reactivity, geometry) or absolute value. */
  macro(index: number): number;
  /** Absolute depth override for a Patch Matrix route. */
  routeAmount(routeId: string): number;
}

/**
 * Pre-allocated target / current buffers. MIDI messages write targets (any time); the live
 * render loop calls step(dt) once per frame, which glides each value toward its target with a
 * one-pole filter. No allocation in step() or in the reads.
 */
export class LiveMidiMacros implements LiveMacroLayer {
  readonly target = new Float64Array(SLOT_COUNT);
  readonly current = new Float64Array(SLOT_COUNT);
  readonly active = new Uint8Array(SLOT_COUNT);
  /** First value after activation: jump to it instead of gliding from a stale value. */
  private readonly snap = new Uint8Array(SLOT_COUNT);
  private readonly routeSlot = new Map<string, number>();
  private activeCount = 0;
  /** Bumped on every write, so UI pollers re-render only when something changed. */
  version = 0;

  get anyActive(): boolean {
    return this.activeCount > 0;
  }

  private slotFor(target: ParsedMidiTarget, create: boolean): number {
    if (target.kind === 'macro') return target.macroIndex;
    if (target.kind !== 'route') return -1;
    const existing = this.routeSlot.get(target.routeId);
    if (existing !== undefined) return existing;
    if (!create) return -1;
    for (let s = MACRO_SLOTS; s < SLOT_COUNT; s++) {
      if (this.active[s] === 0 && !this.isRouteSlotTaken(s)) {
        this.routeSlot.set(target.routeId, s);
        return s;
      }
    }
    return -1; // pool full: ignore
  }

  private isRouteSlotTaken(slot: number): boolean {
    for (const s of this.routeSlot.values()) if (s === slot) return true;
    return false;
  }

  /** Sets a target value (already mapped through the binding's range). */
  setValue(target: ParsedMidiTarget, value: number): void {
    const s = this.slotFor(target, true);
    if (s < 0 || !Number.isFinite(value)) return;
    if (this.active[s] === 0) {
      this.active[s] = 1;
      this.snap[s] = 1;
      this.activeCount++;
    }
    this.target[s] = value;
    this.version++;
  }

  release(target: ParsedMidiTarget): void {
    const s = this.slotFor(target, false);
    if (s < 0) return;
    if (this.active[s] === 1) {
      this.active[s] = 0;
      this.activeCount--;
    }
    if (target.kind === 'route') this.routeSlot.delete(target.routeId);
    this.version++;
  }

  releaseAll(): void {
    this.active.fill(0);
    this.snap.fill(0);
    this.routeSlot.clear();
    this.activeCount = 0;
    this.version++;
  }

  /** Glides every active value toward its target. Called once per live frame. */
  step(dt: number): void {
    if (this.activeCount === 0) return;
    const k = 1 - Math.exp(-Math.max(0, dt) / MIDI_SMOOTHING_TAU_SEC);
    const active = this.active;
    const target = this.target;
    const current = this.current;
    const snap = this.snap;
    for (let s = 0; s < SLOT_COUNT; s++) {
      if (active[s] === 0) continue;
      if (snap[s] === 1) {
        current[s] = target[s];
        snap[s] = 0;
      } else {
        current[s] += (target[s] - current[s]) * k;
      }
    }
  }

  macro(index: number): number {
    return index >= 0 && index < MACRO_SLOTS && this.active[index] === 1 ? this.current[index] : NaN;
  }

  /** Target (not smoothed) value of a macro, for UI readouts. */
  macroTarget(index: number): number {
    return index >= 0 && index < MACRO_SLOTS && this.active[index] === 1 ? this.target[index] : NaN;
  }

  routeAmount(routeId: string): number {
    const s = this.routeSlot.get(routeId);
    return s !== undefined && this.active[s] === 1 ? this.current[s] : NaN;
  }

  routeTarget(routeId: string): number {
    const s = this.routeSlot.get(routeId);
    return s !== undefined && this.active[s] === 1 ? this.target[s] : NaN;
  }
}

export const liveMidiMacros = new LiveMidiMacros();
