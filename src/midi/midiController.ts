import { useStudioStore } from '../store/studioStore';
import type { MidiBinding, MidiMessageType } from '../types/studio';
import { SHADER_SCENES } from '../webgl/shaders';
import { liveMidiMacros, mapControlValue, parseMidiTarget, type ParsedMidiTarget } from './liveMidiMacros';

/**
 * WebMIDI input: device enumeration with hot-plug, MIDI Learn, and dispatch of Control Change
 * and Note messages to bound targets. Values go to liveMidiMacros (smoothed per frame by the live
 * render loop); scene triggers switch the patch's scene. Everything is ignored while an offline
 * render runs, so a stray controller bump cannot reach an export.
 *
 * Never throws and never logs: an unsupported browser or a denied permission only changes
 * `status`, which the MIDI panel shows.
 */

export type MidiStatus = 'off' | 'requesting' | 'ready' | 'unsupported' | 'denied' | 'error';

export interface MidiDeviceInfo {
  id: string;
  name: string;
  manufacturer: string;
  state: 'connected' | 'disconnected';
}

export interface MidiSnapshot {
  status: MidiStatus;
  devices: readonly MidiDeviceInfo[];
  error: string | null;
}

/** Last accepted message, for the panel's activity readout (mutated in place). */
export interface MidiActivity {
  version: number;
  deviceName: string;
  type: MidiMessageType;
  channel: number;
  number: number;
  value: number;
  /** Messages dropped because an offline render was running. */
  ignoredDuringRender: number;
}

const ENABLED_PREF_KEY = 'vektor_dsp_midi_enabled_v1';

const STATUS_CC = 0xb0;
const STATUS_NOTE_ON = 0x90;
const STATUS_NOTE_OFF = 0x80;

interface CompiledBinding {
  binding: MidiBinding;
  target: ParsedMidiTarget;
}

export class MidiController {
  private access: MIDIAccess | null = null;
  private snapshot: MidiSnapshot = { status: 'off', devices: [], error: null };
  private readonly listeners = new Set<() => void>();
  private readonly attached = new Set<MIDIInput>();
  /** Bindings parsed once per bindings array (not per message). */
  private compiledFrom: readonly MidiBinding[] | null = null;
  private compiled: CompiledBinding[] = [];
  /** Previous CC value per binding: a CC scene trigger fires when it rises through 64. */
  private readonly lastCcValue = new Map<string, number>();
  readonly activity: MidiActivity = {
    version: 0,
    deviceName: '',
    type: 'cc',
    channel: 0,
    number: 0,
    value: 0,
    ignoredDuringRender: 0,
  };

  isSupported(): boolean {
    return typeof navigator !== 'undefined' && typeof navigator.requestMIDIAccess === 'function';
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): MidiSnapshot => this.snapshot;

  private setSnapshot(patch: Partial<MidiSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const l of this.listeners) l();
  }

  /** Re-enables MIDI on load if the user turned it on before (no prompt if already granted). */
  autoStart(): void {
    try {
      if (window.localStorage.getItem(ENABLED_PREF_KEY) === '1') void this.enable();
    } catch {
      // Storage blocked: MIDI stays off until enabled from the panel
    }
  }

  /** Requests MIDI access (sysex off) and starts listening to every input. */
  async enable(): Promise<void> {
    if (this.access || this.snapshot.status === 'requesting') return;
    if (!this.isSupported()) {
      this.setSnapshot({ status: 'unsupported', error: null });
      return;
    }
    this.setSnapshot({ status: 'requesting', error: null });
    try {
      const access = await navigator.requestMIDIAccess({ sysex: false });
      this.access = access;
      access.onstatechange = this.handleStateChange;
      this.refreshDevices();
      this.setSnapshot({ status: 'ready', error: null });
      try {
        window.localStorage.setItem(ENABLED_PREF_KEY, '1');
      } catch {
        // ignore
      }
    } catch (err: unknown) {
      const name = err instanceof DOMException ? err.name : '';
      const denied = name === 'NotAllowedError' || name === 'SecurityError';
      this.setSnapshot({
        status: denied ? 'denied' : 'error',
        error: denied ? null : err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Stops listening and forgets the "enabled" preference. Bindings are kept. */
  disable(): void {
    for (const input of this.attached) input.onmidimessage = null;
    this.attached.clear();
    if (this.access) this.access.onstatechange = null;
    this.access = null;
    liveMidiMacros.releaseAll();
    this.lastCcValue.clear();
    try {
      window.localStorage.removeItem(ENABLED_PREF_KEY);
    } catch {
      // ignore
    }
    this.setSnapshot({ status: 'off', devices: [], error: null });
  }

  private handleStateChange = (): void => {
    this.refreshDevices();
  };

  /** Hot-plug: attach to new inputs, detach from removed ones, publish the device list. */
  private refreshDevices(): void {
    const access = this.access;
    if (!access) return;
    const seen = new Set<MIDIInput>();
    const devices: MidiDeviceInfo[] = [];
    access.inputs.forEach((input) => {
      seen.add(input);
      devices.push({
        id: input.id,
        name: input.name || 'MIDI input',
        manufacturer: input.manufacturer || '',
        state: input.state === 'connected' ? 'connected' : 'disconnected',
      });
      if (input.state === 'connected' && !this.attached.has(input)) {
        input.onmidimessage = this.handleMidiMessage;
        this.attached.add(input);
      }
    });
    for (const input of this.attached) {
      if (!seen.has(input) || input.state !== 'connected') {
        input.onmidimessage = null;
        this.attached.delete(input);
      }
    }
    this.setSnapshot({ devices });
  }

  private handleMidiMessage = (event: MIDIMessageEvent): void => {
    const data = event.data;
    const input = event.currentTarget as MIDIInput | null;
    if (!data || !input) return;
    this.dispatch(data, input.id, input.name || 'MIDI input');
  };

  private compiledBindings(bindings: readonly MidiBinding[]): CompiledBinding[] {
    if (bindings !== this.compiledFrom) {
      this.compiledFrom = bindings;
      this.compiled = [];
      for (const binding of bindings) {
        const target = parseMidiTarget(binding.targetId);
        if (target) this.compiled.push({ binding, target });
      }
    }
    return this.compiled;
  }

  /**
   * Handles one raw MIDI message from `deviceId`. Public so tests (or DevTools) can simulate a
   * controller: `midiController.dispatch(new Uint8Array([0xb0, 21, 100]), 'any', 'Sim')`.
   */
  dispatch(data: Uint8Array | readonly number[], deviceId: string, deviceName: string): void {
    if (data.length < 2) return;
    const status = data[0];
    if (status >= 0xf0) return; // clock, active sensing, sysex: not mappable
    const kind = status & 0xf0;
    const channel = status & 0x0f;
    const number = data[1] & 0x7f;
    const value = (data.length > 2 ? data[2] : 0) & 0x7f;

    let type: MidiMessageType;
    let noteOn = false;
    if (kind === STATUS_CC) {
      type = 'cc';
    } else if (kind === STATUS_NOTE_ON || kind === STATUS_NOTE_OFF) {
      type = 'note';
      noteOn = kind === STATUS_NOTE_ON && value > 0;
    } else {
      return;
    }

    const store = useStudioStore.getState();
    // An offline render owns the patch it snapshotted: controller input must not touch anything
    if (store.offlineRenderActive) {
      this.activity.ignoredDuringRender++;
      return;
    }

    const activity = this.activity;
    activity.deviceName = deviceName;
    activity.type = type;
    activity.channel = channel;
    activity.number = number;
    activity.value = value;
    activity.version++;

    // MIDI Learn: the first knob move or pad hit binds to the armed target
    if (store.midiLearnTargetId) {
      if (type === 'cc' || noteOn) {
        store.learnMidiBinding({
          deviceId,
          deviceName,
          channel,
          type,
          number,
          targetId: store.midiLearnTargetId,
        });
      }
      return;
    }

    const compiled = this.compiledBindings(store.midiBindings);
    for (let i = 0; i < compiled.length; i++) {
      const { binding, target } = compiled[i];
      if (
        binding.type !== type ||
        binding.number !== number ||
        binding.channel !== channel ||
        (binding.deviceId !== 'any' && binding.deviceId !== deviceId)
      ) {
        continue;
      }
      if (target.kind === 'scene') {
        let fire = false;
        if (type === 'note') {
          fire = noteOn;
        } else {
          const prev = this.lastCcValue.get(binding.id) ?? 0;
          this.lastCcValue.set(binding.id, value);
          fire = prev < 64 && value >= 64;
        }
        if (fire) {
          const scene = SHADER_SCENES[target.sceneNumber - 1];
          if (scene && store.shaderId !== scene.id) store.setShaderScene(scene.id);
        }
        continue;
      }
      // CC: knob position; Note: velocity while held, 0 on release
      const normalized = type === 'cc' ? value / 127 : noteOn ? value / 127 : 0;
      liveMidiMacros.setValue(target, mapControlValue(binding, normalized));
    }
  }
}

export const midiController = new MidiController();
