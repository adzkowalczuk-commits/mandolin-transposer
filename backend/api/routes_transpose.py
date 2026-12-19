"""Phase 3E: FastAPI route handlers for inspection, transposition, and chord lookup."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, File, Form, HTTPException, UploadFile, status
from pydantic import ValidationError

from backend.api.schemas import (
    ChordDictionaryEntry,
    ChordDictionaryResponse,
    HealthResponse,
    InspectResponse,
    PresetsResponse,
    SkillPresetInfo,
    TrackOrPartInfo,
    TransposeAsciiRequest,
    TransposeOverrideRequest,
    TransposeOverrideResponse,
    TransposeResponse,
    TransposeScoreRequest,
)
from backend.engine.chord_reducer import load_chord_dictionary
from backend.engine.pipeline import transpose_score
from backend.exporters.ascii_mando import export_ascii_mandolin
from backend.exporters.musicxml_mando import export_musicxml_mandolin
from backend.models.score_ir import (
    MANDOLIN_OPEN_MIDI,
    ChordVoicingTier,
    MandolinPlacement,
    ScoreIR,
    TransposeConfig,
    TransposedEvent,
    TransposedMeasure,
    TransposedScore,
    TranspositionError,
    TuningSpec,
)
from backend.parsers.ascii_tab import parse_ascii_guitar_tab
from backend.parsers.guitar_pro import inspect_guitar_pro, parse_guitar_pro
from backend.parsers.musicxml_midi import inspect_musicxml_midi, parse_musicxml_midi

router = APIRouter(prefix="/api", tags=["transpose"])

_GP_EXTS: frozenset[str] = frozenset({".gp3", ".gp4", ".gp5"})
_MXML_MIDI_EXTS: frozenset[str] = frozenset({".xml", ".musicxml", ".mxl", ".mid", ".midi"})
_ASCII_EXTS: frozenset[str] = frozenset({".txt", ".tab"})


def _resolve_tuning_preset(
    preset: Optional[str],
    capo: Optional[int],
) -> Optional[TuningSpec]:
    """Resolve an optional tuning preset name + capo into a ``TuningSpec``."""
    if preset is None:
        return None
    capo_val = capo if capo is not None else 0
    mapping = {
        "standard": TuningSpec.guitar_standard,
        "drop_d": TuningSpec.guitar_drop_d,
        "dadgad": TuningSpec.guitar_dadgad,
        "eb": TuningSpec.guitar_eb,
    }
    factory = mapping.get(preset.lower())
    if factory is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"Unknown tuning preset '{preset}'. Valid presets: {sorted(mapping)}.",
        )
    return factory(capo=capo_val)


def _run_full_transposition(
    score: ScoreIR,
    config: TransposeConfig,
) -> TransposeResponse:
    """Run Phase 2 transposition + ASCII and MusicXML exporters with clean HTTP error handling."""
    try:
        transposed = transpose_score(score, config=config)
        ascii_tab = export_ascii_mandolin(transposed)
        musicxml = export_musicxml_mandolin(transposed)
    except TranspositionError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    return TransposeResponse(
        source_score=score,
        transposed_score=transposed,
        ascii_tab=ascii_tab,
        musicxml=musicxml,
    )


@router.get("/health", response_model=HealthResponse, tags=["system"])
def api_health_check() -> HealthResponse:
    """Health check endpoint under the ``/api`` prefix for Vite proxy compatibility."""
    return HealthResponse(status="ok", version="0.1.0")


@router.get("/presets", response_model=PresetsResponse)
def get_skill_presets() -> PresetsResponse:
    """Return canonical ``beginner``, ``intermediate``, and ``expert`` configuration presets."""
    return PresetsResponse(
        presets=[
            SkillPresetInfo(
                id="beginner",
                label="Beginner",
                description=(
                    "First-position frets (<=6, prefers 0-3), note-level octave folding, "
                    "single-note melody lines, open chords, simplified extensions, fewer passing chords, and auto open-key shift."
                ),
                config=TransposeConfig.for_skill_level("beginner"),
            ),
            SkillPresetInfo(
                id="intermediate",
                label="Intermediate",
                description=(
                    "Balanced open and closed voicings up to fret 12, full 4-course chords, "
                    "and preserved guitar techniques."
                ),
                config=TransposeConfig.for_skill_level("intermediate"),
            ),
            SkillPresetInfo(
                id="expert",
                label="Expert",
                description=(
                    "Full 20-fret neck range, closed bluegrass chop voicings, wide stretches, "
                    "and minimal hand-position constraints."
                ),
                config=TransposeConfig.for_skill_level("expert"),
            ),
        ]
    )


@router.get("/chords", response_model=ChordDictionaryResponse)
def get_chord_dictionary(tier: ChordVoicingTier = "intermediate") -> ChordDictionaryResponse:
    """Return all verified mandolin chord voicings from ``mandolin_chords.json``."""
    raw_dict = load_chord_dictionary(tier=tier)
    entries = [
        ChordDictionaryEntry(
            symbol=symbol,
            frets=frets,
            midi_pitches=[
                MANDOLIN_OPEN_MIDI[idx] + fret
                for idx, fret in enumerate(frets)
                if fret is not None
            ],
        )
        for symbol, frets in raw_dict.items()
    ]
    return ChordDictionaryResponse(chords=entries)


@router.post("/inspect", response_model=InspectResponse)
async def inspect_uploaded_score(file: UploadFile = File(...)) -> InspectResponse:
    """Inspect an uploaded Guitar Pro, MusicXML, MIDI, or ASCII TAB file to list tracks/parts."""
    filename = file.filename or "upload"
    ext = Path(filename).suffix.lower()
    content = await file.read()
    if not content:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Uploaded file is empty.",
        )

    try:
        if ext in _GP_EXTS:
            title, artist, gp_tracks = inspect_guitar_pro(content)
            return InspectResponse(
                filename=filename,
                format="guitar_pro",
                title=title,
                artist=artist,
                tracks=[
                    TrackOrPartInfo(
                        index=t.index,
                        name=t.name,
                        is_percussion=t.is_percussion,
                        string_count=t.string_count,
                        capo=t.capo,
                    )
                    for t in gp_tracks
                ],
            )

        if ext in _MXML_MIDI_EXTS:
            title, artist, parts = inspect_musicxml_midi(content, filename=filename)
            fmt = "midi" if ext in {".mid", ".midi"} else "musicxml"
            return InspectResponse(
                filename=filename,
                format=fmt,
                title=title,
                artist=artist,
                tracks=[
                    TrackOrPartInfo(
                        index=p.index,
                        name=p.name,
                        is_percussion=p.is_percussion,
                        instrument=p.instrument,
                        measure_count=p.measure_count,
                    )
                    for p in parts
                ],
            )

        if ext in _ASCII_EXTS:
            text = content.decode("utf-8", errors="replace")
            score = parse_ascii_guitar_tab(text)
            return InspectResponse(
                filename=filename,
                format="ascii_tab",
                title=score.title,
                artist=score.artist,
                tracks=[
                    TrackOrPartInfo(
                        index=0,
                        name=score.source_tuning.name,
                        is_percussion=False,
                        string_count=score.source_tuning.string_count,
                        capo=score.source_tuning.capo,
                        measure_count=len(score.measures),
                    )
                ],
            )
    except TranspositionError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    supported = sorted(_GP_EXTS | _MXML_MIDI_EXTS | _ASCII_EXTS)
    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail=f"Unsupported file extension '{ext}'. Supported extensions: {supported}.",
    )


@router.post("/transpose/ascii", response_model=TransposeResponse)
def transpose_ascii_endpoint(payload: TransposeAsciiRequest) -> TransposeResponse:
    """Parse 6-string ASCII guitar TAB text and transpose to 8-string mandolin."""
    tuning = _resolve_tuning_preset(payload.tuning_preset, payload.capo)
    try:
        score = parse_ascii_guitar_tab(
            payload.tab_text,
            title=payload.title or "Untitled Guitar TAB",
            artist=payload.artist,
            tuning=tuning,
            capo=payload.capo,
        )
    except TranspositionError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    return _run_full_transposition(score, payload.config)


@router.post("/transpose/score", response_model=TransposeResponse)
def transpose_score_endpoint(payload: TransposeScoreRequest) -> TransposeResponse:
    """Transpose a canonical ``ScoreIR`` directly with the supplied ``TransposeConfig``."""
    return _run_full_transposition(payload.score, payload.config)


@router.post("/transpose/file", response_model=TransposeResponse)
async def transpose_file_endpoint(
    file: UploadFile = File(...),
    track_index: Optional[int] = Form(default=None),
    config_json: Optional[str] = Form(default=None),
    tuning_preset: Optional[str] = Form(default=None),
    capo: Optional[int] = Form(default=None),
) -> TransposeResponse:
    """Parse an uploaded Guitar Pro, MusicXML, MIDI, or ASCII TAB file and transpose to mandolin."""
    filename = file.filename or "upload"
    ext = Path(filename).suffix.lower()
    content = await file.read()
    if not content:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Uploaded file is empty.",
        )

    # Parse optional TransposeConfig JSON override
    config = TransposeConfig()
    if config_json:
        try:
            raw_cfg = json.loads(config_json)
            config = TransposeConfig.model_validate(raw_cfg)
        except (json.JSONDecodeError, ValidationError) as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=f"Invalid config_json payload: {exc}",
            ) from exc

    if capo is not None and not (0 <= capo <= 12):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"Capo must be between 0 and 12, got {capo}.",
        )

    tuning = _resolve_tuning_preset(tuning_preset, capo)

    try:
        if ext in _GP_EXTS:
            score = parse_guitar_pro(content, track_index=track_index)
        elif ext in _MXML_MIDI_EXTS:
            score = parse_musicxml_midi(
                content,
                filename=filename,
                part_index=track_index,
                tuning=tuning,
            )
        elif ext in _ASCII_EXTS:
            text = content.decode("utf-8", errors="replace")
            score = parse_ascii_guitar_tab(text, tuning=tuning, capo=capo)
        else:
            supported = sorted(_GP_EXTS | _MXML_MIDI_EXTS | _ASCII_EXTS)
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Unsupported file extension '{ext}'. Supported extensions: {supported}.",
            )
    except TranspositionError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc

    return _run_full_transposition(score, config)


@router.post("/transpose/override", response_model=TransposeOverrideResponse)
def transpose_override_endpoint(
    payload: TransposeOverrideRequest,
) -> TransposeOverrideResponse:
    """Apply manual ``(course, fret)`` fingering overrides to an existing ``TransposedScore``.

    Recomputes exact MIDI pitches from the target mandolin tuning, validates course
    uniqueness and physical fret bounds, and re-exports aligned ASCII TAB and MusicXML.
    """
    score = payload.transposed_score
    tuning = score.target_tuning

    # Index overrides by (measure_index, event_index)
    overrides_map: dict[tuple[int, int], list[MandolinPlacement]] = {}
    for ov in payload.overrides:
        if not (0 <= ov.measure_index < len(score.measures)):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=(
                    f"measure_index {ov.measure_index} out of bounds "
                    f"(score has {len(score.measures)} measures)."
                ),
            )
        measure = score.measures[ov.measure_index]
        if not (0 <= ov.event_index < len(measure.events)):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=(
                    f"event_index {ov.event_index} out of bounds for measure "
                    f"{measure.number} (has {len(measure.events)} events)."
                ),
            )

        seen_courses: set[int] = set()
        new_placements: list[MandolinPlacement] = []
        for p in ov.placements:
            if p.course in seen_courses:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail=f"Duplicate mandolin course {p.course} in override.",
                )
            seen_courses.add(p.course)
            try:
                midi_pitch = tuning.fret_to_midi(p.course, p.fret)
            except TranspositionError as exc:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail=str(exc),
                ) from exc
            new_placements.append(
                MandolinPlacement(
                    course=p.course,
                    fret=p.fret,
                    midi_pitch=midi_pitch,
                    octave_shift_applied=0,
                    technique=p.technique,
                )
            )
        new_placements.sort(key=lambda item: -item.course)
        overrides_map[(ov.measure_index, ov.event_index)] = new_placements

    updated_measures: list[TransposedMeasure] = []
    for m_idx, measure in enumerate(score.measures):
        updated_events: list[TransposedEvent] = []
        for e_idx, ev in enumerate(measure.events):
            if (m_idx, e_idx) in overrides_map:
                updated_events.append(
                    ev.model_copy(
                        update={
                            "placements": tuple(overrides_map[(m_idx, e_idx)]),
                            "used_dictionary_voicing": False,
                        }
                    )
                )
            else:
                updated_events.append(ev)
        updated_measures.append(
            measure.model_copy(update={"events": tuple(updated_events)})
        )

    updated_score = score.model_copy(update={"measures": tuple(updated_measures)})
    ascii_tab = export_ascii_mandolin(updated_score)
    musicxml = export_musicxml_mandolin(updated_score)

    return TransposeOverrideResponse(
        transposed_score=updated_score,
        ascii_tab=ascii_tab,
        musicxml=musicxml,
    )

