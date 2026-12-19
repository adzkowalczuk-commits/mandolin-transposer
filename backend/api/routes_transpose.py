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
    InspectResponse,
    TrackOrPartInfo,
    TransposeAsciiRequest,
    TransposeResponse,
    TransposeScoreRequest,
)
from backend.engine.chord_reducer import load_chord_dictionary
from backend.engine.pipeline import transpose_score
from backend.exporters.ascii_mando import export_ascii_mandolin
from backend.exporters.musicxml_mando import export_musicxml_mandolin
from backend.models.score_ir import (
    MANDOLIN_OPEN_MIDI,
    ScoreIR,
    TransposeConfig,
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


@router.get("/chords", response_model=ChordDictionaryResponse)
def get_chord_dictionary() -> ChordDictionaryResponse:
    """Return all verified mandolin chord voicings from ``mandolin_chords.json``."""
    raw_dict = load_chord_dictionary()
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
