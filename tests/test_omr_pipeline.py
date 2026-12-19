"""Unit and integration tests for Phase 4A OMR pipeline and async /api/omr/jobs routes."""

from __future__ import annotations

import io
from pathlib import Path
from typing import Sequence

import pymupdf as fitz
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from backend.engine.pipeline import transpose_score
from backend.exporters.musicxml_mando import export_musicxml_mandolin
from backend.main import app
from backend.parsers.omr_pipeline import (
    OMRError,
    merge_page_scores,
    rasterize_input_to_images,
    resolve_homr_command,
)
from tests.test_pipeline import build_folk_progression_score

client = TestClient(app)


def _make_sample_pdf_bytes(num_pages: int = 2) -> bytes:
    """Create a valid multi-page PDF document in memory via PyMuPDF."""
    doc = fitz.open()
    for idx in range(num_pages):
        page = doc.new_page(width=612, height=792)
        page.insert_text((72, 72), f"Sheet Music Page {idx + 1}")
    pdf_bytes = doc.tobytes()
    doc.close()
    return pdf_bytes


def _make_sample_png_bytes() -> bytes:
    """Create a valid RGB PNG image in memory via Pillow."""
    buf = io.BytesIO()
    img = Image.new("RGB", (400, 300), color=(255, 255, 255))
    img.save(buf, format="PNG")
    return buf.getvalue()


class TestOMRPipeline:
    """Unit tests for PDF/image rasterization, command resolution, and MusicXML merging."""

    def test_rasterize_pdf_creates_ordered_pngs(self, tmp_path: Path) -> None:
        pdf_bytes = _make_sample_pdf_bytes(num_pages=2)
        pages = rasterize_input_to_images(pdf_bytes, "tune.pdf", tmp_path, dpi=150)

        assert len(pages) == 2
        assert [p.name for p in pages] == ["page_001.png", "page_002.png"]
        for page_path in pages:
            assert page_path.is_file()
            with Image.open(page_path) as im:
                assert im.size[0] > 500
                assert im.size[1] > 500

    def test_rasterize_image_normalizes_to_png(self, tmp_path: Path) -> None:
        png_bytes = _make_sample_png_bytes()
        pages = rasterize_input_to_images(png_bytes, "scan.png", tmp_path)
        assert len(pages) == 1
        assert pages[0].name == "page_001.png"

    def test_rasterize_rejects_corrupt_or_oversized_pdf(self, tmp_path: Path) -> None:
        with pytest.raises(OMRError):
            rasterize_input_to_images(b"not a pdf", "bad.pdf", tmp_path)

        too_many = _make_sample_pdf_bytes(num_pages=3)
        with pytest.raises(OMRError, match="exceeding the limit"):
            rasterize_input_to_images(too_many, "long.pdf", tmp_path, max_pages=2)

    def test_resolve_homr_command_respects_backend_setting(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        img = tmp_path / "page_001.png"
        img.write_bytes(b"placeholder")

        monkeypatch.setenv("OMR_BACKEND", "cpu")
        assert resolve_homr_command([img]) == [
            "uvx",
            "--from",
            "homr[cpu]",
            "homr",
            str(img),
        ]

        monkeypatch.setenv("OMR_BACKEND", "cuda")
        assert resolve_homr_command([img]) == [
            "uvx",
            "--from",
            "homr[cuda]",
            "homr",
            str(img),
        ]

    def test_merge_page_scores_renumbers_measures_continuously(self, tmp_path: Path) -> None:
        score = build_folk_progression_score()
        xml_str = export_musicxml_mandolin(transpose_score(score))
        p1 = tmp_path / "page_001.musicxml"
        p2 = tmp_path / "page_002.musicxml"
        p1.write_text(xml_str, encoding="utf-8")
        p2.write_text(xml_str, encoding="utf-8")

        merged = merge_page_scores([p1, p2], title="Two Page Reel")
        assert merged.title == "Two Page Reel"
        assert len(merged.measures) == 8
        assert [m.number for m in merged.measures] == [1, 2, 3, 4, 5, 6, 7, 8]


class TestOMRApiRoutes:
    """Integration tests for async /api/omr/jobs submission and polling."""

    def test_submit_and_poll_omr_job_completes(self, monkeypatch: pytest.MonkeyPatch) -> None:
        sample_xml = export_musicxml_mandolin(transpose_score(build_folk_progression_score()))

        def _fake_homr(
            image_paths: Sequence[Path],
            work_dir: Path,
            *,
            backend: str | None = None,
            timeout_seconds: int = 600,
        ) -> list[Path]:
            out = work_dir / "page_001.musicxml"
            out.write_text(sample_xml, encoding="utf-8")
            return [out]

        monkeypatch.setattr(
            "backend.parsers.omr_pipeline.run_homr_subprocess",
            _fake_homr,
        )

        pdf_bytes = _make_sample_pdf_bytes(num_pages=1)
        submit_resp = client.post(
            "/api/omr/jobs",
            files={"file": ("porch_tune.pdf", pdf_bytes, "application/pdf")},
            data={"title": "Porch Scan"},
        )
        assert submit_resp.status_code == 202
        job_id = submit_resp.json()["job_id"]

        poll_resp = client.get(f"/api/omr/jobs/{job_id}")
        assert poll_resp.status_code == 200
        body = poll_resp.json()
        assert body["status"] == "completed"
        assert body["page_count"] == 1
        assert body["result"] is not None
        assert body["result"]["transposed_score"]["title"] == "Porch Scan"
        assert "E|" in body["result"]["ascii_tab"]

    def test_omr_job_failure_records_error_state(self, monkeypatch: pytest.MonkeyPatch) -> None:
        def _failing_homr(*args: object, **kwargs: object) -> list[Path]:
            raise OMRError("Simulated homr crash")

        monkeypatch.setattr(
            "backend.parsers.omr_pipeline.run_homr_subprocess",
            _failing_homr,
        )

        submit_resp = client.post(
            "/api/omr/jobs",
            files={"file": ("broken.png", _make_sample_png_bytes(), "image/png")},
        )
        assert submit_resp.status_code == 202
        job_id = submit_resp.json()["job_id"]

        poll_resp = client.get(f"/api/omr/jobs/{job_id}")
        assert poll_resp.status_code == 200
        body = poll_resp.json()
        assert body["status"] == "failed"
        assert "Simulated homr crash" in (body["error"] or "")

    def test_omr_rejects_unsupported_extension_and_unknown_job(self) -> None:
        bad_resp = client.post(
            "/api/omr/jobs",
            files={"file": ("song.gp5", b"binary", "application/octet-stream")},
        )
        assert bad_resp.status_code == 400

        missing_resp = client.get("/api/omr/jobs/nonexistent_id")
        assert missing_resp.status_code == 404
