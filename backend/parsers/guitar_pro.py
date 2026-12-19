"""Phase 3B: Guitar Pro (.gp3/.gp4/.gp5) parser into canonical ScoreIR.

Uses PyGuitarPro to inspect multi-track Guitar Pro files and convert a selected
guitar track (including tuning, capo offset, chords, timing, and techniques)
into a validated ``ScoreIR``.
"""

from __future__ import annotations

import io
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

import guitarpro
from guitarpro.models import Beat, Measure as GPMeasure, Note as GPNote, NoteType, Song, Track

from backend.models.score_ir import (
    ChordEvent,
    Measure,
    NoteEvent,
    ScoreIR,
    TechniqueType,
    TranspositionError,
    TuningSpec,
)

_QUARTER_TIME: float = float(guitarpro.Duration.quarterTime)


class GuitarProParseError(TranspositionError):
    """Raised when a Guitar Pro file cannot be decoded or has no playable track."""


@dataclass(frozen=True, slots=True)
class GuitarProTrackInfo:
    """Metadata summary for a single track in a Guitar Pro file."""

    index: int
    name: str
    string_count: int
    is_percussion: bool
    open_midi_pitches: tuple[int, ...]
    capo: int


def _load_song(source: bytes | Path | str) -> Song:
    """Parse raw bytes or a file path into a PyGuitarPro ``Song``."""
    try:
        if isinstance(source, (bytes, bytearray)):
            if not source:
                raise GuitarProParseError("Guitar Pro input bytes are empty.")
            return guitarpro.parse(io.BytesIO(bytes(source)))
        path = Path(source)
        if not path.is_file():
            raise GuitarProParseError(f"Guitar Pro file not found: {path}")
        return guitarpro.parse(str(path))
    except GuitarProParseError:
        raise
    except Exception as exc:
        raise GuitarProParseError(f"Failed to parse Guitar Pro file: {exc}") from exc


def _extract_track_tuning(track: Track) -> TuningSpec:
    """Build a ``TuningSpec`` (low-to-high) from a Guitar Pro track's string list and capo."""
    if not track.strings:
        return TuningSpec.guitar_standard()
    # Guitar Pro numbers strings 1 (highest) to N (lowest).
    ordered_low_to_high = sorted(track.strings, key=lambda s: s.number, reverse=True)
    pitches = tuple(int(s.value) for s in ordered_low_to_high)
    capo = max(0, min(12, int(getattr(track, "offset", 0) or 0)))
    name = (track.name or "Guitar Pro Track").strip() or "Guitar Pro Track"
    return TuningSpec(name=f"{name} Tuning", open_midi_pitches=pitches, capo=capo)


def inspect_guitar_pro(
    source: bytes | Path | str,
) -> tuple[str, Optional[str], list[GuitarProTrackInfo]]:
    """Inspect a Guitar Pro file and return ``(title, artist, tracks)``."""
    song = _load_song(source)
    title = (song.title or "").strip() or "Untitled Guitar Pro Score"
    artist = (song.artist or "").strip() or None

    tracks: list[GuitarProTrackInfo] = []
    for idx, track in enumerate(song.tracks):
        ordered_low_to_high = sorted(track.strings, key=lambda s: s.number, reverse=True)
        pitches = tuple(int(s.value) for s in ordered_low_to_high)
        capo = max(0, min(12, int(getattr(track, "offset", 0) or 0)))
        tracks.append(
            GuitarProTrackInfo(
                index=idx,
                name=(track.name or f"Track {idx + 1}").strip() or f"Track {idx + 1}",
                string_count=len(track.strings),
                is_percussion=bool(track.isPercussionTrack),
                open_midi_pitches=pitches,
                capo=capo,
            )
        )
    return title, artist, tracks


def _select_track(song: Song, track_index: Optional[int]) -> Track:
    """Select an explicit or best default non-percussion guitar track."""
    if not song.tracks:
        raise GuitarProParseError("Guitar Pro file contains no tracks.")

    if track_index is not None:
        if not (0 <= track_index < len(song.tracks)):
            raise GuitarProParseError(
                f"Track index {track_index} out of bounds (available: 0..{len(song.tracks) - 1})."
            )
        track = song.tracks[track_index]
        if track.isPercussionTrack:
            raise GuitarProParseError(
                f"Selected track {track_index} ('{track.name}') is a percussion track."
            )
        return track

    # Prefer the first non-percussion 6-string track, then any non-percussion pitched track.
    for track in song.tracks:
        if not track.isPercussionTrack and len(track.strings) == 6:
            return track
    for track in song.tracks:
        if not track.isPercussionTrack and len(track.strings) >= 4:
            return track

    raise GuitarProParseError("No pitched stringed track found in Guitar Pro file.")


def _extract_technique(note: GPNote) -> Optional[TechniqueType]:
    """Map PyGuitarPro note effects onto canonical ``TechniqueType``."""
    effect = getattr(note, "effect", None)
    if effect is None:
        return None
    if getattr(effect, "hammer", False):
        return "hammer_on"
    if getattr(effect, "slides", None):
        return "slide"
    if getattr(effect, "isBend", False):
        return "bend"
    if getattr(effect, "palmMute", False):
        return "mute"
    return None


def _extract_chord_symbol(beat: Beat) -> Optional[str]:
    """Extract chord symbol name from a Guitar Pro beat effect if present."""
    effect = getattr(beat, "effect", None)
    if effect is None:
        return None
    chord = getattr(effect, "chord", None)
    if chord is None:
        return None
    name = getattr(chord, "name", None)
    if isinstance(name, str) and name.strip():
        return name.strip()
    return None


def _convert_measure(
    gp_measure: GPMeasure,
    measure_number: int,
    tuning: TuningSpec,
    song_tempo: Optional[float],
) -> Measure:
    """Convert one PyGuitarPro measure into a canonical ``Measure``."""
    header = gp_measure.header
    num = int(header.timeSignature.numerator) if header and header.timeSignature else 4
    den = (
        int(header.timeSignature.denominator.value)
        if header and header.timeSignature and header.timeSignature.denominator
        else 4
    )
    time_sig = (max(1, num), den if den in {1, 2, 4, 8, 16, 32, 64} else 4)

    tempo_bpm: Optional[float] = None
    if header and getattr(header, "tempo", None) and header.tempo.value > 0:
        tempo_bpm = float(header.tempo.value)
    elif measure_number == 1 and song_tempo and song_tempo > 0:
        tempo_bpm = float(song_tempo)

    events: list[ChordEvent] = []
    primary_voice = gp_measure.voices[0] if gp_measure.voices else None

    if primary_voice and primary_voice.beats:
        offset_beats = 0.0
        for beat in primary_voice.beats:
            raw_time = float(beat.duration.time) if beat.duration else _QUARTER_TIME
            duration_beats = max(0.0625, round((raw_time / _QUARTER_TIME) * 10000) / 10000.0)
            chord_symbol = _extract_chord_symbol(beat)

            sounded_notes: list[NoteEvent] = []
            for gp_note in beat.notes:
                if gp_note.type != NoteType.normal:
                    continue
                string_idx = int(gp_note.string)
                fret_val = int(gp_note.value)
                if not (1 <= string_idx <= tuning.string_count) or fret_val < 0:
                    continue
                midi_pitch = tuning.fret_to_midi(string_idx, fret_val)
                sounded_notes.append(
                    NoteEvent(
                        midi_pitch=midi_pitch,
                        duration_beats=duration_beats,
                        source_string=string_idx,
                        source_fret=fret_val,
                        technique=_extract_technique(gp_note),
                    )
                )

            if sounded_notes:
                events.append(
                    ChordEvent(
                        offset_beats=round(offset_beats * 10000) / 10000.0,
                        duration_beats=duration_beats,
                        notes=tuple(sounded_notes),
                        is_rest=False,
                        chord_symbol=chord_symbol,
                    )
                )
            else:
                events.append(
                    ChordEvent(
                        offset_beats=round(offset_beats * 10000) / 10000.0,
                        duration_beats=duration_beats,
                        notes=(),
                        is_rest=True,
                        chord_symbol=chord_symbol,
                    )
                )
            offset_beats += duration_beats

    return Measure(
        number=measure_number,
        time_signature=time_sig,
        tempo_bpm=tempo_bpm,
        events=tuple(events),
    )


def parse_guitar_pro(
    source: bytes | Path | str,
    *,
    track_index: Optional[int] = None,
    title: Optional[str] = None,
    artist: Optional[str] = None,
) -> ScoreIR:
    """Parse a Guitar Pro (``.gp3``/``.gp4``/``.gp5``) file or bytes into ``ScoreIR``.

    Args:
        source: Raw file bytes or filesystem path to a ``.gp3``/``.gp4``/``.gp5`` file.
        track_index: Optional 0-based track index to extract (auto-selects first guitar track if omitted).
        title: Optional title override.
        artist: Optional artist override.

    Returns:
        Validated canonical ``ScoreIR``.

    Raises:
        GuitarProParseError: If the file is corrupt, empty, or contains no valid guitar track.
    """
    song = _load_song(source)
    track = _select_track(song, track_index)
    tuning = _extract_track_tuning(track)

    resolved_title = (
        (title or "").strip()
        or (song.title or "").strip()
        or "Untitled Guitar Pro Score"
    )
    resolved_artist = (
        (artist or "").strip()
        or (song.artist or "").strip()
        or None
    )
    song_tempo = float(song.tempo) if getattr(song, "tempo", 0) else None

    measures = tuple(
        _convert_measure(gp_measure, idx + 1, tuning, song_tempo)
        for idx, gp_measure in enumerate(track.measures)
    )
    if not measures:
        raise GuitarProParseError("Selected Guitar Pro track contains no measures.")

    return ScoreIR(
        title=resolved_title,
        artist=resolved_artist,
        source_tuning=tuning,
        measures=measures,
    )
