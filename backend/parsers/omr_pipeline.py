"""Phase 4A: Optical Music Recognition (OMR) pipeline using PyMuPDF, Pillow, and homr.

Rasterizes uploaded sheet-music PDFs or normalizes image uploads into high-DPI PNG
pages, invokes ``homr`` in an isolated ``uvx`` subprocess (CUDA or CPU backend),
merges the resulting MusicXML pages into a unified ``ScoreIR``, and transposes to
8-string mandolin.
"""

from __future__ import annotations

import io
import os
import shutil
import subprocess
import tempfile
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Literal, Optional

import pymupdf as fitz
from PIL import Image, UnidentifiedImageError

from backend.engine.pipeline import transpose_score
from backend.exporters.ascii_mando import export_ascii_mandolin
from backend.exporters.musicxml_mando import export_musicxml_mandolin
from backend.models.score_ir import (
    Measure,
    ScoreIR,
    TransposeConfig,
    TransposedScore,
    TranspositionError,
    TuningSpec,
)
from backend.parsers.musicxml_midi import parse_musicxml_midi

OMRBackendMode = Literal["auto", "cuda", "cpu"]

SUPPORTED_OMR_IMAGE_EXTS: frozenset[str] = frozenset(
    {".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff"}
)
SUPPORTED_OMR_EXTS: frozenset[str] = SUPPORTED_OMR_IMAGE_EXTS | {".pdf"}

_DEFAULT_DPI: int = 300
_DEFAULT_MAX_PAGES: int = 12


class OMRError(TranspositionError):
    """Raised when PDF/image rasterization or homr OMR execution fails."""


def _has_cuda_gpu() -> bool:
    """Return True if ``nvidia-smi`` is available and reports a working NVIDIA GPU."""
    nvidia_smi = shutil.which("nvidia-smi")
    if not nvidia_smi:
        return False
    try:
        proc = subprocess.run(
            [nvidia_smi, "--query-gpu=name", "--format=csv,noheader"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        return proc.returncode == 0 and bool(proc.stdout.strip())
    except (OSError, subprocess.SubprocessError):
        return False


def resolve_omr_backend(backend: Optional[str] = None) -> Literal["cuda", "cpu"]:
    """Resolve the effective homr backend (``"cuda"`` or ``"cpu"``)."""
    mode = (backend or os.environ.get("OMR_BACKEND", "auto")).strip().lower()
    if mode == "cuda":
        return "cuda"
    if mode == "cpu":
        return "cpu"
    if mode == "auto":
        return "cuda" if _has_cuda_gpu() else "cpu"
    raise OMRError(f"Invalid OMR_BACKEND '{mode}'. Expected 'auto', 'cuda', or 'cpu'.")


def resolve_homr_command(
    image_paths: Sequence[Path],
    *,
    backend: Optional[str] = None,
) -> list[str]:
    """Build the isolated ``uvx`` subprocess command for running ``homr``."""
    if not image_paths:
        raise OMRError("No page images provided to homr.")
    effective_backend = resolve_omr_backend(backend)
    package_spec = f"homr[{effective_backend}]"
    return ["uvx", "--from", package_spec, "homr", *[str(p) for p in image_paths]]


def rasterize_input_to_images(
    data: bytes,
    filename: str,
    output_dir: Path,
    *,
    dpi: int = _DEFAULT_DPI,
    max_pages: int = _DEFAULT_MAX_PAGES,
) -> list[Path]:
    """Convert a PDF or image upload into normalized RGB PNG page files in ``output_dir``.

    Args:
        data: Raw bytes of the uploaded PDF or image.
        filename: Original filename used to infer file type.
        output_dir: Directory where ``page_001.png``, ``page_002.png``, ... are written.
        dpi: Target rasterization DPI for PDF pages (default 300).
        max_pages: Maximum allowed PDF pages (default 12).

    Returns:
        Ordered list of generated PNG file paths.

    Raises:
        OMRError: If input is empty, unsupported, corrupt, or exceeds ``max_pages``.
    """
    if not data:
        raise OMRError("Uploaded OMR input file is empty.")

    ext = Path(filename).suffix.lower()
    if ext not in SUPPORTED_OMR_EXTS:
        raise OMRError(
            f"Unsupported OMR file extension '{ext}'. "
            f"Supported: {sorted(SUPPORTED_OMR_EXTS)}."
        )

    output_dir.mkdir(parents=True, exist_ok=True)
    rendered_paths: list[Path] = []

    if ext == ".pdf":
        try:
            doc = fitz.open(stream=data, filetype="pdf")
        except Exception as exc:
            raise OMRError(f"Failed to open PDF document: {exc}") from exc

        try:
            if doc.page_count == 0:
                raise OMRError("Uploaded PDF contains 0 pages.")
            if doc.page_count > max_pages:
                raise OMRError(
                    f"PDF has {doc.page_count} pages, exceeding the limit of {max_pages} pages."
                )
            zoom = dpi / 72.0
            matrix = fitz.Matrix(zoom, zoom)
            for idx in range(doc.page_count):
                page = doc.load_page(idx)
                pix = page.get_pixmap(matrix=matrix, alpha=False)
                out_path = output_dir / f"page_{idx + 1:03d}.png"
                pix.save(str(out_path))
                rendered_paths.append(out_path)
        finally:
            doc.close()
        return rendered_paths

    # Single-page image upload: normalize to RGB PNG via Pillow
    try:
        with Image.open(io.BytesIO(data)) as img:
            rgb_img = img.convert("RGB")
            out_path = output_dir / "page_001.png"
            rgb_img.save(out_path, format="PNG")
            rendered_paths.append(out_path)
    except (UnidentifiedImageError, OSError) as exc:
        raise OMRError(f"Failed to decode uploaded image '{filename}': {exc}") from exc

    return rendered_paths


def run_homr_subprocess(
    image_paths: Sequence[Path],
    work_dir: Path,
    *,
    backend: Optional[str] = None,
    timeout_seconds: int = 600,
) -> list[Path]:
    """Execute ``homr`` via ``uvx`` on rasterized page PNGs and return MusicXML paths."""
    cmd = resolve_homr_command(image_paths, backend=backend)
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(work_dir),
            capture_output=True,
            text=True,
            timeout=timeout_seconds,
            check=False,
        )
    except FileNotFoundError as exc:
        raise OMRError(
            "uvx executable not found on PATH; cannot invoke isolated homr OMR engine."
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise OMRError(
            f"homr OMR process timed out after {timeout_seconds} seconds."
        ) from exc
    except OSError as exc:
        raise OMRError(f"Failed to launch homr subprocess: {exc}") from exc

    if proc.returncode != 0:
        stderr_tail = (proc.stderr or proc.stdout or "").strip()[-500:]
        raise OMRError(
            f"homr exited with status {proc.returncode}: {stderr_tail or 'unknown error'}"
        )

    # homr writes <stem>.musicxml (or .xml) alongside each input image
    xml_paths: list[Path] = []
    for img_path in image_paths:
        for candidate_ext in (".musicxml", ".xml"):
            candidate = img_path.with_suffix(candidate_ext)
            if candidate.is_file():
                xml_paths.append(candidate)
                break

    if not xml_paths:
        # Fallback: scan work_dir for any generated MusicXML files
        xml_paths = sorted(
            list(work_dir.glob("*.musicxml")) + list(work_dir.glob("*.xml"))
        )

    if not xml_paths:
        raise OMRError("homr completed without producing any MusicXML output files.")

    return xml_paths


def merge_page_scores(
    musicxml_paths: Sequence[Path],
    *,
    title: str,
) -> ScoreIR:
    """Parse one or more per-page MusicXML files and concatenate measures into one ``ScoreIR``."""
    if not musicxml_paths:
        raise OMRError("No MusicXML files available to merge.")

    all_measures: list[Measure] = []
    detected_artist: Optional[str] = None
    source_tuning: TuningSpec = TuningSpec.guitar_standard()
    measure_counter = 1

    for xml_path in musicxml_paths:
        page_score = parse_musicxml_midi(xml_path, title=title)
        if detected_artist is None and page_score.artist:
            detected_artist = page_score.artist
        source_tuning = page_score.source_tuning
        for measure in page_score.measures:
            all_measures.append(measure.model_copy(update={"number": measure_counter}))
            measure_counter += 1

    if not all_measures:
        raise OMRError("Recognized MusicXML pages contained no musical measures.")

    return ScoreIR(
        title=title,
        artist=detected_artist,
        source_tuning=source_tuning,
        measures=tuple(all_measures),
    )


def run_omr_pipeline(
    data: bytes,
    filename: str,
    *,
    config: Optional[TransposeConfig] = None,
    title: Optional[str] = None,
    backend: Optional[str] = None,
    on_stage: Optional[Callable[[str, str, Optional[int]], None]] = None,
) -> tuple[ScoreIR, TransposedScore, str, str]:
    """Run the full OMR pipeline from PDF/image bytes to transposed mandolin outputs.

    Args:
        data: Raw PDF or image bytes.
        filename: Original filename (e.g. ``"reel.pdf"`` or ``"page1.png"``).
        config: Optional ``TransposeConfig``.
        title: Optional score title override (defaults to filename stem).
        backend: Optional OMR backend override (``"auto"``, ``"cuda"``, ``"cpu"``).
        on_stage: Optional callback ``(stage, message, page_count)`` for job progress updates.

    Returns:
        ``(source_score, transposed_score, ascii_tab, musicxml)``.
    """
    cfg = config or TransposeConfig()
    resolved_title = (title or "").strip() or Path(filename).stem or "Scanned Score"

    with tempfile.TemporaryDirectory(prefix="mando_omr_") as tmp:
        work_dir = Path(tmp)
        if on_stage:
            on_stage("rasterizing", "Rasterizing uploaded sheet music pages...", None)

        image_paths = rasterize_input_to_images(data, filename, work_dir)
        page_count = len(image_paths)

        if on_stage:
            on_stage(
                "recognizing",
                f"Running homr optical music recognition on {page_count} page(s)...",
                page_count,
            )

        xml_paths = run_homr_subprocess(image_paths, work_dir, backend=backend)

        if on_stage:
            on_stage(
                "transposing",
                "Parsing recognized MusicXML and transposing to 8-string mandolin...",
                page_count,
            )

        source_score = merge_page_scores(xml_paths, title=resolved_title)
        transposed = transpose_score(source_score, config=cfg)
        ascii_tab = export_ascii_mandolin(transposed)
        musicxml = export_musicxml_mandolin(transposed)

    return source_score, transposed, ascii_tab, musicxml
