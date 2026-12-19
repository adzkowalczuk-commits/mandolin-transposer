"""Phase 3D: Dual-staff Mandolin MusicXML 4.0 exporter.

Renders a ``TransposedScore`` into a valid MusicXML 4.0 ``score-partwise``
document containing two synchronized staves:
  - Staff 1: Standard treble notation (with chord symbols)
  - Staff 2: 4-line Mandolin TAB (G3-D4-A4-E5) with explicit ``<string>`` and ``<fret>`` tags
"""

from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from typing import Optional

from backend.models.score_ir import (
    MandolinPlacement,
    TransposedEvent,
    TransposedMeasure,
    TransposedScore,
)

_DIVISIONS: int = 480  # Ticks per quarter note

# Pitch class (0..11) -> (step, alter)
_PC_TO_STEP_ALTER: tuple[tuple[str, int], ...] = (
    ("C", 0),
    ("C", 1),
    ("D", 0),
    ("D", 1),
    ("E", 0),
    ("F", 0),
    ("F", 1),
    ("G", 0),
    ("G", 1),
    ("A", 0),
    ("B", -1),
    ("B", 0),
)

# Common quarter-length durations mapped to (note_type, dotted)
_DURATION_TABLE: tuple[tuple[float, str, bool], ...] = (
    (4.0, "whole", False),
    (3.0, "half", True),
    (2.0, "half", False),
    (1.5, "quarter", True),
    (1.0, "quarter", False),
    (0.75, "eighth", True),
    (0.5, "eighth", False),
    (0.375, "16th", True),
    (0.25, "16th", False),
    (0.125, "32nd", False),
)

_CHORD_PARSE_RE = re.compile(r"^([A-G])([#b]?)(.*)$")


def _midi_to_pitch_parts(midi_pitch: int) -> tuple[str, int, int]:
    """Convert a MIDI pitch (0..127) to ``(step, alter, octave)``."""
    step, alter = _PC_TO_STEP_ALTER[midi_pitch % 12]
    octave = (midi_pitch // 12) - 1
    return step, alter, octave


def _duration_to_type_and_dot(duration_beats: float) -> tuple[str, bool]:
    """Map a duration in quarter-note beats to the nearest MusicXML ``(type, is_dotted)``."""
    best = min(_DURATION_TABLE, key=lambda entry: abs(entry[0] - duration_beats))
    return best[1], best[2]


def _beats_to_ticks(beats: float) -> int:
    """Convert quarter-note beats into positive integer MusicXML duration ticks."""
    return max(1, int(round(beats * _DIVISIONS)))


def _append_harmony(measure_el: ET.Element, chord_symbol: str) -> None:
    """Append a MusicXML ``<harmony>`` element for ``chord_symbol``."""
    cleaned = chord_symbol.strip()
    if not cleaned:
        return
    base = cleaned.split("_")[0].split("/")[0]
    m = _CHORD_PARSE_RE.match(base)
    if not m:
        return

    step, accidental, suffix = m.group(1), m.group(2), m.group(3)
    alter = 1 if accidental == "#" else (-1 if accidental == "b" else 0)

    harmony_el = ET.SubElement(measure_el, "harmony")
    root_el = ET.SubElement(harmony_el, "root")
    ET.SubElement(root_el, "root-step").text = step
    if alter != 0:
        ET.SubElement(root_el, "root-alter").text = str(alter)

    if suffix.startswith("m7"):
        kind_val = "minor-seventh"
    elif suffix.startswith("maj7"):
        kind_val = "major-seventh"
    elif suffix.startswith("m") and not suffix.startswith("maj"):
        kind_val = "minor"
    elif suffix.startswith("7"):
        kind_val = "dominant"
    elif suffix.startswith("dim"):
        kind_val = "diminished"
    elif suffix.startswith("aug"):
        kind_val = "augmented"
    elif suffix.startswith("sus4"):
        kind_val = "suspended-fourth"
    elif suffix.startswith("sus2"):
        kind_val = "suspended-second"
    else:
        kind_val = "major"

    kind_el = ET.SubElement(harmony_el, "kind", text=cleaned)
    kind_el.text = kind_val


def _append_rest(
    measure_el: ET.Element,
    ticks: int,
    voice: int,
    staff: int,
) -> None:
    """Append a ``<note><rest/>...</note>`` element to ``measure_el``."""
    note_el = ET.SubElement(measure_el, "note")
    ET.SubElement(note_el, "rest")
    ET.SubElement(note_el, "duration").text = str(ticks)
    ET.SubElement(note_el, "voice").text = str(voice)
    note_type, dotted = _duration_to_type_and_dot(ticks / _DIVISIONS)
    ET.SubElement(note_el, "type").text = note_type
    if dotted:
        ET.SubElement(note_el, "dot")
    ET.SubElement(note_el, "staff").text = str(staff)


def _append_pitched_note(
    measure_el: ET.Element,
    placement: MandolinPlacement,
    ticks: int,
    voice: int,
    staff: int,
    *,
    is_chord_member: bool,
    include_tab_technical: bool,
) -> None:
    """Append a pitched ``<note>`` element for either Staff 1 (treble) or Staff 2 (TAB)."""
    note_el = ET.SubElement(measure_el, "note")
    if is_chord_member:
        ET.SubElement(note_el, "chord")

    step, alter, octave = _midi_to_pitch_parts(placement.midi_pitch)
    pitch_el = ET.SubElement(note_el, "pitch")
    ET.SubElement(pitch_el, "step").text = step
    if alter != 0:
        ET.SubElement(pitch_el, "alter").text = str(alter)
    ET.SubElement(pitch_el, "octave").text = str(octave)

    ET.SubElement(note_el, "duration").text = str(ticks)
    ET.SubElement(note_el, "voice").text = str(voice)
    note_type, dotted = _duration_to_type_and_dot(ticks / _DIVISIONS)
    ET.SubElement(note_el, "type").text = note_type
    if dotted:
        ET.SubElement(note_el, "dot")
    ET.SubElement(note_el, "staff").text = str(staff)

    if include_tab_technical:
        notations_el = ET.SubElement(note_el, "notations")
        tech_el = ET.SubElement(notations_el, "technical")
        ET.SubElement(tech_el, "string").text = str(placement.course)
        ET.SubElement(tech_el, "fret").text = str(placement.fret)
        if placement.technique == "hammer_on":
            ET.SubElement(tech_el, "hammer-on", type="start").text = "H"
        elif placement.technique == "pull_off":
            ET.SubElement(tech_el, "pull-off", type="start").text = "P"
        elif placement.technique == "bend":
            bend_el = ET.SubElement(tech_el, "bend")
            ET.SubElement(bend_el, "bend-alter").text = "1"


def _emit_staff_events(
    measure_el: ET.Element,
    events: tuple[TransposedEvent, ...],
    measure_ticks: int,
    *,
    voice: int,
    staff: int,
    include_harmony: bool,
    include_tab_technical: bool,
) -> int:
    """Emit all events and gap-filling rests for one staff of a measure.

    Returns the total duration ticks written on this staff.
    """
    cursor_ticks = 0
    sorted_events = sorted(events, key=lambda e: e.offset_beats)

    for ev in sorted_events:
        ev_start_ticks = int(round(ev.offset_beats * _DIVISIONS))
        if ev_start_ticks > cursor_ticks:
            gap_ticks = ev_start_ticks - cursor_ticks
            _append_rest(measure_el, gap_ticks, voice=voice, staff=staff)
            cursor_ticks += gap_ticks

        ev_ticks = _beats_to_ticks(ev.duration_beats)
        if include_harmony and ev.chord_symbol:
            _append_harmony(measure_el, ev.chord_symbol)

        if not ev.placements:
            _append_rest(measure_el, ev_ticks, voice=voice, staff=staff)
        else:
            for p_idx, placement in enumerate(ev.placements):
                _append_pitched_note(
                    measure_el,
                    placement,
                    ev_ticks,
                    voice=voice,
                    staff=staff,
                    is_chord_member=(p_idx > 0),
                    include_tab_technical=include_tab_technical,
                )
        cursor_ticks += ev_ticks

    if cursor_ticks < measure_ticks:
        _append_rest(measure_el, measure_ticks - cursor_ticks, voice=voice, staff=staff)
        cursor_ticks = measure_ticks

    return cursor_ticks


def _append_initial_attributes(
    measure_el: ET.Element,
    time_signature: tuple[int, int],
    score: TransposedScore,
) -> None:
    """Append MusicXML ``<attributes>`` configuring dual treble + 4-course mandolin TAB staves."""
    attrs = ET.SubElement(measure_el, "attributes")
    ET.SubElement(attrs, "divisions").text = str(_DIVISIONS)

    key_el = ET.SubElement(attrs, "key")
    ET.SubElement(key_el, "fifths").text = "0"

    time_el = ET.SubElement(attrs, "time")
    ET.SubElement(time_el, "beats").text = str(time_signature[0])
    ET.SubElement(time_el, "beat-type").text = str(time_signature[1])

    ET.SubElement(attrs, "staves").text = "2"

    clef1 = ET.SubElement(attrs, "clef", number="1")
    ET.SubElement(clef1, "sign").text = "G"
    ET.SubElement(clef1, "line").text = "2"

    clef2 = ET.SubElement(attrs, "clef", number="2")
    ET.SubElement(clef2, "sign").text = "TAB"
    ET.SubElement(clef2, "line").text = "5"

    # Staff 2: 4-line mandolin TAB tuning (line 1 = lowest G3 .. line 4 = highest E5)
    staff_details = ET.SubElement(attrs, "staff-details", number="2")
    effective_pitches = score.target_tuning.effective_open_midi_pitches
    ET.SubElement(staff_details, "staff-lines").text = str(len(effective_pitches))
    for line_num, midi_pitch in enumerate(effective_pitches, start=1):
        step, alter, octave = _midi_to_pitch_parts(midi_pitch)
        tuning_el = ET.SubElement(staff_details, "staff-tuning", line=str(line_num))
        ET.SubElement(tuning_el, "tuning-step").text = step
        if alter != 0:
            ET.SubElement(tuning_el, "tuning-alter").text = str(alter)
        ET.SubElement(tuning_el, "tuning-octave").text = str(octave)


def export_musicxml_mandolin(score: TransposedScore) -> str:
    """Render a ``TransposedScore`` into a dual-staff Mandolin MusicXML 4.0 document.

    Args:
        score: Output model produced by the mandolin transposition pipeline.

    Returns:
        UTF-8 XML string conforming to MusicXML 4.0 ``score-partwise``.
    """
    root = ET.Element("score-partwise", version="4.0")

    work = ET.SubElement(root, "work")
    ET.SubElement(work, "work-title").text = score.title

    identification = ET.SubElement(root, "identification")
    if score.artist:
        creator = ET.SubElement(identification, "creator", type="composer")
        creator.text = score.artist
    encoding = ET.SubElement(identification, "encoding")
    ET.SubElement(encoding, "software").text = "Guitar-to-8-String-Mandolin Transposer"

    part_list = ET.SubElement(root, "part-list")
    score_part = ET.SubElement(part_list, "score-part", id="P1")
    ET.SubElement(score_part, "part-name").text = "Mandolin"
    ET.SubElement(score_part, "part-abbreviation").text = "Mnd."
    score_inst = ET.SubElement(score_part, "score-instrument", id="P1-I1")
    ET.SubElement(score_inst, "instrument-name").text = "Mandolin"
    midi_inst = ET.SubElement(score_part, "midi-instrument", id="P1-I1")
    ET.SubElement(midi_inst, "midi-channel").text = "1"
    ET.SubElement(midi_inst, "midi-program").text = "26"

    part_el = ET.SubElement(root, "part", id="P1")
    prev_ts: Optional[tuple[int, int]] = None

    for idx, measure in enumerate(score.measures):
        measure_el = ET.SubElement(part_el, "measure", number=str(measure.number))
        if idx == 0:
            _append_initial_attributes(measure_el, measure.time_signature, score)
        elif measure.time_signature != prev_ts:
            attrs = ET.SubElement(measure_el, "attributes")
            time_el = ET.SubElement(attrs, "time")
            ET.SubElement(time_el, "beats").text = str(measure.time_signature[0])
            ET.SubElement(time_el, "beat-type").text = str(measure.time_signature[1])
        prev_ts = measure.time_signature

        beats_per_measure = measure.time_signature[0] * (4.0 / measure.time_signature[1])
        measure_ticks = _beats_to_ticks(beats_per_measure)

        # Staff 1: Standard treble notation + chord symbols
        staff1_ticks = _emit_staff_events(
            measure_el,
            measure.events,
            measure_ticks,
            voice=1,
            staff=1,
            include_harmony=True,
            include_tab_technical=False,
        )

        # Synchronize back to start of measure for Staff 2
        backup_el = ET.SubElement(measure_el, "backup")
        ET.SubElement(backup_el, "duration").text = str(staff1_ticks)

        # Staff 2: 4-line Mandolin TAB with explicit <string> and <fret>
        _emit_staff_events(
            measure_el,
            measure.events,
            measure_ticks,
            voice=2,
            staff=2,
            include_harmony=False,
            include_tab_technical=True,
        )

    ET.indent(root, space="  ")
    xml_body = ET.tostring(root, encoding="unicode")
    header = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" '
        '"http://www.musicxml.org/dtds/partwise.dtd">\n'
    )
    return header + xml_body + "\n"
