"""Phase 5: Mandolin-friendly key detection, auto-open-key shifting, and chord transposition.

Uses pure-NumPy Krumhansl-Schmuckler pitch-class profiles to estimate a score's
tonic/mode and optionally shifts both MIDI pitches and chord symbols by the
smallest semitone offset into an open-course mandolin key (G, D, A, C / Em, Bm, Am, Dm).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Literal, Optional

import numpy as np

from backend.models.score_ir import (
    ChordEvent,
    Measure,
    NoteEvent,
    ScoreIR,
    TransposeConfig,
)

# Krumhansl-Schmuckler pitch-class profiles (C=0 .. B=11)
_MAJOR_PROFILE = np.array(
    [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88],
    dtype=np.float64,
)
_MINOR_PROFILE = np.array(
    [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17],
    dtype=np.float64,
)

# Open mandolin courses: G3 (7), D4 (2), A4 (9), E5 (4)
_OPEN_MANDOLIN_PCS: frozenset[int] = frozenset({7, 2, 9, 4})

# Target open mandolin keys (tonic pitch classes)
_OPEN_MAJOR_KEYS: frozenset[int] = frozenset({7, 2, 9, 0})    # G, D, A, C
_OPEN_MINOR_KEYS: frozenset[int] = frozenset({4, 11, 9, 2})   # Em, Bm, Am, Dm

# Keys that prefer flat accidental spellings
_FLAT_MAJOR_KEYS: frozenset[int] = frozenset({5, 10, 3, 8, 1, 6})  # F, Bb, Eb, Ab, Db, Gb
_FLAT_MINOR_KEYS: frozenset[int] = frozenset({2, 7, 0, 5, 10, 3})  # Dm, Gm, Cm, Fm, Bbm, Ebm

_SHARP_NAMES: tuple[str, ...] = (
    "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B",
)
_FLAT_NAMES: tuple[str, ...] = (
    "C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B",
)

_NOTE_NAME_TO_PC: dict[str, int] = {
    "C": 0, "B#": 0,
    "C#": 1, "Db": 1,
    "D": 2,
    "D#": 3, "Eb": 3,
    "E": 4, "Fb": 4,
    "F": 5, "E#": 5,
    "F#": 6, "Gb": 6,
    "G": 7,
    "G#": 8, "Ab": 8,
    "A": 9,
    "A#": 10, "Bb": 10,
    "B": 11, "Cb": 11,
}

_CHORD_TRANSPOSE_RE = re.compile(r"^([A-G][#b]?)(.*?)(?:/([A-G][#b]?))?$")


@dataclass(frozen=True, slots=True)
class KeyShiftResult:
    """Output of key detection and optional semitone transposition."""

    score: ScoreIR
    applied_semitone_shift: int
    detected_key_before: Optional[str]
    effective_key_after: Optional[str]
    warnings: tuple[str, ...] = ()


def _prefer_flats(tonic_pc: int, mode: Literal["major", "minor"]) -> bool:
    """Return True if the given key conventionally uses flat spellings."""
    if mode == "major":
        return tonic_pc in _FLAT_MAJOR_KEYS
    return tonic_pc in _FLAT_MINOR_KEYS


def _format_key_name(tonic_pc: int, mode: Literal["major", "minor"]) -> str:
    """Format a tonic pitch class and mode into a human-readable key string."""
    names = _FLAT_NAMES if _prefer_flats(tonic_pc, mode) else _SHARP_NAMES
    return f"{names[tonic_pc % 12]} {mode}"


def _build_pc_histogram(score: ScoreIR) -> np.ndarray:
    """Compute a 12-bin duration-weighted pitch-class histogram from ``score``."""
    hist = np.zeros(12, dtype=np.float64)
    for measure in score.measures:
        for ev in measure.events:
            if ev.is_rest:
                continue
            for note in ev.notes:
                hist[note.midi_pitch % 12] += note.duration_beats
    return hist


def detect_key(score: ScoreIR) -> Optional[tuple[int, Literal["major", "minor"]]]:
    """Estimate ``(tonic_pc, mode)`` via Krumhansl-Schmuckler profile correlation."""
    hist = _build_pc_histogram(score)
    if float(np.sum(hist)) <= 0.0:
        return None
    if float(np.std(hist)) == 0.0:
        # Uniform histogram across all 12 pitch classes; default to C major
        return (0, "major")

    best_score = -float("inf")
    best_key: tuple[int, Literal["major", "minor"]] = (0, "major")

    for tonic in range(12):
        maj_rot = np.roll(_MAJOR_PROFILE, tonic)
        min_rot = np.roll(_MINOR_PROFILE, tonic)
        maj_corr = float(np.corrcoef(hist, maj_rot)[0, 1])
        min_corr = float(np.corrcoef(hist, min_rot)[0, 1])

        if maj_corr > best_score:
            best_score = maj_corr
            best_key = (tonic, "major")
        if min_corr > best_score:
            best_score = min_corr
            best_key = (tonic, "minor")

    return best_key


def transpose_chord_symbol(
    symbol: Optional[str],
    semitones: int,
    *,
    use_flats: bool = False,
) -> Optional[str]:
    """Transpose a chord symbol (including optional slash bass) by ``semitones``."""
    if symbol is None or semitones == 0:
        return symbol
    cleaned = symbol.strip()
    if not cleaned:
        return symbol

    m = _CHORD_TRANSPOSE_RE.match(cleaned)
    if not m:
        return symbol

    root_str, quality, bass_str = m.group(1), m.group(2), m.group(3)
    if root_str not in _NOTE_NAME_TO_PC:
        return symbol

    names = _FLAT_NAMES if use_flats else _SHARP_NAMES
    new_root = names[(_NOTE_NAME_TO_PC[root_str] + semitones) % 12]
    if bass_str and bass_str in _NOTE_NAME_TO_PC:
        new_bass = names[(_NOTE_NAME_TO_PC[bass_str] + semitones) % 12]
        return f"{new_root}{quality}/{new_bass}"
    return f"{new_root}{quality}"


def _open_course_friendliness(
    hist: np.ndarray,
    detected_key: Optional[tuple[int, Literal["major", "minor"]]],
    delta: int,
) -> float:
    """Evaluate how mandolin-friendly the score becomes when shifted by ``delta`` semitones."""
    shifted_hist = np.roll(hist, delta)
    score = 0.0
    for pc in range(12):
        weight = float(shifted_hist[pc])
        if weight <= 0.0:
            continue
        if pc in _OPEN_MANDOLIN_PCS:
            score += 3.0 * weight
        else:
            score += 1.0 * weight

    if detected_key is not None:
        tonic_pc, mode = detected_key
        shifted_tonic = (tonic_pc + delta) % 12
        is_target = (
            shifted_tonic in _OPEN_MAJOR_KEYS
            if mode == "major"
            else shifted_tonic in _OPEN_MINOR_KEYS
        )
        if is_target:
            score += 2.0

    score -= 0.5 * abs(delta)
    return score


def shift_score_key(
    score: ScoreIR,
    config: TransposeConfig,
) -> KeyShiftResult:
    """Detect score key and apply manual or automatic mandolin-friendly semitone shifting.

    Args:
        score: Input canonical ``ScoreIR``.
        config: ``TransposeConfig`` specifying ``semitone_shift``, ``auto_open_key``,
            and ``max_key_shift_semitones``.

    Returns:
        ``KeyShiftResult`` with shifted ``ScoreIR``, detected/effective key strings,
        and any informative warnings.
    """
    hist = _build_pc_histogram(score)
    detected = detect_key(score)
    key_before = _format_key_name(detected[0], detected[1]) if detected else None

    delta = 0
    if config.semitone_shift != 0:
        delta = config.semitone_shift
    elif config.auto_open_key and float(np.sum(hist)) > 0.0:
        max_shift = config.max_key_shift_semitones
        candidates = list(range(-max_shift, max_shift + 1))
        # Evaluate candidates; break ties in favor of smaller |delta|
        delta = max(
            candidates,
            key=lambda d: (_open_course_friendliness(hist, detected, d), -abs(d)),
        )

    if delta == 0:
        return KeyShiftResult(
            score=score,
            applied_semitone_shift=0,
            detected_key_before=key_before,
            effective_key_after=key_before,
            warnings=(),
        )

    if detected is not None:
        new_tonic = (detected[0] + delta) % 12
        new_mode = detected[1]
        key_after = _format_key_name(new_tonic, new_mode)
        use_flats = _prefer_flats(new_tonic, new_mode)
    else:
        key_after = None
        use_flats = False

    shifted_measures: list[Measure] = []
    for measure in score.measures:
        shifted_events: list[ChordEvent] = []
        for ev in measure.events:
            new_symbol = transpose_chord_symbol(
                ev.chord_symbol, delta, use_flats=use_flats
            )
            if ev.is_rest:
                shifted_events.append(ev.model_copy(update={"chord_symbol": new_symbol}))
                continue

            shifted_notes = tuple(
                NoteEvent(
                    midi_pitch=max(0, min(127, note.midi_pitch + delta)),
                    duration_beats=note.duration_beats,
                    source_string=note.source_string,
                    source_fret=note.source_fret,
                    technique=note.technique,
                )
                for note in ev.notes
            )
            shifted_events.append(
                ev.model_copy(
                    update={
                        "notes": shifted_notes,
                        "chord_symbol": new_symbol,
                    }
                )
            )
        shifted_measures.append(measure.model_copy(update={"events": tuple(shifted_events)}))

    shifted_score = score.model_copy(update={"measures": tuple(shifted_measures)})
    sign = "+" if delta > 0 else ""
    unit = "semitone" if abs(delta) == 1 else "semitones"
    if key_before and key_after:
        reason = (
            "for open mandolin courses"
            if config.semitone_shift == 0
            else "per manual transpose setting"
        )
        warn = f"Key shifted by {sign}{delta} {unit} ({key_before} -> {key_after}) {reason}."
    else:
        warn = f"Key shifted by {sign}{delta} {unit}."

    return KeyShiftResult(
        score=shifted_score,
        applied_semitone_shift=delta,
        detected_key_before=key_before,
        effective_key_after=key_after,
        warnings=(warn,),
    )
