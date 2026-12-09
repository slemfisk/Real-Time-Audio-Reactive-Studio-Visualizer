import { studioAudioEngine } from './audioEngine';
import { STEM_SLOTS, liveStemBank, type StemSlot } from './stemSidechain';
import { useStudioStore } from '../store/studioStore';

export type StemSlotStatus = 'empty' | 'decoding' | 'ready' | 'error';

export interface StemSlotState {
  status: StemSlotStatus;
  fileName: string | null;
  durationSec: number | null;
  error: string | null;
}

export type StemSlotsSnapshot = Readonly<Record<StemSlot, StemSlotState>>;

const EMPTY_SLOT: StemSlotState = { status: 'empty', fileName: null, durationSec: null, error: null };

/**
 * Session-only sidechain stems. The decoded PCM lives here and in the live stem bank, never in
 * the store, localStorage or a saved patch: a /p/:slug patch only keeps the Patch Matrix routes
 * that name Stem: Drums / Bass / Vocals / Other.
 *
 * Loading and clearing are refused while an offline render runs (the render snapshots the
 * slots when it starts).
 */
class StemManager {
  private snapshot: StemSlotsSnapshot = {
    drums: EMPTY_SLOT,
    bass: EMPTY_SLOT,
    vocals: EMPTY_SLOT,
    other: EMPTY_SLOT,
  };
  /** Bumped on every load / clear of a slot, so a slow decode cannot land after a newer action. */
  private readonly generation: Record<StemSlot, number> = { drums: 0, bass: 0, vocals: 0, other: 0 };
  private readonly listeners = new Set<() => void>();

  public subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };

  public getSnapshot = (): StemSlotsSnapshot => this.snapshot;

  /** Decodes `file` into `slot`, replacing what was there. Returns false if refused or failed. */
  public async load(slot: StemSlot, file: File): Promise<boolean> {
    if (useStudioStore.getState().offlineRenderActive) return false;
    const gen = ++this.generation[slot];
    this.setSlot(slot, { status: 'decoding', fileName: file.name, durationSec: null, error: null });
    try {
      const decoded = await studioAudioEngine.decodeSidechainStem(await file.arrayBuffer());
      if (gen !== this.generation[slot]) return false;
      // A render that started meanwhile copied the slots at its start, so this cannot reach it
      liveStemBank.setSource(STEM_SLOTS.indexOf(slot), decoded);
      this.setSlot(slot, { status: 'ready', fileName: file.name, durationSec: decoded.duration, error: null });
      return true;
    } catch (err) {
      if (gen !== this.generation[slot]) return false;
      this.releaseSlot(slot);
      const message = err instanceof Error && err.message ? err.message : 'The file could not be decoded.';
      this.setSlot(slot, { status: 'error', fileName: file.name, durationSec: null, error: message });
      return false;
    }
  }

  /** Empties a slot and drops its PCM. Returns false while an offline render runs. */
  public clear(slot: StemSlot): boolean {
    if (useStudioStore.getState().offlineRenderActive) return false;
    this.generation[slot]++;
    this.releaseSlot(slot);
    this.setSlot(slot, EMPTY_SLOT);
    return true;
  }

  /** Drops every stem (page unload). */
  public releaseAll(): void {
    for (const slot of STEM_SLOTS) {
      this.generation[slot]++;
      this.releaseSlot(slot);
    }
    this.snapshot = { drums: EMPTY_SLOT, bass: EMPTY_SLOT, vocals: EMPTY_SLOT, other: EMPTY_SLOT };
    this.emit();
  }

  private releaseSlot(slot: StemSlot): void {
    liveStemBank.setSource(STEM_SLOTS.indexOf(slot), null);
  }

  private setSlot(slot: StemSlot, state: StemSlotState): void {
    this.snapshot = { ...this.snapshot, [slot]: state };
    this.emit();
  }

  private emit(): void {
    this.listeners.forEach((cb) => cb());
  }
}

export const stemManager = new StemManager();

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => stemManager.releaseAll());
}
