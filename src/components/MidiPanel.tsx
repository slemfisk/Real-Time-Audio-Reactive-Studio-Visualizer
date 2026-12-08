import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Cable, Download, Lock, Radio, Trash2, Upload, X } from 'lucide-react';
import {
  MIDI_SCENE_TRIGGER_COUNT,
  describeMidiControl,
  describeMidiTarget,
  liveMidiMacros,
  macroTargetId,
  parseMidiTarget,
  rangeLimitsFor,
  routeTargetId,
  sceneTargetId,
} from '../midi/liveMidiMacros';
import { midiController } from '../midi/midiController';
import { TIMELINE_MACRO_IDS, TIMELINE_MACROS } from '../shared/timeline';
import { useStudioStore } from '../store/studioStore';
import type { MidiBinding } from '../types/studio';
import { SHADER_SCENES } from '../webgl/shaders';

const POLL_MS = 100;
const SCENE_NAMES = SHADER_SCENES.map((s) => s.name);

const fieldClass =
  'w-full bg-[#09090B] border border-white/12 rounded-md px-1.5 py-1 text-[11px] text-[#E4E4E7] focus:outline-none focus:border-cyan-400/60 disabled:opacity-50';

interface TargetRow {
  targetId: string;
  label: string;
}

function formatValue(targetId: string, v: number): string {
  const t = parseMidiTarget(targetId);
  if (t?.kind === 'route') return `${v >= 0 ? '+' : ''}${Math.round(v * 100)}%`;
  if (t?.kind === 'macro' && TIMELINE_MACROS[TIMELINE_MACRO_IDS[t.macroIndex]].kind === 'multiplier') {
    return `${v.toFixed(2)}×`;
  }
  return v.toFixed(2);
}

/** Last MIDI message and the live values, refreshed at 10 Hz (never per message). */
function usePolledMidiActivity(): number {
  const [tick, setTick] = useState(0);
  const lastRef = useRef(-1);
  useEffect(() => {
    const id = window.setInterval(() => {
      const v = midiController.activity.version * 1_000_003 + liveMidiMacros.version;
      if (v !== lastRef.current) {
        lastRef.current = v;
        setTick((t) => t + 1);
      }
    }, POLL_MS);
    return () => window.clearInterval(id);
  }, []);
  return tick;
}

const BindingEditor: React.FC<{ binding: MidiBinding; label: string; locked: boolean }> = ({
  binding,
  label,
  locked,
}) => {
  const updateMidiBinding = useStudioStore((s) => s.updateMidiBinding);
  const limits = rangeLimitsFor(binding.targetId);
  const isScene = parseMidiTarget(binding.targetId)?.kind === 'scene';
  return (
    <div className="mt-1.5 grid grid-cols-[1fr_1fr_auto] gap-1.5 items-center">
      {!isScene && (
        <>
          <span className="text-[10px] text-[#71717A]">Min</span>
          <span className="text-[10px] text-[#71717A]">Max</span>
          <span />
          <input
            type="number"
            aria-label={`${label} minimum`}
            title="Value at the bottom of the control"
            value={binding.min}
            min={limits.lo}
            max={limits.hi}
            step={0.01}
            disabled={locked}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (e.target.value !== '' && Number.isFinite(v)) updateMidiBinding(binding.id, { min: v });
            }}
            className={fieldClass}
          />
          <input
            type="number"
            aria-label={`${label} maximum`}
            title="Value at the top of the control"
            value={binding.max}
            min={limits.lo}
            max={limits.hi}
            step={0.01}
            disabled={locked}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (e.target.value !== '' && Number.isFinite(v)) updateMidiBinding(binding.id, { max: v });
            }}
            className={fieldClass}
          />
          <label className="inline-flex items-center gap-1 text-[11px] text-[#A1A1AA]">
            <input
              type="checkbox"
              aria-label={`${label} invert`}
              checked={binding.invert}
              disabled={locked}
              onChange={(e) => updateMidiBinding(binding.id, { invert: e.target.checked })}
            />
            Invert
          </label>
        </>
      )}
      <select
        aria-label={`${label} device`}
        value={binding.deviceId === 'any' ? 'any' : 'learned'}
        disabled={locked}
        onChange={(e) =>
          updateMidiBinding(binding.id, {
            deviceId: e.target.value === 'any' ? 'any' : binding.deviceId,
          })
        }
        className={`${fieldClass} col-span-3`}
      >
        {binding.deviceId !== 'any' && (
          <option value="learned">Only {binding.deviceName || 'the learned device'}</option>
        )}
        <option value="any">Any device</option>
      </select>
    </div>
  );
};

/**
 * MIDI tab: enable WebMIDI, see devices, learn CC / Note bindings for macros, Patch Matrix depths
 * and scene triggers, and export / import the mappings. Mappings live in localStorage only.
 */
export const MidiPanel: React.FC = () => {
  const snapshot = useSyncExternalStore(midiController.subscribe, midiController.getSnapshot);
  const bindings = useStudioStore((s) => s.midiBindings);
  const learnTargetId = useStudioStore((s) => s.midiLearnTargetId);
  const modulations = useStudioStore((s) => s.modulations);
  const locked = useStudioStore((s) => s.offlineRenderActive);
  const setMidiLearnTarget = useStudioStore((s) => s.setMidiLearnTarget);
  const removeMidiBinding = useStudioStore((s) => s.removeMidiBinding);
  const replaceMidiBindings = useStudioStore((s) => s.replaceMidiBindings);
  const pushToast = useStudioStore((s) => s.pushToast);
  const importRef = useRef<HTMLInputElement | null>(null);
  usePolledMidiActivity();

  // Esc cancels Learn even while focus is inside the drawer
  useEffect(() => {
    if (!learnTargetId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMidiLearnTarget(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [learnTargetId, setMidiLearnTarget]);

  const ready = snapshot.status === 'ready';
  const bindingByTarget = new Map(bindings.map((b) => [b.targetId, b]));

  const macroRows: TargetRow[] = TIMELINE_MACRO_IDS.map((m) => ({
    targetId: macroTargetId(m),
    label: TIMELINE_MACROS[m].label,
  }));
  const routeRows: TargetRow[] = modulations.map((r, i) => ({
    targetId: routeTargetId(r.id),
    label: `Route ${i + 1} depth · ${r.target}`,
  }));
  const sceneRows: TargetRow[] = Array.from({ length: MIDI_SCENE_TRIGGER_COUNT }, (_, i) => ({
    targetId: sceneTargetId(i + 1),
    label: `Scene ${i + 1}${SCENE_NAMES[i] ? ` · ${SCENE_NAMES[i]}` : ''}`,
  }));
  const known = new Set([...macroRows, ...routeRows, ...sceneRows].map((r) => r.targetId));
  const orphans = bindings.filter((b) => !known.has(b.targetId));

  const handleExport = () => {
    const blob = new Blob([JSON.stringify({ version: 1, bindings }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'vektor-dsp-midi-mappings.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  const handleImport = async (file: File) => {
    try {
      const kept = replaceMidiBindings(JSON.parse(await file.text()));
      pushToast('success', `Imported ${kept} MIDI mapping${kept === 1 ? '' : 's'}.`);
    } catch {
      pushToast('error', 'That file is not a Vektor DSP MIDI mapping (invalid JSON).');
    }
  };

  const renderRow = (row: TargetRow) => {
    const binding = bindingByTarget.get(row.targetId);
    const listening = learnTargetId === row.targetId;
    const t = parseMidiTarget(row.targetId);
    let live = NaN;
    if (t?.kind === 'macro') live = liveMidiMacros.macroTarget(t.macroIndex);
    else if (t?.kind === 'route') live = liveMidiMacros.routeTarget(t.routeId);
    return (
      <li
        key={row.targetId}
        aria-label={`MIDI target ${row.label}`}
        className={`px-2.5 py-2 rounded-lg border ${
          listening ? 'border-cyan-400/60 bg-cyan-500/10' : 'border-white/8 bg-[#09090B]'
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="truncate text-xs text-[#E4E4E7]">{row.label}</div>
            <div className="truncate font-mono text-[10px] text-[#8A8A93]">
              {listening
                ? 'Listening: move a knob or hit a pad…'
                : binding
                ? `${describeMidiControl(binding)}${binding.deviceId === 'any' ? ' · any device' : binding.deviceName ? ` · ${binding.deviceName}` : ''}`
                : 'Not mapped'}
              {live === live && <span className="text-violet-300"> · {formatValue(row.targetId, live)}</span>}
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              aria-label={listening ? `Cancel learning ${row.label}` : `Learn ${row.label}`}
              aria-pressed={listening}
              disabled={locked || (!ready && !listening)}
              onClick={() => setMidiLearnTarget(listening ? null : row.targetId)}
              className={`px-2 py-1 text-[11px] font-medium rounded-md border transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                listening
                  ? 'bg-cyan-500/20 border-cyan-400/50 text-cyan-200'
                  : 'bg-white/5 border-white/10 text-[#A1A1AA] hover:text-white'
              }`}
            >
              {listening ? 'Cancel' : binding ? 'Re-learn' : 'Learn'}
            </button>
            {binding && (
              <button
                type="button"
                aria-label={`Remove ${row.label} mapping`}
                disabled={locked}
                onClick={() => removeMidiBinding(binding.id)}
                className="p-1 text-[#71717A] hover:text-rose-300 disabled:opacity-40"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
        {binding && <BindingEditor binding={binding} label={row.label} locked={locked} />}
      </li>
    );
  };

  const a = midiController.activity;
  const learnLabel = learnTargetId ? describeMidiTarget(learnTargetId, modulations, SCENE_NAMES) : null;

  return (
    <section className="space-y-4" aria-label="MIDI controller mapping">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-white inline-flex items-center gap-1.5">
            <Cable className="w-4 h-4 text-cyan-300" />
            MIDI Control
          </h3>
          <p className="text-xs text-[#8A8A93] mt-0.5">
            Map hardware knobs, faders and pads. Mappings stay on this computer and are never saved into patches.
          </p>
        </div>
        {locked && (
          <span className="inline-flex items-center gap-1 text-[10px] text-amber-300/90 shrink-0" title="MIDI input is ignored while an offline render runs">
            <Lock className="w-3 h-3" />
            Rendering
          </span>
        )}
      </div>

      {/* Status */}
      <div className="px-3 py-2.5 bg-[#09090B] border border-white/10 rounded-lg text-xs space-y-2">
        {snapshot.status === 'unsupported' ? (
          <p className="text-amber-200">
            This browser has no WebMIDI. Use Chrome or Edge on an https or localhost page to map a controller.
          </p>
        ) : snapshot.status === 'denied' ? (
          <div className="flex items-center justify-between gap-2">
            <p className="text-amber-200">MIDI access was blocked. Allow MIDI devices for this site in the browser's site settings, then retry.</p>
            <button type="button" onClick={() => void midiController.enable()} className="px-2.5 py-1 font-medium bg-white/10 hover:bg-white/15 text-white rounded-md shrink-0">
              Retry
            </button>
          </div>
        ) : snapshot.status === 'error' ? (
          <div className="flex items-center justify-between gap-2">
            <p className="text-amber-200">MIDI could not start{snapshot.error ? `: ${snapshot.error}` : '.'}</p>
            <button type="button" onClick={() => void midiController.enable()} className="px-2.5 py-1 font-medium bg-white/10 hover:bg-white/15 text-white rounded-md shrink-0">
              Retry
            </button>
          </div>
        ) : snapshot.status === 'ready' ? (
          <>
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-emerald-300">
                <Radio className="w-3.5 h-3.5" />
                MIDI on · {snapshot.devices.filter((d) => d.state === 'connected').length} input
                {snapshot.devices.filter((d) => d.state === 'connected').length === 1 ? '' : 's'}
              </span>
              <button type="button" onClick={() => midiController.disable()} className="text-[11px] text-[#8A8A93] hover:text-white">
                Turn off
              </button>
            </div>
            {snapshot.devices.length === 0 ? (
              <p className="text-[#8A8A93]">No MIDI inputs. Plug in a controller; it appears here without a reload.</p>
            ) : (
              <ul className="space-y-0.5" aria-label="MIDI inputs">
                {snapshot.devices.map((d) => (
                  <li key={d.id} className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="truncate text-[#E4E4E7]">{d.name}</span>
                    <span className={d.state === 'connected' ? 'text-emerald-300' : 'text-[#71717A]'}>{d.state}</span>
                  </li>
                ))}
              </ul>
            )}
            <p className="font-mono text-[10px] text-[#71717A]" aria-live="off">
              {a.version > 0
                ? `Last: ${a.type === 'cc' ? 'CC' : 'Note'} ${a.number} = ${a.value} · Ch ${a.channel + 1} · ${a.deviceName}`
                : 'Waiting for MIDI input…'}
              {a.ignoredDuringRender > 0 && ` · ${a.ignoredDuringRender} ignored during renders`}
            </p>
          </>
        ) : (
          <div className="flex items-center justify-between gap-2">
            <p className="text-[#A1A1AA]">
              {snapshot.status === 'requesting' ? 'Waiting for MIDI permission…' : 'MIDI is off.'}
            </p>
            <button
              type="button"
              onClick={() => void midiController.enable()}
              disabled={snapshot.status === 'requesting'}
              className="px-2.5 py-1 font-medium bg-cyan-500 hover:bg-cyan-400 text-[#09090B] rounded-md shrink-0 disabled:opacity-50"
            >
              Enable MIDI
            </button>
          </div>
        )}
      </div>

      {learnTargetId && (
        <div role="status" className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-cyan-100 bg-cyan-500/10 border border-cyan-400/40 rounded-lg">
          <span>
            Learning <span className="font-medium">{learnLabel}</span>: move a knob or fader, or hit a pad. Esc cancels.
          </span>
          <button type="button" aria-label="Cancel MIDI Learn" onClick={() => setMidiLearnTarget(null)} className="p-1 text-cyan-200 hover:text-white">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <div className="space-y-2">
        <h4 className="text-xs font-medium text-[#A1A1AA]">Macros</h4>
        <ul className="space-y-1.5">{macroRows.map(renderRow)}</ul>
      </div>

      <div className="space-y-2">
        <h4 className="text-xs font-medium text-[#A1A1AA]">Patch Matrix depths</h4>
        {routeRows.length === 0 ? (
          <p className="text-[11px] text-[#71717A]">No routes in this patch.</p>
        ) : (
          <ul className="space-y-1.5">{routeRows.map(renderRow)}</ul>
        )}
      </div>

      <div className="space-y-2">
        <h4 className="text-xs font-medium text-[#A1A1AA]">Scene triggers</h4>
        <ul className="space-y-1.5">{sceneRows.map(renderRow)}</ul>
      </div>

      {orphans.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-[#A1A1AA]">Mappings for routes not in this patch</h4>
          <ul className="space-y-1.5">
            {orphans.map((b) => (
              <li key={b.id} className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-[#09090B] border border-white/8 rounded-lg text-[11px]">
                <span className="truncate text-[#A1A1AA]">
                  {describeMidiControl(b)} → {describeMidiTarget(b.targetId, modulations, SCENE_NAMES)}
                </span>
                <button type="button" aria-label="Remove orphaned mapping" onClick={() => removeMidiBinding(b.id)} className="p-1 text-[#71717A] hover:text-rose-300">
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-white/8">
        <button
          type="button"
          onClick={handleExport}
          disabled={bindings.length === 0}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 mt-3 text-[11px] font-medium bg-white/5 border border-white/10 text-[#A1A1AA] hover:text-white rounded-md disabled:opacity-40"
        >
          <Download className="w-3.5 h-3.5" />
          Export JSON
        </button>
        <button
          type="button"
          onClick={() => importRef.current?.click()}
          disabled={locked}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 mt-3 text-[11px] font-medium bg-white/5 border border-white/10 text-[#A1A1AA] hover:text-white rounded-md disabled:opacity-40"
        >
          <Upload className="w-3.5 h-3.5" />
          Import JSON
        </button>
        <input
          ref={importRef}
          type="file"
          accept="application/json,.json"
          aria-label="Import MIDI mappings file"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void handleImport(file);
          }}
        />
        <button
          type="button"
          onClick={() => liveMidiMacros.releaseAll()}
          disabled={!liveMidiMacros.anyActive}
          title="Let the patch and timeline values show again until a control moves"
          className="px-2.5 py-1.5 mt-3 text-[11px] font-medium bg-white/5 border border-white/10 text-[#A1A1AA] hover:text-white rounded-md disabled:opacity-40"
        >
          Release Values
        </button>
      </div>
    </section>
  );
};
