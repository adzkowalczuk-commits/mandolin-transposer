"""Phase 2B: 6-string to 4-course chord reduction and mandolin voicing dictionary.

Provides both a verified starter dictionary of idiomatic 4-course mandolin
voicings (``mandolin_chords.json``) and a deterministic music-theoretic
voice-leading pitch reducer for arbitrary polyphonic events.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Optional, Sequence

from backend.engine.octave_folder import FoldedEvent, FoldedNote
from backend.models.score_ir import (
    MANDOLIN_COURSE_COUNT,
    MandolinPlacement,
    TransposeConfig,
    TranspositionError,
    TuningSpec,
)

_CHORD_DICT_PATH = Path(__file__).with_name("mandolin_chords.json")

_GUIDE_TONE_INTERVALS: frozenset[int] = frozenset({3, 4, 10, 11})
_COLOR_EXTENSION_INTERVALS: frozenset[int] = frozenset({2, 5, 6, 8, 9})

VoicingTuple = tuple[Optional[int], Optional[int], Optional[int], Optional[int]]


@dataclass(frozen=True, slots=True)
class ReducedEvent:
    """Result of applying dictionary lookup or 6-to-4 chord reduction to a FoldedEvent."""

    folded_event: FoldedEvent
    retained_notes: tuple[FoldedNote, ...]
    dropped_midi_pitches: tuple[int, ...] = ()
    used_dictionary_voicing: bool = False
    dictionary_placements: Optional[tuple[MandolinPlacement, ...]] = None
    warnings: tuple[str, ...] = ()


@lru_cache(maxsize=1)
def load_chord_dictionary() -> dict[str, VoicingTuple]:
    """Load and validate the verified mandolin chord voicing dictionary from JSON.

    Each entry maps a normalized chord symbol to a 4-tuple of frets ordered from
    lowest course to highest course: ``(G3_fret, D4_fret, A4_fret, E5_fret)``,
    where ``None`` indicates a muted course.
    """
    if not _CHORD_DICT_PATH.is_file():
        raise TranspositionError(f"Mandolin chord dictionary not found at {_CHORD_DICT_PATH}.")

    raw = json.loads(_CHORD_DICT_PATH.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise TranspositionError("mandolin_chords.json must contain a JSON object.")

    dictionary: dict[str, VoicingTuple] = {}
    for symbol, frets in raw.items():
        if not isinstance(symbol, str) or not isinstance(frets, list) or len(frets) != 4:
            raise TranspositionError(
                f"Invalid chord dictionary entry for '{symbol}': expected 4-element fret list."
            )
        parsed: list[Optional[int]] = []
        for fret in frets:
            if fret is None:
                parsed.append(None)
            elif isinstance(fret, int) and not isinstance(fret, bool) and 0 <= fret <= 20:
                parsed.append(fret)
            else:
                raise TranspositionError(
                    f"Invalid fret value {fret!r} in chord dictionary entry '{symbol}'."
                )
        dictionary[symbol] = (parsed[0], parsed[1], parsed[2], parsed[3])
    return dictionary


def normalize_chord_symbol(symbol: Optional[str]) -> Optional[str]:
    """Normalize a chord symbol for dictionary lookup."""
    if symbol is None:
        return None
    cleaned = symbol.strip()
    if not cleaned:
        return None
    if cleaned.endswith("maj") and len(cleaned) > 3 and not cleaned.endswith("maj7"):
        return cleaned[:-3]
    if cleaned.endswith("min") and len(cleaned) > 3:
        return f"{cleaned[:-3]}m"
    return cleaned


def _voicing_respects_config(voicing: VoicingTuple, config: TransposeConfig) -> bool:
    """Return True if all sounded frets in ``voicing`` satisfy max_fret and max_chord_stretch."""
    sounded = [f for f in voicing if f is not None]
    if not sounded:
        return False
    if any(f > config.max_fret for f in sounded):
        return False
    fretted = [f for f in sounded if f > 0]
    if len(fretted) >= 2 and (max(fretted) - min(fretted)) > config.max_chord_stretch:
        return False
    return True


def _build_dictionary_placements(
    voicing: VoicingTuple,
    target_tuning: TuningSpec,
) -> tuple[MandolinPlacement, ...]:
    """Convert a ``(G3, D4, A4, E5)`` voicing tuple into sorted ``MandolinPlacement`` objects.

    Placements are ordered from lowest course (4 = G3) to highest course (1 = E5).
    """
    placements: list[MandolinPlacement] = []
    for idx, fret in enumerate(voicing):
        if fret is None:
            continue
        course = MANDOLIN_COURSE_COUNT - idx  # idx 0 -> course 4 (G3), idx 3 -> course 1 (E5)
        midi_pitch = target_tuning.fret_to_midi(course, fret)
        placements.append(
            MandolinPlacement(
                course=course,
                fret=fret,
                midi_pitch=midi_pitch,
                octave_shift_applied=0,
                technique=None,
            )
        )
    return tuple(placements)


def reduce_pitches(
    pitches: Sequence[int],
    target_count: int = MANDOLIN_COURSE_COUNT,
) -> tuple[tuple[int, ...], tuple[int, ...]]:
    """Reduce an arbitrary set of MIDI pitches to at most ``target_count`` voices.

    Priority order (highest retention priority first):
      1. Highest pitch (melody voice, mandatory).
      2. Lowest pitch (root / bass anchor).
      3. Guide tones relative to root (minor/major 3rd: +3/+4, minor/major 7th: +10/+11 mod 12).
      4. Color extensions (+2, +5, +6, +8, +9 mod 12).
      5. Perfect 5th (+7 mod 12).
      6. Doubled pitch classes already present in a higher-priority slot (dropped first).

    Args:
        pitches: Input MIDI pitches (may contain duplicates).
        target_count: Maximum number of pitches to retain (must be >= 1).

    Returns:
        ``(retained_pitches, dropped_pitches)``, both sorted ascending.
    """
    if target_count < 1:
        raise ValueError(f"target_count must be >= 1, got {target_count}.")

    unique_sorted = sorted(set(pitches))
    if len(unique_sorted) <= target_count:
        return tuple(unique_sorted), ()

    if target_count == 1:
        highest = unique_sorted[-1]
        dropped = tuple(p for p in unique_sorted if p != highest)
        return (highest,), dropped

    highest = unique_sorted[-1]
    lowest = unique_sorted[0]
    root_pc = lowest % 12

    selected: list[int] = [lowest, highest]
    covered_pcs: set[int] = {lowest % 12, highest % 12}
    remaining: list[int] = list(unique_sorted[1:-1])

    while len(selected) < target_count and remaining:
        def _rank_key(pitch: int) -> tuple[int, int]:
            pc = pitch % 12
            if pc in covered_pcs:
                # Doubled pitch classes are dropped first (lowest retention priority).
                return (6, -pitch)
            interval = (pc - root_pc) % 12
            if interval in _GUIDE_TONE_INTERVALS:
                return (3, -pitch)
            if interval in _COLOR_EXTENSION_INTERVALS:
                return (4, -pitch)
            if interval == 7:
                return (5, -pitch)
            return (6, -pitch)

        remaining.sort(key=_rank_key)
        chosen = remaining.pop(0)
        selected.append(chosen)
        covered_pcs.add(chosen % 12)

    retained_sorted = tuple(sorted(selected))
    retained_set = set(retained_sorted)
    dropped_sorted = tuple(p for p in unique_sorted if p not in retained_set)
    return retained_sorted, dropped_sorted


def reduce_folded_event(
    event: FoldedEvent,
    config: Optional[TransposeConfig] = None,
    target_tuning: Optional[TuningSpec] = None,
) -> ReducedEvent:
    """Apply dictionary lookup or 6-to-4 algorithmic chord reduction to a ``FoldedEvent``.

    Args:
        event: Octave-folded event.
        config: Transposition configuration.
        target_tuning: Target mandolin tuning.

    Returns:
        ``ReducedEvent`` with either fixed ``dictionary_placements`` or reduced ``retained_notes``.
    """
    cfg = config or TransposeConfig()
    tuning = target_tuning or TuningSpec.mandolin_standard()

    if event.is_rest or not event.notes:
        return ReducedEvent(
            folded_event=event,
            retained_notes=(),
            dropped_midi_pitches=(),
            used_dictionary_voicing=False,
            dictionary_placements=None,
            warnings=event.warnings,
        )

    # Dictionary Override Rule: config enabled, >= 3 notes, and symbol matches dictionary.
    if cfg.use_chord_dictionary and len(event.notes) >= 3 and event.chord_symbol:
        norm_symbol = normalize_chord_symbol(event.chord_symbol)
        chord_dict = load_chord_dictionary()
        if norm_symbol is not None and norm_symbol in chord_dict:
            voicing = chord_dict[norm_symbol]
            if _voicing_respects_config(voicing, cfg):
                placements = _build_dictionary_placements(voicing, tuning)
                return ReducedEvent(
                    folded_event=event,
                    retained_notes=event.notes,
                    dropped_midi_pitches=(),
                    used_dictionary_voicing=True,
                    dictionary_placements=placements,
                    warnings=event.warnings,
                )

    # Deduplicate FoldedNotes by folded_midi (keeping first encountered metadata).
    by_pitch: dict[int, FoldedNote] = {}
    for note in event.notes:
        if note.folded_midi not in by_pitch:
            by_pitch[note.folded_midi] = note

    retained_pitches, dropped_pitches = reduce_pitches(
        list(by_pitch.keys()),
        target_count=MANDOLIN_COURSE_COUNT,
    )
    retained_notes = tuple(by_pitch[p] for p in retained_pitches)

    return ReducedEvent(
        folded_event=event,
        retained_notes=retained_notes,
        dropped_midi_pitches=dropped_pitches,
        used_dictionary_voicing=False,
        dictionary_placements=None,
        warnings=event.warnings,
    )
