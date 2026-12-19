"""Phase 2A & Bidirectional Reachability Upgrade: Octave folding for mandolin transposition.

Maps guitar MIDI pitches into physically reachable mandolin frets ``0..max_fret``
on the target tuning using bidirectional octave folding (``+12*k`` or ``-12*k``)
in both ``phrase_aware`` and ``note_level`` modes.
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

_OCTAVE_CANDIDATE_SHIFTS: tuple[int, ...] = (-3, -2, -1, 0, 1, 2, 3)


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


def _is_pitch_reachable(
    midi_pitch: int,
    effective_open: tuple[int, ...],
    max_fret: int,
) -> bool:
    """Return True if ``midi_pitch`` is playable on at least one course within ``0..max_fret``."""
    return any(0 <= (midi_pitch - open_midi) <= max_fret for open_midi in effective_open)


def _best_reachable_octave(
    pitch: int,
    effective_open: tuple[int, ...],
    max_fret: int,
    prev_pitch: Optional[int] = None,
) -> tuple[int, int]:
    """Find the best reachable ``(folded_midi, shift_semitones)`` for ``pitch`` across ``k in -3..3``.

    If ``pitch`` (``k=0``) is already reachable, returns ``(pitch, 0)``.
    Otherwise evaluates all reachable octave shifts ``k in [-3..3]``, preferring minimal
    octave distance ``|k|`` and breaking ties by smallest melodic leap from ``prev_pitch``.
    """
    if _is_pitch_reachable(pitch, effective_open, max_fret):
        return pitch, 0

    candidates: list[tuple[int, int, int]] = []  # (abs_k, leap, k)
    for k in _OCTAVE_CANDIDATE_SHIFTS:
        if k == 0:
            continue
        cand = pitch + 12 * k
        if 0 <= cand <= 127 and _is_pitch_reachable(cand, effective_open, max_fret):
            leap = abs(cand - prev_pitch) if prev_pitch is not None else 0
            candidates.append((abs(k), leap, k))

    if not candidates:
        raise UnplayablePitchError(
            f"MIDI pitch {pitch} has no reachable octave within max_fret={max_fret}."
        )

    candidates.sort(key=lambda item: (item[0], item[1], abs(item[2]), -item[2]))
    best_k = candidates[0][2]
    shift = 12 * best_k
    return pitch + shift, shift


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
    """Fold all notes in a ``ScoreIR`` into physically reachable mandolin frets.

    Supports both ``"phrase_aware"`` and ``"note_level"`` modes with bidirectional
    reachability-aware octave folding (``+12*k`` / ``-12*k``) so every emitted note
    fits within ``0..config.max_fret``.
    """
    cfg = config or TransposeConfig()
    tuning = target_tuning or TuningSpec.mandolin_standard()
    effective_open = tuning.effective_open_midi_pitches
    min_valid, max_valid = _valid_pitch_bounds(cfg, tuning)

    timeline = _flatten_score(score)
    if not timeline:
        return ()

    folded_by_flat_index: dict[int, FoldedEvent] = {}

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
        prev_pitch: Optional[int] = None
        for item in timeline:
            if item.event.is_rest:
                continue
            folded_notes: list[FoldedNote] = []
            for note in item.event.notes:
                folded_pitch, shift = _best_reachable_octave(
                    note.midi_pitch,
                    effective_open,
                    cfg.max_fret,
                    prev_pitch=prev_pitch,
                )
                prev_pitch = folded_pitch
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
            prev_pitch = None

            for item in phrase_items:
                folded_notes = []
                event_warnings: list[str] = []
                for note in item.event.notes:
                    shifted = note.midi_pitch + uniform_shift
                    total_shift = uniform_shift
                    note_warning: Optional[str] = None

                    if shifted > max_valid:
                        repaired, extra_shift = _best_reachable_octave(
                            shifted, effective_open, cfg.max_fret, prev_pitch=prev_pitch
                        )
                        total_shift += extra_shift
                        shifted = repaired
                        note_warning = (
                            f"Clamped high outlier note by {extra_shift} "
                            "semitones after phrase shift"
                        )
                        event_warnings.append(note_warning)
                    elif not _is_pitch_reachable(shifted, effective_open, cfg.max_fret):
                        repaired, extra_shift = _best_reachable_octave(
                            shifted, effective_open, cfg.max_fret, prev_pitch=prev_pitch
                        )
                        total_shift += extra_shift
                        shifted = repaired
                        sign = "+" if extra_shift > 0 else ""
                        note_warning = (
                            f"Folded out-of-range note by {sign}{extra_shift} "
                            "semitones to fit max_fret"
                        )
                        event_warnings.append(note_warning)

                    prev_pitch = shifted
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
