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
        assert beg.octave_mode == "note_level"
        assert beg.max_fret == 6
        assert beg.preferred_max_fret == 3
        assert beg.max_chord_stretch == 2
        assert beg.max_simultaneous_notes == 1
        assert beg.chord_voicing_tier == "beginner"
        assert beg.strip_techniques is True
        assert beg.simplify_fast_ornaments is True
        assert beg.simplify_chord_extensions is True
        assert beg.reduce_passing_chords is True
        assert beg.auto_open_key is True
        assert beg.open_course_bonus == -3.0

        inter = TransposeConfig.for_skill_level("intermediate")
        assert inter.skill_level == "intermediate"
        assert inter.max_fret == 12
        assert inter.preferred_max_fret == 7
        assert inter.max_chord_stretch == 5
        assert inter.max_simultaneous_notes == 4
        assert inter.chord_voicing_tier == "intermediate"
        assert inter.strip_techniques is False
        assert inter.auto_open_key is False

        exp = TransposeConfig.for_skill_level("expert")
        assert exp.skill_level == "expert"
        assert exp.max_fret == 20
        assert exp.preferred_max_fret == 12
        assert exp.max_chord_stretch == 6
        assert exp.max_simultaneous_notes == 4
        assert exp.chord_voicing_tier == "expert"
        assert exp.open_course_bonus == 0.0
        assert exp.auto_open_key is False

        with pytest.raises(ValueError):
            TransposeConfig.for_skill_level("unknown")  # type: ignore[arg-type]

    def test_beginner_preset_caps_frets_polyphony_extensions_passing_chords_and_techniques(
        self,
    ) -> None:
        score = build_rich_guitar_passage()
        transposed, ascii_tab = transpose_to_ascii(
            score, TransposeConfig.for_skill_level("beginner")
        )

        # All frets must be <= 6 and all techniques stripped
        for measure in transposed.measures:
            for ev in measure.events:
                for p in ev.placements:
                    assert p.fret <= 6
                    assert p.technique is None
                if not ev.used_dictionary_voicing:
                    assert len(ev.placements) <= 1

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

    def test_beginner_reduces_double_stop_riff_prefers_open_strings_and_auto_shifts_key(
        self,
    ) -> None:
        # Eb major double-stop riff (Eb4+G4, F4+Ab4, G4+Bb4, Bb4+Eb5) with slides + 16th ornament.
        # In beginner mode: auto_open_key shifts -1 to D major -> open D4/A4/E5 strings,
        # double-stops collapse to 1-note melody (max_simultaneous_notes=1), techniques stripped.
        m1 = Measure(
            number=1,
            time_signature=(4, 4),
            events=(
                ChordEvent(
                    offset_beats=0.0,
                    duration_beats=1.0,
                    notes=(
                        NoteEvent(midi_pitch=63, duration_beats=1.0, technique="slide"),
                        NoteEvent(midi_pitch=67, duration_beats=1.0),
                    ),
                ),
                ChordEvent(
                    offset_beats=1.0,
                    duration_beats=1.0,
                    notes=(
                        NoteEvent(midi_pitch=65, duration_beats=1.0),
                        NoteEvent(midi_pitch=68, duration_beats=1.0),
                    ),
                ),
                ChordEvent(
                    offset_beats=2.0,
                    duration_beats=0.125,
                    notes=(NoteEvent(midi_pitch=67, duration_beats=0.125, technique="hammer_on"),),
                ),
                ChordEvent(
                    offset_beats=2.125,
                    duration_beats=0.875,
                    notes=(
                        NoteEvent(midi_pitch=67, duration_beats=0.875),
                        NoteEvent(midi_pitch=70, duration_beats=0.875),
                    ),
                ),
                ChordEvent(
                    offset_beats=3.0,
                    duration_beats=1.0,
                    notes=(
                        NoteEvent(midi_pitch=70, duration_beats=1.0),
                        NoteEvent(midi_pitch=75, duration_beats=1.0),
                    ),
                ),
            ),
        )
        score = ScoreIR(
            title="Eb Double-Stop Riff",
            source_tuning=TuningSpec.guitar_standard(),
            measures=(m1,),
        )
        ts = transpose_score(score, TransposeConfig.for_skill_level("beginner"))

        # Auto-shifted from Eb major to D major (-1 semitone)
        assert ts.applied_semitone_shift == -1
        assert ts.detected_key_before == "Eb major"
        assert ts.effective_key_after == "D major"

        # Fast 0.125-beat ornament merged, leaving 4 steady single-note melody events
        assert len(ts.measures[0].events) == 4
        for ev in ts.measures[0].events:
            assert len(ev.placements) == 1
            assert ev.placements[0].fret <= 6
            assert ev.placements[0].technique is None

        # Open string preference: A4 (69) in event 3 resolves to open Course 2 fret 0
        assert (ts.measures[0].events[2].placements[0].course, ts.measures[0].events[2].placements[0].fret) == (2, 0)

