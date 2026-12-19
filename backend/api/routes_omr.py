"""Phase 4A: Asynchronous FastAPI endpoints for PDF/image OMR jobs."""

from __future__ import annotations

import json
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal, Optional

from fastapi import APIRouter, BackgroundTasks, File, Form, HTTPException, UploadFile, status
from pydantic import BaseModel, ConfigDict, ValidationError

from backend.api.schemas import TransposeResponse
from backend.models.score_ir import TransposeConfig
from backend.parsers.omr_pipeline import (
    SUPPORTED_OMR_EXTS,
    run_omr_pipeline,
)

OMRJobState = Literal[
    "queued",
    "rasterizing",
    "recognizing",
    "transposing",
    "completed",
    "failed",
]

router = APIRouter(prefix="/api/omr", tags=["omr"])


class OMRJobStatusResponse(BaseModel):
    """Status and optional completed payload for an asynchronous OMR job."""

    model_config = ConfigDict(extra="forbid")

    job_id: str
    filename: str
    status: OMRJobState
    progress_message: str
    page_count: Optional[int] = None
    created_at: str
    updated_at: str
    error: Optional[str] = None
    result: Optional[TransposeResponse] = None


class _OMRJobStore:
    """Thread-safe in-memory store for local OMR background jobs."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._jobs: dict[str, OMRJobStatusResponse] = {}

    def create(self, filename: str) -> OMRJobStatusResponse:
        now = datetime.now(timezone.utc).isoformat()
        job = OMRJobStatusResponse(
            job_id=uuid.uuid4().hex,
            filename=filename,
            status="queued",
            progress_message="Job queued for optical music recognition.",
            created_at=now,
            updated_at=now,
        )
        with self._lock:
            self._jobs[job.job_id] = job
        return job

    def update(
        self,
        job_id: str,
        *,
        job_status: Optional[OMRJobState] = None,
        progress_message: Optional[str] = None,
        page_count: Optional[int] = None,
        error: Optional[str] = None,
        result: Optional[TransposeResponse] = None,
    ) -> None:
        with self._lock:
            existing = self._jobs.get(job_id)
            if existing is None:
                return
            updates: dict[str, object] = {
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }
            if job_status is not None:
                updates["status"] = job_status
            if progress_message is not None:
                updates["progress_message"] = progress_message
            if page_count is not None:
                updates["page_count"] = page_count
            if error is not None:
                updates["error"] = error
            if result is not None:
                updates["result"] = result
            self._jobs[job_id] = existing.model_copy(update=updates)

    def get(self, job_id: str) -> Optional[OMRJobStatusResponse]:
        with self._lock:
            return self._jobs.get(job_id)

    def list_recent(self, limit: int = 20) -> list[OMRJobStatusResponse]:
        with self._lock:
            jobs = list(self._jobs.values())
        jobs.sort(key=lambda j: j.created_at, reverse=True)
        return jobs[:limit]


job_store = _OMRJobStore()


def _execute_omr_job(
    job_id: str,
    data: bytes,
    filename: str,
    config: TransposeConfig,
    title: Optional[str],
) -> None:
    """Background worker executing the OMR pipeline and updating ``job_store``."""

    def _on_stage(stage: str, message: str, page_count: Optional[int]) -> None:
        job_store.update(
            job_id,
            job_status=stage,  # type: ignore[arg-type]
            progress_message=message,
            page_count=page_count,
        )

    try:
        source_score, transposed, ascii_tab, musicxml = run_omr_pipeline(
            data,
            filename,
            config=config,
            title=title,
            on_stage=_on_stage,
        )
        job_store.update(
            job_id,
            job_status="completed",
            progress_message="Optical music recognition and transposition completed.",
            result=TransposeResponse(
                source_score=source_score,
                transposed_score=transposed,
                ascii_tab=ascii_tab,
                musicxml=musicxml,
            ),
        )
    except Exception as exc:
        job_store.update(
            job_id,
            job_status="failed",
            progress_message="OMR processing failed.",
            error=str(exc),
        )


@router.post(
    "/jobs",
    response_model=OMRJobStatusResponse,
    status_code=status.HTTP_202_ACCEPTED,
)
async def create_omr_job(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    config_json: Optional[str] = Form(default=None),
    title: Optional[str] = Form(default=None),
) -> OMRJobStatusResponse:
    """Submit a PDF or sheet-music image for asynchronous OMR + mandolin transposition."""
    filename = file.filename or "upload.pdf"
    ext = Path(filename).suffix.lower()
    if ext not in SUPPORTED_OMR_EXTS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                f"Unsupported OMR file extension '{ext}'. "
                f"Supported extensions: {sorted(SUPPORTED_OMR_EXTS)}."
            ),
        )

    content = await file.read()
    if not content:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Uploaded OMR file is empty.",
        )

    config = TransposeConfig()
    if config_json:
        try:
            config = TransposeConfig.model_validate(json.loads(config_json))
        except (json.JSONDecodeError, ValidationError) as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=f"Invalid config_json payload: {exc}",
            ) from exc

    job = job_store.create(filename=filename)
    background_tasks.add_task(
        _execute_omr_job,
        job.job_id,
        content,
        filename,
        config,
        title,
    )
    return job


@router.get("/jobs", response_model=list[OMRJobStatusResponse])
def list_omr_jobs() -> list[OMRJobStatusResponse]:
    """List recent asynchronous OMR jobs (newest first)."""
    return job_store.list_recent()


@router.get("/jobs/{job_id}", response_model=OMRJobStatusResponse)
def get_omr_job_status(job_id: str) -> OMRJobStatusResponse:
    """Poll the status and result of a previously submitted OMR job."""
    job = job_store.get(job_id)
    if job is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"OMR job '{job_id}' not found.",
        )
    return job
