"""Unit tests for Phase 2C Viterbi fretboard position solver."""

from __future__ import annotations

import pytest

from backend.engine.chord_reducer import reduce_folded_event
from backend.engine.fretboard_solver import solve_fretboard
from backend.engine.octave_folder import FoldedEvent, FoldedNote
from backend.models.score_ir import TransposeConfig, TuningSpec, UnplayablePitchError


def _make_reduced_sequence(
    pitch_groups: list[list[int]],
    config: TransposeConfig | None = None,
) -> list:
    cfg = config or TransposeConfig()
    tuning = TuningSpec.mandolin_standard()
    reduced = []
    for idx, group in enumerate(pitch_groups):
        fe = FoldedEvent(
            measure_index=0,
            measure_number=1,
            event_index=idx,
            offset_beats=float(idx),
            abs_start_beats=float(idx),
            duration_beats=1.0,
            is_rest=False,
            phrase_id=0,
            chord_symbol=None,
            notes=tuple(
                FoldedNote(
                    original_midi=p,
                    folded_midi=p,
                    octave_shift_applied=0,
                    duration_beats=1.0,
                )
                for p in group
            ),
        )
        reduced.append(reduce_folded_event(fe, config=cfg, target_tuning=tuning))
    return reduced


class TestFretboardSolver:
    """Tests for Viterbi hand-position optimization and graceful fallbacks."""

    def test_one_octave_g_major_scale_solves_to_first_position(self) -> None:
        # G3(55), A3(57), B3(59), C4(60), D4(62), E4(64), F#4(66), G4(67)
        scale = [[55], [57], [59], [60], [62], [64], [66], [67]]
        reduced = _make_reduced_sequence(scale)
        solved = solve_fretboard(reduced, TransposeConfig())

        placements = [(ev.placements[0].course, ev.placements[0].fret) for ev in solved]
        assert placements == [
            (4, 0),  # G3
            (4, 2),  # A3
            (4, 4),  # B3
            (4, 5),  # C4
            (3, 0),  # D4
            (3, 2),  # E4
            (3, 4),  # F#4
            (3, 5),  # G4
        ]

    def test_high_lead_line_around_a5_stays_on_e5_course(self) -> None:
        # A5(81), B5(83), C6(84), B5(83), A5(81), G5(79), A5(81)
        lead = [[81], [83], [84], [83], [81], [79], [81]]
        reduced = _make_reduced_sequence(lead)
        solved = solve_fretboard(reduced, TransposeConfig())

        courses = [ev.placements[0].course for ev in solved]
        frets = [ev.placements[0].fret for ev in solved]
        assert courses == [1, 1, 1, 1, 1, 1, 1]
        assert frets == [5, 7, 8, 7, 5, 3, 5]

    def test_impossible_four_note_stretch_gracefully_drops_note_with_warning(self) -> None:
        # 4 pitches that cannot fit within max_chord_stretch=3 on 4 courses:
        # G#3 (56 -> course 4 fret 1),
        # G#4 (68 -> course 3 fret 6),
        # G#5 (80 -> course 2 fret 11 or course 1 fret 4),
        # D#6 (87 -> course 1 fret 11).
        # With max_chord_stretch=3, fret 1 and fret 11 cannot coexist; solver must
        # gracefully drop notes until playable and emit warnings.
        cfg = TransposeConfig(max_chord_stretch=3, max_fret=15)
        reduced = _make_reduced_sequence([[56, 68, 80, 87]], config=cfg)
        solved = solve_fretboard(reduced, cfg)

        assert len(solved) == 1
        ev = solved[0]
        assert len(ev.placements) < 4
        assert len(ev.placements) >= 1
        assert len(ev.dropped_midi_pitches) >= 1
        assert any("Dropped MIDI pitch" in w for w in ev.warnings)

        # Resulting placements must satisfy physical stretch constraint.
        fretted = [p.fret for p in ev.placements if p.fret > 0]
        if len(fretted) >= 2:
            assert max(fretted) - min(fretted) <= cfg.max_chord_stretch

    def test_placements_are_sorted_lowest_course_to_highest_course(self) -> None:
        # Mandolin open G chord pitches: G3(55), D4(62), B4(71), G5(79)
        reduced = _make_reduced_sequence([[55, 62, 71, 79]])
        solved = solve_fretboard(reduced, TransposeConfig())

        courses = [p.course for p in solved[0].placements]
        assert courses == [4, 3, 2, 1]

    def test_unplayable_single_pitch_raises_error(self) -> None:
        reduced = _make_reduced_sequence([[40]])  # E2 below mandolin G3(55)
        with pytest.raises(UnplayablePitchError):
            solve_fretboard(reduced, TransposeConfig())
