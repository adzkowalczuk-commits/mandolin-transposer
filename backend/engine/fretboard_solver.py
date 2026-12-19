"""Phase 2C: Viterbi dynamic-programming fretboard position solver for 4-course mandolin.

Maps each sequential reduced event's target MIDI pitches to physically playable
``(course, fret)`` placements minimizing hand shifts, awkward chord stretches,
and high-neck excursions while rewarding open courses.
"""

from __future__ import annotations

from dataclasses import dataclass
from itertools import product
from typing import Optional, Sequence

import numpy as np

from backend.engine.chord_reducer import ReducedEvent, reduce_pitches
from backend.engine.octave_folder import FoldedNote
from backend.models.score_ir import (
    MANDOLIN_COURSE_COUNT,
    MandolinPlacement,
    TransposeConfig,
    TransposedEvent,
    TuningSpec,
    UnplayablePitchError,
)

_COURSE_JUMP_TIEBREAKER_WEIGHT: float = 0.15


@dataclass(frozen=True, slots=True)
class _EventCandidates:
    """Resolved candidate states and metadata for a single non-rest event."""

    reduced_event: ReducedEvent
    candidates: tuple[tuple[MandolinPlacement, ...], ...]
    dropped_pitches: tuple[int, ...]
    warnings: tuple[str, ...]


def _single_pitch_positions(
    midi_pitch: int,
    target_tuning: TuningSpec,
    max_fret: int,
) -> list[tuple[int, int]]:
    """Return all valid ``(course, fret)`` pairs producing ``midi_pitch`` within ``0..max_fret``.

    Course numbering follows TAB convention: ``1`` = highest (E5), ``4`` = lowest (G3).
    """
    positions: list[tuple[int, int]] = []
    effective = target_tuning.effective_open_midi_pitches
    n_courses = len(effective)
    for low_to_high_idx, open_midi in enumerate(effective):
        fret = midi_pitch - open_midi
        if 0 <= fret <= max_fret:
            course = n_courses - low_to_high_idx
            positions.append((course, fret))
    return positions


def _generate_combinations(
    notes: Sequence[FoldedNote],
    target_tuning: TuningSpec,
    config: TransposeConfig,
) -> list[tuple[MandolinPlacement, ...]]:
    """Generate all physically playable distinct-course placement tuples for ``notes``."""
    per_note_options: list[list[tuple[int, int, FoldedNote]]] = []
    for note in notes:
        opts = _single_pitch_positions(note.folded_midi, target_tuning, config.max_fret)
        if not opts:
            return []
        per_note_options.append([(course, fret, note) for course, fret in opts])

    valid_states: list[tuple[MandolinPlacement, ...]] = []
    for combo in product(*per_note_options):
        courses = [item[0] for item in combo]
        if len(set(courses)) != len(courses):
            continue

        fretted = [item[1] for item in combo if item[1] > 0]
        if len(fretted) >= 2 and (max(fretted) - min(fretted)) > config.max_chord_stretch:
            continue

        placements = tuple(
            sorted(
                (
                    MandolinPlacement(
                        course=course,
                        fret=fret,
                        midi_pitch=note.folded_midi,
                        octave_shift_applied=note.octave_shift_applied,
                        technique=note.technique,
                    )
                    for course, fret, note in combo
                ),
                key=lambda p: -p.course,  # Lowest course (4) to highest course (1)
            )
        )
        valid_states.append(placements)

    return valid_states


def _resolve_event_candidates(
    reduced: ReducedEvent,
    target_tuning: TuningSpec,
    config: TransposeConfig,
) -> _EventCandidates:
    """Build candidate states for a non-rest ``ReducedEvent`` with graceful fallback."""
    if reduced.used_dictionary_voicing and reduced.dictionary_placements is not None:
        sorted_dict = tuple(
            sorted(reduced.dictionary_placements, key=lambda p: -p.course)
        )
        return _EventCandidates(
            reduced_event=reduced,
            candidates=(sorted_dict,),
            dropped_pitches=reduced.dropped_midi_pitches,
            warnings=reduced.warnings,
        )

    current_notes = list(reduced.retained_notes)
    dropped: list[int] = list(reduced.dropped_midi_pitches)
    warnings: list[str] = list(reduced.warnings)

    while current_notes:
        candidates = _generate_combinations(current_notes, target_tuning, config)
        if candidates:
            return _EventCandidates(
                reduced_event=reduced,
                candidates=tuple(candidates),
                dropped_pitches=tuple(sorted(dropped)),
                warnings=tuple(warnings),
            )

        if len(current_notes) == 1:
            unplayable_pitch = current_notes[0].folded_midi
            raise UnplayablePitchError(
                f"MIDI pitch {unplayable_pitch} cannot be placed on '{target_tuning.name}' "
                f"within max_fret={config.max_fret}."
            )

        # Graceful fallback: drop the lowest-priority pitch via chord_reducer.
        note_by_pitch = {n.folded_midi: n for n in current_notes}
        retained_pitches, newly_dropped = reduce_pitches(
            list(note_by_pitch.keys()),
            target_count=len(current_notes) - 1,
        )
        for pitch in newly_dropped:
            dropped.append(pitch)
            warnings.append(
                f"Dropped MIDI pitch {pitch} for playability "
                f"(exceeded max_chord_stretch={config.max_chord_stretch} or course constraints)"
            )
        current_notes = [note_by_pitch[p] for p in retained_pitches]

    raise UnplayablePitchError("Unable to generate any playable mandolin placement for event.")


def _state_anchor(state: tuple[MandolinPlacement, ...]) -> Optional[float]:
    """Mean of non-open frets in ``state``, or ``None`` if all sounded courses are open."""
    fretted = [p.fret for p in state if p.fret > 0]
    if not fretted:
        return None
    return float(np.mean(fretted))


def _mean_course(state: tuple[MandolinPlacement, ...]) -> float:
    """Mean 1-based course index for course-jump tie-breaking."""
    return float(np.mean([p.course for p in state]))


def _emission_cost(state: tuple[MandolinPlacement, ...], config: TransposeConfig) -> float:
    """Compute emission cost for a single candidate mandolin state."""
    cost = 0.0
    fretted: list[int] = []
    for p in state:
        if p.fret == 0:
            cost += config.open_course_bonus
        elif p.fret <= config.preferred_max_fret:
            cost += 0.5 * p.fret
            fretted.append(p.fret)
        else:
            cost += (
                0.5 * config.preferred_max_fret
                + 1.5 * (p.fret - config.preferred_max_fret)
            )
            fretted.append(p.fret)

    if len(fretted) >= 2:
        cost += config.chord_stretch_weight * (max(fretted) - min(fretted))
    return cost


def _transition_cost(
    prev_state: tuple[MandolinPlacement, ...],
    prev_anchor: Optional[float],
    curr_state: tuple[MandolinPlacement, ...],
    config: TransposeConfig,
) -> tuple[float, Optional[float]]:
    """Compute transition cost and updated carried-forward hand anchor."""
    curr_anchor = _state_anchor(curr_state)
    if curr_anchor is None:
        shift_cost = 0.0
        next_anchor = prev_anchor
    elif prev_anchor is None:
        shift_cost = 0.0
        next_anchor = curr_anchor
    else:
        shift_cost = config.hand_shift_weight * abs(curr_anchor - prev_anchor)
        next_anchor = curr_anchor

    course_tiebreak = _COURSE_JUMP_TIEBREAKER_WEIGHT * abs(
        _mean_course(curr_state) - _mean_course(prev_state)
    )
    return shift_cost + course_tiebreak, next_anchor


def solve_fretboard(
    reduced_events: Sequence[ReducedEvent],
    config: Optional[TransposeConfig] = None,
    target_tuning: Optional[TuningSpec] = None,
) -> tuple[TransposedEvent, ...]:
    """Solve optimal sequential ``(course, fret)`` placements via Viterbi DP.

    Rest events are passed through with empty ``placements``; non-rest events are
    solved globally with transition memory reset across phrase boundaries.

    Args:
        reduced_events: Chronological sequence of ``ReducedEvent`` items.
        config: Transposition configuration.
        target_tuning: Target mandolin tuning (must have 4 courses).

    Returns:
        Tuple of ``TransposedEvent`` objects matching the order of ``reduced_events``.
    """
    cfg = config or TransposeConfig()
    tuning = target_tuning or TuningSpec.mandolin_standard()
    if tuning.string_count != MANDOLIN_COURSE_COUNT:
        raise UnplayablePitchError(
            f"Mandolin fretboard solver requires 4 courses, got {tuning.string_count}."
        )

    if not reduced_events:
        return ()

    non_rest_indices: list[int] = [
        idx for idx, ev in enumerate(reduced_events) if not ev.folded_event.is_rest
    ]
    resolved_non_rests: list[_EventCandidates] = [
        _resolve_event_candidates(reduced_events[idx], tuning, cfg)
        for idx in non_rest_indices
    ]

    chosen_states: dict[int, tuple[MandolinPlacement, ...]] = {}
    resolved_by_orig_idx: dict[int, _EventCandidates] = {}

    if resolved_non_rests:
        n_steps = len(resolved_non_rests)
        dp_costs: list[np.ndarray] = []
        dp_anchors: list[list[Optional[float]]] = []
        backpointers: list[list[int]] = []

        # Step 0 initialization
        first_cands = resolved_non_rests[0].candidates
        costs_0 = np.array(
            [_emission_cost(state, cfg) for state in first_cands],
            dtype=np.float64,
        )
        anchors_0 = [_state_anchor(state) for state in first_cands]
        dp_costs.append(costs_0)
        dp_anchors.append(anchors_0)
        backpointers.append([-1] * len(first_cands))

        # Forward Viterbi pass
        for t in range(1, n_steps):
            prev_ev = resolved_non_rests[t - 1]
            curr_ev = resolved_non_rests[t]
            same_phrase = (
                prev_ev.reduced_event.folded_event.phrase_id
                == curr_ev.reduced_event.folded_event.phrase_id
            )

            curr_cands = curr_ev.candidates
            prev_cands = prev_ev.candidates
            curr_costs = np.full(len(curr_cands), np.inf, dtype=np.float64)
            curr_anchors: list[Optional[float]] = [None] * len(curr_cands)
            curr_bp: list[int] = [0] * len(curr_cands)

            for j, curr_state in enumerate(curr_cands):
                em_cost = _emission_cost(curr_state, cfg)
                if not same_phrase:
                    best_prev_idx = int(np.argmin(dp_costs[t - 1]))
                    curr_costs[j] = float(dp_costs[t - 1][best_prev_idx]) + em_cost
                    curr_anchors[j] = _state_anchor(curr_state)
                    curr_bp[j] = best_prev_idx
                    continue

                best_total = float("inf")
                best_prev_idx = 0
                best_anchor: Optional[float] = None
                for i, prev_state in enumerate(prev_cands):
                    trans_cost, next_anchor = _transition_cost(
                        prev_state, dp_anchors[t - 1][i], curr_state, cfg
                    )
                    total = float(dp_costs[t - 1][i]) + trans_cost + em_cost
                    if total < best_total:
                        best_total = total
                        best_prev_idx = i
                        best_anchor = next_anchor

                curr_costs[j] = best_total
                curr_anchors[j] = best_anchor
                curr_bp[j] = best_prev_idx

            dp_costs.append(curr_costs)
            dp_anchors.append(curr_anchors)
            backpointers.append(curr_bp)

        # Backtrack optimal state sequence
        best_state_indices = [0] * n_steps
        best_state_indices[-1] = int(np.argmin(dp_costs[-1]))
        for t in range(n_steps - 2, -1, -1):
            best_state_indices[t] = backpointers[t + 1][best_state_indices[t + 1]]

        for t, orig_idx in enumerate(non_rest_indices):
            ev_cands = resolved_non_rests[t]
            chosen_states[orig_idx] = ev_cands.candidates[best_state_indices[t]]
            resolved_by_orig_idx[orig_idx] = ev_cands

    # Assemble TransposedEvent sequence in original order
    output: list[TransposedEvent] = []
    for idx, reduced in enumerate(reduced_events):
        fe = reduced.folded_event
        original_pitches = tuple(n.original_midi for n in fe.notes)
        if fe.is_rest:
            output.append(
                TransposedEvent(
                    offset_beats=fe.offset_beats,
                    duration_beats=fe.duration_beats,
                    placements=(),
                    original_midi_pitches=(),
                    dropped_midi_pitches=(),
                    chord_symbol=fe.chord_symbol,
                    used_dictionary_voicing=False,
                    warnings=fe.warnings,
                )
            )
            continue

        ev_cands = resolved_by_orig_idx[idx]
        output.append(
            TransposedEvent(
                offset_beats=fe.offset_beats,
                duration_beats=fe.duration_beats,
                placements=chosen_states[idx],
                original_midi_pitches=original_pitches,
                dropped_midi_pitches=ev_cands.dropped_pitches,
                chord_symbol=fe.chord_symbol,
                used_dictionary_voicing=reduced.used_dictionary_voicing,
                warnings=ev_cands.warnings,
            )
        )

    return tuple(output)
