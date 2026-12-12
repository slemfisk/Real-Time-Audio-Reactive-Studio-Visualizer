# Vektor DSP

Real-time WebGL2 audio-reactive visualizer for music producers. Seven GLSL scenes driven by multi-stem sidechain DSP, a BPM-locked timeline and camera rig, and frame-exact offline 60 fps MP4 export up to 4K, all in the browser.

[![CI](https://github.com/slemfisk/Real-Time-Audio-Reactive-Studio-Visualizer/actions/workflows/ci.yml/badge.svg)](https://github.com/slemfisk/Real-Time-Audio-Reactive-Studio-Visualizer/actions/workflows/ci.yml)

## Features

- **Seven shader scenes:** Obsidian Sub-Wave, Anodized Raymarch Core, Mastering Horizon Grid, Chladni Modal Plate, Monolith Grid, Harmonic Ferrofluid and Phosphor Vectorfield, plus ten factory presets.
- **Audio analysis:** a 6-band perceptual analyzer (sub to air) with adjustable crossovers, RMS, peak, transient detection, stereo width and beat pulse.
- **Patch Matrix:** route any analysis signal to any shader parameter, with per-route amount, curve and sensitivity.
- **Multi-stem sidechain:** load drums, bass, vocals and other stems separately so each can drive its own part of the picture.
- **Beat grid:** automatic tempo and downbeat detection, with a manual override when a track is ambiguous.
- **Scene timeline:** bar-aligned scene cues with crossfades and automation lanes for gain, bloom, geometry, grade, chromatic aberration, camera shake and vignette.
- **Camera and post-FX:** a beat-locked camera rig, bloom, color grades, lens optics and title, artist, logo and BPM/timecode overlays baked into exports.
- **Offline export:** renders every frame of the track, not a screen recording. The MP4 is exactly 60 fps with sample-accurate audio, in 16:9, 9:16 or 1:1, at 1080p or 4K. Long renders stream straight to disk.
- **Spotify Canvas loops** snapped to bars, and a batch queue for rendering several formats in one go.
- **Live input:** microphone or audio interface, WebMIDI controllers with MIDI learn, and a pop-out stage window for a second screen or projector.
- **Patches:** undo and redo, local workspace autosave, and optional cloud saving with shareable `/p/:slug` links (needs the database and Firebase below).

## Browser support

Use a recent **desktop Chrome or Edge**. The app needs WebGL2, the Web Audio API and WebCodecs H.264 encoding for MP4 export. Firefox and Safari can run the live visuals, but export may not work there. WebMIDI and the direct-to-disk save also need a Chromium browser.

## Quick start

You need **Node.js 24 or newer**. [Bun](https://bun.sh) is optional; CI uses it with `bun.lock`.

```bash
git clone https://github.com/slemfisk/Real-Time-Audio-Reactive-Studio-Visualizer.git
cd Real-Time-Audio-Reactive-Studio-Visualizer
npm install          # or: bun install
npm run dev
```

Open <http://localhost:3000>. Drop an audio file on the transport bar and it starts playing.

**No configuration is needed for local use.** Without a database, the visuals, factory presets, local autosave and export all work. Only cloud patch saving, the public preset list and share links need the setup below.

## Optional: cloud patches

Cloud saving uses PostgreSQL (through Drizzle) for patches and Firebase Authentication (Google sign-in) for accounts.

### 1. Environment variables

Copy `.env.example` to `.env` and fill in:

| Variable | Used for |
|---|---|
| `SQL_HOST` | Postgres host, or a Unix socket path such as `/cloudsql/<instance>` |
| `SQL_DB_NAME` | Database name |
| `SQL_USER`, `SQL_PASSWORD` | The account the app connects with at runtime |
| `SQL_ADMIN_USER`, `SQL_ADMIN_PASSWORD` | The account used to create the tables (step 2) |
| `APP_URL` | Public URL of your deployment, used for link-preview images on `/p/:slug` pages |

`GEMINI_API_KEY` in `.env.example` is not used by the app and can stay empty. Never commit `.env`; it's already in `.gitignore`.

### 2. Create the tables

```bash
npx drizzle-kit push --config src/db/drizzle.config.ts
```

This creates the `users` and `presets` tables from [src/db/schema.ts](src/db/schema.ts).

### 3. Firebase

The client and server read their Firebase settings from [firebase-applet-config.json](firebase-applet-config.json). If you fork the project:

1. Replace that file with the web app config from your own Firebase project.
2. Enable the **Google** sign-in provider in Firebase Authentication.
3. Add your domain to the authorized domains list.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Express server with Vite middleware and hot reload, on port 3000 |
| `npm run build` | Production build into `dist/` |
| `npm start` | Serves `dist/`. Run it with `NODE_ENV=production` |
| `npm run lint` | Type-check (`tsc --noEmit`) |
| `npm test` | Unit tests (Vitest) |
| `npm run test:watch` | Unit tests in watch mode |
| `npm run test:e2e` | Browser smoke test (Playwright, see below) |

## Keyboard shortcuts

| Key | Action |
|---|---|
| `Space` | Play / pause |
| `1`–`9` | Load a factory preset |
| `H` | Performance mode (hide the UI) |
| `F` | Fullscreen |
| `Esc` | Close panels, leave performance mode, cancel MIDI learn |
| `Ctrl/Cmd+Z` | Undo |
| `Ctrl/Cmd+Shift+Z` or `Ctrl/Cmd+Y` | Redo |

In the pop-out stage window, `F` toggles fullscreen and `C` switches between fit and fill.

## Testing

- **Unit tests** (`npm test`) cover:
  - beat-grid detection on synthetic stems;
  - the scene timeline and automation;
  - frequency crossovers and export presets;
  - undo/redo;
  - patch save and reload round trips.
- **Browser smoke test** (`npm run test:e2e`):
  - Loads a generated track, checks that the preview draws, then runs a real 4-second offline render.
  - Reads the MP4 back and checks for exactly 240 H.264 frames at 60 fps, plus an audio track of the same length.
  - Needs Google Chrome installed, because Playwright's bundled Chromium can't encode H.264. Install it with `npx playwright install chrome`.
  - API calls are stubbed, so it needs no database.

CI runs lint, the unit tests, the build and the smoke test on every pull request.

## Project layout

```
server.ts            Express API (patches, auth sync, share pages) and Vite dev middleware
src/audio/           Audio engine, DSP, stems and sidechain, beat grid, timeline evaluator
src/webgl/           Renderer, scenes and shaders, camera rig, overlays, pop-out stage
src/export/          Offline renderer, MP4 muxing, render presets, batch queue
src/components/      React UI: transport, drawers, panels, timeline, modals
src/store/           Zustand studio store with undo/redo and workspace persistence
src/shared/          Code shared by client and server: scene registry, validation, DSP config
src/midi/            WebMIDI controller and MIDI-learn macros
src/db/              Drizzle schema, connection and repository
e2e/                 Playwright smoke test
```

[ROADMAP.md](ROADMAP.md) tracks what has shipped in each release and what's planned next.

## License

No license has been chosen yet, so all rights are reserved for now.
