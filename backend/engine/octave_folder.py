"""Phase 2A: Range-aware and phrase-aware octave folding for mandolin transposition.

Maps guitar MIDI pitches into the playable mandolin range ``[55, 76 + max_fret]``
while preserving melodic contour across musical phrases.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Optional

from backend.models.score_ir import (
    ChordEvent,
    ScoreIR,
    TechniqueType,
    TransposeConfig,
    TuningSpec,
    UnplayablePitchError,
)


@dataclass(frozen=True, slots=True)
class FoldedNote:
    """A single note after octave folding into the mandolin pitch range."""

    original_midi: int
    folded_midi: int
    octave_shift_applied: int
    duration_beats: float
    source_string: Optional[int] = None
    source_fret: Optional[int] = None
    technique: Optional[TechniqueType] = None
    warning: Optional[str] = None


@dataclass(frozen=True, slots=True)
class FoldedEvent:
    """Timeline-positioned score event after octave folding."""

    measure_index: int
    measure_number: int
    event_index: int
    offset_beats: float
    abs_start_beats: float
    duration_beats: float
    is_rest: bool
    phrase_id: Optional[int]
    chord_symbol: Optional[str]
    notes: tuple[FoldedNote, ...]
    warnings: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class _TimelineItem:
    """Internal flattened representation of a ChordEvent with absolute beats."""

    flat_index: int
    measure_index: int
    measure_number: int
    event_index: int
    abs_start: float
    abs_end: float
    event: ChordEvent


def _valid_pitch_bounds(
    config: TransposeConfig,
    target_tuning: TuningSpec,
) -> tuple[int, int]:
    """Return ``(min_valid_midi, max_valid_midi)`` for the target mandolin tuning."""
    effective = target_tuning.effective_open_midi_pitches
    min_valid = min(effective)
    max_valid = max(effective) + config.max_fret
    if max_valid - min_valid < 12:
        raise UnplayablePitchError(
            f"Target instrument range [{min_valid}, {max_valid}] is narrower than one octave."
        )
    return min_valid, max_valid


def _fold_single_pitch(
    pitch: int,
    min_valid: int,
    max_valid: int,
) -> tuple[int, int]:
    """Fold a single MIDI pitch into ``[min_valid, max_valid]`` by multiples of 12."""
    shift = 0
    current = pitch
    while current < min_valid:
        current += 12
        shift += 12
    while current > max_valid:
        current -= 12
        shift -= 12
    if not (min_valid <= current <= max_valid):
        raise UnplayablePitchError(
            f"MIDI pitch {pitch} cannot be folded into range [{min_valid}, {max_valid}]."
        )
    return current, shift


def _ranges_diverge_sharply(prev_event: ChordEvent, curr_event: ChordEvent) -> bool:
    """Detect transitions between single-note melody and multi-note chords (>2 notes) with sharp range shift."""
    prev_n = len(prev_event.notes)
    curr_n = len(curr_event.notes)
    is_melody_chord_switch = (prev_n == 1 and curr_n > 2) or (prev_n > 2 and curr_n == 1)
    if not is_melody_chord_switch:
        return False
    prev_min = min(n.midi_pitch for n in prev_event.notes)
    curr_min = min(n.midi_pitch for n in curr_event.notes)
    return abs(prev_min - curr_min) >= 12


def _flatten_score(score: ScoreIR) -> list[_TimelineItem]:
    """Flatten measures and events into a chronological timeline with absolute beats."""
    items: list[_TimelineItem] = []
    measure_start = 0.0
    flat_idx = 0
    for m_idx, measure in enumerate(score.measures):
        sorted_events = sorted(
            enumerate(measure.events),
            key=lambda pair: pair[1].offset_beats,
        )
        for e_idx, event in sorted_events:
            abs_start = measure_start + event.offset_beats
            abs_end = abs_start + event.duration_beats
            items.append(
                _TimelineItem(
                    flat_index=flat_idx,
                    measure_index=m_idx,
                    measure_number=measure.number,
                    event_index=e_idx,
                    abs_start=abs_start,
                    abs_end=abs_end,
                    event=event,
                )
            )
            flat_idx += 1
        measure_start += measure.beats_per_measure
    return items


def _segment_phrases(
    items: list[_TimelineItem],
    rest_gap_beats: float,
) -> list[list[_TimelineItem]]:
    """Group consecutive non-rest timeline items into musical phrases."""
    non_rests = [item for item in items if not item.event.is_rest]
    if not non_rests:
        return []

    phrases: list[list[_TimelineItem]] = [[non_rests[0]]]
    for curr in non_rests[1:]:
        prev = phrases[-1][-1]
        gap = curr.abs_start - prev.abs_end
        if gap >= rest_gap_beats or _ranges_diverge_sharply(prev.event, curr.event):
            phrases.append([curr])
        else:
            phrases[-1].append(curr)
    return phrases


def fold_score(
    score: ScoreIR,
    config: Optional[TransposeConfig] = None,
    target_tuning: Optional[TuningSpec] = None,
) -> tuple[FoldedEvent, ...]:
    """Fold all notes in a ``ScoreIR`` into playable mandolin MIDI range.

    Supports both ``"phrase_aware"`` (default) and ``"note_level"`` modes as configured
    in ``TransposeConfig``.

    Args:
        score: Input canonical guitar score.
        config: Transposition configuration (defaults to ``TransposeConfig()``).
        target_tuning: Target mandolin tuning (defaults to ``TuningSpec.mandolin_standard()``).

    Returns:
        Tuple of ``FoldedEvent`` entries in chronological order (including rests).
    """
    cfg = config or TransposeConfig()
    tuning = target_tuning or TuningSpec.mandolin_standard()
    min_valid, max_valid = _valid_pitch_bounds(cfg, tuning)

    timeline = _flatten_score(score)
    if not timeline:
        return ()

    folded_by_flat_index: dict[int, FoldedEvent] = {}

    # Preserve rest events directly.
    for item in timeline:
        if item.event.is_rest:
            folded_by_flat_index[item.flat_index] = FoldedEvent(
                measure_index=item.measure_index,
                measure_number=item.measure_number,
                event_index=item.event_index,
                offset_beats=item.event.offset_beats,
                abs_start_beats=item.abs_start,
                duration_beats=item.event.duration_beats,
                is_rest=True,
                phrase_id=None,
                chord_symbol=item.event.chord_symbol,
                notes=(),
                warnings=(),
            )

    if cfg.octave_mode == "note_level":
        for item in timeline:
            if item.event.is_rest:
                continue
            folded_notes: list[FoldedNote] = []
            for note in item.event.notes:
                folded_pitch, shift = _fold_single_pitch(
                    note.midi_pitch, min_valid, max_valid
                )
                folded_notes.append(
                    FoldedNote(
                        original_midi=note.midi_pitch,
                        folded_midi=folded_pitch,
                        octave_shift_applied=shift,
                        duration_beats=note.duration_beats,
                        source_string=note.source_string,
                        source_fret=note.source_fret,
                        technique=note.technique,
                    )
                )
            folded_by_flat_index[item.flat_index] = FoldedEvent(
                measure_index=item.measure_index,
                measure_number=item.measure_number,
                event_index=item.event_index,
                offset_beats=item.event.offset_beats,
                abs_start_beats=item.abs_start,
                duration_beats=item.event.duration_beats,
                is_rest=False,
                phrase_id=0,
                chord_symbol=item.event.chord_symbol,
                notes=tuple(folded_notes),
                warnings=(),
            )
    else:
        phrases = _segment_phrases(timeline, cfg.phrase_rest_gap_beats)
        for phrase_id, phrase_items in enumerate(phrases):
            min_pitch = min(
                note.midi_pitch
                for item in phrase_items
                for note in item.event.notes
            )
            uniform_shift = (
                math.ceil((min_valid - min_pitch) / 12) * 12
                if min_pitch < min_valid
                else 0
            )

            for item in phrase_items:
                folded_notes = []
                event_warnings: list[str] = []
                for note in item.event.notes:
                    shifted = note.midi_pitch + uniform_shift
                    total_shift = uniform_shift
                    note_warning: Optional[str] = None

                    if shifted > max_valid:
                        clamp_semitones = 0
                        while shifted > max_valid:
                            shifted -= 12
                            total_shift -= 12
                            clamp_semitones += 12
                        note_warning = (
                            f"Clamped high outlier note by -{clamp_semitones} "
                            "semitones after phrase shift"
                        )
                        event_warnings.append(note_warning)

                    if shifted < min_valid:
                        raise UnplayablePitchError(
                            f"MIDI pitch {note.midi_pitch} could not be folded cleanly "
                            f"into [{min_valid}, {max_valid}]."
                        )

                    folded_notes.append(
                        FoldedNote(
                            original_midi=note.midi_pitch,
                            folded_midi=shifted,
                            octave_shift_applied=total_shift,
                            duration_beats=note.duration_beats,
                            source_string=note.source_string,
                            source_fret=note.source_fret,
                            technique=note.technique,
                            warning=note_warning,
                        )
                    )

                folded_by_flat_index[item.flat_index] = FoldedEvent(
                    measure_index=item.measure_index,
                    measure_number=item.measure_number,
                    event_index=item.event_index,
                    offset_beats=item.event.offset_beats,
                    abs_start_beats=item.abs_start,
                    duration_beats=item.event.duration_beats,
                    is_rest=False,
                    phrase_id=phrase_id,
                    chord_symbol=item.event.chord_symbol,
                    notes=tuple(folded_notes),
                    warnings=tuple(event_warnings),
                )

    return tuple(folded_by_flat_index[i] for i in range(len(timeline)))
