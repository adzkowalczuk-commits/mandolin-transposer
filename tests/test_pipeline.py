"""End-to-end integration tests for the Phase 2E mandolin transposition pipeline."""

from __future__ import annotations

import pytest

from backend.engine.pipeline import transpose_score, transpose_to_ascii
from backend.models.score_ir import (
    ChordEvent,
    Measure,
    NoteEvent,
    ScoreIR,
    TransposeConfig,
    TranspositionError,
    TuningSpec,
)


def build_folk_progression_score() -> ScoreIR:
    """Build a 4-measure guitar progression: cowboy chords, low E-string bass run, and high melody."""
    guitar = TuningSpec.guitar_standard()

    def _chord_from_frets(
        offset: float,
        duration: float,
        symbol: str,
        string_frets: list[tuple[int, int]],
    ) -> ChordEvent:
        notes = tuple(
            NoteEvent(
                midi_pitch=guitar.fret_to_midi(s, f),
                duration_beats=duration,
                source_string=s,
                source_fret=f,
            )
            for s, f in string_frets
        )
        return ChordEvent(
            offset_beats=offset,
            duration_beats=duration,
            notes=notes,
            chord_symbol=symbol,
        )

    def _note_from_fret(offset: float, duration: float, string: int, fret: int) -> ChordEvent:
        return ChordEvent(
            offset_beats=offset,
            duration_beats=duration,
            notes=(
                NoteEvent(
                    midi_pitch=guitar.fret_to_midi(string, fret),
                    duration_beats=duration,
                    source_string=string,
                    source_fret=fret,
                ),
            ),
        )

    # Measure 1: Open cowboy chords G -> C
    m1 = Measure(
        number=1,
        time_signature=(4, 4),
        tempo_bpm=112.0,
        events=(
            _chord_from_frets(0.0, 2.0, "G", [(6, 3), (5, 2), (4, 0), (3, 0), (2, 0), (1, 3)]),
            _chord_from_frets(2.0, 2.0, "C", [(5, 3), (4, 2), (3, 0), (2, 1), (1, 0)]),
        ),
    )

    # Measure 2: Open cowboy chords D -> G
    m2 = Measure(
        number=2,
        time_signature=(4, 4),
        events=(
            _chord_from_frets(0.0, 2.0, "D", [(4, 0), (3, 2), (2, 3), (1, 2)]),
            _chord_from_frets(2.0, 2.0, "G", [(6, 3), (5, 2), (4, 0), (3, 0), (2, 0), (1, 3)]),
        ),
    )

    # Measure 3: Low E-string / A-string eighth-note bass walk-up (E2-G2-A2-B2) + 2-beat rest
    # Shifts uniformly by +24 to E4-G4-A4-B4, then the 2-beat rest starts a new phrase for M4.
    m3 = Measure(
        number=3,
        time_signature=(4, 4),
        events=(
            _note_from_fret(0.0, 0.5, 6, 0),  # E2 (40) -> E4 (64)
            _note_from_fret(0.5, 0.5, 6, 3),  # G2 (43) -> G4 (67)
            _note_from_fret(1.0, 0.5, 5, 0),  # A2 (45) -> A4 (69)
            _note_from_fret(1.5, 0.5, 5, 2),  # B2 (47) -> B4 (71)
            ChordEvent(offset_beats=2.0, duration_beats=2.0, notes=(), is_rest=True),
        ),
    )

    # Measure 4: High melody phrase (D5-E5-G5-A5) on high E string -> stays in high register
    m4 = Measure(
        number=4,
        time_signature=(4, 4),
        events=(
            _note_from_fret(0.0, 1.0, 1, 10),  # D5 (74)
            _note_from_fret(1.0, 1.0, 1, 12),  # E5 (76)
            _note_from_fret(2.0, 1.0, 1, 15),  # G5 (79)
            _note_from_fret(3.0, 1.0, 1, 17),  # A5 (81)
        ),
    )

    return ScoreIR(
        title="Bluegrass Porch Progression",
        artist="Traditional",
        source_tuning=guitar,
        measures=(m1, m2, m3, m4),
    )


class TestPipeline:
    """End-to-end verification of transpose_score and transpose_to_ascii."""

    def test_end_to_end_folk_progression_with_dictionary(self) -> None:
        score = build_folk_progression_score()
        transposed, ascii_tab = transpose_to_ascii(score, TransposeConfig())

        assert transposed.title == "Bluegrass Porch Progression"
        assert transposed.target_tuning == TuningSpec.mandolin_standard()
        assert len(transposed.measures) == 4

        # Measure 1 & 2 chords should use verified mandolin dictionary voicings.
        m1_events = transposed.measures[0].events
        assert m1_events[0].used_dictionary_voicing is True
        assert [(p.course, p.fret) for p in m1_events[0].placements] == [
            (4, 0),
            (3, 0),
            (2, 2),
            (1, 3),
        ]
        assert m1_events[1].used_dictionary_voicing is True
        assert [(p.course, p.fret) for p in m1_events[1].placements] == [
            (4, 0),
            (3, 2),
            (2, 3),
            (1, 0),
        ]

        # Measure 3 bass run E2-G2-A2-B2 shifts uniformly +24 -> E4-G4-A4-B4 (64, 67, 69, 71).
        m3_sounded = [ev for ev in transposed.measures[2].events if ev.placements]
        m3_pitches = [ev.placements[0].midi_pitch for ev in m3_sounded]
        assert m3_pitches == [64, 67, 69, 71]

        # Measure 4 high melody stays cleanly on A/E courses within valid frets.
        m4_placements = [ev.placements[0] for ev in transposed.measures[3].events]
        assert all(p.course in (1, 2) for p in m4_placements)
        assert [p.midi_pitch for p in m4_placements] == [74, 76, 79, 81]

        # Verify ASCII TAB alignment across all staff systems.
        lines = ascii_tab.splitlines()
        e_indices = [i for i, line in enumerate(lines) if line.startswith("E|")]
        assert len(e_indices) >= 1
        for idx in e_indices:
            staff = lines[idx : idx + 4]
            assert len({len(line) for line in staff}) == 1
            bar_cols = [[c for c, ch in enumerate(line) if ch == "|"] for line in staff]
            assert bar_cols[0] == bar_cols[1] == bar_cols[2] == bar_cols[3]

    def test_end_to_end_algorithmic_reduction_when_dictionary_disabled(self) -> None:
        score = build_folk_progression_score()
        cfg = TransposeConfig(use_chord_dictionary=False)
        transposed, ascii_tab = transpose_to_ascii(score, cfg)

        # Open 6-string G chord in Measure 1 should reduce algorithmically to 4 courses.
        g_event = transposed.measures[0].events[0]
        assert g_event.used_dictionary_voicing is False
        assert len(g_event.placements) == 4
        assert len(g_event.dropped_midi_pitches) == 2
        assert "Warnings:" in ascii_tab

    def test_empty_measures_and_rests_handled_cleanly(self) -> None:
        score = ScoreIR(
            title="Rest Study",
            source_tuning=TuningSpec.guitar_standard(),
            measures=(
                Measure(
                    number=1,
                    events=(ChordEvent(offset_beats=0.0, duration_beats=4.0, is_rest=True),),
                ),
                Measure(number=2, events=()),
            ),
        )
        transposed, ascii_tab = transpose_to_ascii(score)
        assert len(transposed.measures) == 2
        assert transposed.measures[0].events[0].placements == ()
        assert "E|" in ascii_tab

    def test_invalid_score_input_raises_transposition_error(self) -> None:
        with pytest.raises(TranspositionError):
            transpose_score("not a score")  # type: ignore[arg-type]
