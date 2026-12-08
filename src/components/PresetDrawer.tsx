import React, { useCallback, useEffect, useState } from 'react';
import { Check, Copy, GitFork, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { FACTORY_PRESETS, useStudioStore } from '../store/studioStore';
import { studioAudioEngine } from '../audio/audioEngine';
import { useAuth } from '../context/AuthContext';
import type { StudioPreset } from '../types/studio';

interface PresetDrawerProps {
  onForkPreset: (preset: StudioPreset) => void;
}

export const PresetDrawer: React.FC<PresetDrawerProps> = ({ onForkPreset }) => {
  const leftDrawerOpen = useStudioStore((s) => s.leftDrawerOpen);
  const performanceMode = useStudioStore((s) => s.performanceMode);
  const activePresetName = useStudioStore((s) => s.activePresetName);
  const activePresetSlug = useStudioStore((s) => s.activePresetSlug);
  const loadPreset = useStudioStore((s) => s.loadPreset);
  const setLeftDrawerOpen = useStudioStore((s) => s.setLeftDrawerOpen);
  const setActiveModal = useStudioStore((s) => s.setActiveModal);
  const pushToast = useStudioStore((s) => s.pushToast);

  const { user, getFreshIdToken, signOut } = useAuth();

  const [tab, setTab] = useState<'factory' | 'community' | 'mine'>('factory');
  const [communityPresets, setCommunityPresets] = useState<StudioPreset[]>([]);
  const [myPresets, setMyPresets] = useState<StudioPreset[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [copiedSlug, setCopiedSlug] = useState<string | null>(null);

  const fetchPresets = useCallback(async () => {
    setLoadingList(true);
    setListError(null);
    try {
      if (tab === 'community') {
        const res = await fetch('/api/presets');
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Database error loading Cloud Feed');
        setCommunityPresets(data.presets || []);
      } else if (tab === 'mine') {
        if (!user) {
          setMyPresets([]);
          setLoadingList(false);
          return;
        }
        const token = await getFreshIdToken();
        const res = await fetch('/api/presets/mine', {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Database error loading your saved patches');
        setMyPresets(data.presets || []);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to fetch presets from database';
      setListError(msg);
      pushToast('error', msg);
    } finally {
      setLoadingList(false);
    }
  }, [tab, user, getFreshIdToken, pushToast]);

  useEffect(() => {
    if (leftDrawerOpen && (tab === 'community' || tab === 'mine')) {
      fetchPresets();
    }
  }, [leftDrawerOpen, tab, fetchPresets]);

  const handleSelectPreset = async (preset: StudioPreset) => {
    if (preset.isFactory || !preset.slug) {
      if (!loadPreset(preset)) return;
      studioAudioEngine.applyFftSize(preset.dspConfig.fftSize);
      studioAudioEngine.setInputGainDb(preset.dspConfig.inputGainDb);
      if (window.location.pathname.startsWith('/p/')) {
        window.history.replaceState(null, '', '/');
      }
      return;
    }

    // Cloud preset: load authoritative record directly from PostgreSQL (/api/presets/:slug)
    try {
      const token = user ? await getFreshIdToken() : null;
      const res = await fetch(`/api/presets/${encodeURIComponent(preset.slug)}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.preset) {
        throw new Error(data.error || `Failed to load cloud patch "${preset.slug}" from database`);
      }
      if (!loadPreset(data.preset)) return;
      studioAudioEngine.applyFftSize(data.preset.dspConfig.fftSize);
      studioAudioEngine.setInputGainDb(data.preset.dspConfig.inputGainDb);
      window.history.replaceState(null, '', `/p/${data.preset.slug}`);
    } catch (err: unknown) {
      pushToast(
        'error',
        err instanceof Error ? err.message : 'Database connection error while loading cloud preset'
      );
    }
  };

  const handleCopyShareUrl = async (e: React.MouseEvent, slug?: string) => {
    e.stopPropagation();
    if (!slug) return;
    const shareUrl = `${window.location.origin}/p/${slug}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedSlug(slug);
      window.setTimeout(() => setCopiedSlug(null), 1800);
    } catch {
      pushToast('error', 'Clipboard access unavailable in this browser context.');
    }
  };

  const handleDeletePreset = async (e: React.MouseEvent, slug?: string) => {
    e.stopPropagation();
    if (!slug || !user) return;
    try {
      const token = await getFreshIdToken();
      const res = await fetch(`/api/presets/${encodeURIComponent(slug)}`, {
        method: 'DELETE',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to delete preset from database');
      }
      setMyPresets((prev) => prev.filter((p) => p.slug !== slug));
      setCommunityPresets((prev) => prev.filter((p) => p.slug !== slug));
      pushToast('info', `Deleted cloud patch /p/${slug}.`);
    } catch (err: unknown) {
      pushToast(
        'error',
        err instanceof Error ? err.message : 'Database error while deleting cloud preset'
      );
    }
  };

  if (performanceMode || !leftDrawerOpen) return null;

  const displayedList =
    tab === 'factory'
      ? FACTORY_PRESETS
      : tab === 'community'
      ? communityPresets
      : myPresets;

  return (
    <aside
      aria-label="Preset Browser"
      className="fixed top-16 left-4 bottom-24 w-80 z-20 flex flex-col bg-[#121215]/90 backdrop-blur-md border border-white/10 rounded-xl overflow-hidden"
    >
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-3 border-b border-white/8">
        <h2 className="text-sm font-semibold text-[#F4F4F6] tracking-tight">Preset Library</h2>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setActiveModal('save')}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-cyan-300 hover:text-cyan-200 bg-cyan-500/10 hover:bg-cyan-500/20 rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            Save Patch
          </button>
          <button
            type="button"
            onClick={() => setLeftDrawerOpen(false)}
            aria-label="Close Preset Library"
            className="p-1.5 text-[#8A8A93] hover:text-white rounded-md transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Interactive Segmented Filter Control */}
      <div className="px-4 pt-3 pb-2">
        <div className="grid grid-cols-3 gap-1 p-1 bg-[#09090B]/90 rounded-lg border border-white/6">
          <button
            type="button"
            onClick={() => setTab('factory')}
            className={`px-2 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              tab === 'factory'
                ? 'bg-[#1E1E24] text-white'
                : 'text-[#8A8A93] hover:text-white'
            }`}
          >
            Studio ({FACTORY_PRESETS.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('community')}
            className={`px-2 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              tab === 'community'
                ? 'bg-[#1E1E24] text-white'
                : 'text-[#8A8A93] hover:text-white'
            }`}
          >
            Cloud Feed
          </button>
          <button
            type="button"
            onClick={() => setTab('mine')}
            className={`px-2 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              tab === 'mine'
                ? 'bg-[#1E1E24] text-white'
                : 'text-[#8A8A93] hover:text-white'
            }`}
          >
            My Patches
          </button>
        </div>
      </div>

      {/* Preset List */}
      <div className="flex-1 overflow-y-auto px-4 py-2 divide-y divide-white/8">
        {loadingList && (
          <div className="py-8 flex items-center justify-center gap-2 text-xs text-[#8A8A93]">
            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            <span>Loading studio patches...</span>
          </div>
        )}

        {!loadingList && listError && (
          <div className="py-6 text-xs text-amber-400/90 space-y-2">
            <p>{listError}</p>
            <button
              type="button"
              onClick={fetchPresets}
              className="px-3 py-1.5 bg-white/8 hover:bg-white/12 text-white rounded-md transition-colors"
            >
              Retry
            </button>
          </div>
        )}

        {!loadingList && !listError && tab === 'mine' && !user && (
          <div className="py-8 text-xs text-[#8A8A93] space-y-3">
            <p>Sign in with Google to save, fork, and manage cloud shader patches across sessions.</p>
          </div>
        )}

        {!loadingList && !listError && displayedList.length === 0 && (tab !== 'mine' || user) && (
          <div className="py-8 text-xs text-[#8A8A93]">
            No patches saved here yet. Click Save Patch above to store your current configuration.
          </div>
        )}

        {!loadingList &&
          !listError &&
          displayedList.map((preset, idx) => {
            const isActive =
              (preset.slug && preset.slug === activePresetSlug) ||
              (!activePresetSlug && preset.name === activePresetName);

            return (
              <div
                key={preset.slug || preset.id || idx}
                onClick={() => handleSelectPreset(preset)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    handleSelectPreset(preset);
                  }
                }}
                className={`py-3.5 first:pt-2 cursor-pointer transition-colors group focus-visible:outline-none ${
                  isActive ? 'text-white' : 'text-[#D4D4D8] hover:text-white'
                }`}
              >
                {preset.thumbnailDataUrl && (
                  <div className="mb-2.5 h-24 w-full rounded-lg overflow-hidden bg-[#09090B] border border-white/8">
                    <img
                      src={preset.thumbnailDataUrl}
                      alt={`${preset.name} shader preview`}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  </div>
                )}

                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      {tab === 'factory' && (
                        <span className="font-mono text-[11px] text-[#8A8A93] tabular-nums">
                          0{idx + 1}.
                        </span>
                      )}
                      <h3
                        className={`text-sm font-medium truncate ${
                          isActive ? 'text-cyan-300' : 'text-[#F4F4F6]'
                        }`}
                      >
                        {preset.name}
                      </h3>
                    </div>

                    {/* Clean unboxed metadata with middle-dot separators (Zero-Pill discipline) */}
                    <div className="mt-1 flex items-center gap-1.5 text-[11px] text-[#8A8A93] truncate">
                      <span>{preset.authorName || 'Studio'}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">{preset.dspConfig.fftSize} FFT</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {preset.modulations?.length || 0} routes
                      </span>
                    </div>
                  </div>

                  {/* Quick Actions */}
                  <div className="flex items-center gap-1 shrink-0 opacity-80 group-hover:opacity-100">
                    {preset.slug && (
                      <button
                        type="button"
                        onClick={(e) => handleCopyShareUrl(e, preset.slug)}
                        title="Copy shareable /p/:slug link"
                        aria-label={`Copy share link for ${preset.name}`}
                        className="p-1.5 text-[#8A8A93] hover:text-white rounded-md hover:bg-white/8 transition-colors"
                      >
                        {copiedSlug === preset.slug ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}

                    {!preset.isFactory && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onForkPreset(preset);
                        }}
                        title="Fork patch"
                        aria-label={`Fork ${preset.name}`}
                        className="p-1.5 text-[#8A8A93] hover:text-cyan-300 rounded-md hover:bg-white/8 transition-colors"
                      >
                        <GitFork className="w-3.5 h-3.5" />
                      </button>
                    )}

                    {user && preset.userUid === user.uid && preset.slug && (
                      <button
                        type="button"
                        onClick={(e) => handleDeletePreset(e, preset.slug)}
                        title="Delete patch"
                        aria-label={`Delete ${preset.name}`}
                        className="p-1.5 text-[#8A8A93] hover:text-rose-400 rounded-md hover:bg-white/8 transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {preset.description && (
                  <p className="mt-1.5 text-xs text-[#8A8A93] line-clamp-2 leading-relaxed">
                    {preset.description}
                  </p>
                )}
              </div>
            );
          })}
      </div>

      {/* Footer: Keyboard Recall Hint & Account Info */}
      <div className="px-4 py-2.5 border-t border-white/8 flex items-center justify-between text-[11px] text-[#8A8A93]">
        <span>Keys 1–{FACTORY_PRESETS.length} quick recall</span>
        {user && (
          <button
            type="button"
            onClick={signOut}
            className="text-[#A1A1AA] hover:text-white underline-offset-4 hover:underline transition-colors whitespace-nowrap shrink-0"
          >
            Sign Out
          </button>
        )}
      </div>
    </aside>
  );
};
