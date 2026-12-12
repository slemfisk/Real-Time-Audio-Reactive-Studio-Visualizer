# Vektor DSP — Roadmap

Vektor DSP is a real-time WebGL2 audio-reactive studio visualizer with deterministic offline 60 fps MP4 rendering, BPM-aware looping, and cloud patch persistence.

---

## Engineering Invariants (All Milestones)
- **Zero per-frame allocations:** No typed-array, canvas, or texture allocations inside the live RAF loop or offline render loop.
- **Live / Offline Parity:** Deterministic `60.00 fps` offline MP4 exports match live WebGL output with `0`-sample A/V sync.
- **Clean GPU Teardown:** Net-zero leaked WebGL textures, framebuffers, or `MediaStreamTrack`s on completion or mid-render Cancel.
- **Patch Persistence:** Serializable visual, DSP, and timeline state persists cleanly across `/p/:slug` hard refreshes via Drizzle/PostgreSQL.

---

## v1.0.0 — Studio Baseline (`main` · Complete)
- [x] **7 WebGL2 Scenes:** Full shader suite including *Monolith Grid*, *Harmonic Ferrofluid*, and *Phosphor Vectorfield* with Dual-Kawase bloom and aspect-safe `16:9` / `9:16` / `1:1` framing.
- [x] **Modular Patch Matrix & Live Input:** Audio-reactive macro routing with Live Input monitor-mute feedback protection.
- [x] **Offline 60 fps Direct-to-Disk Export:** WebCodecs H.264 + `mp4-muxer` streaming directly to disk via `FileSystemWritableFileStream` with clean Cancel recovery.
- [x] **BPM Beat-Grid & Spotify Canvas Looper:** Automatic tempo/downbeat detection (`beatGrid.ts`), Start/End trim scrubber, `9:16` ≤8s whole-bar Spotify Canvas preset, and Seamless Loop audio/video crossfade.
- [x] **Cloud Patch Persistence:** Firebase Auth + Drizzle/PostgreSQL `/p/:slug` save and reload verified end-to-end.

---

## Milestone 2 — Color Grading, Overlays & Factory Preset Library (`feat/overlays-and-color-grading`)
*Release-ready visual polish and curated studio looks baked directly into live and offline 60 fps output.*
- [x] **Post-Process Color Grading:** 6 curated studio presets (`obsidian-neon`, `phosphor-crt`, `amber-noir`, `ultraviolet`, `silver-halide`, `cyber-crimson`) + intensity slider in the final composite shader.
- [x] **Branding & HUD Compositor:** Reusable offscreen canvas uploaded to a single pre-allocated WebGL2 texture for Track Title, Artist Name, deterministic BPM/timecode HUD, and local PNG/SVG logo watermark.
- [x] **Aspect-Safe Margins:** Anchor presets with `9:16` safe-area padding for Spotify Canvas / Reels UI.
- [x] **10-Preset Factory Library (`src/presets/factoryPresets.ts`):** Curated studio looks across *Monolith Grid*, *Harmonic Ferrofluid*, and *Phosphor Vectorfield* in four categories (`Techno/Club`, `Dark/Bass`, `Cinematic/Ambient`, `Glitch/Retro`), served via `FactoryPresetBrowser.tsx` in the Inspector tab with category filters, non-repeating `Randomize`, offline-render lock, and full `/p/:slug` compatibility.
- [x] **Persistence:** Save color grade, preset state, and text/HUD metadata in `/p/:slug` patches (keeping uploaded logo binaries local).

---

## Milestone 3 — Audio DSP Engine Upgrade (`feat/audio-dsp-engine`)
*Tighter rhythmic response and stereo-field awareness across live and offline analyzers.*
- [x] **Adaptive Transient & Onset Detector:** Half-wave rectified spectral flux against a rolling adaptive threshold exposed as a `Transient` Patch Matrix source.
- [x] **Mid/Side & Stereo Width Analysis:** Real-time `stereoWidth` (`0.0–1.0`) and `phaseCorrelation` (`-1.0` to `+1.0`) exposed as a `Stereo Width` modulation source.
- [x] **Custom Frequency Band Crossovers:** User-tunable Sub / Low / Mid / High / Air crossover frequencies with live meters and `/p/:slug` persistence.

---

## Milestone 4 — Bar-Locked Scene Timeline & Automation (`feat/scene-timeline-automation`)
*Full-track music video production synced to the stem's beat grid.*
- [x] **Scene Cue Track:** Snap scene switches to `beatGrid.ts` bar markers with configurable crossfade durations (`0.0s–2.0s`).
- [x] **Macro Automation Lanes:** Bar-locked keyframes for core macros evaluated via a pure, allocation-free `evaluateTimelineAtTime()` helper in both live and offline loops.
- [x] **Trim & Loop Integration:** Respect active timeline cues within trimmed windows and 1-second warm-up pre-roll, persisted in `/p/:slug`.

---

## Milestone 5 — Multi-Format Batch Export Queue (`feat/batch-export-queue`)
*One-click unattended rendering of every release format from a single stem.*
- [x] **Preset Render Queue:** Queue **Spotify Canvas (`9:16`)**, **Square Teaser (`1:1`)**, and **YouTube Master (`16:9`)** jobs with per-job trim, loop, grade, and overlay settings.
- [x] **Single-Folder Streaming:** Pick one output directory via `showDirectoryPicker()` (with `showSaveFilePicker()` fallback) and stream all queued MP4s sequentially.
- [x] **Inter-Job Reset & Cancel:** Full GPU/encoder/muxer flush between jobs, per-job progress, and clean **Cancel Current / Cancel All** teardown.

---

## Milestone 6 — WebMIDI & Pop-Out Stage Output (`feat/midi-and-popout-stage`)
*Live DJ and performance integration without compromising offline export stability.*
- [x] **WebMIDI CC & Note Mapping:** Hot-plug `MidiController` with MIDI Learn for macros and scene triggers, one-pole exponential smoothing (zipper-free), and `localStorage` + JSON import/export.
- [x] **Borderless Pop-Out Stage Window:** Secondary full-bleed window fed via `canvas.captureStream(60)` with fullscreen (`F` / double-click), `contain`/`cover` toggle (`C`), auto-hiding cursor, and automatic `MediaStreamTrack` cleanup.
- [x] **Export Isolation:** Automatically ignore live MIDI input and cleanly pause/handle stage streams during offline 60 fps renders.

---

# v3.0

## Milestone 7 — Multi-Stem Sidechain Reactivity (`feat/v3-multi-stem-reactivity` · Implemented)
*Drive visuals from isolated drums, bass, vocals and other stems while the Master track stays the only audible and exported audio.*
- [x] **Silent Sidechain Slots:** Four optional stems (`drums`, `bass`, `vocals`, `other`) alongside the Master track, never routed to `audioCtx.destination` and never muxed into the MP4.
- [x] **Sample-Locked Live Sync:** Stems start, stop, seek and loop at the Master's exact `audioCtx.currentTime` offset, each feeding a pre-allocated analyser for a normalized `0.0–1.0` energy + transient signal.
- [x] **Offline 60 fps Parity:** Stem buffers decoded once before the render loop and evaluated at `t = startSec + i / 60`, including the 1-second warm-up pre-roll and Seamless Loop crossfade, with pre-allocated scratch buffers.
- [x] **Patch Matrix Sources:** `Stem: Drums`, `Stem: Bass`, `Stem: Vocals`, `Stem: Other`; unloaded slots output a clean `0.0`.
- [x] **Persistence:** Stem routings persist in `/p/:slug` (Zod + Drizzle); stem audio stays in local session memory only, with an indicator when a loaded patch expects a stem that is not loaded.
- [x] **Stem Sidechain Panel:** Collapsible section with drag-and-drop / file-picker slots, filename, live activity meter and clear button, locked during offline renders, releasing buffers and nodes on clear or unload.

---

## Milestone 8 — Reactive Camera Rig & Post-FX Optics (`feat/v3-camera-optics` · Implemented)
*Beat-locked camera moves and lens optics that are identical in the live preview and the offline 60 fps MP4.*
- [x] **Deterministic Camera Rig:** Pure, allocation-free `evaluateCameraRig(timeSec, beatGrid, config, modSignals, outState)` with `static` (exact v1/v2 framing), `slow-orbit`, `dolly-push`, `handheld-drift` and `drop-whip` modes, plus an intensity control; no `Math.random()`.
- [x] **Dynamic Overscan:** Exact corner-bound zoom so roll, offsets, shake and shake blur never expose an edge in 16:9, 9:16 or 1:1.
- [x] **Composite Optics:** `uChromaticAberration`, `uCameraShake` and `uVignette` (0–1) applied after bloom and before the grade and HUD, available as Patch Matrix targets and Timeline macro lanes. Safe Mode halves shake.
- [x] **Cue Transitions:** Per-cue `crossfade`, `flash-bloom` and `glitch-tear` transition styles in the Scene Timeline.
- [x] **Camera & Optics Panel:** Collapsible section in the Grading tab, locked during offline renders; camera mode, intensity, optics and transition styles persist in the store, Zod and `/p/:slug`.

---

## v3.1 — Studio Polish & Release Readiness (`feat/v3.1-studio-polish` · Released `v3.1.0`)
*Editing safety, a 4K export profile and a clean production build.*
- [x] **Undo / Redo:** Bounded 50-step history for scene and macro edits, Patch Matrix routes, grade and overlay, camera / optics, Timeline cues and preset loads; one knob drag is one step. `Ctrl/Cmd+Z`, `Ctrl+Shift+Z` / `Ctrl+Y` and top-bar buttons, ignored in text fields and locked during offline renders.
- [x] **4K 60 fps Export:** 1080p (Standard) or 4K UHD (3840×2160 / 2160×3840 / 2160×2160) at 15 / 30 / 50 Mbps, with a `VideoEncoder.isConfigSupported()` and WebGL size pre-flight that warns and falls back to 1080p when 4K is unavailable.
- [x] **Build & Assets:** SVG favicon (no `/favicon.ico` 404), Rolldown `codeSplitting` vendor groups and lazy-loaded exporters (main chunk 737 kB → 308 kB, no chunk-size warning).

---

## v3.2 — Quality Gates & Release Hygiene (`feat/v3.2-test-suite` · In Progress)
*Automated checks on every change, so new features cannot quietly break analysis, persistence or export.*
- [x] **Unit Test Suite:** Vitest + happy-dom (`npm test`), 69 tests: beat-grid tempo and bar-1 downbeat detection on synthetic stems (exact BPM, within 5 ms), timeline normalization and the pure evaluator, crossovers, 1080p / 4K export sizes, undo / redo (coalescing, 50-step limit, Safe Mode, render lock) and `/p/:slug` save → Zod → JSON → reload round trips.
- [x] **Beat-Grid Octave Fix:** 160–180 BPM kick patterns with a downbeat accent are no longer read at half tempo, and half-time grooves with off-beat hats are no longer doubled; the doubled tempo now requires a kick on every doubled beat. Covered by regression tests.
- [x] **CI Pipeline:** GitHub Actions (`.github/workflows/ci.yml`) running `lint`, `test` and `build` with a frozen `bun.lock` install on every pull request and push to `main`; superseded runs are cancelled.
- [ ] **Required Check:** Branch protection on `main` requiring the CI check to pass before merge (repository setting).
- [x] **Browser Smoke Test:** Playwright + Google Chrome (`npm run test:e2e`, CI job `smoke`): loads a synthetic 120 BPM stem, checks it plays and draws, then runs a real 1:1 1080p offline render through the direct-to-disk path (OPFS-backed save picker) and reads the MP4 back: 240 `avc1` samples at a 60 timescale with constant frame duration, an `mp4a` track of matching length, and zero console errors. No database or secrets needed (`/api` is stubbed).
- [ ] **Project Metadata & Docs:** Rename the package from `react-example@0.0.0` to `vektor-dsp` at the released version, add a README (setup, `.env` variables, database and Firebase configuration, scripts) and a CHANGELOG built from the `v3.0.0` / `v3.1.0` tags.
