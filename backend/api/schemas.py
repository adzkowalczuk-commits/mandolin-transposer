"""Phase 3E: Pydantic v2 request and response schemas for the FastAPI backend."""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

from backend.models.score_ir import (
    ChordVoicingTier,
    ScoreIR,
    TransposeConfig,
    TransposedScore,
)

TuningPresetName = Literal["standard", "drop_d", "dadgad", "eb"]


class HealthResponse(BaseModel):
    """Health check response payload."""

    model_config = ConfigDict(extra="forbid")

    status: str = "ok"
    version: str = "0.1.0"


class TrackOrPartInfo(BaseModel):
    """Unified track/part summary returned by ``POST /api/inspect``."""

    model_config = ConfigDict(extra="forbid")

    index: int = Field(ge=0)
    name: str
    is_percussion: bool = False
    string_count: Optional[int] = None
    instrument: Optional[str] = None
    capo: Optional[int] = None
    measure_count: Optional[int] = None


class InspectResponse(BaseModel):
    """Inspection result listing available tracks/parts in an uploaded score file."""

    model_config = ConfigDict(extra="forbid")

    filename: str
    format: str
    title: str
    artist: Optional[str] = None
    tracks: list[TrackOrPartInfo]


class TransposeAsciiRequest(BaseModel):
    """Request body for ``POST /api/transpose/ascii``."""

    model_config = ConfigDict(extra="forbid")

    tab_text: str = Field(min_length=1)
    title: Optional[str] = None
    artist: Optional[str] = None
    tuning_preset: Optional[TuningPresetName] = None
    capo: Optional[int] = Field(default=None, ge=0, le=12)
    config: TransposeConfig = Field(default_factory=TransposeConfig)


class TransposeScoreRequest(BaseModel):
    """Request body for ``POST /api/transpose/score`` (re-transposing a canonical ScoreIR)."""

    model_config = ConfigDict(extra="forbid")

    score: ScoreIR
    config: TransposeConfig = Field(default_factory=TransposeConfig)


class TransposeResponse(BaseModel):
    """Complete transposition payload returned by all ``/api/transpose/*`` endpoints."""

    model_config = ConfigDict(extra="forbid")

    source_score: ScoreIR
    transposed_score: TransposedScore
    ascii_tab: str
    musicxml: str


class ChordDictionaryEntry(BaseModel):
    """Single verified mandolin chord voicing entry."""

    model_config = ConfigDict(extra="forbid")

    symbol: str
    frets: tuple[Optional[int], Optional[int], Optional[int], Optional[int]]
    midi_pitches: list[int]


class ChordDictionaryResponse(BaseModel):
    """Response payload for ``GET /api/chords``."""

    model_config = ConfigDict(extra="forbid")

    chords: list[ChordDictionaryEntry]


class PlacementOverride(BaseModel):
    """Single manual (course, fret) override for a note inside an event."""

    model_config = ConfigDict(extra="forbid")

    course: int = Field(ge=1, le=4)
    fret: int = Field(ge=0, le=20)
    technique: Optional[str] = None


class EventOverride(BaseModel):
    """Manual fingering override targeting a specific measure and event index."""

    model_config = ConfigDict(extra="forbid")

    measure_index: int = Field(ge=0)
    event_index: int = Field(ge=0)
    placements: list[PlacementOverride] = Field(min_length=1, max_length=4)


class TransposeOverrideRequest(BaseModel):
    """Request body for ``POST /api/transpose/override``."""

    model_config = ConfigDict(extra="forbid")

    transposed_score: TransposedScore
    overrides: list[EventOverride] = Field(min_length=1)


class TransposeOverrideResponse(BaseModel):
    """Response payload for ``POST /api/transpose/override``."""

    model_config = ConfigDict(extra="forbid")

    transposed_score: TransposedScore
    ascii_tab: str
    musicxml: str


class SkillPresetInfo(BaseModel):
    """Single skill-level preset definition returned by ``GET /api/presets``."""

    model_config = ConfigDict(extra="forbid")

    id: ChordVoicingTier
    label: str
    description: str
    config: TransposeConfig


class PresetsResponse(BaseModel):
    """Response payload for ``GET /api/presets``."""

    model_config = ConfigDict(extra="forbid")

    presets: list[SkillPresetInfo]


