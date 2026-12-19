# PLAN_PHASE5_DIFFICULTY.md — Skill Presets & Mandolin-Friendly Key Shift

## 1. Objective & Compatibility Guardrails
Add two high-value playability layers on top of the Phase 1–4 transposer:
1. **3 Skill Presets (`beginner`, `intermediate`, `professional`)** controlling fretboard position, finger stretch, open-string preference, polyphony caps, technique stripping, and tiered chord voicings.
2. **Optional Mandolin-Friendly Key Shift (`auto_open_key`)** that detects guitar keys awkward on mandolin (e.g. Eb, Bb, B, F#) and shifts the entire piece—both MIDI pitches and chord symbols—by the smallest semitone offset into an open-course mandolin key (`G`, `D`, `A`, or `C`).

### Backward Compatibility Rules
- Every new field on `TransposeConfig` and `TransposedScore` MUST have a safe default matching Phase 1–2 (`intermediate` behavior, `auto_open_key=False`, `semitone_shift=0`) so 100% of existing Phase 1–4 tests pass unchanged.
- Do not break existing `/api/transpose/*` JSON contracts; all new response fields are additive.

---

## 2. Model Updates (`backend/models/score_ir.py`)

### 2.1 `SkillLevel` Enum / Literal & `TransposeConfig` Extensions
Add the following fields to `TransposeConfig` (keeping existing defaults intact):

- `skill_level: Literal["beginner", "intermediate", "professional", "custom"] = "intermediate"`
- `max_simultaneous_notes: int = 4` (validated `1 <= max_simultaneous_notes <= 4`)
- `chord_voicing_tier: Literal["beginner", "intermediate", "professional"] = "intermediate"`
- `strip_techniques: bool = False`
- `simplify_fast_ornaments: bool = False` (drops passing/grace notes shorter than `0.25` beats in Beginner mode)
- `auto_open_key: bool = False` (when `True`, shifts song into nearest open mandolin key within `max_key_shift_semitones`)
- `max_key_shift_semitones: int = 2` (validated `1 <= max_key_shift_semitones <= 6`)
- `semitone_shift: int = 0` (manual override `-6..+6`; if non-zero, takes precedence over `auto_open_key`)

Add classmethod factory `TransposeConfig.for_skill_level(level: Literal["beginner", "intermediate", "professional"]) -> TransposeConfig`:

| Parameter | `beginner` | `intermediate` | `professional` |
| :--- | :---: | :---: | :---: |
| `max_fret` | `7` | `12` | `20` |
| `preferred_max_fret` | `5` | `7` | `12` |
| `max_chord_stretch` | `3` | `5` | `6` |
| `open_course_bonus` | `-3.0` | `-1.5` | `0.0` |
| `hand_shift_weight` | `2.5` | `1.2` | `0.7` |
| `chord_stretch_weight` | `1.2` | `0.8` | `0.5` |
| `max_simultaneous_notes` | `2` | `4` | `4` |
| `chord_voicing_tier` | `"beginner"` | `"intermediate"` | `"professional"` |
| `strip_techniques` | `True` | `False` | `False` |
| `simplify_fast_ornaments` | `True` | `False` | `False` |
| `use_chord_dictionary` | `True` | `True` | `True` |

### 2.2 `TransposedScore` Metadata Extension
Add optional metadata fields to `TransposedScore` (with defaults for backward compatibility):
- `applied_semitone_shift: int = 0`
- `detected_key_before: Optional[str] = None` (e.g., `"Eb major"` or `"Bb minor"`)
- `effective_key_after: Optional[str] = None` (e.g., `"D major"` or `"A minor"`)

---

## 3. Tiered Chord Dictionary (`backend/engine/mandolin_chords.json`)

Upgrade `mandolin_chords.json` to map each chord symbol to three verified tiers (`beginner`, `intermediate`, `professional`), formatted as `[G3_fret, D4_fret, A4_fret, E5_fret]` (`null` = muted course).

**Mandatory Verified Starter Voicings** (every pitch verified against `[55, 62, 69, 76]`):
- `"G"`  -> beginner: `[0, 0, 2, 3]`, intermediate: `[0, 0, 2, 3]`, professional: `[7, 5, 2, 3]` (D4-G4-B4-G5, span 5)
- `"C"`  -> beginner: `[0, 2, 3, 0]`, intermediate: `[0, 2, 3, 0]`, professional: `[5, 2, 3, 3]` (C4-E4-C5-G5, span 3)
- `"D"`  -> beginner: `[2, 0, 0, 2]`, intermediate: `[2, 0, 0, 2]`, professional: `[7, 4, 5, 5]` (D4-F#4-D5-A5, span 3)
- `"A"`  -> beginner: `[2, 2, 4, 0]`, intermediate: `[2, 2, 4, 0]`, professional: `[9, 7, 4, 5]` (E4-A4-C#5-A5, span 5)
- `"E"`  -> beginner: `[1, 2, 2, 0]`, intermediate: `[1, 2, 2, 0]`, professional: `[9, 6, 7, 7]` (E4-G#4-E5-B5, span 3)
- `"F"`  -> beginner: `[2, 3, 3, 1]`, intermediate: `[2, 3, 3, 1]`, professional: `[5, 3, 3, 5]` (C4-F4-C5-A5, span 2)
- `"Em"` -> beginner: `[0, 2, 2, 0]`, intermediate: `[0, 2, 2, 0]`, professional: `[4, 2, 2, 3]` (B3-E4-B4-G5, span 2)
- `"Am"` -> beginner: `[2, 2, 3, 0]`, intermediate: `[2, 2, 3, 0]`, professional: `[5, 2, 3, 5]` (C4-E4-C5-A5, span 3)
- `"Dm"` -> beginner: `[2, 0, 0, 1]`, intermediate: `[2, 0, 0, 1]`, professional: `[7, 3, 5, 5]` (D4-F4-D5-A5, span 4)
- `"Bm"` -> beginner: `[4, 0, 2, 2]`, intermediate: `[4, 0, 2, 2]`, professional: `[7, 4, 2, 2]` (D4-F#4-B4-F#5, span 5)
- `"G7"` -> beginner: `[0, 0, 2, 1]`, intermediate: `[0, 0, 2, 1]`, professional: `[7, 3, 2, 3]` (D4-F4-B4-G5, span 5)
- `"C7"` -> beginner: `[3, 2, 3, 0]`, intermediate: `[3, 2, 3, 0]`, professional: `[5, 2, 1, 3]` (C4-E4-Bb4-G5, span 4)
- `"D7"` -> beginner: `[2, 0, 3, 2]`, intermediate: `[2, 0, 3, 2]`, professional: `[7, 4, 3, 5]` (D4-F#4-C5-A5, span 4)
- `"A7"` -> beginner: `[2, 2, 4, 3]`, intermediate: `[2, 2, 4, 3]`, professional: `[9, 5, 4, 5]` (E4-G4-C#5-A5, span 5)
- `"E7"` -> beginner: `[1, 0, 2, 0]`, intermediate: `[1, 0, 2, 0]`, professional: `[4, 2, 5, 4]` (B3-E4-D5-G#5, span 3)

**Dictionary Lookup Rule (`backend/engine/chord_reducer.py`):**
- Select `chords[symbol][config.chord_voicing_tier]`.
- Keep backward support if a legacy flat list entry is encountered.
- When `config.chord_voicing_tier == "beginner"` and a dictionary chord matches, ALWAYS allow up to 4 courses for the verified beginner open chord (open chords like G `0-0-2-3` are easier than partial grips), while applying `config.max_simultaneous_notes` (default `2` in Beginner) strictly to **non-dictionary** arpeggios/fingerpicked polyphony.

---

## 4. Engine Upgrades

### 4.1 Mandolin-Friendly Key Shifter (`backend/engine/key_shifter.py`) — NEW MODULE
Runs **before** `octave_folder.py` inside `pipeline.py`.

1. **Key & Open-Course Resonance Scoring:**
   - Open mandolin pitch classes are `{7 (G), 2 (D), 9 (A), 4 (E)}`.
   - Target open mandolin keys (ordered by open-string richness):
     - Major pitch classes: `G (7)`, `D (2)`, `A (9)`, `C (0)`
     - Relative Minor pitch classes: `Em (4)`, `Bm (11)`, `Am (9)`, `Dm (2)`
   - Estimate the score's tonic & mode using a Krumhansl-Schmuckler pitch-class profile weighted by note duration (pure `numpy` — fast and deterministic without needing `music21` inside `engine/`).
2. **Shift Selection:**
   - If `config.semitone_shift != 0`: apply `delta = config.semitone_shift`.
   - Else if `config.auto_open_key is True`:
     - Evaluate candidate shifts `delta` in `range(-config.max_key_shift_semitones, config.max_key_shift_semitones + 1)`.
     - For each candidate `delta`, compute an **Open-Course Friendliness Score**:
       - `+3.0` for every duration-weighted note landing on an open pitch class `{G, D, A, E}`
       - `+1.0` for every duration-weighted note landing on first-position diatonic frets `{1..5}`
       - `+2.0` bonus if the shifted detected key is in the target open mandolin key set
       - `-0.5 * abs(delta)` small penalty favoring minimal transposition distance (so a song already in G, D, A, or C stays at `delta = 0`).
     - Pick the `delta` with the highest score.
   - Else: `delta = 0` (no-op).
3. **Applying the Shift:**
   - Shift every `NoteEvent.midi_pitch` by `+delta` (clamping safely to `0..127`).
   - **Chord Symbol Transposition:** Parse every `ChordEvent.chord_symbol` via regex `^([A-G][#b]?)(.*?)(?:/([A-G][#b]?))?$` and transpose both root and optional slash bass by `+delta` semitones (preferring sharp spellings for sharp keys `G, D, A, E` and flat spellings for flat keys `F, Bb, Eb`).
   - Emit an informative warning when `delta != 0`, e.g., `"Key shifted by -1 semitone (Eb major -> D major) for open mandolin courses."`

### 4.2 Polyphony Cap, Technique Stripping & Ornament Simplification
- **`backend/engine/chord_reducer.py`:** Replace hardcoded `4` note cap with `config.max_simultaneous_notes` (`1..4`) for algorithmic reduction. Preserve priority order: highest melody pitch -> root -> 3rd/7th guide tones -> color tones.
- **`backend/engine/pipeline.py`:**
  1. Run `key_shifter.py` first (`delta`, `detected_key_before`, `effective_key_after`).
  2. If `config.simplify_fast_ornaments` is `True`: drop non-chord single notes with `duration_beats < 0.25` when immediately adjacent to a longer target note (merging duration cleanly so total measure beat length never drifts) and record a summary warning if any notes were simplified.
  3. Run `octave_folder -> chord_reducer -> fretboard_solver`.
  4. If `config.strip_techniques` is `True`: set `technique = None` on all emitted `MandolinPlacement` items.

---

## 5. FastAPI & Frontend Updates

### 5.1 Backend API (`backend/api/routes_transpose.py`)
- Add `GET /api/presets`:
  - Returns serialized `TransposeConfig` defaults for `"beginner"`, `"intermediate"`, and `"professional"` along with short UI descriptions so frontend and backend stay single-sourced.
- Verify `POST /api/transpose/ascii`, `POST /api/transpose/file`, and `POST /api/omr/jobs` accept the extended `TransposeConfig` fields seamlessly.

### 5.2 Frontend UI (`frontend/src/components/ConfigSidebar.tsx` & `types/transposer.ts`)
1. **Skill Level Segmented Control** at the top of `ConfigSidebar`:
   - 3 pill buttons: **`Beginner`** | **`Intermediate`** | **`Professional`**
   - Clicking a preset applies the values returned by `GET /api/presets` (with local fallback defaults) and triggers re-transposition.
   - Modifying any individual slider/toggle below switches the active badge to **`Custom`** without wiping the user's current slider values.
2. **Mandolin-Friendly Key Shift Card** (separate from Difficulty):
   - Toggle: **`Snap to Open Mandolin Key (G / D / A / C)`** (`auto_open_key`)
   - Subtle helper text: *"Off = original pitch for play-along. On = shifts +/-2 semitones for open strings."*
   - Optional manual transpose stepper (`-6` to `+6` semitones) that overrides auto-snap when non-zero.
   - Live readout pill when a shift occurred (e.g., `Key shifted: Eb major -> D major (-1 st)`).
3. **Advanced Sliders (Collapsible "Fine-Tune Engine" drawer):**
   - Keep `max_fret`, `preferred_max_fret`, `max_chord_stretch`, `max_simultaneous_notes` (1–4, with `1 = Melody Only`), `use_chord_dictionary`, `strip_techniques`, and `simplify_fast_ornaments` accessible inside a clean collapsible section so beginners aren't overwhelmed while advanced players keep full control.

---

## 6. Verification Suite (`tests/`)
1. `tests/test_presets.py`:
   - Verify `TransposeConfig.for_skill_level()` values for all 3 levels.
   - Run the same dense 6-string guitar fixture through `beginner`, `intermediate`, and `professional`:
     - `beginner`: all frets `<= 7`, non-dictionary events have `<= 2` placements, zero techniques present.
     - `intermediate`: balanced open + closed frets `<= 12`, up to 4 placements.
     - `professional`: dictionary chords resolve to closed chop voicings (zero open courses on `G, C, D, A, E, F, Em, Am, Dm, Bm`).
2. `tests/test_chord_reducer.py` (update):
   - Programmatically verify EVERY voicing across ALL 3 tiers in `mandolin_chords.json` against valid chord pitch classes and tier stretch limits (`beginner <= 3`, `intermediate <= 5`, `professional <= 6`).
3. `tests/test_key_shifter.py`:
   - Song in `Eb major` (`[Eb, G, Bb, Ab, F]`) with `auto_open_key=True` shifts cleanly by `-1` semitone to `D major` (or `+1` to `E`? Verify `D major` wins because D/A/G open strings score higher than E!) and transposes `Eb`, `Ab`, `Bb7`, `Eb/G` -> `D`, `G`, `A7`, `D/F#`.
   - Song already in `G major` stays at `delta = 0`.
   - Explicit `semitone_shift=+2` overrides `auto_open_key`.
4. `tests/test_api.py` (update):
   - Verify `GET /api/presets` returns all 3 presets and `POST /api/transpose/ascii` honors `skill_level="beginner"` and `auto_open_key=True`.
5. Frontend build check:
   - `cd frontend && npx tsc --noEmit && npm run build` passes with zero errors.