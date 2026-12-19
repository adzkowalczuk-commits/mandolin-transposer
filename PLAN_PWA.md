# PLAN_PWA.md — Standalone Offline Chromebook PWA (TypeScript + alphaTab + Vitest + vite-plugin-pwa)

## 1. Objective & Architecture Shift
Convert `frontend/` into a 100% standalone, offline-capable Progressive Web App (PWA) that runs the entire guitar-to-8-string-mandolin transposition pipeline directly in the browser with zero local server required.

### Core Rules & Compatibility
- **Backend Preservation:** Leave `backend/` and `tests/` completely untouched. Existing Python tests (`uv run pytest -v`) must remain 100% green.
- **Mathematical Parity:** The TypeScript engine (`frontend/src/engine/`) MUST mirror the exact algorithms, weights, tuning math, 3-tier chord voicing logic, key-shifting rules, and skill presets (`beginner`, `intermediate`, `expert`, `custom`) already verified in `backend/engine/`.
- **Single Source of Truth for Chords:** Copy `backend/engine/mandolin_chords.json` to `frontend/src/engine/mandolin_chords.json` verbatim and validate every tier in Vitest.
- **Offline First:** ASCII TAB, Guitar Pro (`.gp3`–`.gp8`), MusicXML (`.xml`, `.musicxml`, `.mxl`), MIDI (`.mid`, `.midi`), skill presets, Mandolin-Friendly Key Shift, live fret overrides, alphaTab rendering + audio playback, local songbook saving, and ASCII/MusicXML/Print export must work 100% offline.
- **Optional Remote OMR:** PDF/image OMR (`homr`) remains an optional online-only tab backed by a configurable Remote OMR Server URL saved in `localStorage`.
- **Flexible Hosting Base Path:** Support `base: process.env.VITE_BASE_PATH || "/"` in `frontend/vite.config.ts` so the same build deploys cleanly to either Firebase Hosting (`/`) or GitHub Pages (`/mandolin-transposer/`).

## 2. Frontend Dependencies (`frontend/package.json`)
- **Runtime:** `@tonejs/midi`
- **Dev:** `vite-plugin-pwa`, `vitest`, `jsdom`
- **Node/Vite 6.4.6 Compatibility Check:** Run `node -v` first. If Node is `< 22.12.0`, install `vitest@^4` (or `vitest@^3` if Node `< 20.19.0`) and `vite-plugin-pwa@^1` if Node `< 20.19.0`; on Node `>= 22.12.0`, current `vitest` and `vite-plugin-pwa` work directly with Vite 6.4.6.
- Add scripts `"test": "vitest run"` and `"test:watch": "vitest"` to `frontend/package.json`.

## 3. Core Engine Port (`frontend/src/engine/`)
Port each Python module with strict TypeScript (`strict: true`, custom `TranspositionError`):
1. `models.ts`: `TuningSpec` presets, `capo` (`0..12`), `fretToMidi()`, `TransposeConfig`, and `getSkillPreset("beginner" | "intermediate" | "expert")` matching `backend/models/score_ir.py` exactly.
2. `keyShifter.ts`: Krumhansl-Schmuckler major/minor correlation detector, open-course (`G, D, A, E`) shift scoring, and chord symbol + slash-bass transposition.
3. `octaveFolder.ts`: `phrase_aware` and `note_level` folding against floor `MIDI 55` (`G3`) and ceiling `76 + config.max_fret`.
4. `chordReducer.ts`: Static import of `mandolin_chords.json`, `simplifyChordSymbol()`, 3-tier lookup (`beginner`, `intermediate`, `expert`), and priority reduction to `max_simultaneous_notes`.
5. `fretboardSolver.ts`: Distinct-course candidate generation, `max_chord_stretch` filter, graceful lowest-priority note dropping, and Viterbi forward/backtrack DP.
6. `pipeline.ts`: Identical stage order to `backend/engine/pipeline.py` (key shift -> chord extension simplification -> passing-chord reduction -> fast-ornament simplification -> octave folding -> chord reduction + Viterbi solver -> technique stripping), plus `overridePlacement()` and `listPitchAlternatives()`.

## 4. Browser-Native Parsers & Exporters
- `src/parsers/asciiTab.ts`: Port of `backend/parsers/ascii_tab.py`.
- `src/parsers/alphaTabParser.ts`: Uses `alphaTab.importer.ScoreLoader.loadScoreFromBytes()` to inspect tracks and parse `.gp3`, `.gp4`, `.gp5`, `.gpx`, `.gp`, `.xml`, `.musicxml`, and `.mxl` directly in the browser. Reverse alphaTab's high-to-low tuning to low-to-high, skip dead notes, merge tied destinations, and extract chords/techniques.
- `src/parsers/midiParser.ts`: Uses `@tonejs/midi` to inspect non-percussion tracks and parse `.mid`/`.midi` into quantized `ScoreIR` measures.
- `src/exporters/asciiMando.ts`: Port of `backend/exporters/ascii_mando.py`.
- `src/exporters/musicxmlMando.ts`: Port of `backend/exporters/musicxml_mando.py` emitting dual-staff Mandolin MusicXML 4.0 (`G3-D4-A4-E5`, MIDI program 26, XML-escaped text, exact measure durations).

## 5. Services, PWA, and Chromebook UX
- `src/services/transposerService.ts`: Local in-browser facade powering all core UI actions with zero backend calls.
- `src/services/songbookStorage.ts`: `localStorage` songbook persistence with quota error handling.
- `src/services/remoteOmrClient.ts`: Optional FastAPI OMR client using a user-configurable server URL.
- `public/icons/`: Generate custom `icon.svg`, `icon-192.png`, `icon-512.png`, and `icon-maskable-512.png`.
- `vite.config.ts` (`VitePWA`):
  - `registerType: "autoUpdate"`
  - `workbox.maximumFileSizeToCacheInBytes: 12 * 1024 * 1024`
  - `workbox.globPatterns: ["**/*.{js,css,html,ico,png,svg,woff,woff2,otf,sf2,sf3,json}"]`
  - `workbox.navigateFallback: "index.html"`
  - `workbox.cleanupOutdatedCaches: true`
  - Standalone manifest (`name: "Mandolin Transposer"`, `short_name: "Mandolin"`, `display: "standalone"`, `file_handlers` for `.gp3`–`.gp`, `.musicxml`, `.mxl`, `.xml`, `.mid`, `.midi`, `.txt`).
- Components: Add `PwaStatusBar.tsx` (Online/Offline badge + `beforeinstallprompt` Install App button), `SongbookDrawer.tsx` (save/load/delete offline songs), and `window.launchQueue` handling for ChromeOS "Open with".

## 6. Verification
1. `cd frontend && npm test` — 100% passing Vitest suite covering models, keyShifter, octaveFolder, chordReducer (all 3 tiers of `mandolin_chords.json`), fretboardSolver, presets, asciiParser, alphaTabParser, midiParser, asciiExporter, musicxmlExporter, and pipeline.
2. `cd frontend && npx tsc --noEmit && npm run build` — zero errors; `dist/` contains `sw.js`, `manifest.webmanifest`, `font/Bravura.woff2`, and `soundfont/sonivox.sf2`/`.sf3` all listed inside the Workbox precache manifest.
3. `cd /home/adamkowalczuk/mandolin-transposer && uv run pytest -v` — all 82 Python tests remain green.
