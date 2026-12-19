"""Canonical intermediate representation (ScoreIR), output models, tunings, and exceptions.

Defines the immutable Pydantic v2 data structures shared across all stages of the
Guitar-to-8-String-Mandolin transposition pipeline.
"""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

# ---------------------------------------------------------------------------
# Instrument & MIDI Constants
# ---------------------------------------------------------------------------

MANDOLIN_OPEN_MIDI: tuple[int, int, int, int] = (55, 62, 69, 76)  # G3, D4, A4, E5
MANDOLIN_MIN_MIDI: int = 55
MANDOLIN_MAX_PHYSICAL_FRET: int = 20
MANDOLIN_MAX_MIDI: int = MANDOLIN_OPEN_MIDI[-1] + MANDOLIN_MAX_PHYSICAL_FRET  # 96
MANDOLIN_COURSE_COUNT: int = 4

GUITAR_STANDARD_MIDI: tuple[int, ...] = (40, 45, 50, 55, 59, 64)
GUITAR_DROP_D_MIDI: tuple[int, ...] = (38, 45, 50, 55, 59, 64)
GUITAR_DADGAD_MIDI: tuple[int, ...] = (38, 45, 50, 55, 57, 62)
GUITAR_EB_MIDI: tuple[int, ...] = (39, 44, 49, 54, 58, 63)

TechniqueType = Literal["hammer_on", "pull_off", "slide", "bend", "mute"]
OctaveMode = Literal["phrase_aware", "note_level"]
ChordVoicingTier = Literal["beginner", "intermediate", "expert"]
SkillLevel = Literal["beginner", "intermediate", "expert", "custom"]

_VALID_TIME_SIG_DENOMINATORS: frozenset[int] = frozenset({1, 2, 4, 8, 16, 32, 64})


# ---------------------------------------------------------------------------
# Custom Exceptions
# ---------------------------------------------------------------------------


class TranspositionError(Exception):
    """Base exception for all transposition engine failures."""


class InvalidTuningError(TranspositionError):
    """Raised when a tuning specification or string/course index is invalid."""


class UnplayablePitchError(TranspositionError):
    """Raised when a pitch or fret cannot be represented on the target instrument."""


# ---------------------------------------------------------------------------
# Base Model
# ---------------------------------------------------------------------------


class _ImmutableModel(BaseModel):
    """Strict, frozen Pydantic v2 base model."""

    model_config = ConfigDict(frozen=True, extra="forbid")


# ---------------------------------------------------------------------------
# Tuning & Configuration Models
# ---------------------------------------------------------------------------


class TuningSpec(_ImmutableModel):
    """Stringed instrument tuning specification (low-to-high open MIDI pitches).

    Attributes:
        name: Human-readable tuning name (e.g. ``"Guitar Standard"``).
        open_midi_pitches: Open-string MIDI pitches ordered from lowest to highest string.
        capo: Capo fret offset (0 means no capo, up to 12).
    """

    name: str = Field(min_length=1)
    open_midi_pitches: tuple[int, ...] = Field(min_length=1)
    capo: int = Field(default=0, ge=0, le=12)

    @field_validator("open_midi_pitches")
    @classmethod
    def _validate_open_pitches(cls, pitches: tuple[int, ...]) -> tuple[int, ...]:
        for pitch in pitches:
            if not (0 <= pitch <= 127):
                raise ValueError(f"Open MIDI pitch {pitch} is out of valid range 0..127.")
        return pitches

    @model_validator(mode="after")
    def _validate_capo_headroom(self) -> TuningSpec:
        for pitch in self.open_midi_pitches:
            effective = pitch + self.capo
            if effective > 127:
                raise ValueError(
                    f"Effective open pitch {effective} (base {pitch} + capo {self.capo}) "
                    "exceeds MIDI maximum 127."
                )
        return self

    @property
    def string_count(self) -> int:
        """Number of strings or unison courses in this tuning."""
        return len(self.open_midi_pitches)

    @property
    def effective_open_midi_pitches(self) -> tuple[int, ...]:
        """Effective open MIDI pitches (low-to-high) including capo transposition."""
        return tuple(p + self.capo for p in self.open_midi_pitches)

    def fret_to_midi(self, string_index_1_based: int, fret: int) -> int:
        """Convert a 1-based TAB string index and fret number into a MIDI pitch.

        Follows standard TAB convention: string ``1`` is the highest string and
        string ``N`` is the lowest string.

        Args:
            string_index_1_based: 1-based string/course index (1 = highest, N = lowest).
            fret: Non-negative fret number relative to the capo (0 = open).

        Returns:
            Resulting MIDI pitch in ``0..127``.

        Raises:
            InvalidTuningError: If ``string_index_1_based`` is outside ``1..N``.
            UnplayablePitchError: If ``fret < 0`` or the resulting pitch exceeds 127.
        """
        n_strings = len(self.open_midi_pitches)
        if not (1 <= string_index_1_based <= n_strings):
            raise InvalidTuningError(
                f"String index {string_index_1_based} out of bounds for tuning "
                f"'{self.name}' (valid range: 1..{n_strings})."
            )
        if fret < 0:
            raise UnplayablePitchError(f"Fret number must be non-negative, got {fret}.")

        low_to_high_idx = n_strings - string_index_1_based
        midi_pitch = self.open_midi_pitches[low_to_high_idx] + self.capo + fret
        if midi_pitch > 127:
            raise UnplayablePitchError(
                f"Resulting MIDI pitch {midi_pitch} (string {string_index_1_based}, "
                f"fret {fret}, capo {self.capo}) exceeds MIDI maximum 127."
            )
        return midi_pitch

    @classmethod
    def guitar_standard(cls, capo: int = 0) -> TuningSpec:
        """Standard 6-string guitar tuning (E2-A2-D3-G3-B3-E4)."""
        return cls(name="Guitar Standard", open_midi_pitches=GUITAR_STANDARD_MIDI, capo=capo)

    @classmethod
    def guitar_drop_d(cls, capo: int = 0) -> TuningSpec:
        """Drop D 6-string guitar tuning (D2-A2-D3-G3-B3-E4)."""
        return cls(name="Guitar Drop D", open_midi_pitches=GUITAR_DROP_D_MIDI, capo=capo)

    @classmethod
    def guitar_dadgad(cls, capo: int = 0) -> TuningSpec:
        """DADGAD 6-string guitar tuning (D2-A2-D3-G3-A3-D4)."""
        return cls(name="Guitar DADGAD", open_midi_pitches=GUITAR_DADGAD_MIDI, capo=capo)

    @classmethod
    def guitar_eb(cls, capo: int = 0) -> TuningSpec:
        """Half-step down (Eb) 6-string guitar tuning (Eb2-Ab2-Db3-Gb3-Bb3-Eb4)."""
        return cls(name="Guitar Half-Step Down (Eb)", open_midi_pitches=GUITAR_EB_MIDI, capo=capo)

    @classmethod
    def mandolin_standard(cls, capo: int = 0) -> TuningSpec:
        """Standard 8-string (4-course unison) mandolin tuning (G3-D4-A4-E5)."""
        return cls(name="Mandolin Standard", open_midi_pitches=MANDOLIN_OPEN_MIDI, capo=capo)


class TransposeConfig(_ImmutableModel):
    """Deterministic configuration parameters for the transposition engine."""

    skill_level: SkillLevel = "intermediate"
    octave_mode: OctaveMode = "phrase_aware"
    phrase_rest_gap_beats: float = Field(default=2.0, gt=0.0)
    max_fret: int = Field(default=15, ge=5, le=MANDOLIN_MAX_PHYSICAL_FRET)
    preferred_max_fret: int = Field(default=7, ge=1, le=MANDOLIN_MAX_PHYSICAL_FRET)
    max_chord_stretch: int = Field(default=5, ge=2, le=7)
    max_simultaneous_notes: int = Field(default=4, ge=1, le=MANDOLIN_COURSE_COUNT)
    chord_voicing_tier: ChordVoicingTier = "intermediate"
    use_chord_dictionary: bool = True
    strip_techniques: bool = False
    simplify_fast_ornaments: bool = False
    simplify_chord_extensions: bool = False
    reduce_passing_chords: bool = False
    auto_open_key: bool = False
    max_key_shift_semitones: int = Field(default=2, ge=1, le=6)
    semitone_shift: int = Field(default=0, ge=-6, le=6)
    open_course_bonus: float = -1.5
    hand_shift_weight: float = Field(default=1.2, ge=0.0)
    chord_stretch_weight: float = Field(default=0.8, ge=0.0)
    ascii_line_width: int = Field(default=80, ge=20)

    @model_validator(mode="after")
    def _validate_fret_bounds(self) -> TransposeConfig:
        if self.preferred_max_fret > self.max_fret:
            raise ValueError(
                f"preferred_max_fret ({self.preferred_max_fret}) cannot exceed "
                f"max_fret ({self.max_fret})."
            )
        return self

    @classmethod
    def for_skill_level(cls, level: ChordVoicingTier) -> TransposeConfig:
        """Build a canonical preset ``TransposeConfig`` for ``beginner``, ``intermediate``, or ``expert``."""
        if level == "beginner":
            return cls(
                skill_level="beginner",
                octave_mode="note_level",
                max_fret=6,
                preferred_max_fret=3,
                max_chord_stretch=2,
                max_simultaneous_notes=1,
                chord_voicing_tier="beginner",
                use_chord_dictionary=True,
                strip_techniques=True,
                simplify_fast_ornaments=True,
                simplify_chord_extensions=True,
                reduce_passing_chords=True,
                auto_open_key=True,
                open_course_bonus=-3.0,
                hand_shift_weight=2.5,
                chord_stretch_weight=1.2,
            )
        if level == "intermediate":
            return cls(
                skill_level="intermediate",
                max_fret=12,
                preferred_max_fret=7,
                max_chord_stretch=5,
                max_simultaneous_notes=4,
                chord_voicing_tier="intermediate",
                use_chord_dictionary=True,
                strip_techniques=False,
                simplify_fast_ornaments=False,
                simplify_chord_extensions=False,
                reduce_passing_chords=False,
                open_course_bonus=-1.5,
                hand_shift_weight=1.2,
                chord_stretch_weight=0.8,
            )
        if level == "expert":
            return cls(
                skill_level="expert",
                max_fret=20,
                preferred_max_fret=12,
                max_chord_stretch=6,
                max_simultaneous_notes=4,
                chord_voicing_tier="expert",
                use_chord_dictionary=True,
                strip_techniques=False,
                simplify_fast_ornaments=False,
                simplify_chord_extensions=False,
                reduce_passing_chords=False,
                open_course_bonus=0.0,
                hand_shift_weight=0.7,
                chord_stretch_weight=0.5,
            )
        raise ValueError(
            f"Unsupported skill level '{level}'. Expected 'beginner', 'intermediate', or 'expert'."
        )


# ---------------------------------------------------------------------------
# Input Score Models (ScoreIR)
# ---------------------------------------------------------------------------


class NoteEvent(_ImmutableModel):
    """Single sounded note within a score event."""

    midi_pitch: int = Field(ge=0, le=127)
    duration_beats: float = Field(gt=0.0)
    source_string: Optional[int] = Field(default=None, ge=1)
    source_fret: Optional[int] = Field(default=None, ge=0)
    technique: Optional[TechniqueType] = None


class ChordEvent(_ImmutableModel):
    """Simultaneous note group (single note, interval, chord, or explicit rest)."""

    offset_beats: float = Field(ge=0.0)
    duration_beats: float = Field(gt=0.0)
    notes: tuple[NoteEvent, ...] = ()
    is_rest: bool = False
    chord_symbol: Optional[str] = None

    @model_validator(mode="after")
    def _validate_rest_consistency(self) -> ChordEvent:
        if self.is_rest and len(self.notes) > 0:
            raise ValueError("A rest ChordEvent must not contain sounded notes.")
        if not self.is_rest and len(self.notes) == 0:
            raise ValueError("A non-rest ChordEvent must contain at least one NoteEvent.")
        return self


class Measure(_ImmutableModel):
    """Single musical measure in the source score."""

    number: int = Field(ge=1)
    time_signature: tuple[int, int] = (4, 4)
    tempo_bpm: Optional[float] = Field(default=None, gt=0.0)
    events: tuple[ChordEvent, ...] = ()

    @field_validator("time_signature")
    @classmethod
    def _validate_time_signature(cls, ts: tuple[int, int]) -> tuple[int, int]:
        num, den = ts
        if num < 1:
            raise ValueError(f"Time signature numerator must be >= 1, got {num}.")
        if den not in _VALID_TIME_SIG_DENOMINATORS:
            raise ValueError(
                f"Time signature denominator must be a valid note value "
                f"{sorted(_VALID_TIME_SIG_DENOMINATORS)}, got {den}."
            )
        return ts

    @property
    def beats_per_measure(self) -> float:
        """Total quarter-note beats in this measure."""
        num, den = self.time_signature
        return num * (4.0 / den)


class ScoreIR(_ImmutableModel):
    """Canonical intermediate representation of an input guitar score."""

    title: str = Field(min_length=1)
    artist: Optional[str] = None
    source_tuning: TuningSpec
    measures: tuple[Measure, ...]


# ---------------------------------------------------------------------------
# Output Score Models (TransposedScore)
# ---------------------------------------------------------------------------


class MandolinPlacement(_ImmutableModel):
    """Resolved physical placement of a single note on the 4-course mandolin."""

    course: int = Field(ge=1, le=MANDOLIN_COURSE_COUNT)
    fret: int = Field(ge=0, le=MANDOLIN_MAX_PHYSICAL_FRET)
    midi_pitch: int = Field(ge=0, le=127)
    octave_shift_applied: int = 0
    technique: Optional[str] = None

    @field_validator("octave_shift_applied")
    @classmethod
    def _validate_octave_multiple(cls, shift: int) -> int:
        if shift % 12 != 0:
            raise ValueError(
                f"octave_shift_applied must be a multiple of 12 semitones, got {shift}."
            )
        return shift


class TransposedEvent(_ImmutableModel):
    """Resolved mandolin event corresponding to a single input ChordEvent."""

    offset_beats: float = Field(ge=0.0)
    duration_beats: float = Field(gt=0.0)
    placements: tuple[MandolinPlacement, ...]
    original_midi_pitches: tuple[int, ...]
    dropped_midi_pitches: tuple[int, ...] = ()
    chord_symbol: Optional[str] = None
    used_dictionary_voicing: bool = False
    warnings: tuple[str, ...] = ()

    @model_validator(mode="after")
    def _validate_unique_courses(self) -> TransposedEvent:
        seen_courses: set[int] = set()
        for placement in self.placements:
            if placement.course in seen_courses:
                raise ValueError(
                    f"Duplicate mandolin course {placement.course} in simultaneous TransposedEvent."
                )
            seen_courses.add(placement.course)
        return self


class TransposedMeasure(_ImmutableModel):
    """Single musical measure in the transposed mandolin score."""

    number: int = Field(ge=1)
    time_signature: tuple[int, int]
    events: tuple[TransposedEvent, ...]


class TransposedScore(_ImmutableModel):
    """Complete deterministic output of the mandolin transposition pipeline."""

    title: str = Field(min_length=1)
    artist: Optional[str] = None
    target_tuning: TuningSpec
    config: TransposeConfig
    measures: tuple[TransposedMeasure, ...]
    summary_warnings: tuple[str, ...] = ()
    applied_semitone_shift: int = 0
    detected_key_before: Optional[str] = None
    effective_key_after: Optional[str] = None
