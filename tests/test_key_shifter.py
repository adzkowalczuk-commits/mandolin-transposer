"""Unit tests for Phase 5 mandolin-friendly key detection and key shifter."""

from __future__ import annotations

from backend.engine.key_shifter import shift_score_key, transpose_chord_symbol
from backend.engine.pipeline import transpose_score
from backend.models.score_ir import (
    ChordEvent,
    Measure,
    NoteEvent,
    ScoreIR,
    TransposeConfig,
    TuningSpec,
)


def _build_eb_major_score() -> ScoreIR:
    """Create a score clearly in Eb major with Eb, Ab, Bb7, and Eb/G chord symbols."""
    # Eb4=63, G4=67, Bb4=70, Ab4=68, F4=65, Eb5=75
    m1 = Measure(
        number=1,
        time_signature=(4, 4),
        events=(
            ChordEvent(
                offset_beats=0.0,
                duration_beats=1.0,
                chord_symbol="Eb",
                notes=(
                    NoteEvent(midi_pitch=63, duration_beats=1.0),
                    NoteEvent(midi_pitch=67, duration_beats=1.0),
                    NoteEvent(midi_pitch=70, duration_beats=1.0),
                ),
            ),
            ChordEvent(
                offset_beats=1.0,
                duration_beats=1.0,
                chord_symbol="Ab",
                notes=(
                    NoteEvent(midi_pitch=68, duration_beats=1.0),
                    NoteEvent(midi_pitch=72, duration_beats=1.0),
                    NoteEvent(midi_pitch=75, duration_beats=1.0),
                ),
            ),
            ChordEvent(
                offset_beats=2.0,
                duration_beats=1.0,
                chord_symbol="Bb7",
                notes=(
                    NoteEvent(midi_pitch=70, duration_beats=1.0),
                    NoteEvent(midi_pitch=65, duration_beats=1.0),
                    NoteEvent(midi_pitch=68, duration_beats=1.0),
                ),
            ),
            ChordEvent(
                offset_beats=3.0,
                duration_beats=1.0,
                chord_symbol="Eb/G",
                notes=(
                    NoteEvent(midi_pitch=67, duration_beats=1.0),
                    NoteEvent(midi_pitch=70, duration_beats=1.0),
                    NoteEvent(midi_pitch=75, duration_beats=1.0),
                ),
            ),
        ),
    )
    return ScoreIR(
        title="Eb Folk Tune",
        source_tuning=TuningSpec.guitar_standard(),
        measures=(m1,),
    )


def _build_g_major_score() -> ScoreIR:
    """Create a score already in open-mandolin G major."""
    # G3=55, A3=57, B3=59, C4=60, D4=62, E4=64, F#4=66, G4=67
    pitches = [55, 57, 59, 60, 62, 64, 66, 67]
    m1 = Measure(
        number=1,
        time_signature=(4, 4),
        events=tuple(
            ChordEvent(
                offset_beats=idx * 0.5,
                duration_beats=0.5,
                notes=(NoteEvent(midi_pitch=p, duration_beats=0.5),),
            )
            for idx, p in enumerate(pitches)
        ),
    )
    return ScoreIR(
        title="G Major Reel",
        source_tuning=TuningSpec.guitar_standard(),
        measures=(m1,),
    )


class TestKeyShifter:
    """Tests for auto_open_key, chord symbol transposition, and manual semitone_shift."""

    def test_eb_major_auto_shifts_minus_one_to_d_major_with_chord_symbols(self) -> None:
        score = _build_eb_major_score()
        cfg = TransposeConfig(auto_open_key=True, max_key_shift_semitones=2)
        res = shift_score_key(score, cfg)

        assert res.applied_semitone_shift == -1
        assert res.detected_key_before == "Eb major"
        assert res.effective_key_after == "D major"
        assert len(res.warnings) == 1
        assert "Eb major -> D major" in res.warnings[0]

        symbols = [ev.chord_symbol for ev in res.score.measures[0].events]
        assert symbols == ["D", "G", "A7", "D/F#"]

        # End-to-end pipeline metadata check
        transposed = transpose_score(score, cfg)
        assert transposed.applied_semitone_shift == -1
        assert transposed.detected_key_before == "Eb major"
        assert transposed.effective_key_after == "D major"

    def test_g_major_song_stays_at_zero_shift(self) -> None:
        score = _build_g_major_score()
        cfg = TransposeConfig(auto_open_key=True, max_key_shift_semitones=2)
        res = shift_score_key(score, cfg)

        assert res.applied_semitone_shift == 0
        assert res.detected_key_before == "G major"
        assert res.effective_key_after == "G major"
        assert res.warnings == ()

    def test_manual_semitone_shift_overrides_auto_open_key(self) -> None:
        score = _build_g_major_score()
        cfg = TransposeConfig(auto_open_key=True, semitone_shift=2)
        res = shift_score_key(score, cfg)

        assert res.applied_semitone_shift == 2
        assert res.detected_key_before == "G major"
        assert res.effective_key_after == "A major"
        # First note G3 (55) + 2 -> A3 (57)
        assert res.score.measures[0].events[0].notes[0].midi_pitch == 57

    def test_transpose_chord_symbol_handles_accidentals_and_slash_chords(self) -> None:
        assert transpose_chord_symbol("Eb", -1, use_flats=False) == "D"
        assert transpose_chord_symbol("Ab", -1, use_flats=False) == "G"
        assert transpose_chord_symbol("Bb7", -1, use_flats=False) == "A7"
        assert transpose_chord_symbol("Eb/G", -1, use_flats=False) == "D/F#"
        assert transpose_chord_symbol("G", 1, use_flats=True) == "Ab"
