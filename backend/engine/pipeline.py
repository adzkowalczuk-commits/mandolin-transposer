"""Phase 2E: End-to-end deterministic Guitar-to-8-String-Mandolin pipeline orchestrator.

Chains octave folding, 6-to-4 chord reduction, Viterbi fretboard solving, and
4-line ASCII mandolin TAB export into a clean, typed API.
"""

from __future__ import annotations

from typing import Optional

from backend.engine.chord_reducer import reduce_folded_event
from backend.engine.fretboard_solver import solve_fretboard
from backend.engine.octave_folder import fold_score
from backend.exporters.ascii_mando import export_ascii_mandolin
from backend.models.score_ir import (
    ScoreIR,
    TransposeConfig,
    TransposedEvent,
    TransposedMeasure,
    TransposedScore,
    TranspositionError,
    TuningSpec,
)


def transpose_score(
    score: ScoreIR,
    config: Optional[TransposeConfig] = None,
) -> TransposedScore:
    """Deterministically transpose a canonical guitar ``ScoreIR`` to 8-string mandolin.

    Executes the full Phase 2 pipeline:
      1. Phrase-aware (or note-level) octave folding into mandolin range.
      2. 6-to-4 chord reduction / mandolin chord dictionary lookup.
      3. Viterbi dynamic-programming fretboard placement optimization.
      4. Reassembly into measures and aggregation of summary warnings.

    Args:
        score: Validated input ``ScoreIR`` instance.
        config: Optional transposition parameters (defaults to ``TransposeConfig()``).

    Returns:
        Immutable ``TransposedScore`` targeting standard 8-string mandolin (G3-D4-A4-E5).

    Raises:
        TranspositionError: If ``score`` is not a valid ``ScoreIR`` or transposition fails.
    """
    if not isinstance(score, ScoreIR):
        raise TranspositionError(f"Expected ScoreIR input, got {type(score).__name__}.")

    cfg = config if config is not None else TransposeConfig()
    target_tuning = TuningSpec.mandolin_standard()

    # Stage 1: Octave folding
    folded_events = fold_score(score, config=cfg, target_tuning=target_tuning)

    # Stage 2: Chord dictionary lookup & 6-to-4 chord reduction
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

    # Group solved events back into their original measures
    events_by_measure: dict[int, list[TransposedEvent]] = {
        idx: [] for idx in range(len(score.measures))
    }
    for fe, te in zip(folded_events, solved_events, strict=True):
        events_by_measure[fe.measure_index].append(te)

    transposed_measures: list[TransposedMeasure] = []
    summary_warnings: list[str] = []
    seen_warnings: set[str] = set()

    for m_idx, measure in enumerate(score.measures):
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
                tagged = f"Measure {measure.number}: {warning}"
                if tagged not in seen_warnings:
                    seen_warnings.add(tagged)
                    summary_warnings.append(tagged)

    return TransposedScore(
        title=score.title,
        artist=score.artist,
        target_tuning=target_tuning,
        config=cfg,
        measures=tuple(transposed_measures),
        summary_warnings=tuple(summary_warnings),
    )


def transpose_to_ascii(
    score: ScoreIR,
    config: Optional[TransposeConfig] = None,
) -> tuple[TransposedScore, str]:
    """Transpose a ``ScoreIR`` and render it to aligned 4-line ASCII mandolin TAB.

    Args:
        score: Validated input ``ScoreIR`` instance.
        config: Optional transposition parameters.

    Returns:
        Tuple of ``(TransposedScore, ascii_tab_string)``.
    """
    transposed = transpose_score(score, config=config)
    ascii_tab = export_ascii_mandolin(transposed)
    return transposed, ascii_tab
