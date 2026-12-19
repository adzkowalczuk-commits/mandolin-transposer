"""Unit tests for Phase 2B & Phase 5 tiered chord dictionary and chord reduction."""

from __future__ import annotations

import pytest

from backend.engine.chord_reducer import (
    load_tiered_chord_dictionary,
    reduce_folded_event,
    reduce_pitches,
    simplify_chord_symbol,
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
    "Bm": {11, 2, 6},       # B, D, F#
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

_EXPECTED_ROOT_PC: dict[str, int] = {
    "G": 7, "C": 0, "D": 2, "A": 9, "E": 4, "F": 5,
    "Em": 4, "Am": 9, "Dm": 2, "Bm": 11,
    "G7": 7, "C7": 0, "D7": 2, "A7": 9, "E7": 4,
    "G_chop": 7, "C_chop": 0, "D_chop": 2, "A_chop": 9,
}

_TIER_MAX_STRETCH: dict[str, int] = {
    "beginner": 3,
    "intermediate": 5,
    "expert": 6,
}


class TestMandolinChordDictionary:
    """Programmatic music-theory verification of every voicing across all 3 tiers."""

    def test_every_dictionary_chord_matches_expected_pitch_classes_and_stretch(self) -> None:
        tiered_dict = load_tiered_chord_dictionary()

        # Ensure our test table covers every single chord in mandolin_chords.json.
        assert set(tiered_dict.keys()) == set(_EXPECTED_CHORD_PCS.keys())

        for symbol, tier_map in tiered_dict.items():
            expected_pcs = _EXPECTED_CHORD_PCS[symbol]
            root_pc = _EXPECTED_ROOT_PC[symbol]

            for tier, frets in tier_map.items():
                midi_pitches = [
                    MANDOLIN_OPEN_MIDI[idx] + fret
                    for idx, fret in enumerate(frets)
                    if fret is not None
                ]
                actual_pcs = {p % 12 for p in midi_pitches}

                assert actual_pcs.issubset(expected_pcs), (
                    f"Chord '{symbol}.{tier}' voicing {frets} produced invalid pitch classes "
                    f"{actual_pcs} (expected subset of {expected_pcs})."
                )
                assert root_pc in actual_pcs, (
                    f"Chord '{symbol}.{tier}' voicing {frets} is missing root pc {root_pc}."
                )
                if symbol.endswith("7"):
                    minor_7th_pc = (root_pc + 10) % 12
                    assert minor_7th_pc in actual_pcs, (
                        f"Dominant 7th '{symbol}.{tier}' voicing {frets} missing minor 7th."
                    )
                else:
                    assert actual_pcs == expected_pcs, (
                        f"Triad '{symbol}.{tier}' voicing {frets} has incomplete pcs "
                        f"{actual_pcs} != {expected_pcs}."
                    )

                fretted = [f for f in frets if f is not None and f > 0]
                if len(fretted) >= 2:
                    stretch = max(fretted) - min(fretted)
                    max_allowed = _TIER_MAX_STRETCH[tier]
                    assert stretch <= max_allowed, (
                        f"Chord '{symbol}.{tier}' voicing {frets} has stretch {stretch} > {max_allowed}."
                    )


class TestChordReducer:
    """Tests for algorithmic N-to-M pitch reduction, tier lookup, and extension simplification."""

    def test_guitar_open_g_major_reduces_cleanly_without_dictionary(self) -> None:
        pitches = [43, 47, 50, 55, 59, 67]
        retained, dropped = reduce_pitches(pitches, target_count=4)

        assert len(retained) == 4
        assert len(dropped) == 2
        assert 67 in retained
        assert 43 in retained
        assert {p % 12 for p in retained} == {7, 11, 2}

    def test_reduction_prioritizes_guide_tones_over_fifth_and_doublings(self) -> None:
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

    def test_simplify_chord_symbol_strips_extensions(self) -> None:
        assert simplify_chord_symbol("Cmaj7") == "C"
        assert simplify_chord_symbol("G6") == "G"
        assert simplify_chord_symbol("Dsus4") == "D"
        assert simplify_chord_symbol("Am7") == "Am"
        assert simplify_chord_symbol("Em9") == "Em"
        assert simplify_chord_symbol("D/F#") == "D"
        assert simplify_chord_symbol("G_chop") == "G"

    def test_invalid_target_count_raises(self) -> None:
        with pytest.raises(ValueError):
            reduce_pitches([55, 62], target_count=0)
