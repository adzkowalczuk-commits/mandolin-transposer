"""Unit and integration tests for Phase 5 skill presets (beginner, intermediate, expert)."""

from __future__ import annotations

import pytest

from backend.engine.pipeline import transpose_score, transpose_to_ascii
from backend.models.score_ir import (
    ChordEvent,
    Measure,
    NoteEvent,
    ScoreIR,
    TransposeConfig,
    TuningSpec,
)


def build_rich_guitar_passage() -> ScoreIR:
    """Build a multi-measure guitar passage showcasing chords, passing chords, ornaments, and techniques."""
    guitar = TuningSpec.guitar_standard()

    def _chord(offset: float, dur: float, symbol: str | None, pairs: list[tuple[int, int]]) -> ChordEvent:
        return ChordEvent(
            offset_beats=offset,
            duration_beats=dur,
            chord_symbol=symbol,
            notes=tuple(
                NoteEvent(
                    midi_pitch=guitar.fret_to_midi(s, f),
                    duration_beats=dur,
                    source_string=s,
                    source_fret=f,
                )
                for s, f in pairs
            ),
        )

    # Measure 1: G6 (2 beats) + brief passing Dsus4 (0.5 beat) + Cmaj7 (1.5 beats)
    m1 = Measure(
        number=1,
        time_signature=(4, 4),
        events=(
            _chord(0.0, 2.0, "G6", [(6, 3), (5, 2), (4, 0), (3, 0), (2, 0), (1, 3)]),
            _chord(2.0, 0.5, "Dsus4", [(4, 0), (3, 2), (2, 3), (1, 3)]),
            _chord(2.5, 1.5, "Cmaj7", [(5, 3), (4, 2), (3, 0), (2, 0), (1, 0)]),
        ),
    )

    # Measure 2: Am7 (2 beats) + unlabeled 4-note fingerpicked grip (1 beat) + fast ornament + hammer-on melody
    m2 = Measure(
        number=2,
        time_signature=(4, 4),
        events=(
            _chord(0.0, 2.0, "Am7", [(5, 0), (4, 2), (3, 0), (2, 1), (1, 0)]),
            _chord(2.0, 1.0, None, [(4, 0), (3, 2), (2, 3), (1, 2)]),
            ChordEvent(
                offset_beats=3.0,
                duration_beats=0.125,
                notes=(
                    NoteEvent(
                        midi_pitch=guitar.fret_to_midi(1, 3),
                        duration_beats=0.125,
                        source_string=1,
                        source_fret=3,
                        technique="slide",
                    ),
                ),
            ),
            ChordEvent(
                offset_beats=3.125,
                duration_beats=0.875,
                notes=(
                    NoteEvent(
                        midi_pitch=guitar.fret_to_midi(1, 5),
                        duration_beats=0.875,
                        source_string=1,
                        source_fret=5,
                        technique="hammer_on",
                    ),
                ),
            ),
        ),
    )

    return ScoreIR(
        title="Appalachian Porch Study",
        artist="Traditional",
        source_tuning=guitar,
        measures=(m1, m2),
    )


class TestSkillPresets:
    """Tests verifying beginner, intermediate, and expert presets end-to-end."""

    def test_factory_preset_values_match_spec(self) -> None:
        beg = TransposeConfig.for_skill_level("beginner")
        assert beg.skill_level == "beginner"
        assert beg.max_fret == 7
        assert beg.preferred_max_fret == 5
        assert beg.max_chord_stretch == 3
        assert beg.max_simultaneous_notes == 2
        assert beg.chord_voicing_tier == "beginner"
        assert beg.strip_techniques is True
        assert beg.simplify_fast_ornaments is True
        assert beg.simplify_chord_extensions is True
        assert beg.reduce_passing_chords is True
        assert beg.open_course_bonus == -3.0

        inter = TransposeConfig.for_skill_level("intermediate")
        assert inter.skill_level == "intermediate"
        assert inter.max_fret == 12
        assert inter.preferred_max_fret == 7
        assert inter.max_chord_stretch == 5
        assert inter.max_simultaneous_notes == 4
        assert inter.chord_voicing_tier == "intermediate"
        assert inter.strip_techniques is False

        exp = TransposeConfig.for_skill_level("expert")
        assert exp.skill_level == "expert"
        assert exp.max_fret == 20
        assert exp.preferred_max_fret == 12
        assert exp.max_chord_stretch == 6
        assert exp.max_simultaneous_notes == 4
        assert exp.chord_voicing_tier == "expert"
        assert exp.open_course_bonus == 0.0

        with pytest.raises(ValueError):
            TransposeConfig.for_skill_level("unknown")  # type: ignore[arg-type]

    def test_beginner_preset_caps_frets_polyphony_extensions_passing_chords_and_techniques(
        self,
    ) -> None:
        score = build_rich_guitar_passage()
        transposed, ascii_tab = transpose_to_ascii(
            score, TransposeConfig.for_skill_level("beginner")
        )

        # All frets must be <= 7 and all techniques stripped
        for measure in transposed.measures:
            for ev in measure.events:
                for p in ev.placements:
                    assert p.fret <= 7
                    assert p.technique is None
                if not ev.used_dictionary_voicing:
                    assert len(ev.placements) <= 2

        # Measure 1: G6 -> G, brief passing Dsus4 dropped (chord_symbol=None), Cmaj7 -> C
        m1_symbols = [ev.chord_symbol for ev in transposed.measures[0].events]
        assert m1_symbols == ["G", None, "C"]

        # Measure 2: Am7 -> Am, fast 0.125-beat ornament dropped (3 events instead of 4)
        assert transposed.measures[1].events[0].chord_symbol == "Am"
        assert len(transposed.measures[1].events) == 3
        assert "E|" in ascii_tab

    def test_expert_preset_uses_closed_chop_voicings_with_zero_open_courses(self) -> None:
        guitar = TuningSpec.guitar_standard()
        chords = ["G", "C", "D", "A", "E", "F", "Em", "Am", "Dm", "Bm"]
        events = tuple(
            ChordEvent(
                offset_beats=float(idx),
                duration_beats=1.0,
                chord_symbol=sym,
                notes=(
                    NoteEvent(midi_pitch=55, duration_beats=1.0),
                    NoteEvent(midi_pitch=62, duration_beats=1.0),
                    NoteEvent(midi_pitch=69, duration_beats=1.0),
                ),
            )
            for idx, sym in enumerate(chords)
        )
        score = ScoreIR(
            title="Closed Chop Suite",
            source_tuning=guitar,
            measures=(Measure(number=1, time_signature=(10, 4), events=events),),
        )
        transposed = transpose_score(score, TransposeConfig.for_skill_level("expert"))

        for ev in transposed.measures[0].events:
            assert ev.used_dictionary_voicing is True
            assert len(ev.placements) == 4
            assert all(p.fret > 0 for p in ev.placements), (
                f"Expert chop chord '{ev.chord_symbol}' unexpectedly used an open course: {ev.placements}"
            )
