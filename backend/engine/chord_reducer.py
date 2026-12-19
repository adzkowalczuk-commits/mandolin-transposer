"""Phase 2B & Phase 5: 6-string to 4-course chord reduction and tiered mandolin dictionary.

Provides a 3-tier verified mandolin voicing dictionary (``beginner``, ``intermediate``,
``expert``) in ``mandolin_chords.json``, optional chord-extension simplification for
beginners, and deterministic voice-leading pitch reduction respecting
``config.max_simultaneous_notes``.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Optional, Sequence

from backend.engine.octave_folder import FoldedEvent, FoldedNote
from backend.models.score_ir import (
    MANDOLIN_COURSE_COUNT,
    ChordVoicingTier,
    MandolinPlacement,
    TransposeConfig,
    TranspositionError,
    TuningSpec,
)

_CHORD_DICT_PATH = Path(__file__).with_name("mandolin_chords.json")

_GUIDE_TONE_INTERVALS: frozenset[int] = frozenset({3, 4, 10, 11})
_COLOR_EXTENSION_INTERVALS: frozenset[int] = frozenset({2, 5, 6, 8, 9})
_TIERS: tuple[ChordVoicingTier, ...] = ("beginner", "intermediate", "expert")
_CHORD_ROOT_RE = re.compile(r"^([A-G][#b]?)(.*)$")

VoicingTuple = tuple[Optional[int], Optional[int], Optional[int], Optional[int]]
TieredChordDict = dict[str, dict[ChordVoicingTier, VoicingTuple]]


@dataclass(frozen=True, slots=True)
class ReducedEvent:
    """Result of applying dictionary lookup or N-to-M chord reduction to a FoldedEvent."""

    folded_event: FoldedEvent
    retained_notes: tuple[FoldedNote, ...]
    dropped_midi_pitches: tuple[int, ...] = ()
    used_dictionary_voicing: bool = False
    dictionary_placements: Optional[tuple[MandolinPlacement, ...]] = None
    warnings: tuple[str, ...] = ()


def _parse_voicing_list(symbol: str, frets: object) -> VoicingTuple:
    """Validate and parse a 4-element fret list into a ``VoicingTuple``."""
    if not isinstance(frets, list) or len(frets) != 4:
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
    return (parsed[0], parsed[1], parsed[2], parsed[3])


@lru_cache(maxsize=1)
def load_tiered_chord_dictionary() -> TieredChordDict:
    """Load and validate the 3-tier mandolin chord voicing dictionary from JSON.

    Supports both tiered entries (``{"beginner": [...], "intermediate": [...], "expert": [...]}``)
    and legacy flat 4-element list entries for backward compatibility.
    """
    if not _CHORD_DICT_PATH.is_file():
        raise TranspositionError(f"Mandolin chord dictionary not found at {_CHORD_DICT_PATH}.")

    raw = json.loads(_CHORD_DICT_PATH.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise TranspositionError("mandolin_chords.json must contain a JSON object.")

    tiered: TieredChordDict = {}
    for symbol, entry in raw.items():
        if not isinstance(symbol, str):
            raise TranspositionError(f"Chord symbol must be a string, got {symbol!r}.")
        if isinstance(entry, list):
            # Legacy flat list: apply to all 3 tiers
            voicing = _parse_voicing_list(symbol, entry)
            tiered[symbol] = {tier: voicing for tier in _TIERS}
        elif isinstance(entry, dict):
            tier_map: dict[ChordVoicingTier, VoicingTuple] = {}
            for tier in _TIERS:
                if tier not in entry:
                    raise TranspositionError(
                        f"Chord dictionary entry '{symbol}' missing required tier '{tier}'."
                    )
                tier_map[tier] = _parse_voicing_list(f"{symbol}.{tier}", entry[tier])
            tiered[symbol] = tier_map
        else:
            raise TranspositionError(
                f"Invalid chord dictionary entry for '{symbol}': expected tier dict or fret list."
            )
    return tiered


def load_chord_dictionary(tier: ChordVoicingTier = "intermediate") -> dict[str, VoicingTuple]:
    """Return a flat ``symbol -> VoicingTuple`` mapping for the requested voicing tier."""
    tiered = load_tiered_chord_dictionary()
    return {symbol: tier_map[tier] for symbol, tier_map in tiered.items()}


def simplify_chord_symbol(symbol: Optional[str]) -> Optional[str]:
    """Strip color/extension suffixes so beginners play core major/minor triad shapes.

    Examples:
        - ``"Cmaj7"`` -> ``"C"``
        - ``"G6"`` -> ``"G"``
        - ``"Dsus4"`` -> ``"D"``
        - ``"Am7"`` -> ``"Am"``
        - ``"G/B"`` -> ``"G"``
    """
    if symbol is None:
        return None
    cleaned = symbol.strip()
    if not cleaned:
        return None
    base = cleaned.split("/")[0].replace("_chop", "").strip()
    m = _CHORD_ROOT_RE.match(base)
    if not m:
        return cleaned
    root, suffix = m.group(1), m.group(2)
    lower_suffix = suffix.lower()
    if lower_suffix.startswith("m") and not lower_suffix.startswith("maj"):
        return f"{root}m"
    return root


def normalize_chord_symbol(
    symbol: Optional[str],
    *,
    simplify_extensions: bool = False,
) -> Optional[str]:
    """Normalize a chord symbol for dictionary lookup."""
    if symbol is None:
        return None
    cleaned = symbol.strip()
    if not cleaned:
        return None
    if simplify_extensions:
        return simplify_chord_symbol(cleaned)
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
    """Apply tiered dictionary lookup or algorithmic chord reduction to a ``FoldedEvent``.

    When ``config.chord_voicing_tier == "beginner"`` and a dictionary chord matches,
    all 4 courses of the verified open beginner voicing are preserved; for non-dictionary
    polyphony, ``config.max_simultaneous_notes`` caps simultaneous voices.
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

    # Dictionary Override Rule: config enabled, >= 3 notes, and symbol matches tiered dictionary.
    if cfg.use_chord_dictionary and len(event.notes) >= 3 and event.chord_symbol:
        norm_symbol = normalize_chord_symbol(
            event.chord_symbol,
            simplify_extensions=cfg.simplify_chord_extensions,
        )
        chord_dict = load_chord_dictionary(tier=cfg.chord_voicing_tier)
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
        target_count=cfg.max_simultaneous_notes,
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
