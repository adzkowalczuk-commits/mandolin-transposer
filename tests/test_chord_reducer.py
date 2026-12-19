"""Unit tests for Phase 2B chord dictionary verification and 6-to-4 chord reduction."""

from __future__ import annotations

import pytest

from backend.engine.chord_reducer import (
    load_chord_dictionary,
    reduce_folded_event,
    reduce_pitches,
)
from backend.engine.octave_folder import FoldedEvent, FoldedNote
from backend.models.score_ir import MANDOLIN_OPEN_MIDI, TransposeConfig, TuningSpec

# Expected pitch classes (C=0 .. B=11) for every chord in mandolin_chords.json.
_EXPECTED_CHORD_PCS: dict[str, set[int]] = {
    "G": {7, 11, 2},        # G, B, D
    "C": {0, 4, 7},         # C, E, G
    "D": {2, 6, 9},         # D, F#, A
    "A": {9, 1, 4},         # A, C#, E
    "E": {4, 8, 11},        # E, G#, B
    "F": {5, 9, 0},         # F, A, C
    "Em": {4, 7, 11},       # E, G, B
    "Am": {9, 0, 4},        # A, C, E
    "Dm": {2, 5, 9},        # D, F, A
    "G7": {7, 11, 2, 5},    # G, B, D, F
    "C7": {0, 4, 7, 10},    # C, E, G, Bb
    "D7": {2, 6, 9, 0},     # D, F#, A, C
    "A7": {9, 1, 4, 7},     # A, C#, E, G
    "E7": {4, 8, 11, 2},    # E, G#, B, D
    "G_chop": {7, 11, 2},   # G, B, D
    "C_chop": {0, 4, 7},    # C, E, G
    "D_chop": {2, 6, 9},    # D, F#, A
    "A_chop": {9, 1, 4},    # A, C#, E
}

# Required root pitch class for every chord symbol.
_EXPECTED_ROOT_PC: dict[str, int] = {
    "G": 7,
    "C": 0,
    "D": 2,
    "A": 9,
    "E": 4,
    "F": 5,
    "Em": 4,
    "Am": 9,
    "Dm": 2,
    "G7": 7,
    "C7": 0,
    "D7": 2,
    "A7": 9,
    "E7": 4,
    "G_chop": 7,
    "C_chop": 0,
    "D_chop": 2,
    "A_chop": 9,
}


class TestMandolinChordDictionary:
    """Programmatic music-theory verification of every voicing in mandolin_chords.json."""

    def test_every_dictionary_chord_matches_expected_pitch_classes_and_stretch(self) -> None:
        chord_dict = load_chord_dictionary()
        default_cfg = TransposeConfig()

        # Ensure our test table covers every single chord in mandolin_chords.json.
        assert set(chord_dict.keys()) == set(_EXPECTED_CHORD_PCS.keys())

        for symbol, frets in chord_dict.items():
            expected_pcs = _EXPECTED_CHORD_PCS[symbol]
            root_pc = _EXPECTED_ROOT_PC[symbol]

            midi_pitches = [
                MANDOLIN_OPEN_MIDI[idx] + fret
                for idx, fret in enumerate(frets)
                if fret is not None
            ]
            actual_pcs = {p % 12 for p in midi_pitches}

            # Every sounded note must belong to the chord's pitch classes.
            assert actual_pcs.issubset(expected_pcs), (
                f"Chord '{symbol}' voicing {frets} produced invalid pitch classes "
                f"{actual_pcs} (expected subset of {expected_pcs})."
            )
            # Root must be present.
            assert root_pc in actual_pcs, (
                f"Chord '{symbol}' voicing {frets} is missing root pitch class {root_pc}."
            )
            # Dominant 7ths must include the minor 7th; triads must include all 3 tones.
            if symbol.endswith("7"):
                minor_7th_pc = (root_pc + 10) % 12
                assert minor_7th_pc in actual_pcs, (
                    f"Dominant 7th '{symbol}' voicing {frets} is missing minor 7th."
                )
            else:
                assert actual_pcs == expected_pcs, (
                    f"Triad '{symbol}' voicing {frets} has incomplete pitch classes "
                    f"{actual_pcs} != {expected_pcs}."
                )

            # Physical stretch check against default max_chord_stretch.
            fretted = [f for f in frets if f is not None and f > 0]
            if len(fretted) >= 2:
                stretch = max(fretted) - min(fretted)
                assert stretch <= default_cfg.max_chord_stretch, (
                    f"Chord '{symbol}' voicing {frets} has stretch {stretch} > "
                    f"{default_cfg.max_chord_stretch}."
                )


class TestChordReducer:
    """Tests for algorithmic 6-to-4 pitch reduction and dictionary override behavior."""

    def test_guitar_open_g_major_reduces_cleanly_without_dictionary(self) -> None:
        # 6-string guitar open G major: G2(43), B2(47), D3(50), G3(55), B3(59), G4(67)
        pitches = [43, 47, 50, 55, 59, 67]
        retained, dropped = reduce_pitches(pitches, target_count=4)

        assert len(retained) == 4
        assert len(dropped) == 2
        assert 67 in retained  # Mandatory melody (highest)
        assert 43 in retained  # Root / bass (lowest)
        retained_pcs = {p % 12 for p in retained}
        assert retained_pcs == {7, 11, 2}  # Complete G-B-D triad

    def test_reduction_prioritizes_guide_tones_over_fifth_and_doublings(self) -> None:
        # C9-like 6-note voicing: C3(48), G3(55), Bb3(58), E4(64), G4(67), D5(74)
        # Highest=74 (D, 9th), Lowest=48 (C, root).
        # Guide tones: E4(64, +4) and Bb3(58, +10) MUST beat both G3(55, +7) and G4(67, +7).
        retained, dropped = reduce_pitches([48, 55, 58, 64, 67, 74], target_count=4)
        assert retained == (48, 58, 64, 74)
        assert dropped == (55, 67)

    def test_deduplicates_identical_pitches(self) -> None:
        retained, dropped = reduce_pitches([55, 55, 62, 69, 69], target_count=4)
        assert retained == (55, 62, 69)
        assert dropped == ()

    def test_dictionary_override_triggers_when_enabled(self) -> None:
        folded = FoldedEvent(
            measure_index=0,
            measure_number=1,
            event_index=0,
            offset_beats=0.0,
            abs_start_beats=0.0,
            duration_beats=2.0,
            is_rest=False,
            phrase_id=0,
            chord_symbol="G",
            notes=tuple(
                FoldedNote(
                    original_midi=p,
                    folded_midi=p + 12,
                    octave_shift_applied=12,
                    duration_beats=2.0,
                )
                for p in (43, 47, 50, 55, 59, 67)
            ),
        )
        reduced = reduce_folded_event(
            folded,
            config=TransposeConfig(use_chord_dictionary=True),
            target_tuning=TuningSpec.mandolin_standard(),
        )
        assert reduced.used_dictionary_voicing is True
        assert reduced.dictionary_placements is not None
        assert [(p.course, p.fret) for p in reduced.dictionary_placements] == [
            (4, 0),
            (3, 0),
            (2, 2),
            (1, 3),
        ]

    def test_dictionary_override_skipped_when_disabled(self) -> None:
        folded = FoldedEvent(
            measure_index=0,
            measure_number=1,
            event_index=0,
            offset_beats=0.0,
            abs_start_beats=0.0,
            duration_beats=2.0,
            is_rest=False,
            phrase_id=0,
            chord_symbol="G",
            notes=tuple(
                FoldedNote(
                    original_midi=p,
                    folded_midi=p + 12,
                    octave_shift_applied=12,
                    duration_beats=2.0,
                )
                for p in (43, 47, 50, 55, 59, 67)
            ),
        )
        reduced = reduce_folded_event(
            folded,
            config=TransposeConfig(use_chord_dictionary=False),
            target_tuning=TuningSpec.mandolin_standard(),
        )
        assert reduced.used_dictionary_voicing is False
        assert reduced.dictionary_placements is None
        assert len(reduced.retained_notes) == 4
        assert len(reduced.dropped_midi_pitches) == 2

    def test_dictionary_override_not_triggered_for_single_note_with_chord_symbol(self) -> None:
        folded = FoldedEvent(
            measure_index=0,
            measure_number=1,
            event_index=0,
            offset_beats=0.0,
            abs_start_beats=0.0,
            duration_beats=1.0,
            is_rest=False,
            phrase_id=0,
            chord_symbol="G",
            notes=(
                FoldedNote(
                    original_midi=55,
                    folded_midi=55,
                    octave_shift_applied=0,
                    duration_beats=1.0,
                ),
            ),
        )
        reduced = reduce_folded_event(
            folded,
            config=TransposeConfig(use_chord_dictionary=True),
            target_tuning=TuningSpec.mandolin_standard(),
        )
        assert reduced.used_dictionary_voicing is False
        assert reduced.dictionary_placements is None

    def test_invalid_target_count_raises(self) -> None:
        with pytest.raises(ValueError):
            reduce_pitches([55, 62], target_count=0)
