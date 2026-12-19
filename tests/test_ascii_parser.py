"""Unit tests for Phase 3A 6-string ASCII guitar TAB parser."""

from __future__ import annotations

import pytest

from backend.engine.pipeline import transpose_to_ascii
from backend.models.score_ir import TuningSpec
from backend.parsers.ascii_tab import TabParseError, parse_ascii_guitar_tab

SAMPLE_FOLK_TAB = """\
Title: Wagon Wheel Snippet
Artist: Traditional
Capo: 2

   G     D     Em    C
e|-3-----2-----0-----0-|
B|-0-----3-----0-----1-|
G|-0-----2-----0-----0-|
D|-0-----0-----2-----2-|
A|-2-----------2-----3-|
E|-3-----------0-------|
"""

SAMPLE_DOUBLE_DIGIT_AND_TECHNIQUE_TAB = """\
e|---------10-12h14-15-|
B|------10-------------|
G|-7/9-----------------|
D|---------------------|
A|---------------------|
E|---------------------|
"""


class TestAsciiGuitarTabParser:
    """Verification of ASCII TAB parsing, chord alignment, tuning detection, and errors."""

    def test_parses_metadata_capo_and_chords(self) -> None:
        score = parse_ascii_guitar_tab(SAMPLE_FOLK_TAB)
        assert score.title == "Wagon Wheel Snippet"
        assert score.artist == "Traditional"
        assert score.source_tuning.capo == 2
        assert len(score.measures) == 1

        events = score.measures[0].events
        assert len(events) == 4
        assert [ev.chord_symbol for ev in events] == ["G", "D", "Em", "C"]
        # First chord G has 6 notes; with capo 2, low E string fret 3 = 40 + 2 + 3 = 45 (A2)
        assert len(events[0].notes) == 6
        assert min(n.midi_pitch for n in events[0].notes) == 45

    def test_parses_double_digit_frets_and_techniques(self) -> None:
        score = parse_ascii_guitar_tab(SAMPLE_DOUBLE_DIGIT_AND_TECHNIQUE_TAB)
        events = score.measures[0].events
        frets = [ev.notes[0].source_fret for ev in events]
        techniques = [ev.notes[0].technique for ev in events]

        assert frets == [7, 9, 10, 10, 12, 14, 15]
        assert techniques[1] == "slide"
        assert techniques[5] == "hammer_on"

    def test_detects_drop_d_tuning_from_string_labels(self) -> None:
        drop_d_tab = """\
e|---------|
B|---------|
G|---------|
D|-0-2-3-5-|
A|-0-------|
D|-0-------|
"""
        score = parse_ascii_guitar_tab(drop_d_tab)
        assert score.source_tuning == TuningSpec.guitar_drop_d()
        # Open low D string = MIDI 38
        assert min(n.midi_pitch for n in score.measures[0].events[0].notes) == 38

    def test_parses_multi_measure_and_rest_measure(self) -> None:
        multi = """\
e|-0-2-3-5-|---------|
B|---------|---------|
G|---------|---------|
D|---------|---------|
A|---------|---------|
E|---------|---------|
"""
        score = parse_ascii_guitar_tab(multi)
        assert len(score.measures) == 2
        assert len(score.measures[0].events) == 4
        assert score.measures[1].events[0].is_rest is True

    def test_parsed_ascii_tab_flows_through_phase2_pipeline(self) -> None:
        score = parse_ascii_guitar_tab(SAMPLE_FOLK_TAB)
        transposed, mando_ascii = transpose_to_ascii(score)
        assert len(transposed.measures) == 1
        assert "E|" in mando_ascii
        assert "G|" in mando_ascii

    def test_invalid_or_empty_tab_raises_tab_parse_error(self) -> None:
        with pytest.raises(TabParseError):
            parse_ascii_guitar_tab("")
        with pytest.raises(TabParseError):
            parse_ascii_guitar_tab("Just some plain lyrics with no TAB lines.")
