"""Unit tests for Phase 1 canonical models, tuning math, and validation."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from backend.models.score_ir import (
    ChordEvent,
    InvalidTuningError,
    MandolinPlacement,
    Measure,
    NoteEvent,
    ScoreIR,
    TransposeConfig,
    TransposedEvent,
    TransposedMeasure,
    TransposedScore,
    TranspositionError,
    TuningSpec,
    UnplayablePitchError,
)


class TestTuningSpec:
    """Tests for tuning presets, capo math, and bounds validation."""

    def test_guitar_presets_match_spec(self) -> None:
        assert TuningSpec.guitar_standard().open_midi_pitches == (40, 45, 50, 55, 59, 64)
        assert TuningSpec.guitar_drop_d().open_midi_pitches == (38, 45, 50, 55, 59, 64)
        assert TuningSpec.guitar_dadgad().open_midi_pitches == (38, 45, 50, 55, 57, 62)
        assert TuningSpec.guitar_eb().open_midi_pitches == (39, 44, 49, 54, 58, 63)

    def test_mandolin_standard_preset(self) -> None:
        mando = TuningSpec.mandolin_standard()
        assert mando.open_midi_pitches == (55, 62, 69, 76)
        assert mando.string_count == 4
        assert mando.fret_to_midi(4, 0) == 55  # Course 4 = G3
        assert mando.fret_to_midi(3, 0) == 62  # Course 3 = D4
        assert mando.fret_to_midi(2, 0) == 69  # Course 2 = A4
        assert mando.fret_to_midi(1, 0) == 76  # Course 1 = E5
        assert mando.fret_to_midi(1, 20) == 96  # Ceiling

    def test_guitar_standard_fret_to_midi(self) -> None:
        guitar = TuningSpec.guitar_standard()
        # String 6 (lowest) open = E2 (40), fret 3 = G2 (43)
        assert guitar.fret_to_midi(6, 0) == 40
        assert guitar.fret_to_midi(6, 3) == 43
        # String 1 (highest) open = E4 (64), fret 3 = G4 (67)
        assert guitar.fret_to_midi(1, 0) == 64
        assert guitar.fret_to_midi(1, 3) == 67

    def test_capo_transposition(self) -> None:
        capo2 = TuningSpec.guitar_standard(capo=2)
        assert capo2.effective_open_midi_pitches == (42, 47, 52, 57, 61, 66)
        assert capo2.fret_to_midi(6, 0) == 42  # F#2
        assert capo2.fret_to_midi(1, 3) == 69  # A4 (64 + 2 + 3)

    def test_invalid_capo_rejected(self) -> None:
        with pytest.raises(ValidationError):
            TuningSpec.guitar_standard(capo=-1)
        with pytest.raises(ValidationError):
            TuningSpec.guitar_standard(capo=13)

    def test_invalid_open_midi_rejected(self) -> None:
        with pytest.raises(ValidationError):
            TuningSpec(name="Bad Low", open_midi_pitches=(-1, 45, 50))
        with pytest.raises(ValidationError):
            TuningSpec(name="Bad High", open_midi_pitches=(40, 128))
        with pytest.raises(ValidationError):
            TuningSpec(name="Capo Overflow", open_midi_pitches=(120,), capo=10)

    def test_fret_to_midi_bounds_errors(self) -> None:
        mando = TuningSpec.mandolin_standard()
        with pytest.raises(InvalidTuningError):
            mando.fret_to_midi(0, 0)
        with pytest.raises(InvalidTuningError):
            mando.fret_to_midi(5, 0)
        with pytest.raises(UnplayablePitchError):
            mando.fret_to_midi(1, -1)
        with pytest.raises(UnplayablePitchError):
            mando.fret_to_midi(1, 60)  # 76 + 60 = 136 > 127

    def test_exception_hierarchy(self) -> None:
        assert issubclass(InvalidTuningError, TranspositionError)
        assert issubclass(UnplayablePitchError, TranspositionError)


class TestScoreAndOutputModels:
    """Tests for immutability, extra-field rejection, and model validators."""

    def test_transpose_config_validation(self) -> None:
        cfg = TransposeConfig()
        assert cfg.octave_mode == "phrase_aware"
        assert cfg.max_fret == 15
        assert cfg.preferred_max_fret == 7

        with pytest.raises(ValidationError):
            TransposeConfig(max_fret=4)
        assert TransposeConfig(max_fret=5, preferred_max_fret=3).max_fret == 5
        with pytest.raises(ValidationError):
            TransposeConfig(max_fret=21)
        with pytest.raises(ValidationError):
            TransposeConfig(max_fret=10, preferred_max_fret=12)
        with pytest.raises(ValidationError):
            TransposeConfig(max_chord_stretch=1)
        with pytest.raises(ValidationError):
            TransposeConfig(max_chord_stretch=8)
        with pytest.raises(ValidationError):
            TransposeConfig(unknown_field=True)  # type: ignore[call-arg]

    def test_note_and_chord_event_validation(self) -> None:
        note = NoteEvent(midi_pitch=60, duration_beats=1.0, source_string=5, source_fret=3)
        event = ChordEvent(offset_beats=0.0, duration_beats=1.0, notes=(note,))
        assert not event.is_rest

        # Immutability check
        with pytest.raises(ValidationError):
            note.midi_pitch = 62  # type: ignore[misc]

        # Rest validation
        rest = ChordEvent(offset_beats=1.0, duration_beats=1.0, notes=(), is_rest=True)
        assert rest.is_rest

        with pytest.raises(ValidationError):
            ChordEvent(offset_beats=0.0, duration_beats=1.0, notes=(), is_rest=False)
        with pytest.raises(ValidationError):
            ChordEvent(offset_beats=0.0, duration_beats=1.0, notes=(note,), is_rest=True)

        # Invalid MIDI pitch
        with pytest.raises(ValidationError):
            NoteEvent(midi_pitch=128, duration_beats=1.0)
        with pytest.raises(ValidationError):
            NoteEvent(midi_pitch=60, duration_beats=0.0)

    def test_mandolin_placement_validation(self) -> None:
        p = MandolinPlacement(course=4, fret=0, midi_pitch=55, octave_shift_applied=12)
        assert p.course == 4

        with pytest.raises(ValidationError):
            MandolinPlacement(course=0, fret=0, midi_pitch=55, octave_shift_applied=0)
        with pytest.raises(ValidationError):
            MandolinPlacement(course=5, fret=0, midi_pitch=55, octave_shift_applied=0)
        with pytest.raises(ValidationError):
            MandolinPlacement(course=1, fret=21, midi_pitch=97, octave_shift_applied=0)
        with pytest.raises(ValidationError):
            MandolinPlacement(course=1, fret=0, midi_pitch=76, octave_shift_applied=7)

    def test_transposed_event_rejects_duplicate_courses(self) -> None:
        p1 = MandolinPlacement(course=3, fret=0, midi_pitch=62, octave_shift_applied=0)
        p2 = MandolinPlacement(course=3, fret=2, midi_pitch=64, octave_shift_applied=0)
        with pytest.raises(ValidationError, match="Duplicate mandolin course"):
            TransposedEvent(
                offset_beats=0.0,
                duration_beats=1.0,
                placements=(p1, p2),
                original_midi_pitches=(62, 64),
            )

    def test_full_score_ir_and_transposed_score_construction(self) -> None:
        note = NoteEvent(midi_pitch=55, duration_beats=1.0)
        measure = Measure(
            number=1,
            time_signature=(4, 4),
            tempo_bpm=120.0,
            events=(ChordEvent(offset_beats=0.0, duration_beats=1.0, notes=(note,)),),
        )
        assert measure.beats_per_measure == 4.0

        score = ScoreIR(
            title="Test Tune",
            artist="Traditional",
            source_tuning=TuningSpec.guitar_standard(),
            measures=(measure,),
        )
        assert score.title == "Test Tune"

        t_event = TransposedEvent(
            offset_beats=0.0,
            duration_beats=1.0,
            placements=(MandolinPlacement(course=4, fret=0, midi_pitch=55, octave_shift_applied=0),),
            original_midi_pitches=(55,),
        )
        t_score = TransposedScore(
            title=score.title,
            artist=score.artist,
            target_tuning=TuningSpec.mandolin_standard(),
            config=TransposeConfig(),
            measures=(TransposedMeasure(number=1, time_signature=(4, 4), events=(t_event,)),),
        )
        assert len(t_score.measures) == 1
