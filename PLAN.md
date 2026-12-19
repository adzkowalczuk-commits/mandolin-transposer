# PLAN.md — Guitar-to-8-String-Mandolin Transposer (Phases 1 & 2)

## 1. Objective & Scope
Build the deterministic core of a local Python application that transposes 6-string guitar music into playable 8-string mandolin (4 unison-paired courses: G3–D4–A4–E5) tablature and structured score data.

### Strict Scope Boundary (Phases 1 & 2 Only)
- **IN SCOPE:** Project scaffolding (`uv` + Python 3.12), canonical `ScoreIR` Pydantic models, tuning & capo math, phrase-aware octave folding, 6-to-4 chord reduction with a mandolin chord dictionary, Viterbi fretboard position solver, 4-line ASCII mandolin TAB exporter, pipeline orchestrator, and full `pytest` suite.
- **OUT OF SCOPE (Do NOT build yet):** FastAPI routes, React/Vite/alphaTab frontend, ASCII/Guitar Pro/MusicXML file parsers, or PDF/OMR (`PyMuPDF`/`homr`) integration. Those belong to Phases 3 and 4.

---

## 2. Environment & Dependencies
- **Python:** 3.12 (required for downstream `homr` compatibility in Phase 4)
- **Package Manager:** `uv`
- **Runtime Dependencies:**
  - `pydantic>=2.7,<3.0`
  - `numpy>=1.26`
- **Dev Dependencies:**
  - `pytest>=8.0`

---

## 3. Repository Structure (Phases 1 & 2)

```text
mandolin-transposer/
├── PLAN.md
├── pyproject.toml
├── backend/
│   ├── __init__.py
│   ├── models/
│   │   ├── __init__.py
│   │   └── score_ir.py             # Phase 1: Canonical models, tunings, exceptions
│   ├── engine/
│   │   ├── __init__.py
│   │   ├── octave_folder.py        # Phase 2A: Range & phrase-aware octave folding
│   │   ├── mandolin_chords.json    # Phase 2B: Verified 4-course voicing dictionary
│   │   ├── chord_reducer.py        # Phase 2B: 6-string -> 4-course voicing reduction
│   │   ├── fretboard_solver.py     # Phase 2C: Viterbi (course, fret) optimizer
│   │   └── pipeline.py             # Phase 2E: End-to-end deterministic orchestrator
│   └── exporters/
│       ├── __init__.py
│       └── ascii_mando.py          # Phase 2D: Column-aligned E-A-D-G ASCII renderer
└── tests/
    ├── __init__.py
    ├── test_models.py
    ├── test_octave_folder.py
    ├── test_chord_reducer.py
    ├── test_fretboard_solver.py
    ├── test_ascii_exporter.py
    └── test_pipeline.py
```

---

## 4. Instrument & Music Theory Constants

### Guitar Tunings (Low-to-High MIDI Pitch)
- **Standard:** `E2, A2, D3, G3, B3, E4` -> `[40, 45, 50, 55, 59, 64]`
- **Drop D:** `D2, A2, D3, G3, B3, E4` -> `[38, 45, 50, 55, 59, 64]`
- **DADGAD:** `D2, A2, D3, G3, A3, D4` -> `[38, 45, 50, 55, 57, 62]`
- **Half-Step Down (Eb):** `Eb2, Ab2, Db3, Gb3, Bb3, Eb4` -> `[39, 44, 49, 54, 58, 63]`
- **Capo Rule:** `effective_open_midi = base_midi + capo_fret` (valid `capo_fret`: `0..12`).

### 8-String Mandolin Specification
Each of the 4 paired unison courses is treated as a single logical course for fingering and TAB output:
- **Course 4 (Lowest):** `G3` = MIDI `55`
- **Course 3:** `D4` = MIDI `62`
- **Course 2:** `A4` = MIDI `69`
- **Course 1 (Highest):** `E5` = MIDI `76`
- **Physical Fret Bounds:** `0` to `20` (playable ceiling `MIDI 55` to `MIDI 96`; default `max_fret = 15`, preferred first-position ceiling `preferred_max_fret = 7`).

---

## 5. Phase 1 Specification: Canonical Data Model (`backend/models/score_ir.py`)

Implement immutable Pydantic v2 models (`ConfigDict(frozen=True, extra="forbid")`) and typed custom exceptions (`TranspositionError`, `InvalidTuningError`, `UnplayablePitchError`):

1. **`TuningSpec`**
   - `name: str`
   - `open_midi_pitches: tuple[int, ...]` (low-to-high; validated `0 <= p <= 127`)
   - `capo: int = 0` (`0 <= capo <= 12`)
   - Helper method `fret_to_midi(string_index_1_based: int, fret: int) -> int` where string `1` is the highest string (standard TAB convention) and string `N` is the lowest string. Include full bounds validation.
   - Factory classmethods: `guitar_standard()`, `guitar_drop_d()`, `guitar_dadgad()`, `guitar_eb()`, `mandolin_standard()`.

2. **`TransposeConfig`**
   - `octave_mode: Literal["phrase_aware", "note_level"] = "phrase_aware"`
   - `phrase_rest_gap_beats: float = 2.0` (gap >= this starts a new phrase)
   - `max_fret: int = 15` (`7 <= max_fret <= 20`)
   - `preferred_max_fret: int = 7`
   - `max_chord_stretch: int = 5` (max fret span between lowest and highest fretted non-open notes in a simultaneous chord; `2 <= max_chord_stretch <= 7`)
   - `use_chord_dictionary: bool = True`
   - `open_course_bonus: float = -1.5`
   - `hand_shift_weight: float = 1.2`
   - `chord_stretch_weight: float = 0.8`
   - `ascii_line_width: int = 80`

3. **Input Score Models (`ScoreIR`)**
   - `NoteEvent`: `midi_pitch: int` (`0..127`), `duration_beats: float` (`> 0`), `source_string: Optional[int]`, `source_fret: Optional[int]`, `technique: Optional[Literal["hammer_on", "pull_off", "slide", "bend", "mute"]] = None`
   - `ChordEvent`: `offset_beats: float` (`>= 0`), `duration_beats: float` (`> 0`), `notes: tuple[NoteEvent, ...]` (non-empty for sounded events; allow explicit rests via `is_rest: bool = False`), `chord_symbol: Optional[str] = None`
   - `Measure`: `number: int` (`>= 1`), `time_signature: tuple[int, int] = (4, 4)`, `tempo_bpm: Optional[float] = None`, `events: tuple[ChordEvent, ...]`
   - `ScoreIR`: `title: str`, `artist: Optional[str] = None`, `source_tuning: TuningSpec`, `measures: tuple[Measure, ...]`

4. **Output Score Models (`TransposedScore`)**
   - `MandolinPlacement`: `course: int` (`1..4`, where `1=E5`, `4=G3`), `fret: int` (`0..20`), `midi_pitch: int`, `octave_shift_applied: int` (multiple of 12), `technique: Optional[str] = None`
   - `TransposedEvent`: `offset_beats: float`, `duration_beats: float`, `placements: tuple[MandolinPlacement, ...]`, `original_midi_pitches: tuple[int, ...]`, `dropped_midi_pitches: tuple[int, ...] = ()`, `chord_symbol: Optional[str] = None`, `used_dictionary_voicing: bool = False`, `warnings: tuple[str, ...] = ()`
     - Model validator: reject duplicate `course` values inside `placements` for a single simultaneous event.
   - `TransposedMeasure`: `number: int`, `time_signature: tuple[int, int]`, `events: tuple[TransposedEvent, ...]`
   - `TransposedScore`: `title: str`, `artist: Optional[str]`, `target_tuning: TuningSpec`, `config: TransposeConfig`, `measures: tuple[TransposedMeasure, ...]`, `summary_warnings: tuple[str, ...] = ()`

---

## 6. Phase 2 Specification: Transposition Engine & Exporter

### Module 2A: Phrase-Aware Octave Folding (`backend/engine/octave_folder.py`)
- **Valid Mandolin Pitch Range:** `[55, 76 + config.max_fret]`.
- **`note_level` mode:** For each individual note, add `+12` repeatedly while `pitch < 55`, or `-12` repeatedly while `pitch > ceiling`.
- **`phrase_aware` mode (default):**
  1. Flatten event timeline with absolute beat positions across measures.
  2. Segment consecutive non-rest events into phrases. Start a new phrase whenever `next_event_start - prev_event_end >= config.phrase_rest_gap_beats` or when switching between single-note melody and multi-note chords (>2 notes) if their ranges diverge sharply.
  3. For each phrase, compute `min_pitch`.
  4. If `min_pitch < 55`, calculate `uniform_shift = math.ceil((55 - min_pitch) / 12) * 12`.
     - Example 1: Riff starting on `G2` (43) -> `ceil(12/12)*12 = +12` -> lands on `G3` (55, open G course).
     - Example 2: Riff starting on `E2` (40) -> `ceil(15/12)*12 = +24` -> lands on `E4` (64).
  5. Apply `uniform_shift` to every note in the phrase.
  6. **Ceiling guard:** If `uniform_shift` pushes any individual note above `76 + config.max_fret`, fold only that overflowing note down by `-12` and attach a warning string (`"Clamped high outlier note by -12 semitones after phrase shift"`).
  7. Record exact `octave_shift_applied` per note.

### Module 2B: 6-to-4 Chord Reduction & Dictionary (`backend/engine/chord_reducer.py` & `mandolin_chords.json`)
- **Starter Dictionary (`mandolin_chords.json`):**
  Format maps normalized chord symbol (e.g., `"G"`, `"C"`, `"D"`, `"A"`, `"E"`, `"F"`, `"Em"`, `"Am"`, `"Dm"`, `"G7"`, `"C7"`, `"D7"`, `"A7"`, `"E7"`, `"G_chop"`, `"C_chop"`, `"D_chop"`, `"A_chop"`) to `(G3_fret, D4_fret, A4_fret, E5_fret)` tuples (with `null` allowed for muted courses).
  Verify every pitch mathematically:
  - `"G"`: `[0, 0, 2, 3]` -> G3, D4, B4, G5
  - `"C"`: `[0, 2, 3, 0]` -> G3, E4, C5, E5
  - `"D"`: `[2, 0, 0, 2]` -> A3, D4, A4, F#5
  - `"A"`: `[2, 2, 4, 0]` -> A3, E4, C#5, E5
  - `"E"`: `[1, 2, 2, 0]` -> G#3, E4, B4, E5
  - `"F"`: `[2, 3, 3, 1]` -> A3, F4, C5, F5
  - `"Em"`: `[0, 2, 2, 0]` -> G3, E4, B4, E5
  - `"Am"`: `[2, 2, 3, 0]` -> A3, E4, C5, E5
  - `"Dm"`: `[2, 0, 0, 1]` -> A3, D4, A4, F5
  - `"G_chop"`: `[7, 5, 2, 3]` -> D4, G4, B4, G5
  - Include standard dominant 7ths (`G7: [0, 0, 2, 1]`, `C7: [3, 2, 3, 0]`, `D7: [2, 0, 3, 2]`, `A7: [2, 2, 0, 3]`, `E7: [1, 0, 2, 0]`).
- **Dictionary Override Rule:** If `config.use_chord_dictionary` is `True`, the event has `>= 3` notes, and `chord_symbol` matches an entry in `mandolin_chords.json`, return that voicing directly and set `used_dictionary_voicing = True`.
- **Algorithmic Reduction (when no dictionary match or dictionary disabled):**
  1. Deduplicate identical MIDI pitches.
  2. If `len(pitches) <= 4`, return all pitches unchanged.
  3. If `len(pitches) > 4`, rank pitches and retain exactly 4:
     - **Priority 1 (Mandatory):** Highest pitch (melody voice).
     - **Priority 2:** Lowest pitch / root pitch class.
     - **Priority 3:** Guide tones relative to root (minor 3rd = `+3`, major 3rd = `+4`, minor 7th = `+10`, major 7th = `+11` mod 12).
     - **Priority 4:** Color extensions (`+2`, `+5`, `+6`, `+8`, `+9` mod 12).
     - **Priority 5 (Drop first):** Doubled pitch classes already present in a higher-priority slot, followed by the perfect 5th (`+7` mod 12).
  4. Return `(retained_pitches, dropped_pitches)`.

### Module 2C: Viterbi Fretboard Position Solver (`backend/engine/fretboard_solver.py`)
Maps each sequential event's target MIDI pitches to physically playable `(course, fret)` assignments across the entire score.

1. **Candidate State Generation per Event:**
   - For each pitch `p`, find all `(course, fret)` where `open_midi[course] + fret == p` and `0 <= fret <= config.max_fret`.
   - For multi-note events (2–4 pitches), compute valid combinations assigning each pitch to a **distinct course**.
   - **Physical Span Filter:** Let `fretted = [f for (_, f) in combo if f > 0]`. Reject the candidate if `len(fretted) >= 2` and `(max(fretted) - min(fretted)) > config.max_chord_stretch`.
   - **Graceful Unplayable Chord Fallback:** If a multi-note event produces zero valid candidates, iteratively drop the lowest-priority pitch (via `chord_reducer`), re-generate candidates, and append a warning explaining which pitch was dropped for playability. Never crash on an awkward voicing.

2. **Cost Functions:**
   - **Hand Anchor (`anchor(state)`):** Mean of non-open frets in `state`, or `None` if all courses in the event are open (`fret == 0`). When `anchor` is `None`, carry forward the previous state's anchor with zero shift penalty.
   - **Emission Cost (`emission(state)`):**
     - Per note:
       - If `fret == 0`: `config.open_course_bonus` (default `-1.5`)
       - If `1 <= fret <= config.preferred_max_fret`: `0.5 * fret`
       - If `fret > config.preferred_max_fret`: `0.5 * config.preferred_max_fret + 1.5 * (fret - config.preferred_max_fret)`
     - Chord stretch term (if `>= 2` fretted notes): `config.chord_stretch_weight * (max(fretted) - min(fretted))`
   - **Transition Cost (`transition(prev_state, curr_state)`):**
     - `config.hand_shift_weight * abs(effective_anchor(curr_state) - effective_anchor(prev_state))`
     - Add small tie-breaker (`0.15 * abs(mean_course(curr) - mean_course(prev))`) to favor adjacent courses over unnecessary wide course jumps when fret costs tie.

3. **Viterbi Dynamic Programming:**
   - Run forward pass across all non-rest events (resetting transition memory on phrase breaks or full-measure rests if desired, or carrying smoothly across measures).
   - Backtrack optimal sequence of states and emit `MandolinPlacement` objects sorted from lowest course (`4`) to highest course (`1`).

### Module 2D: 4-Line ASCII Mandolin Exporter (`backend/exporters/ascii_mando.py`)
Render `TransposedScore` into clean monospace text:
- Four lines ordered top-to-bottom: `E|`, `A|`, `D|`, `G|` (Course 1 on top, Course 4 on bottom).
- Optional chord symbol header line above the `E|` line, aligned to the exact column of each chord event.
- Each event column calculates `col_width = max(len(str(fret)) for all placements in event, default=1) + 1` (minimum 2 characters, e.g., `2-` or `12-`). Non-sounding courses in that column are padded with `-` to identical width so all four lines stay strictly aligned.
- Separate measures with `|` barlines.
- Wrap full measures onto new staff systems whenever appending the next measure would exceed `config.ascii_line_width` (never split a single measure mid-bar unless the single measure alone exceeds line width).
- Append a compact `Warnings` footer if any warnings or dropped notes occurred.

### Module 2E: Pipeline Orchestrator (`backend/engine/pipeline.py`)
- Expose `transpose_score(score: ScoreIR, config: Optional[TransposeConfig] = None) -> TransposedScore`
- Expose `transpose_to_ascii(score: ScoreIR, config: Optional[TransposeConfig] = None) -> tuple[TransposedScore, str]`
- Validate input, run `octave_folder -> chord_reducer -> fretboard_solver`, collect all event-level warnings into `summary_warnings`, and return clean typed outputs.

---

## 7. Verification Suite & Acceptance Criteria (`tests/`)
All tests must pass via `uv run pytest -v` with zero warnings or skipped tests:

1. `test_models.py`: Tuning preset MIDI math, capo transposition, invalid MIDI/course/duplicate-course rejection.
2. `test_octave_folder.py`:
   - Low `G2-A2-B2-D3` (`[43, 45, 47, 50]`) riff shifts uniformly by `+12` to `[55, 57, 59, 62]`.
   - Low `E2-G2-A2-B2` (`[40, 43, 45, 47]`) riff shifts uniformly by `+24` to `[64, 67, 69, 71]`.
   - High outlier note clamped cleanly without shifting an entire normal-range phrase down.
   - Phrase segmentation splits properly across a rest >= `phrase_rest_gap_beats`.
3. `test_chord_reducer.py`:
   - Every voicing in `mandolin_chords.json` maps mathematically to valid chord tones for its chord symbol and respects `max_chord_stretch`.
   - 6-string guitar open G major (`[43, 47, 50, 55, 59, 67]`) reduces cleanly to 4 notes preserving melody, root, and 3rd when dictionary is disabled.
   - Dictionary override triggers when enabled and sets `used_dictionary_voicing=True`.
4. `test_fretboard_solver.py`:
   - 1-octave G major scale (`G3..G4`) solves cleanly to first position (`G: 0-2-4-5`, `D: 0-2-4-5`) with zero unnecessary shifts up the neck.
   - High lead line around `A5` solves smoothly on the `E5` course without jumping back to low courses.
   - Impossible 4-note stretch gracefully drops a note and emits a warning instead of raising an unhandled exception.
5. `test_ascii_exporter.py`:
   - Every rendered `E|`, `A|`, `D|`, `G|` line within each system has identical character length.
   - Double-digit frets (`10`, `12`, `15`) preserve exact vertical barline alignment.
   - Line wrapping breaks cleanly on measure boundaries.
6. `test_pipeline.py`:
   - End-to-end tests converting a multi-measure guitar progression (open cowboy chords + low E-string bass run + high melody) into both `TransposedScore` and formatted ASCII mandolin TAB.