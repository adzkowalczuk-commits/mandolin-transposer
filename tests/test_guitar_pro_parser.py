"""Unit tests for Phase 3B Guitar Pro (.gp3/.gp4/.gp5) parser."""

from __future__ import annotations

import io

import guitarpro
import pytest

from backend.engine.pipeline import transpose_to_ascii
from backend.parsers.guitar_pro import (
    GuitarProParseError,
    inspect_guitar_pro,
    parse_guitar_pro,
)


def _build_sample_gp5_bytes() -> bytes:
    """Synthesize a valid two-track (Guitar + Drums) .gp5 binary in memory."""
    song = guitarpro.models.Song()
    song.title = "Mountain Reel"
    song.artist = "Test Picker"
    song.tempo = 120

    # Track 0: 6-string acoustic guitar with capo 2
    guitar_track = song.tracks[0]
    guitar_track.name = "Acoustic Guitar"
    guitar_track.offset = 2  # Capo 2

    measure = guitar_track.measures[0]
    voice = measure.voices[0]
    voice.beats.clear()

    # Beat 1: Open G chord shape with chord symbol "G"
    b1 = guitarpro.models.Beat(voice, duration=guitarpro.models.Duration(value=2))
    b1.status = guitarpro.models.BeatStatus.normal
    b1.effect.chord = guitarpro.models.Chord(
        length=6,
        name="G",
        firstFret=1,
        strings=[3, 0, 0, 0, 2, 3],
    )
    for string_num, fret in [(6, 3), (5, 2), (4, 0), (3, 0), (2, 0), (1, 3)]:
        b1.notes.append(
            guitarpro.models.Note(
                b1,
                value=fret,
                string=string_num,
                type=guitarpro.models.NoteType.normal,
            )
        )
    voice.beats.append(b1)

    # Beat 2: Single note with hammer-on effect
    b2 = guitarpro.models.Beat(voice, duration=guitarpro.models.Duration(value=4))
    b2.status = guitarpro.models.BeatStatus.normal
    n_hammer = guitarpro.models.Note(
        b2,
        value=2,
        string=4,
        type=guitarpro.models.NoteType.normal,
    )
    n_hammer.effect.hammer = True
    b2.notes.append(n_hammer)
    voice.beats.append(b2)

    # Beat 3: Rest
    b3 = guitarpro.models.Beat(voice, duration=guitarpro.models.Duration(value=4))
    b3.status = guitarpro.models.BeatStatus.rest
    voice.beats.append(b3)

    # Track 1: Percussion track (should be skipped by auto-selection)
    drum_track = guitarpro.models.Track(song, number=2, name="Drums")
    drum_track.isPercussionTrack = True
    song.tracks.append(drum_track)

    buf = io.BytesIO()
    guitarpro.write(song, buf, version=(5, 1, 0))
    return buf.getvalue()


class TestGuitarProParser:
    """Tests for Guitar Pro track inspection, parsing, capo math, and error handling."""

    def test_inspect_lists_tracks_and_metadata(self) -> None:
        gp5_bytes = _build_sample_gp5_bytes()
        title, artist, tracks = inspect_guitar_pro(gp5_bytes)

        assert title == "Mountain Reel"
        assert artist == "Test Picker"
        assert len(tracks) == 2
        assert tracks[0].name == "Acoustic Guitar"
        assert tracks[0].string_count == 6
        assert tracks[0].capo == 2
        assert tracks[0].is_percussion is False
        assert tracks[1].is_percussion is True

    def test_parses_guitar_track_capo_chords_and_techniques(self) -> None:
        gp5_bytes = _build_sample_gp5_bytes()
        score = parse_guitar_pro(gp5_bytes)

        assert score.title == "Mountain Reel"
        assert score.artist == "Test Picker"
        assert score.source_tuning.capo == 2
        assert score.source_tuning.open_midi_pitches == (40, 45, 50, 55, 59, 64)
        assert len(score.measures) == 1

        events = score.measures[0].events
        assert len(events) == 3
        assert events[0].chord_symbol == "G"
        assert events[0].duration_beats == 2.0
        assert len(events[0].notes) == 6
        # Low E (40) + capo (2) + fret (3) = 45
        assert min(n.midi_pitch for n in events[0].notes) == 45

        assert events[1].notes[0].technique == "hammer_on"
        assert events[1].notes[0].source_string == 4
        assert events[1].notes[0].source_fret == 2
        assert events[2].is_rest is True

    def test_parsed_gp5_transposes_through_pipeline(self) -> None:
        gp5_bytes = _build_sample_gp5_bytes()
        score = parse_guitar_pro(gp5_bytes)
        transposed, ascii_tab = transpose_to_ascii(score)

        assert transposed.measures[0].events[0].used_dictionary_voicing is True
        assert "E|" in ascii_tab

    def test_selecting_percussion_or_out_of_bounds_track_raises(self) -> None:
        gp5_bytes = _build_sample_gp5_bytes()
        with pytest.raises(GuitarProParseError, match="percussion"):
            parse_guitar_pro(gp5_bytes, track_index=1)
        with pytest.raises(GuitarProParseError, match="out of bounds"):
            parse_guitar_pro(gp5_bytes, track_index=9)

    def test_corrupt_or_empty_bytes_raise_error(self) -> None:
        with pytest.raises(GuitarProParseError):
            parse_guitar_pro(b"")
        with pytest.raises(GuitarProParseError):
            parse_guitar_pro(b"not a valid guitar pro file")
