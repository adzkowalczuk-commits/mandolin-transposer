"""Integration tests for Phase 3E FastAPI backend endpoints."""

from __future__ import annotations

import json
import xml.etree.ElementTree as ET

from fastapi.testclient import TestClient

from backend.main import app
from tests.test_ascii_parser import SAMPLE_FOLK_TAB
from tests.test_guitar_pro_parser import _build_sample_gp5_bytes
from tests.test_pipeline import build_folk_progression_score

client = TestClient(app)


class TestTransposerAPI:
    """End-to-end HTTP tests covering health, chords, inspect, and all transpose routes."""

    def test_health_endpoint(self) -> None:
        for path in ("/health", "/api/health"):
            resp = client.get(path)
            assert resp.status_code == 200
            body = resp.json()
            assert body["status"] == "ok"
            assert body["version"] == "0.1.0"

    def test_get_chords_returns_verified_dictionary(self) -> None:
        resp = client.get("/api/chords")
        assert resp.status_code == 200
        chords = resp.json()["chords"]
        symbols = {entry["symbol"] for entry in chords}
        assert {"G", "C", "D", "Em", "G7", "G_chop"}.issubset(symbols)

        g_entry = next(e for e in chords if e["symbol"] == "G")
        assert g_entry["frets"] == [0, 0, 2, 3]
        assert g_entry["midi_pitches"] == [55, 62, 71, 79]

    def test_transpose_ascii_endpoint(self) -> None:
        resp = client.post(
            "/api/transpose/ascii",
            json={
                "tab_text": SAMPLE_FOLK_TAB,
                "config": {"use_chord_dictionary": True, "max_fret": 15},
            },
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["source_score"]["title"] == "Wagon Wheel Snippet"
        assert data["transposed_score"]["measures"][0]["events"][0]["used_dictionary_voicing"] is True
        assert "E|" in data["ascii_tab"]
        root = ET.fromstring(data["musicxml"])
        assert root.tag == "score-partwise"

    def test_transpose_score_endpoint_roundtrip(self) -> None:
        score = build_folk_progression_score()
        resp = client.post(
            "/api/transpose/score",
            json={
                "score": score.model_dump(mode="json"),
                "config": {"use_chord_dictionary": False},
            },
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["transposed_score"]["measures"][0]["events"][0]["used_dictionary_voicing"] is False
        assert "Warnings:" in data["ascii_tab"]

    def test_inspect_and_transpose_guitar_pro_file(self) -> None:
        gp5_bytes = _build_sample_gp5_bytes()

        inspect_resp = client.post(
            "/api/inspect",
            files={"file": ("mountain_reel.gp5", gp5_bytes, "application/octet-stream")},
        )
        assert inspect_resp.status_code == 200
        info = inspect_resp.json()
        assert info["format"] == "guitar_pro"
        assert info["title"] == "Mountain Reel"
        assert len(info["tracks"]) == 2
        assert info["tracks"][0]["is_percussion"] is False
        assert info["tracks"][1]["is_percussion"] is True

        transpose_resp = client.post(
            "/api/transpose/file",
            files={"file": ("mountain_reel.gp5", gp5_bytes, "application/octet-stream")},
            data={
                "track_index": "0",
                "config_json": json.dumps({"use_chord_dictionary": True, "max_fret": 15}),
            },
        )
        assert transpose_resp.status_code == 200
        result = transpose_resp.json()
        assert result["transposed_score"]["title"] == "Mountain Reel"
        assert "E|" in result["ascii_tab"]
        assert "<staff-lines>4</staff-lines>" in result["musicxml"]

    def test_error_responses_for_bad_inputs(self) -> None:
        # Unsupported file extension -> 400
        resp_ext = client.post(
            "/api/inspect",
            files={"file": ("song.pdf", b"%PDF-1.4", "application/pdf")},
        )
        assert resp_ext.status_code == 400

        # Invalid ASCII TAB -> 422
        resp_tab = client.post(
            "/api/transpose/ascii",
            json={"tab_text": "not a guitar tab"},
        )
        assert resp_tab.status_code == 422

        # Invalid config_json -> 422
        resp_cfg = client.post(
            "/api/transpose/file",
            files={"file": ("song.txt", SAMPLE_FOLK_TAB.encode("utf-8"), "text/plain")},
            data={"config_json": "{not valid json"},
        )
        assert resp_cfg.status_code == 422

    def test_transpose_override_endpoint_updates_placement_and_exports(self) -> None:
        score = build_folk_progression_score()
        base_resp = client.post(
            "/api/transpose/score",
            json={"score": score.model_dump(mode="json")},
        )
        assert base_resp.status_code == 200
        transposed_json = base_resp.json()["transposed_score"]

        # Override measure 0, event 0 (G chord) to bluegrass G_chop [7, 5, 2, 3]
        override_resp = client.post(
            "/api/transpose/override",
            json={
                "transposed_score": transposed_json,
                "overrides": [
                    {
                        "measure_index": 0,
                        "event_index": 0,
                        "placements": [
                            {"course": 4, "fret": 7},
                            {"course": 3, "fret": 5},
                            {"course": 2, "fret": 2},
                            {"course": 1, "fret": 3},
                        ],
                    }
                ],
            },
        )
        assert override_resp.status_code == 200
        body = override_resp.json()
        new_placements = body["transposed_score"]["measures"][0]["events"][0]["placements"]
        assert [(p["course"], p["fret"], p["midi_pitch"]) for p in new_placements] == [
            (4, 7, 62),
            (3, 5, 67),
            (2, 2, 71),
            (1, 3, 79),
        ]
        assert "G|-7-" in body["ascii_tab"]
        assert "<fret>7</fret>" in body["musicxml"]

    def test_transpose_override_rejects_duplicate_courses_and_bad_indices(self) -> None:
        score = build_folk_progression_score()
        transposed_json = client.post(
            "/api/transpose/score",
            json={"score": score.model_dump(mode="json")},
        ).json()["transposed_score"]

        # Duplicate course
        dup_resp = client.post(
            "/api/transpose/override",
            json={
                "transposed_score": transposed_json,
                "overrides": [
                    {
                        "measure_index": 0,
                        "event_index": 0,
                        "placements": [
                            {"course": 1, "fret": 3},
                            {"course": 1, "fret": 5},
                        ],
                    }
                ],
            },
        )
        assert dup_resp.status_code == 422

        # Out-of-bounds measure_index
        oob_resp = client.post(
            "/api/transpose/override",
            json={
                "transposed_score": transposed_json,
                "overrides": [
                    {
                        "measure_index": 99,
                        "event_index": 0,
                        "placements": [{"course": 1, "fret": 3}],
                    }
                ],
            },
        )
        assert oob_resp.status_code == 422

    def test_get_presets_returns_beginner_intermediate_expert(self) -> None:
        resp = client.get("/api/presets")
        assert resp.status_code == 200
        presets = resp.json()["presets"]
        assert [p["id"] for p in presets] == ["beginner", "intermediate", "expert"]
        beg = presets[0]["config"]
        assert beg["max_fret"] == 6
        assert beg["octave_mode"] == "note_level"
        assert beg["preferred_max_fret"] == 3
        assert beg["max_chord_stretch"] == 2
        assert beg["max_simultaneous_notes"] == 1
        assert beg["auto_open_key"] is True
        assert beg["simplify_chord_extensions"] is True
        assert beg["reduce_passing_chords"] is True
        assert presets[1]["config"]["auto_open_key"] is False
        assert presets[2]["config"]["auto_open_key"] is False

    def test_transpose_ascii_honors_beginner_preset_and_auto_open_key(self) -> None:
        resp = client.post(
            "/api/transpose/ascii",
            json={
                "tab_text": SAMPLE_FOLK_TAB,
                "config": {
                    "skill_level": "beginner",
                    "max_fret": 7,
                    "preferred_max_fret": 5,
                    "max_chord_stretch": 3,
                    "max_simultaneous_notes": 2,
                    "chord_voicing_tier": "beginner",
                    "simplify_chord_extensions": True,
                    "reduce_passing_chords": True,
                    "strip_techniques": True,
                    "auto_open_key": True,
                },
            },
        )
        assert resp.status_code == 200
        ts = resp.json()["transposed_score"]
        assert ts["config"]["skill_level"] == "beginner"
        for m in ts["measures"]:
            for ev in m["events"]:
                for p in ev["placements"]:
                    assert p["fret"] <= 7
                    assert p["technique"] is None


