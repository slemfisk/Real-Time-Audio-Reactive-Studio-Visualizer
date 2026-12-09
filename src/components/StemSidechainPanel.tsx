import React, { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { AlertTriangle, AudioLines, ChevronDown, Loader2, Lock, Upload, X } from 'lucide-react';
import { studioAudioEngine } from '../audio/audioEngine';
import { stemManager, type StemSlotsSnapshot } from '../audio/stemManager';
import {
  STEM_SLOTS,
  STEM_SLOT_BY_SOURCE,
  STEM_SLOT_LABELS,
  isStemSource,
  liveStemBank,
  type StemSlot,
} from '../audio/stemSidechain';
import { useStudioStore } from '../store/studioStore';

const subscribeEngine = (cb: () => void) => studioAudioEngine.subscribeState(cb);
const getMasterDuration = () => studioAudioEngine.getSourceDurationSeconds();

/** A stem this much longer or shorter than the Master is probably from another mix. */
const DURATION_MISMATCH_SEC = 0.25;

export function useStemSlots(): StemSlotsSnapshot {
  return useSyncExternalStore(stemManager.subscribe, stemManager.getSnapshot);
}

/** Stem slots that the current Patch Matrix routes read but that hold no stem. */
export function useMissingStemSlots(): StemSlot[] {
  const modulations = useStudioStore((s) => s.modulations);
  const slots = useStemSlots();
  const missing: StemSlot[] = [];
  for (const route of modulations) {
    if (!isStemSource(route.source)) continue;
    const slot = STEM_SLOT_BY_SOURCE[route.source];
    if (slots[slot].status !== 'ready' && !missing.includes(slot)) missing.push(slot);
  }
  return STEM_SLOTS.filter((s) => missing.includes(s));
}

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}

/**
 * Collapsible "Stem Sidechain" section: four drop / file-picker slots (Drums, Bass, Vocals,
 * Other) for silent analysis stems, each with its filename, a live activity meter and a clear
 * button. Stems stay in this browser session; patches only save the routes that use them.
 */
export const StemSidechainPanel: React.FC = () => {
  const slots = useStemSlots();
  const locked = useStudioStore((s) => s.offlineRenderActive);
  const pushToast = useStudioStore((s) => s.pushToast);
  const missing = useMissingStemSlots();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const meterRefs = useRef<Array<HTMLDivElement | null>>([null, null, null, null]);

  const loadedCount = STEM_SLOTS.filter((s) => slots[s].status === 'ready').length;
  const isOpen = open;
  const missingKey = missing.join(',');
  // A patch that routes a stem nobody has loaded opens the section once, so the warning shows
  useEffect(() => {
    if (missingKey) setOpen(true);
  }, [missingKey]);
  const masterSec = useSyncExternalStore(subscribeEngine, getMasterDuration);

  // Meters write straight to the DOM at ~30 Hz from the bank's outputs: no React re-renders
  useEffect(() => {
    if (!isOpen) return;
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (now - last < 33) return;
      last = now;
      for (let i = 0; i < 4; i++) {
        const el = meterRefs.current[i];
        if (el) el.style.transform = `scaleX(${Math.min(1, Math.max(0, liveStemBank.output[i]))})`;
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isOpen]);

  const load = async (slot: StemSlot, file: File | undefined) => {
    if (!file) return;
    if (locked) return;
    const ok = await stemManager.load(slot, file);
    if (!ok && stemManager.getSnapshot()[slot].status === 'error') {
      pushToast('error', `${STEM_SLOT_LABELS[slot]} stem: ${stemManager.getSnapshot()[slot].error}`);
    }
  };

  return (
    <section className="border-t border-white/8 pt-4 space-y-3">
      <button
        type="button"
        aria-expanded={isOpen}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-1.5 text-left"
      >
        <AudioLines className="w-4 h-4 text-cyan-300 shrink-0" />
        <span className="text-xs font-medium text-[#A1A1AA]">Stem Sidechain</span>
        <span className="text-[10px] font-mono text-[#8A8A93]">{loadedCount}/4</span>
        {missing.length > 0 && (
          <span className="inline-flex items-center gap-1 text-[10px] text-amber-300/90">
            <AlertTriangle className="w-3 h-3" />
            {missing.length} missing
          </span>
        )}
        {locked && (
          <span className="inline-flex items-center gap-1 text-[10px] text-amber-300/90" title="Locked while an offline render runs">
            <Lock className="w-3 h-3" />
            Rendering
          </span>
        )}
        <ChevronDown className={`w-4 h-4 ml-auto text-[#8A8A93] transition-transform ${isOpen ? '' : '-rotate-90'}`} />
      </button>

      {isOpen && (
        <div id={panelId} className="space-y-2">
          <p className="text-[10px] leading-snug text-[#8A8A93]">
            Silent analysis stems for the Patch Matrix (Stem: Drums / Bass / Vocals / Other). Only the
            Master is heard and exported. Stems stay in this session and are not saved with the patch.
          </p>

          {missing.length > 0 && (
            <div role="status" className="flex gap-1.5 px-2 py-1.5 text-[10px] leading-snug text-amber-200 bg-amber-400/10 border border-amber-400/30 rounded-md">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />
              <span>
                This patch routes {missing.map((s) => `Stem: ${STEM_SLOT_LABELS[s]}`).join(', ')}. Drop{' '}
                {missing.length === 1 ? 'that stem' : 'those stems'} in to drive {missing.length === 1 ? 'its route' : 'their routes'}; until then{' '}
                {missing.length === 1 ? 'it reads' : 'they read'} 0.
              </span>
            </div>
          )}

          {STEM_SLOTS.map((slot, i) => (
            <StemSlotRow
              key={slot}
              slot={slot}
              state={slots[slot]}
              expected={missing.includes(slot)}
              locked={locked}
              masterSec={masterSec}
              meterRef={(el) => {
                meterRefs.current[i] = el;
              }}
              onFile={(file) => void load(slot, file)}
              onClear={() => stemManager.clear(slot)}
            />
          ))}
        </div>
      )}
    </section>
  );
};

const StemSlotRow: React.FC<{
  slot: StemSlot;
  state: StemSlotsSnapshot[StemSlot];
  expected: boolean;
  locked: boolean;
  masterSec: number | null;
  meterRef: (el: HTMLDivElement | null) => void;
  onFile: (file: File | undefined) => void;
  onClear: () => void;
}> = ({ slot, state, expected, locked, masterSec, meterRef, onFile, onClear }) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const label = STEM_SLOT_LABELS[slot];
  const hasFile = state.status !== 'empty';
  const mismatch =
    state.status === 'ready' &&
    state.durationSec !== null &&
    masterSec !== null &&
    Math.abs(state.durationSec - masterSec) > DURATION_MISMATCH_SEC;

  return (
    <div
      onDragOver={(e) => {
        if (locked) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        if (!locked) onFile(e.dataTransfer.files[0]);
      }}
      data-stem-slot={slot}
      className={`rounded-lg border px-2 py-1.5 transition-colors ${
        dragOver
          ? 'border-cyan-400/70 bg-cyan-400/10'
          : expected
          ? 'border-amber-400/40 bg-[#09090B]'
          : 'border-white/8 bg-[#09090B]'
      }`}
    >
      <div className="flex items-center gap-2">
        <span className="w-12 shrink-0 text-[11px] font-medium text-white">{label}</span>
        <button
          type="button"
          disabled={locked || state.status === 'decoding'}
          onClick={() => inputRef.current?.click()}
          title={state.fileName ?? `Choose a ${label.toLowerCase()} stem`}
          aria-label={hasFile ? `Replace ${label} stem (${state.fileName})` : `Load ${label} stem`}
          className="flex-1 min-w-0 flex items-center gap-1 text-left text-[10px] text-[#8A8A93] hover:text-white disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {state.status === 'decoding' ? (
            <Loader2 className="w-3 h-3 shrink-0 animate-spin" />
          ) : (
            <Upload className="w-3 h-3 shrink-0" />
          )}
          <span className={`truncate ${state.status === 'ready' ? 'text-[#D4D4D8]' : ''} ${state.status === 'error' ? 'text-rose-300' : ''}`}>
            {state.status === 'empty'
              ? 'Drop or choose file'
              : state.status === 'error'
              ? `Failed: ${state.fileName}`
              : state.fileName}
          </span>
        </button>
        {state.status === 'ready' && state.durationSec !== null && (
          <span className={`shrink-0 text-[10px] font-mono ${mismatch ? 'text-amber-300' : 'text-[#8A8A93]'}`} title={mismatch ? 'Length differs from the Master track' : undefined}>
            {formatDuration(state.durationSec)}
          </span>
        )}
        {hasFile && (
          <button
            type="button"
            onClick={onClear}
            disabled={locked}
            aria-label={`Clear ${label} stem`}
            className="p-0.5 shrink-0 text-[#8A8A93] hover:text-rose-400 rounded disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
        <input
          ref={inputRef}
          type="file"
          accept="audio/*"
          className="hidden"
          aria-hidden="true"
          tabIndex={-1}
          onChange={(e) => {
            onFile(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </div>
      <div className="mt-1 h-1 rounded-full bg-white/6 overflow-hidden" aria-hidden="true">
        <div
          ref={meterRef}
          className="h-full w-full origin-left bg-cyan-400"
          style={{ transform: 'scaleX(0)' }}
        />
      </div>
      {mismatch && (
        <p className="mt-1 text-[10px] text-amber-300/90">
          Length differs from the Master ({formatDuration(masterSec as number)}): check it is from the same mix.
        </p>
      )}
    </div>
  );
};
