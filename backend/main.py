"""Phase 3E: FastAPI application entrypoint for the Guitar-to-8-String-Mandolin Transposer."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from backend.api.routes_omr import router as omr_router
from backend.api.routes_transpose import router as transpose_router
from backend.api.schemas import HealthResponse
from backend.engine.chord_reducer import load_chord_dictionary

_LOCAL_CORS_ORIGINS: list[str] = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:5174",
    "http://127.0.0.1:5174",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
]


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    """Pre-load and validate static resources on server startup."""
    load_chord_dictionary()
    yield


def create_app() -> FastAPI:
    """Create and configure the FastAPI application instance."""
    application = FastAPI(
        title="Guitar-to-8-String-Mandolin Transposer API",
        version="0.1.0",
        description=(
            "Deterministic REST API for parsing guitar scores (ASCII TAB, Guitar Pro, "
            "MusicXML, MIDI) and transposing them into playable 4-course mandolin "
            "tablature and dual-staff MusicXML."
        ),
        lifespan=lifespan,
    )

    application.add_middleware(
        CORSMiddleware,
        allow_origins=_LOCAL_CORS_ORIGINS,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @application.get("/health", response_model=HealthResponse, tags=["system"])
    def health_check() -> HealthResponse:
        return HealthResponse(status="ok", version=application.version)

    application.include_router(transpose_router)
    application.include_router(omr_router)
    return application


app = create_app()
