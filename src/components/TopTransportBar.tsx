import React from 'react';
import { Redo2, Undo2 } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useStudioStore } from '../store/studioStore';

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = IS_MAC ? '⌘' : 'Ctrl+';

/**
 * Top bar: strictly one row, three zones (wordmark, navigation, actions). The action zone holds
 * Undo / Redo for patch edits and the primary Save / Sign In button.
 */
export const TopTransportBar: React.FC = () => {
  const leftDrawerOpen = useStudioStore((s) => s.leftDrawerOpen);
  const rightDrawerOpen = useStudioStore((s) => s.rightDrawerOpen);
  const rightTab = useStudioStore((s) => s.rightTab);
  const setLeftDrawerOpen = useStudioStore((s) => s.setLeftDrawerOpen);
  const setRightDrawerOpen = useStudioStore((s) => s.setRightDrawerOpen);
  const setRightTab = useStudioStore((s) => s.setRightTab);
  const setActiveModal = useStudioStore((s) => s.setActiveModal);
  const canUndo = useStudioStore((s) => s.canUndo);
  const canRedo = useStudioStore((s) => s.canRedo);
  const locked = useStudioStore((s) => s.offlineRenderActive);
  const undo = useStudioStore((s) => s.undo);
  const redo = useStudioStore((s) => s.redo);
  const { user, signInWithGoogle } = useAuth();

  const toggleRightTab = (tab: 'inspector' | 'matrix') => {
    if (rightDrawerOpen && rightTab === tab) setRightDrawerOpen(false);
    else setRightTab(tab);
  };

  const navClass = (active: boolean) =>
    `hover:text-white underline-offset-4 hover:underline transition-colors whitespace-nowrap shrink-0 ${
      active ? 'text-white underline decoration-cyan-400' : ''
    }`;

  const historyButtonClass =
    'p-1.5 rounded-md text-[#A1A1AA] hover:text-white hover:bg-white/8 transition-colors disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-[#A1A1AA] disabled:cursor-not-allowed';

  return (
    <header className="fixed top-0 left-0 right-0 z-20 flex items-center justify-between gap-8 px-6 h-12 bg-[#09090B]/80 backdrop-blur-md border-b border-white/8">
      {/* Zone 1: Single-line Brand Wordmark */}
      <a
        href="/"
        onClick={(e) => {
          e.preventDefault();
          window.history.replaceState(null, '', '/');
        }}
        className="text-base font-bold tracking-tight text-white whitespace-nowrap shrink-0"
      >
        Vektor DSP
      </a>

      {/* Zone 2: 5 Concise Single-Line Navigation Links */}
      <nav className="hidden md:flex items-center gap-6 text-xs font-medium text-[#A1A1AA]">
        <button type="button" onClick={() => setLeftDrawerOpen(!leftDrawerOpen)} className={navClass(leftDrawerOpen)}>
          Presets
        </button>
        <button
          type="button"
          onClick={() => toggleRightTab('inspector')}
          className={navClass(rightDrawerOpen && rightTab === 'inspector')}
        >
          Inspector
        </button>
        <button
          type="button"
          onClick={() => toggleRightTab('matrix')}
          className={navClass(rightDrawerOpen && rightTab === 'matrix')}
        >
          Patch Matrix
        </button>
        <button type="button" onClick={() => setActiveModal('audio')} className={navClass(false)}>
          Audio Routing
        </button>
        <button type="button" onClick={() => setActiveModal('export')} className={navClass(false)}>
          Export Video
        </button>
      </nav>

      {/* Zone 3: Undo / Redo + 1 Primary Action */}
      <div className="flex items-center gap-1 shrink-0">
        <button
          type="button"
          onClick={undo}
          disabled={!canUndo || locked}
          aria-label="Undo"
          title={locked ? 'Undo is locked while an offline render runs' : `Undo (${MOD}Z)`}
          className={historyButtonClass}
        >
          <Undo2 className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={redo}
          disabled={!canRedo || locked}
          aria-label="Redo"
          title={locked ? 'Redo is locked while an offline render runs' : IS_MAC ? 'Redo (⇧⌘Z)' : 'Redo (Ctrl+Shift+Z / Ctrl+Y)'}
          className={historyButtonClass}
        >
          <Redo2 className="w-4 h-4" />
        </button>
        <span className="w-px h-5 bg-white/10 mx-2" aria-hidden="true" />
        {user ? (
          <button
            type="button"
            onClick={() => setActiveModal('save')}
            className="px-3.5 py-1.5 text-xs font-semibold bg-cyan-500 hover:bg-cyan-400 text-[#09090B] rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            Save Patch
          </button>
        ) : (
          <button
            type="button"
            onClick={() => signInWithGoogle()}
            className="px-3.5 py-1.5 text-xs font-semibold bg-white hover:bg-white/90 text-[#09090B] rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            Sign In
          </button>
        )}
      </div>
    </header>
  );
};
