# PLAN_PHASE3_4.md — Guitar-to-8-String-Mandolin Transposer (Phases 3 & 4)

## 1. Objective & Prerequisites
Extend the verified Phase 1–2 core (`ScoreIR`, `backend/engine/`, `backend/exporters/ascii_mando.py`) into a complete local web application supporting real guitar file imports, dual-staff mandolin MusicXML export, interactive browser playback/editing, and asynchronous PDF/image Optical Music Recognition (OMR).

### Prerequisites & Guardrails
- **Prerequisite:** All Phase 1 and Phase 2 tests (`uv run pytest -v`) must pass before starting Phase 3.
- **Core Protection:** Do NOT alter the mathematical behavior of `backend/engine/` or break existing Phase 1–2 tests. Any extension to `ScoreIR` must remain backward-compatible with default values.
- **Phased Execution:** Complete and verify Phase 3 (parsers, MusicXML exporter, FastAPI API, and API tests) completely before scaffolding Phase 4 (OMR worker and React frontend).

---

## 2. New Dependencies

### Phase 3 (Python via `uv`)
- `fastapi>=0.115`
- `uvicorn[standard]>=0.30`
- `python-multipart>=0.0.9`
- `music21>=9.1`
- `PyGuitarPro>=0.9.3`
- **Dev:** `httpx>=0.27` (for FastAPI `TestClient`)

### Phase 4 Backend (Python via `uv`)
- `PyMuPDF>=1.24` (imported as `fitz`)
- `Pillow>=10.4`
- **OMR Engine (`homr`):** Invoked as an isolated subprocess via `uvx` so PyTorch/ONNX runtime dependencies do not conflict with the API environment:
  - GPU (NVIDIA CUDA 12.1): `uvx --from homr[cuda] homr <images...>`
  - CPU fallback: `uvx --from homr[cpu] homr <images...>`
  - Controlled via environment variable `OMR_BACKEND` (`auto` | `cuda` | `cpu`, default `auto`).

### Phase 4 Frontend (`frontend/`, Node.js 20+)
- `react`, `react-dom`, `typescript`, `vite`, `@vitejs/plugin-react`
- `tailwindcss`, `@tailwindcss/vite`
- `@coderline/alphatab`
- **Dev:** `@coderline/alphatab-vite`

---

## 3. Repository Structure Additions

```text
mandolin-transposer/
├── PLAN.md
├── PLAN_PHASE3_4.md
├── backend/
│   ├── main.py                         # Phase 3E: FastAPI entrypoint, CORS, lifespan
│   ├── api/
│   │   ├── __init__.py
│   │   ├── schemas.py                  # Phase 3E: API request/response Pydantic models
│   │   ├── routes_transpose.py         # Phase 3E: /api/inspect, /api/transpose/*, /api/chords
│   │   └── routes_omr.py               # Phase 4A: /api/omr/jobs async endpoints
│   ├── parsers/
│   │   ├── __init__.py
│   │   ├── ascii_tab.py                # Phase 3A: 6-string ASCII guitar TAB -> ScoreIR
│   │   ├── guitar_pro.py               # Phase 3B: .gp3/.gp4/.gp5 -> ScoreIR
│   │   ├── musicxml_midi.py            # Phase 3C: .xml/.musicxml/.mxl/.mid -> ScoreIR
│   │   └── omr_pipeline.py             # Phase 4A: PyMuPDF rasterizer + homr subprocess runner
│   └── exporters/
│       └── musicxml_mando.py           # Phase 3D: TransposedScore -> dual-staff Mandolin MusicXML
├── frontend/                           # Phase 4B: Vite + React + TypeScript + Tailwind
│   ├── package.json
│   ├── vite.config.ts
│   ├── index.html
│   └── src/
│       ├── main.tsx
│       ├── App.tsx
│       ├── api/client.ts               # Typed fetch client for FastAPI + OMR polling
│       ├── types/transposer.ts         # TS mirrors of API schemas & ScoreIR/TransposedScore
│       └── components/
│           ├── InputPanel.tsx          # ASCII paste, file upload, PDF/image OMR dropzone
│           ├── ConfigSidebar.tsx       # Octave mode, fret bounds, stretch, chord dict toggles
│           ├── AlphaTabViewer.tsx      # alphaTab score renderer + synth playback controls
│           ├── FingeringInspector.tsx  # Aligned ASCII TAB + clickable fret override drawer
│           └── ExportToolbar.tsx       # Copy ASCII, download .txt / .musicxml, Print PDF
└── tests/
    ├── test_ascii_parser.py
    ├── test_guitar_pro_parser.py
    ├── test_musicxml_parser.py
    ├── test_musicxml_exporter.py
    ├── test_api.py
    └── test_omr_pipeline.py