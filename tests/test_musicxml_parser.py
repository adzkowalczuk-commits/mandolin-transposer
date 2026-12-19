"""Unit tests for Phase 3C MusicXML and MIDI parser."""

from __future__ import annotations

import tempfile
from pathlib import Path

import pytest
from music21 import chord as m21_chord
from music21 import harmony as m21_harmony
from music21 import instrument as m21_instrument
from music21 import metadata as m21_metadata
from music21 import meter as m21_meter
from music21 import note as m21_note
from music21 import stream as m21_stream
from music21 import tempo as m21_tempo

from backend.engine.pipeline import transpose_to_ascii
from backend.parsers.musicxml_midi import (
    MusicXMLMidiParseError,
    inspect_musicxml_midi,
    parse_musicxml_midi,
)


def _build_sample_m21_score() -> m21_stream.Score:
    """Create a 2-measure guitar MusicXML/MIDI test score in memory."""
    score = m21_stream.Score()
    score.insert(0, m21_metadata.Metadata(title="Cripple Creek Study", composer="Traditional"))

    part = m21_stream.Part()
    part.partName = "Acoustic Guitar"
    part.insert(0, m21_instrument.AcousticGuitar())

    m1 = m21_stream.Measure(number=1)
    m1.insert(0, m21_meter.TimeSignature("4/4"))
    m1.insert(0, m21_tempo.MetronomeMark(number=116))
    m1.insert(0.0, m21_harmony.ChordSymbol("G"))
    m1.insert(0.0, m21_chord.Chord(["G2", "B2", "D3", "G3", "B3", "G4"], quarterLength=2.0))
    m1.insert(2.0, m21_harmony.ChordSymbol("C"))
    m1.insert(2.0, m21_chord.Chord(["C3", "E3", "G3", "C4", "E4"], quarterLength=2.0))
    part.append(m1)

    m2 = m21_stream.Measure(number=2)
    m2.insert(0.0, m21_note.Note("G3", quarterLength=1.0))
    m2.insert(1.0, m21_note.Note("A3", quarterLength=1.0))
    m2.insert(2.0, m21_note.Note("B3", quarterLength=1.0))
    m2.insert(3.0, m21_note.Rest(quarterLength=1.0))
    part.append(m2)

    score.insert(0, part)
    return score


class TestMusicXMLMidiParser:
    """Tests for MusicXML and MIDI inspection, parsing, and pipeline integration."""

    def test_parses_musicxml_with_chords_tempo_and_rests(self) -> None:
        m21_score = _build_sample_m21_score()
        with tempfile.TemporaryDirectory() as tmpdir:
            xml_path = Path(tmpdir) / "sample.musicxml"
            m21_score.write("musicxml", fp=str(xml_path))
            xml_bytes = xml_path.read_bytes()

        title, artist, parts = inspect_musicxml_midi(xml_bytes, filename="sample.musicxml")
        assert title == "Cripple Creek Study"
        assert artist == "Traditional"
        assert len(parts) == 1
        assert parts[0].name == "Acoustic Guitar"
        assert parts[0].is_percussion is False

        score_ir = parse_musicxml_midi(xml_bytes, filename="sample.musicxml")
        assert len(score_ir.measures) == 2
        assert score_ir.measures[0].tempo_bpm == 116.0
        assert score_ir.measures[0].events[0].chord_symbol == "G"
        assert len(score_ir.measures[0].events[0].notes) == 6
        assert score_ir.measures[0].events[1].chord_symbol == "C"
        assert score_ir.measures[1].events[-1].is_rest is True

        transposed, ascii_tab = transpose_to_ascii(score_ir)
        assert transposed.measures[0].events[0].used_dictionary_voicing is True
        assert "E|" in ascii_tab

    def test_parses_midi_file_into_measures_and_transposes(self) -> None:
        m21_score = _build_sample_m21_score()
        with tempfile.TemporaryDirectory() as tmpdir:
            mid_path = Path(tmpdir) / "sample.mid"
            m21_score.write("midi", fp=str(mid_path))
            mid_bytes = mid_path.read_bytes()

        score_ir = parse_musicxml_midi(mid_bytes, filename="sample.mid")
        assert len(score_ir.measures) >= 2
        # Verify pitches were extracted and can be transposed cleanly
        transposed, ascii_tab = transpose_to_ascii(score_ir)
        assert len(transposed.measures) >= 2
        assert "E|" in ascii_tab

    def test_invalid_or_empty_input_raises_error(self) -> None:
        with pytest.raises(MusicXMLMidiParseError):
            parse_musicxml_midi(b"", filename="empty.musicxml")
        with pytest.raises(MusicXMLMidiParseError):
            parse_musicxml_midi(b"<not-musicxml>", filename="bad.musicxml")
