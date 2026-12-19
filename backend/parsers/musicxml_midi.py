"""Phase 3C: MusicXML (.xml/.musicxml/.mxl) and MIDI (.mid/.midi) parser into ScoreIR.

Uses ``music21`` to inspect multi-part scores and convert a selected pitched part
(including chord symbols, time signatures, tempo marks, and fret/string metadata
when present) into a validated ``ScoreIR``.
"""

from __future__ import annotations

import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from music21 import chord as m21_chord
from music21 import converter
from music21 import harmony as m21_harmony
from music21 import instrument as m21_instrument
from music21 import meter as m21_meter
from music21 import note as m21_note
from music21 import stream as m21_stream
from music21 import tempo as m21_tempo

from backend.models.score_ir import (
    ChordEvent,
    Measure,
    NoteEvent,
    ScoreIR,
    TranspositionError,
    TuningSpec,
)

_SUPPORTED_SUFFIXES: frozenset[str] = frozenset({".xml", ".musicxml", ".mxl", ".mid", ".midi"})
_VALID_DENOMINATORS: frozenset[int] = frozenset({1, 2, 4, 8, 16, 32, 64})


class MusicXMLMidiParseError(TranspositionError):
    """Raised when a MusicXML or MIDI file cannot be parsed into a valid ScoreIR."""


@dataclass(frozen=True, slots=True)
class ScorePartInfo:
    """Metadata summary for a single part in a MusicXML or MIDI score."""

    index: int
    name: str
    instrument: Optional[str]
    is_percussion: bool
    measure_count: int


def _infer_suffix(source: bytes | Path | str, filename: Optional[str]) -> str:
    """Determine the appropriate file extension for music21 parsing."""
    if filename:
        ext = Path(filename).suffix.lower()
        if ext in _SUPPORTED_SUFFIXES:
            return ext
    if isinstance(source, (Path, str)):
        ext = Path(source).suffix.lower()
        if ext in _SUPPORTED_SUFFIXES:
            return ext
    if isinstance(source, (bytes, bytearray)):
        raw = bytes(source)
        if raw.startswith(b"MThd"):
            return ".mid"
        if raw.startswith(b"PK"):
            return ".mxl"
        if b"<score-partwise" in raw or b"<score-timewise" in raw or b"<?xml" in raw:
            return ".musicxml"
    return ".musicxml"


def _load_m21_score(
    source: bytes | Path | str,
    filename: Optional[str] = None,
) -> m21_stream.Score:
    """Load a MusicXML or MIDI file/bytes into a ``music21.stream.Score``."""
    try:
        if isinstance(source, (bytes, bytearray)):
            raw = bytes(source)
            if not raw:
                raise MusicXMLMidiParseError("MusicXML/MIDI input bytes are empty.")
            suffix = _infer_suffix(raw, filename)
            with tempfile.NamedTemporaryFile(suffix=suffix, delete=True) as tmp:
                tmp.write(raw)
                tmp.flush()
                parsed = converter.parse(tmp.name, forceSource=True)
        else:
            path = Path(source)
            if not path.is_file():
                raise MusicXMLMidiParseError(f"Score file not found: {path}")
            parsed = converter.parse(str(path), forceSource=True)
    except MusicXMLMidiParseError:
        raise
    except Exception as exc:
        raise MusicXMLMidiParseError(f"Failed to parse MusicXML/MIDI input: {exc}") from exc

    if isinstance(parsed, m21_stream.Score):
        return parsed
    score = m21_stream.Score()
    score.insert(0, parsed)
    return score


def _is_percussion_part(part: m21_stream.Part) -> bool:
    """Return True if a music21 Part represents unpitched percussion."""
    inst = part.getInstrument(returnDefault=False)
    if isinstance(inst, m21_instrument.Percussion):
        return True
    name = (part.partName or (inst.instrumentName if inst else "") or "").lower()
    return any(tok in name for tok in ("drum", "percussion", "kit"))


def _extract_title_artist(score: m21_stream.Score) -> tuple[str, Optional[str]]:
    """Extract score title and composer/artist from music21 metadata."""
    md = score.metadata
    title = ""
    artist: Optional[str] = None
    if md is not None:
        title = (md.title or md.movementName or "").strip()
        composer = (md.composer or "").strip()
        artist = composer or None
    return title or "Untitled Score", artist


def inspect_musicxml_midi(
    source: bytes | Path | str,
    *,
    filename: Optional[str] = None,
) -> tuple[str, Optional[str], list[ScorePartInfo]]:
    """Inspect a MusicXML or MIDI file and return ``(title, artist, parts)``."""
    score = _load_m21_score(source, filename=filename)
    title, artist = _extract_title_artist(score)

    parts_info: list[ScorePartInfo] = []
    for idx, part in enumerate(score.parts):
        inst = part.getInstrument(returnDefault=False)
        inst_name = inst.instrumentName if inst and inst.instrumentName else None
        part_name = (part.partName or inst_name or f"Part {idx + 1}").strip()
        measures = list(part.getElementsByClass(m21_stream.Measure))
        parts_info.append(
            ScorePartInfo(
                index=idx,
                name=part_name,
                instrument=inst_name,
                is_percussion=_is_percussion_part(part),
                measure_count=len(measures),
            )
        )
    return title, artist, parts_info


def _select_part(
    score: m21_stream.Score,
    part_index: Optional[int],
) -> m21_stream.Part:
    """Select an explicit or best default pitched part from a music21 Score."""
    parts = list(score.parts)
    if not parts:
        raise MusicXMLMidiParseError("MusicXML/MIDI file contains no parts.")

    if part_index is not None:
        if not (0 <= part_index < len(parts)):
            raise MusicXMLMidiParseError(
                f"Part index {part_index} out of bounds (available: 0..{len(parts) - 1})."
            )
        part = parts[part_index]
        if _is_percussion_part(part):
            raise MusicXMLMidiParseError(f"Selected part {part_index} is a percussion part.")
        return part

    # Prefer a part explicitly named guitar, then first non-percussion part.
    for part in parts:
        if _is_percussion_part(part):
            continue
        name = (part.partName or "").lower()
        if "guitar" in name:
            return part
    for part in parts:
        if not _is_percussion_part(part):
            return part

    raise MusicXMLMidiParseError("No pitched (non-percussion) part found in score.")


def _extract_string_fret(note_obj: m21_note.Note) -> tuple[Optional[int], Optional[int]]:
    """Extract optional TAB string/fret technical articulations from a music21 Note."""
    source_string: Optional[int] = None
    source_fret: Optional[int] = None
    for art in note_obj.articulations:
        cls_name = type(art).__name__
        if cls_name == "StringIndication" and getattr(art, "number", None) is not None:
            val = int(art.number)
            if val >= 1:
                source_string = val
        elif cls_name == "FretIndication" and getattr(art, "number", None) is not None:
            val = int(art.number)
            if val >= 0:
                source_fret = val
    return source_string, source_fret


def _convert_part_to_measures(part: m21_stream.Part) -> tuple[Measure, ...]:
    """Convert a music21 Part into a tuple of canonical ``Measure`` objects."""
    raw_measures = list(part.getElementsByClass(m21_stream.Measure))
    if not raw_measures:
        measured = part.makeMeasures(inPlace=False)
        raw_measures = list(measured.getElementsByClass(m21_stream.Measure))

    if not raw_measures:
        raise MusicXMLMidiParseError("Selected part contains no measures.")

    current_ts: tuple[int, int] = (4, 4)
    measures_out: list[Measure] = []

    for idx, m21_m in enumerate(raw_measures, start=1):
        ts_objs = list(m21_m.getElementsByClass(m21_meter.TimeSignature))
        if ts_objs:
            num = max(1, int(ts_objs[0].numerator))
            den = int(ts_objs[0].denominator)
            current_ts = (num, den if den in _VALID_DENOMINATORS else 4)

        tempo_bpm: Optional[float] = None
        mm_objs = list(m21_m.getElementsByClass(m21_tempo.MetronomeMark))
        if mm_objs and mm_objs[0].number is not None and float(mm_objs[0].number) > 0:
            tempo_bpm = float(mm_objs[0].number)

        # Map beat offset -> chord symbol
        chord_symbols_by_offset: dict[float, str] = {}
        for cs in m21_m.recurse().getElementsByClass(m21_harmony.ChordSymbol):
            off = round(float(cs.offset) * 10000) / 10000.0
            fig = (cs.figure or "").strip()
            if fig:
                chord_symbols_by_offset[off] = fig

        # Group simultaneous notes by beat offset within the measure
        notes_by_offset: dict[float, list[NoteEvent]] = {}
        duration_by_offset: dict[float, float] = {}
        rest_by_offset: dict[float, float] = {}

        for el in m21_m.recurse().notesAndRests:
            ql = float(el.quarterLength)
            if ql <= 0.0:
                continue  # Skip grace notes with zero duration
            off = round(float(el.getOffsetInHierarchy(m21_m)) * 10000) / 10000.0
            dur = round(ql * 10000) / 10000.0

            if isinstance(el, m21_note.Rest):
                rest_by_offset[off] = max(rest_by_offset.get(off, 0.0), dur)
                continue

            if isinstance(el, m21_note.Note):
                if el.tie is not None and el.tie.type in ("stop", "continue"):
                    continue
                midi_val = int(round(el.pitch.midi))
                if not (0 <= midi_val <= 127):
                    continue
                src_s, src_f = _extract_string_fret(el)
                notes_by_offset.setdefault(off, []).append(
                    NoteEvent(
                        midi_pitch=midi_val,
                        duration_beats=dur,
                        source_string=src_s,
                        source_fret=src_f,
                    )
                )
                duration_by_offset[off] = max(duration_by_offset.get(off, 0.0), dur)
            elif isinstance(el, m21_chord.Chord):
                if el.tie is not None and el.tie.type in ("stop", "continue"):
                    continue
                for n_obj in el.notes:
                    if n_obj.tie is not None and n_obj.tie.type in ("stop", "continue"):
                        continue
                    midi_val = int(round(n_obj.pitch.midi))
                    if not (0 <= midi_val <= 127):
                        continue
                    src_s, src_f = _extract_string_fret(n_obj)
                    notes_by_offset.setdefault(off, []).append(
                        NoteEvent(
                            midi_pitch=midi_val,
                            duration_beats=dur,
                            source_string=src_s,
                            source_fret=src_f,
                        )
                    )
                if off in notes_by_offset:
                    duration_by_offset[off] = max(duration_by_offset.get(off, 0.0), dur)

        all_offsets = sorted(set(notes_by_offset.keys()) | set(rest_by_offset.keys()))
        events: list[ChordEvent] = []
        for off in all_offsets:
            if off in notes_by_offset and notes_by_offset[off]:
                events.append(
                    ChordEvent(
                        offset_beats=max(0.0, off),
                        duration_beats=duration_by_offset[off],
                        notes=tuple(notes_by_offset[off]),
                        is_rest=False,
                        chord_symbol=chord_symbols_by_offset.get(off),
                    )
                )
            elif off in rest_by_offset:
                events.append(
                    ChordEvent(
                        offset_beats=max(0.0, off),
                        duration_beats=rest_by_offset[off],
                        notes=(),
                        is_rest=True,
                        chord_symbol=chord_symbols_by_offset.get(off),
                    )
                )

        measures_out.append(
            Measure(
                number=idx,
                time_signature=current_ts,
                tempo_bpm=tempo_bpm,
                events=tuple(events),
            )
        )

    return tuple(measures_out)


def parse_musicxml_midi(
    source: bytes | Path | str,
    *,
    filename: Optional[str] = None,
    part_index: Optional[int] = None,
    title: Optional[str] = None,
    artist: Optional[str] = None,
    tuning: Optional[TuningSpec] = None,
) -> ScoreIR:
    """Parse a MusicXML (``.xml``/``.musicxml``/``.mxl``) or MIDI (``.mid``/``.midi``) score into ``ScoreIR``.

    Args:
        source: Raw file bytes or filesystem path.
        filename: Optional original filename used to infer format when passing raw bytes.
        part_index: Optional 0-based part index (auto-selects first guitar/pitched part if omitted).
        title: Optional title override.
        artist: Optional artist/composer override.
        tuning: Optional source ``TuningSpec`` (defaults to standard 6-string guitar).

    Returns:
        Validated canonical ``ScoreIR``.

    Raises:
        MusicXMLMidiParseError: If the file cannot be decoded or has no pitched parts.
    """
    score = _load_m21_score(source, filename=filename)
    part = _select_part(score, part_index)
    detected_title, detected_artist = _extract_title_artist(score)

    measures = _convert_part_to_measures(part)
    return ScoreIR(
        title=(title or "").strip() or detected_title,
        artist=(artist or "").strip() or detected_artist,
        source_tuning=tuning or TuningSpec.guitar_standard(),
        measures=measures,
    )
