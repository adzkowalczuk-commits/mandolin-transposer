"""Unit tests for Phase 3D dual-staff Mandolin MusicXML 4.0 exporter."""

from __future__ import annotations

import xml.etree.ElementTree as ET

from music21 import converter, harmony

from backend.engine.pipeline import transpose_score
from backend.exporters.musicxml_mando import export_musicxml_mandolin
from tests.test_pipeline import build_folk_progression_score


class TestMusicXMLMandolinExporter:
    """Tests for dual-staff MusicXML structure, tuning metadata, TAB tags, and round-trip parsing."""

    def test_exports_valid_dual_staff_mandolin_musicxml(self) -> None:
        score = build_folk_progression_score()
        transposed = transpose_score(score)
        xml_str = export_musicxml_mandolin(transposed)

        root = ET.fromstring(xml_str)
        assert root.tag == "score-partwise"
        assert root.attrib["version"] == "4.0"

        # Verify title and part name
        assert root.findtext(".//work/work-title") == "Bluegrass Porch Progression"
        assert root.findtext(".//part-list/score-part/part-name") == "Mandolin"

        # Verify dual staves (treble + 4-line TAB)
        assert root.findtext(".//attributes/staves") == "2"
        assert root.findtext(".//attributes/staff-details[@number='2']/staff-lines") == "4"

        # Verify G3-D4-A4-E5 staff-tuning lines
        tunings = root.findall(".//attributes/staff-details[@number='2']/staff-tuning")
        assert len(tunings) == 4
        tuning_specs = [
            (int(t.attrib["line"]), t.findtext("tuning-step"), int(t.findtext("tuning-octave") or "0"))
            for t in tunings
        ]
        assert tuning_specs == [
            (1, "G", 3),
            (2, "D", 4),
            (3, "A", 4),
            (4, "E", 5),
        ]

        # Verify TAB technical <string> and <fret> tags on Staff 2 match the first G chord [0, 0, 2, 3]
        first_measure = root.find(".//part/measure[@number='1']")
        assert first_measure is not None
        tab_notes = [
            n
            for n in first_measure.findall("note")
            if n.findtext("staff") == "2" and n.find("rest") is None
        ]
        first_chord_pairs = [
            (
                int(n.findtext(".//technical/string") or "0"),
                int(n.findtext(".//technical/fret") or "-1"),
            )
            for n in tab_notes[:4]
        ]
        assert first_chord_pairs == [(4, 0), (3, 0), (2, 2), (1, 3)]

        # Verify chord harmony symbols were emitted
        harmonies = [h.find("kind").attrib["text"] for h in first_measure.findall("harmony") if h.find("kind") is not None]
        assert harmonies == ["G", "C"]

    def test_exported_musicxml_round_trips_through_music21(self) -> None:
        score = build_folk_progression_score()
        transposed = transpose_score(score)
        xml_str = export_musicxml_mandolin(transposed)

        parsed = converter.parseData(xml_str, format="musicxml")
        assert parsed is not None
        pitches = [
            int(round(p.midi))
            for el in parsed.recurse().notes
            if not isinstance(el, harmony.ChordSymbol)
            for p in el.pitches
        ]
        assert len(pitches) > 0
        # Every sounded note in the exported mandolin MusicXML must be within valid mandolin range [55, 91]
        assert min(pitches) >= 55
        assert max(pitches) <= 91
