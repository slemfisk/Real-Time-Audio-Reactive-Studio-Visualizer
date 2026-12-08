import React from 'react';
import { Shuffle } from 'lucide-react';
import { useStudioStore } from '../store/studioStore';
import {
  FACTORY_PRESET_CATEGORIES,
  FACTORY_PRESET_LIBRARY,
  pickRandomFactoryPreset,
  toStudioPreset,
  type FactoryPresetCategory,
  type FactoryPresetDef,
} from '../presets/factoryPresets';
import { COLOR_GRADE_LABELS } from '../shared/postFx';
import { SHADER_SCENE_BY_ID } from '../webgl/shaders';

type CategoryFilter = 'All' | FactoryPresetCategory;
const FILTERS: readonly CategoryFilter[] = ['All', ...FACTORY_PRESET_CATEGORIES];

function rgbCss([r, g, b]: readonly number[]): string {
  return `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
}

/**
 * Compact Factory Preset Library browser for the studio drawer: category pills, a two-column
 * grid of the ten library looks and Randomize. Loading keeps the session's overlay text,
 * timeline and Safe Mode. Disabled while an offline render runs.
 */
export const FactoryPresetBrowser: React.FC = () => {
  const [filter, setFilter] = React.useState<CategoryFilter>('All');
  const locked = useStudioStore((s) => s.offlineRenderActive);
  const activeName = useStudioStore((s) => s.activePresetName);
  const activeSlug = useStudioStore((s) => s.activePresetSlug);
  const loadPreset = useStudioStore((s) => s.loadPreset);

  const visible = filter === 'All' ? FACTORY_PRESET_LIBRARY : FACTORY_PRESET_LIBRARY.filter((p) => p.category === filter);
  const activeDef = activeSlug === null ? FACTORY_PRESET_LIBRARY.find((p) => p.name === activeName) ?? null : null;

  const load = (def: FactoryPresetDef) => {
    if (locked) return;
    loadPreset(toStudioPreset(def), { keepSession: true });
  };

  const randomize = () => {
    if (locked) return;
    // From the shown category; from the whole library when it has a single entry
    load(pickRandomFactoryPreset(activeDef?.id ?? null, visible.length > 1 ? visible : FACTORY_PRESET_LIBRARY));
  };

  return (
    <section aria-label="Factory Preset Library" className="space-y-2.5">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-medium text-[#A1A1AA]">Factory Library</h3>
        <button
          type="button"
          onClick={randomize}
          disabled={locked}
          aria-label="Load a random factory preset"
          className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-[#C4C4CC] bg-[#09090B] border border-white/10 rounded-md hover:text-white hover:border-white/25 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <Shuffle className="w-3 h-3" />
          Randomize
        </button>
      </div>

      <div role="group" aria-label="Preset category" className="flex flex-wrap gap-1">
        {FILTERS.map((f) => (
          <button
            key={f}
            type="button"
            aria-pressed={filter === f}
            onClick={() => setFilter(f)}
            className={`px-2 py-0.5 text-[10px] font-medium rounded-full border transition-colors ${
              filter === f
                ? 'bg-cyan-400/15 border-cyan-400/50 text-cyan-200'
                : 'bg-transparent border-white/10 text-[#8A8A93] hover:text-white hover:border-white/25'
            }`}
          >
            {f}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        {visible.map((def) => {
          const active = activeDef?.id === def.id;
          return (
            <button
              key={def.id}
              type="button"
              onClick={() => load(def)}
              disabled={locked}
              aria-pressed={active}
              title={def.description}
              className={`text-left px-2 py-1.5 rounded-lg border transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                active
                  ? 'bg-[#1E1E24] border-cyan-400/60'
                  : 'bg-[#09090B] border-white/8 hover:border-white/25'
              }`}
            >
              <span className="flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ background: rgbCss(def.accentColor), boxShadow: `0 0 6px ${rgbCss(def.accentColor)}` }}
                />
                <span className="text-[11px] font-medium text-white truncate">{def.name}</span>
              </span>
              <span className="block mt-0.5 text-[10px] text-[#8A8A93] truncate">
                {SHADER_SCENE_BY_ID[def.sceneId].name} · {COLOR_GRADE_LABELS[def.colorGrade]}
                {def.gradeIntensity < 1 ? ` ${Math.round(def.gradeIntensity * 100)}%` : ''}
              </span>
            </button>
          );
        })}
      </div>
      {locked && <p className="text-[10px] text-amber-300/80">Presets are locked while an offline render runs.</p>}
    </section>
  );
};
