"""Phase 2E & Phase 5: End-to-end deterministic Guitar-to-8-String-Mandolin pipeline.

Chains key shifting, beginner chord/ornament simplification, octave folding,
tiered chord reduction, Viterbi fretboard solving, optional technique stripping,
and 4-line ASCII mandolin TAB export into a clean, typed API.
"""

from __future__ import annotations

from typing import Optional

from backend.engine.chord_reducer import reduce_folded_event, simplify_chord_symbol
from backend.engine.fretboard_solver import solve_fretboard
from backend.engine.key_shifter import shift_score_key
from backend.engine.octave_folder import fold_score
from backend.exporters.ascii_mando import export_ascii_mandolin
from backend.models.score_ir import (
    ChordEvent,
    Measure,
    ScoreIR,
    TransposeConfig,
    TransposedEvent,
    TransposedMeasure,
    TransposedScore,
    TranspositionError,
    TuningSpec,
)


def _preprocess_beginner_simplifications(
    score: ScoreIR,
    config: TransposeConfig,
) -> tuple[ScoreIR, list[str]]:
    """Apply optional chord-extension, passing-chord, and fast-ornament simplifications."""
    if not (
        config.simplify_chord_extensions
        or config.reduce_passing_chords
        or config.simplify_fast_ornaments
    ):
        return score, []

    warnings: list[str] = []
    simplified_chord_count = 0
    dropped_passing_chords = 0
    dropped_ornaments = 0
    new_measures: list[Measure] = []

    for measure in score.measures:
        events = list(measure.events)

        # 1. Simplify chord extensions (e.g. Cmaj7 -> C, G6 -> G, Dsus4 -> D, Am7 -> Am)
        if config.simplify_chord_extensions:
            updated_ext: list[ChordEvent] = []
            for ev in events:
                if ev.chord_symbol:
                    simplified = simplify_chord_symbol(ev.chord_symbol)
                    if simplified and simplified != ev.chord_symbol:
                        simplified_chord_count += 1
                        ev = ev.model_copy(update={"chord_symbol": simplified})
                updated_ext.append(ev)
            events = updated_ext

        # 2. Reduce brief passing chords (< 1.0 beat) when another chord anchors the measure
        if config.reduce_passing_chords:
            anchor_chords = [
                ev for ev in events
                if ev.chord_symbol is not None and ev.duration_beats >= 1.0
            ]
            if anchor_chords:
                updated_passing: list[ChordEvent] = []
                for ev in events:
                    if ev.chord_symbol is not None and ev.duration_beats < 1.0:
                        dropped_passing_chords += 1
                        ev = ev.model_copy(update={"chord_symbol": None})
                    updated_passing.append(ev)
                events = updated_passing

        # 3. Simplify fast ornaments (< 0.25 beat single notes adjacent to a longer note)
        if config.simplify_fast_ornaments and len(events) >= 2:
            pruned: list[ChordEvent] = []
            i = 0
            while i < len(events):
                ev = events[i]
                is_fast_ornament = (
                    not ev.is_rest
                    and len(ev.notes) == 1
                    and ev.chord_symbol is None
                    and ev.duration_beats < 0.25
                )
                if is_fast_ornament:
                    # Prefer merging duration into the next longer note, else previous longer note
                    if i + 1 < len(events) and events[i + 1].duration_beats >= 0.25:
                        nxt = events[i + 1]
                        events[i + 1] = nxt.model_copy(
                            update={
                                "offset_beats": ev.offset_beats,
                                "duration_beats": round(
                                    (nxt.duration_beats + ev.duration_beats) * 10000
                                )
                                / 10000.0,
                            }
                        )
                        dropped_ornaments += 1
                        i += 1
                        continue
                    if pruned and pruned[-1].duration_beats >= 0.25:
                        prev = pruned[-1]
                        pruned[-1] = prev.model_copy(
                            update={
                                "duration_beats": round(
                                    (prev.duration_beats + ev.duration_beats) * 10000
                                )
                                / 10000.0,
                            }
                        )
                        dropped_ornaments += 1
                        i += 1
                        continue
                pruned.append(ev)
                i += 1
            events = pruned

        new_measures.append(measure.model_copy(update={"events": tuple(events)}))

    if simplified_chord_count > 0:
        warnings.append(
            f"Simplified {simplified_chord_count} extended chord symbol(s) to core major/minor shapes."
        )
    if dropped_passing_chords > 0:
        warnings.append(
            f"Reduced {dropped_passing_chords} brief passing chord change(s) (< 1 beat) for beginner playability."
        )
    if dropped_ornaments > 0:
        warnings.append(
            f"Simplified {dropped_ornaments} fast ornament note(s) (< 0.25 beats) for beginner playability."
        )

    return score.model_copy(update={"measures": tuple(new_measures)}), warnings


def transpose_score(
    score: ScoreIR,
    config: Optional[TransposeConfig] = None,
) -> TransposedScore:
    """Deterministically transpose a canonical guitar ``ScoreIR`` to 8-string mandolin.

    Executes the full transposition pipeline:
      1. Key detection & optional mandolin-friendly key shifting.
      2. Optional beginner chord/ornament simplification.
      3. Phrase-aware (or note-level) octave folding into mandolin range.
      4. Tiered chord dictionary lookup / N-to-M chord reduction.
      5. Viterbi dynamic-programming fretboard placement optimization.
      6. Optional technique stripping & warning aggregation.
    """
    if not isinstance(score, ScoreIR):
        raise TranspositionError(f"Expected ScoreIR input, got {type(score).__name__}.")

    cfg = config if config is not None else TransposeConfig()
    target_tuning = TuningSpec.mandolin_standard()

    # Stage 0: Key detection & optional key shift
    key_result = shift_score_key(score, cfg)
    working_score = key_result.score

    # Stage 0.5: Optional beginner simplifications
    working_score, prep_warnings = _preprocess_beginner_simplifications(working_score, cfg)

    # Stage 1: Octave folding
    folded_events = fold_score(working_score, config=cfg, target_tuning=target_tuning)

    # Stage 2: Tiered chord dictionary lookup & algorithmic reduction
    reduced_events = tuple(
        reduce_folded_event(fe, config=cfg, target_tuning=target_tuning)
        for fe in folded_events
    )

    # Stage 3: Viterbi fretboard solver
    solved_events = solve_fretboard(
        reduced_events,
        config=cfg,
        target_tuning=target_tuning,
    )

    # Stage 4: Optional technique stripping
    if cfg.strip_techniques:
        solved_events = tuple(
            ev.model_copy(
                update={
                    "placements": tuple(
                        p.model_copy(update={"technique": None})
                        for p in ev.placements
                    )
                }
            )
            for ev in solved_events
        )

    # Group solved events back into their original measures
    events_by_measure: dict[int, list[TransposedEvent]] = {
        idx: [] for idx in range(len(working_score.measures))
    }
    for fe, te in zip(folded_events, solved_events, strict=True):
        events_by_measure[fe.measure_index].append(te)

    transposed_measures: list[TransposedMeasure] = []
    summary_warnings: list[str] = []
    seen_warnings: set[str] = set()

    def _add_summary(msg: str) -> None:
        if msg not in seen_warnings:
            seen_warnings.add(msg)
            summary_warnings.append(msg)

    for w in key_result.warnings:
        _add_summary(w)
    for w in prep_warnings:
        _add_summary(w)

    for m_idx, measure in enumerate(working_score.measures):
        m_events = tuple(events_by_measure[m_idx])
        transposed_measures.append(
            TransposedMeasure(
                number=measure.number,
                time_signature=measure.time_signature,
                events=m_events,
            )
        )
        for ev in m_events:
            for warning in ev.warnings:
                _add_summary(f"Measure {measure.number}: {warning}")

    return TransposedScore(
        title=working_score.title,
        artist=working_score.artist,
        target_tuning=target_tuning,
        config=cfg,
        measures=tuple(transposed_measures),
        summary_warnings=tuple(summary_warnings),
        applied_semitone_shift=key_result.applied_semitone_shift,
        detected_key_before=key_result.detected_key_before,
        effective_key_after=key_result.effective_key_after,
    )


def transpose_to_ascii(
    score: ScoreIR,
    config: Optional[TransposeConfig] = None,
) -> tuple[TransposedScore, str]:
    """Transpose a ``ScoreIR`` and render it to aligned 4-line ASCII mandolin TAB."""
    transposed = transpose_score(score, config=config)
    ascii_tab = export_ascii_mandolin(transposed)
    return transposed, ascii_tab
