"""Phase 3A: 6-string ASCII guitar TAB parser into canonical ScoreIR.

Supports multi-system ASCII tablature blocks, single- and double-digit frets,
aligned chord symbol headers, common techniques (h/p/slide/bend), capo/tuning
detection, and explicit rest measures.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Optional

from backend.models.score_ir import (
    ChordEvent,
    Measure,
    NoteEvent,
    ScoreIR,
    TechniqueType,
    TranspositionError,
    TuningSpec,
)

# Matches a single TAB string line such as "e|--3--0--|", "Eb|---2---|", or "|--0--|"
_TAB_LINE_RE = re.compile(r"^\s*([A-Ga-g][#b]?[0-9]?)?\s*\|([0-9A-Za-z\-/\\|~^*().\s]+)\|?\s*$")

# Matches chord symbols on a header line (e.g., G, C, Dm, F#m7, Bbmaj7, G_chop, D/F#)
_CHORD_TOKEN_RE = re.compile(
    r"\b([A-G][#b]?(?:maj7|min7|maj|min|dim|aug|sus[24]?|add[0-9]+|m7|m|7|9|11|13|6|5)?(?:_chop)?(?:/[A-G][#b]?)?)\b"
)

_CAPO_RE = re.compile(r"(?i)\bcapo\s*[:=]?\s*(\d{1,2})\b")
_TITLE_RE = re.compile(r"(?i)^\s*title\s*:\s*(.+?)\s*$")
_ARTIST_RE = re.compile(r"(?i)^\s*artist\s*:\s*(.+?)\s*$")


class TabParseError(TranspositionError):
    """Raised when an ASCII guitar TAB cannot be parsed into a valid ScoreIR."""


@dataclass(frozen=True, slots=True)
class _ParsedToken:
    """Single fret token extracted from one string line."""

    start_col: int
    end_col: int
    fret: int
    technique: Optional[TechniqueType] = None


def _detect_tuning_from_labels(labels: list[str], capo: int = 0) -> TuningSpec:
    """Infer a standard guitar tuning preset from the 6 top-to-bottom string labels."""
    norm = [lbl.strip().lower() for lbl in labels]
    if len(norm) == 6:
        if norm == ["e", "b", "g", "d", "a", "d"]:
            return TuningSpec.guitar_drop_d(capo=capo)
        if norm == ["d", "a", "g", "d", "a", "d"]:
            return TuningSpec.guitar_dadgad(capo=capo)
        if norm in (
            ["eb", "bb", "gb", "db", "ab", "eb"],
            ["d#", "a#", "f#", "c#", "g#", "d#"],
        ):
            return TuningSpec.guitar_eb(capo=capo)
    return TuningSpec.guitar_standard(capo=capo)


def _extract_chord_positions(line: str) -> list[tuple[int, str]]:
    """Return ``(column_index, chord_symbol)`` pairs if ``line`` looks like a chord header."""
    if not line.strip() or "|" in line:
        return []
    # Reject prose lines that contain common non-chord words
    tokens = list(_CHORD_TOKEN_RE.finditer(line))
    if not tokens:
        return []
    # Check that non-whitespace characters are mostly covered by valid chord tokens
    stripped_no_ws = re.sub(r"\s+", "", line)
    matched_chars = sum(len(m.group(1)) for m in tokens)
    if matched_chars < len(stripped_no_ws) * 0.8:
        return []
    return [(m.start(1), m.group(1)) for m in tokens]


def _extract_string_tokens(segment: str) -> list[_ParsedToken]:
    """Scan a single measure's string segment and extract fret numbers + techniques."""
    tokens: list[_ParsedToken] = []
    idx = 0
    length = len(segment)
    pending_technique: Optional[TechniqueType] = None

    while idx < length:
        ch = segment[idx]
        if ch.isdigit():
            start = idx
            while idx < length and segment[idx].isdigit():
                idx += 1
            fret = int(segment[start:idx])
            technique = pending_technique
            pending_technique = None

            # Check trailing bend marker (e.g. "7b" or "7b9")
            if idx < length and segment[idx] in ("b", "B"):
                technique = "bend"
            tokens.append(
                _ParsedToken(
                    start_col=start,
                    end_col=idx,
                    fret=fret,
                    technique=technique,
                )
            )
            continue

        if ch in ("h", "H"):
            pending_technique = "hammer_on"
        elif ch in ("p", "P"):
            pending_technique = "pull_off"
        elif ch in ("/", "\\", "s", "S"):
            pending_technique = "slide"
        elif ch in ("b", "B"):
            pending_technique = "bend"
        elif ch in ("-", " ", "|"):
            pending_technique = None
        idx += 1

    return tokens


def _split_system_into_measures(
    body_lines: list[str],
    chord_header: Optional[str],
    body_start_col: int,
) -> list[tuple[list[str], list[tuple[int, str]]]]:
    """Split a 6-line TAB system into aligned measure slices with local chord positions."""
    max_len = max(len(line) for line in body_lines)
    padded = [line.ljust(max_len, "-") for line in body_lines]

    # Identify barline columns where at least 4 of the 6 strings have '|'
    bar_cols: list[int] = []
    for col in range(max_len):
        pipe_count = sum(1 for line in padded if line[col] == "|")
        if pipe_count >= 4:
            bar_cols.append(col)

    # Build measure column spans (start_col, end_col)
    boundaries = [-1] + bar_cols + [max_len]
    spans: list[tuple[int, int]] = []
    for left, right in zip(boundaries, boundaries[1:]):
        if right - left > 1:
            segment_slice = [line[left + 1 : right] for line in padded]
            # Ignore empty/whitespace-only trailing slices after final barline
            if any(seg.strip(" -|:") for seg in segment_slice) or (
                left >= 0 and right < max_len
            ):
                spans.append((left + 1, right))

    raw_chords = _extract_chord_positions(chord_header) if chord_header else []

    measures: list[tuple[list[str], list[tuple[int, str]]]] = []
    for start, end in spans:
        segments = [line[start:end] for line in padded]
        local_chords: list[tuple[int, str]] = []
        for abs_col, symbol in raw_chords:
            rel_col = abs_col - body_start_col
            if start - 1 <= rel_col < end:
                local_chords.append((max(0, rel_col - start), symbol))
        measures.append((segments, local_chords))

    return measures


def parse_ascii_guitar_tab(
    tab_text: str,
    *,
    title: str = "Untitled Guitar TAB",
    artist: Optional[str] = None,
    tuning: Optional[TuningSpec] = None,
    capo: Optional[int] = None,
    time_signature: tuple[int, int] = (4, 4),
) -> ScoreIR:
    """Parse 6-string ASCII guitar tablature text into a canonical ``ScoreIR``.

    Args:
        tab_text: Raw ASCII guitar TAB string (one or more 6-line systems).
        title: Default score title (overridden if ``Title:`` metadata is present).
        artist: Optional artist name (overridden if ``Artist:`` metadata is present).
        tuning: Optional explicit ``TuningSpec`` (auto-detected from string labels if omitted).
        capo: Optional capo fret override (auto-detected from ``Capo: N`` header if omitted).
        time_signature: Time signature applied to parsed measures (default 4/4).

    Returns:
        Validated ``ScoreIR`` ready for the mandolin transposition pipeline.

    Raises:
        TabParseError: If the input is empty or contains no valid 6-string TAB blocks.
    """
    if not tab_text or not tab_text.strip():
        raise TabParseError("ASCII TAB input is empty.")

    lines = tab_text.splitlines()
    detected_title = title
    detected_artist = artist
    detected_capo = capo if capo is not None else 0

    for line in lines:
        if "|" in line:
            continue
        m_title = _TITLE_RE.match(line)
        if m_title and title == "Untitled Guitar TAB":
            detected_title = m_title.group(1)
        m_artist = _ARTIST_RE.match(line)
        if m_artist and artist is None:
            detected_artist = m_artist.group(1)
        if capo is None:
            m_capo = _CAPO_RE.search(line)
            if m_capo:
                parsed_capo = int(m_capo.group(1))
                if 0 <= parsed_capo <= 12:
                    detected_capo = parsed_capo

    # Identify 6-line TAB systems
    systems: list[tuple[list[str], list[str], Optional[str], int]] = []
    idx = 0
    while idx < len(lines):
        if _TAB_LINE_RE.match(lines[idx]):
            block_matches = []
            scan = idx
            while scan < len(lines) and len(block_matches) < 6:
                m = _TAB_LINE_RE.match(lines[scan])
                if not m:
                    break
                block_matches.append((lines[scan], m))
                scan += 1
            if len(block_matches) == 6:
                labels = [(m.group(1) or "") for _, m in block_matches]
                bodies = [m.group(2) for _, m in block_matches]
                body_start_col = block_matches[0][1].start(2)
                chord_header = lines[idx - 1] if idx > 0 else None
                systems.append((labels, bodies, chord_header, body_start_col))
                idx = scan
                continue
        idx += 1

    if not systems:
        raise TabParseError(
            "No valid 6-string ASCII guitar TAB blocks found. "
            "Expected 6 consecutive string lines (e.g., e|, B|, G|, D|, A|, E|)."
        )

    effective_tuning = (
        tuning
        if tuning is not None
        else _detect_tuning_from_labels(systems[0][0], capo=detected_capo)
    )
    beats_per_measure = time_signature[0] * (4.0 / time_signature[1])

    measures: list[Measure] = []
    measure_num = 1

    for _, bodies, chord_header, body_start_col in systems:
        raw_measures = _split_system_into_measures(bodies, chord_header, body_start_col)
        for segments, local_chords in raw_measures:
            measure_width = max(len(seg) for seg in segments)
            if measure_width == 0:
                continue

            # Map start_col -> list of (string_index_1_based, _ParsedToken)
            events_by_col: dict[int, list[tuple[int, _ParsedToken]]] = {}
            for str_idx_0, seg in enumerate(segments):
                string_1_based = str_idx_0 + 1  # 1 = top/highest (e), 6 = bottom/lowest (E)
                for tok in _extract_string_tokens(seg):
                    events_by_col.setdefault(tok.start_col, []).append(
                        (string_1_based, tok)
                    )

            if not events_by_col:
                measures.append(
                    Measure(
                        number=measure_num,
                        time_signature=time_signature,
                        events=(
                            ChordEvent(
                                offset_beats=0.0,
                                duration_beats=beats_per_measure,
                                notes=(),
                                is_rest=True,
                            ),
                        ),
                    )
                )
                measure_num += 1
                continue

            sorted_cols = sorted(events_by_col.keys())
            n_events = len(sorted_cols)

            # Assign proportional beat offsets within the measure, guaranteed strictly increasing
            raw_offsets = [
                round((col / max(measure_width, 1)) * beats_per_measure * 4) / 4.0
                for col in sorted_cols
            ]
            # Ensure offsets start cleanly and remain strictly monotonic
            offsets: list[float] = []
            min_step = min(0.25, beats_per_measure / max(n_events, 1))
            for i, off in enumerate(raw_offsets):
                if i == 0:
                    offsets.append(max(0.0, min(off, beats_per_measure - min_step)))
                else:
                    prev = offsets[-1]
                    if off <= prev:
                        off = prev + min_step
                    max_allowed = beats_per_measure - min_step * (n_events - i)
                    offsets.append(min(off, max_allowed))

            # Match chord symbols to nearest event column
            chord_by_col: dict[int, str] = {}
            used_chord_indices: set[int] = set()
            for c_idx, (chord_col, symbol) in enumerate(local_chords):
                if c_idx in used_chord_indices:
                    continue
                nearest_col = min(sorted_cols, key=lambda ec: abs(ec - chord_col))
                if abs(nearest_col - chord_col) <= 2 and nearest_col not in chord_by_col:
                    chord_by_col[nearest_col] = symbol
                    used_chord_indices.add(c_idx)

            chord_events: list[ChordEvent] = []
            for i, col in enumerate(sorted_cols):
                start_beat = offsets[i]
                end_beat = offsets[i + 1] if i + 1 < n_events else beats_per_measure
                duration = max(0.25, round((end_beat - start_beat) * 1000) / 1000.0)

                notes: list[NoteEvent] = []
                for string_1_based, tok in events_by_col[col]:
                    midi_pitch = effective_tuning.fret_to_midi(string_1_based, tok.fret)
                    notes.append(
                        NoteEvent(
                            midi_pitch=midi_pitch,
                            duration_beats=duration,
                            source_string=string_1_based,
                            source_fret=tok.fret,
                            technique=tok.technique,
                        )
                    )

                chord_events.append(
                    ChordEvent(
                        offset_beats=start_beat,
                        duration_beats=duration,
                        notes=tuple(notes),
                        is_rest=False,
                        chord_symbol=chord_by_col.get(col),
                    )
                )

            measures.append(
                Measure(
                    number=measure_num,
                    time_signature=time_signature,
                    events=tuple(chord_events),
                )
            )
            measure_num += 1

    if not measures:
        raise TabParseError("ASCII TAB blocks contained no parseable measures.")

    return ScoreIR(
        title=detected_title,
        artist=detected_artist,
        source_tuning=effective_tuning,
        measures=tuple(measures),
    )
