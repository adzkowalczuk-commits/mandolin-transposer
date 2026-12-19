"""Unit tests for Phase 2A phrase-aware and note-level octave folding."""

from __future__ import annotations

from backend.engine.octave_folder import fold_score
from backend.models.score_ir import (
    ChordEvent,
    Measure,
    NoteEvent,
    ScoreIR,
    TransposeConfig,
    TuningSpec,
)


def _single_note_measure(number: int, pitches: list[int], start_offset: float = 0.0) -> Measure:
    events = tuple(
        ChordEvent(
            offset_beats=start_offset + idx * 1.0,
            duration_beats=1.0,
            notes=(NoteEvent(midi_pitch=p, duration_beats=1.0),),
        )
        for idx, p in enumerate(pitches)
    )
    return Measure(number=number, time_signature=(4, 4), events=events)


class TestOctaveFolder:
    """Verification of phrase-aware shifting, ceiling clamping, and segmentation."""

    def test_low_g_riff_shifts_uniformly_by_plus_12(self) -> None:
        # G2-A2-B2-D3 ([43, 45, 47, 50]) -> [55, 57, 59, 62]
        score = ScoreIR(
            title="Low G Riff",
            source_tuning=TuningSpec.guitar_standard(),
            measures=(_single_note_measure(1, [43, 45, 47, 50]),),
        )
        folded = fold_score(score, TransposeConfig())
        pitches = [ev.notes[0].folded_midi for ev in folded]
        shifts = [ev.notes[0].octave_shift_applied for ev in folded]

        assert pitches == [55, 57, 59, 62]
        assert shifts == [12, 12, 12, 12]
        assert all(ev.phrase_id == 0 for ev in folded)

    def test_low_e_riff_shifts_uniformly_by_plus_24(self) -> None:
        # E2-G2-A2-B2 ([40, 43, 45, 47]) -> [64, 67, 69, 71]
        score = ScoreIR(
            title="Low E Riff",
            source_tuning=TuningSpec.guitar_standard(),
            measures=(_single_note_measure(1, [40, 43, 45, 47]),),
        )
        folded = fold_score(score, TransposeConfig())
        pitches = [ev.notes[0].folded_midi for ev in folded]
        shifts = [ev.notes[0].octave_shift_applied for ev in folded]

        assert pitches == [64, 67, 69, 71]
        assert shifts == [24, 24, 24, 24]

    def test_high_outlier_clamped_without_shifting_normal_phrase(self) -> None:
        # Phrase starts at E2 (40) -> uniform_shift = +24.
        # Normal notes: 40 -> 64, 55 -> 79.
        # High outlier: 72 (C5) + 24 = 96 > ceiling (76 + 15 = 91) -> clamped by -12 -> 84.
        score = ScoreIR(
            title="High Outlier",
            source_tuning=TuningSpec.guitar_standard(),
            measures=(_single_note_measure(1, [40, 55, 72, 50]),),
        )
        cfg = TransposeConfig(max_fret=15)  # ceiling = 91
        folded = fold_score(score, cfg)
        pitches = [ev.notes[0].folded_midi for ev in folded]
        shifts = [ev.notes[0].octave_shift_applied for ev in folded]

        assert pitches == [64, 79, 84, 74]
        assert shifts == [24, 24, 12, 24]
        assert folded[2].warnings == (
            "Clamped high outlier note by -12 semitones after phrase shift",
        )
        assert folded[0].warnings == ()
        assert folded[1].warnings == ()
        assert folded[3].warnings == ()

    def test_phrase_segmentation_splits_on_rest_gap(self) -> None:
        # Phrase 1 in measure 1: E2 (40) at beat 0..1 -> +24 -> 64.
        # Explicit rest from beat 1..3 (gap = 2.0 >= phrase_rest_gap_beats=2.0).
        # Phrase 2 in measure 1: G3 (55) at beat 3..4 -> +0 -> 55 (not dragged up by +24).
        m1 = Measure(
            number=1,
            time_signature=(4, 4),
            events=(
                ChordEvent(
                    offset_beats=0.0,
                    duration_beats=1.0,
                    notes=(NoteEvent(midi_pitch=40, duration_beats=1.0),),
                ),
                ChordEvent(
                    offset_beats=1.0,
                    duration_beats=2.0,
                    notes=(),
                    is_rest=True,
                ),
                ChordEvent(
                    offset_beats=3.0,
                    duration_beats=1.0,
                    notes=(NoteEvent(midi_pitch=55, duration_beats=1.0),),
                ),
            ),
        )
        score = ScoreIR(
            title="Rest Split",
            source_tuning=TuningSpec.guitar_standard(),
            measures=(m1,),
        )
        folded = fold_score(score, TransposeConfig(phrase_rest_gap_beats=2.0))

        assert len(folded) == 3
        assert folded[0].phrase_id == 0
        assert folded[0].notes[0].folded_midi == 64
        assert folded[1].is_rest is True
        assert folded[1].phrase_id is None
        assert folded[2].phrase_id == 1
        assert folded[2].notes[0].folded_midi == 55
        assert folded[2].notes[0].octave_shift_applied == 0

    def test_phrase_segmentation_splits_chord_to_high_melody(self) -> None:
        # 6-string G chord (min=43) followed immediately by high melody (min=67).
        # Because ranges diverge by 24 >= 12 and cardinality switches (>2 vs 1),
        # melody starts a new phrase and stays at +0 instead of +12.
        g_chord = ChordEvent(
            offset_beats=0.0,
            duration_beats=2.0,
            chord_symbol="G",
            notes=tuple(
                NoteEvent(midi_pitch=p, duration_beats=2.0)
                for p in (43, 47, 50, 55, 59, 67)
            ),
        )
        melody_1 = ChordEvent(
            offset_beats=2.0,
            duration_beats=1.0,
            notes=(NoteEvent(midi_pitch=67, duration_beats=1.0),),
        )
        melody_2 = ChordEvent(
            offset_beats=3.0,
            duration_beats=1.0,
            notes=(NoteEvent(midi_pitch=69, duration_beats=1.0),),
        )
        score = ScoreIR(
            title="Chord to Melody",
            source_tuning=TuningSpec.guitar_standard(),
            measures=(Measure(number=1, events=(g_chord, melody_1, melody_2)),),
        )
        folded = fold_score(score, TransposeConfig())
        assert folded[0].phrase_id == 0
        assert folded[1].phrase_id == 1
        assert folded[2].phrase_id == 1
        assert folded[1].notes[0].folded_midi == 67
        assert folded[1].notes[0].octave_shift_applied == 0

    def test_note_level_mode_folds_independently(self) -> None:
        # E2 (40) -> +24 -> 64, while G3 (55) stays at 55 (+0).
        score = ScoreIR(
            title="Note Level",
            source_tuning=TuningSpec.guitar_standard(),
            measures=(_single_note_measure(1, [40, 55, 96]),),
        )
        cfg = TransposeConfig(octave_mode="note_level", max_fret=15)  # ceiling 91
        folded = fold_score(score, cfg)
        assert [ev.notes[0].folded_midi for ev in folded] == [64, 55, 84]
        assert [ev.notes[0].octave_shift_applied for ev in folded] == [24, 0, -12]

    def test_wide_two_octave_arpeggio_folds_bidirectionally_in_beginner_and_intermediate(
        self,
    ) -> None:
        # C3(48) -> G3(55) -> C4(60) -> E4(64) -> G4(67) -> C5(72) -> E5(76) -> C6(84)
        arpeggio = [48, 55, 60, 64, 67, 72, 76, 84]
        score = ScoreIR(
            title="Creep Arpeggio",
            source_tuning=TuningSpec.guitar_standard(),
            measures=(
                _single_note_measure(1, arpeggio[:4]),
                _single_note_measure(2, arpeggio[4:]),
            ),
        )
        # Beginner (note_level, max_fret=6): C3(48) folds +12 -> 60, C6(84) folds -12 -> 72
        beg_cfg = TransposeConfig.for_skill_level("beginner")
        beg_folded = fold_score(score, beg_cfg)
        beg_pitches = [ev.notes[0].folded_midi for ev in beg_folded]
        assert beg_pitches == [60, 55, 60, 64, 67, 72, 76, 72]
        assert beg_folded[0].notes[0].octave_shift_applied == 12
        assert beg_folded[-1].notes[0].octave_shift_applied == -12

        # Intermediate (phrase_aware, max_fret=12): phrase shifts +12 (min 48->60),
        # and C6(84)+12=96 > ceiling(88) clamps down cleanly by -12 -> 84.
        inter_cfg = TransposeConfig.for_skill_level("intermediate")
        inter_folded = fold_score(score, inter_cfg)
        inter_pitches = [ev.notes[0].folded_midi for ev in inter_folded]
        assert all(55 <= p <= 76 + inter_cfg.max_fret for p in inter_pitches)
        assert inter_pitches[0] == 60
        assert inter_pitches[-1] == 84

        # Dead-zone reachability test: C#4 (61) is unreachable when max_fret=5 (G3+6=61),
        # so it folds +12 to C#5 (73 = A4+4) with a clear warning instead of failing.
        dead_zone_score = ScoreIR(
            title="Dead Zone",
            source_tuning=TuningSpec.guitar_standard(),
            measures=(_single_note_measure(1, [61]),),
        )
        dz_folded = fold_score(
            dead_zone_score, TransposeConfig(octave_mode="phrase_aware", max_fret=5, preferred_max_fret=3)
        )
        assert dz_folded[0].notes[0].folded_midi == 73
        assert any("Folded out-of-range note" in w for w in dz_folded[0].warnings)
