import React, { useEffect, useRef, useState } from "react";
import { indexPdfSongbook, indexTextSongbook } from "../parsers/songbookIndexer";
import {
  GEMINI_MODELS,
  getSavedGeminiApiKey,
  getSavedGeminiModel,
  saveGeminiApiKey,
  saveGeminiModel,
  type GeminiModelId,
} from "../services/geminiVisionClient";
import {
  getSavedOmrServerUrl,
  pollRemoteOmrJob,
  saveOmrServerUrl,
  submitRemoteOmrJob,
} from "../services/remoteOmrClient";
import {
  inspectFileLocal,
  transposeAsciiLocal,
  transposeBatchWithGemini,
  transposeFileLocal,
  transposePdfWithGemini,
} from "../services/transposerService";
import type {
  DetectedMusicFormat,
  InspectResponse,
  OMRJobStatusResponse,
  SongEntry,
  TransposeConfig,
  TransposeResponse,
  TuningPresetName,
} from "../types/transposer";

const FORMAT_BADGE_LABELS: Record<DetectedMusicFormat, string> = {
  ascii_tab: "ASCII TAB",
  chords_lyrics: "Chords & Lyrics",
  chordpro: "ChordPro",
  hybrid: "Hybrid TAB + Chords",
  single_staff: "Single Staff",
  pvg_grand_staff: "PVG Grand Staff",
  dual_staff_tab: "Dual Staff + TAB",
  chord_grid: "Chord Grid",
};

const SAMPLE_ASCII_TAB = `Title: Bluegrass Porch Progression
Artist: Traditional

   G     C     D     G
e|-3-----0-----2-----3-|-----------------|---10-12-15-17-|
B|-0-----1-----3-----0-|-----------------|---------------|
G|-0-----0-----2-----0-|-----------------|---------------|
D|-0-----2-----0-----0-|-----------------|---------------|
A|-2-----3-----------2-|-----0-2---------|---------------|
E|-3-----------------3-|-0-3-------------|---------------|`;

type InputTab = "ascii" | "file" | "omr";

interface InputPanelProps {
  config: TransposeConfig;
  isBusy: boolean;
  onBusyChange: (busy: boolean) => void;
  onResult: (result: TransposeResponse) => void;
  onError: (message: string | null) => void;
}

export const InputPanel: React.FC<InputPanelProps> = ({
  config,
  isBusy,
  onBusyChange,
  onResult,
  onError,
}) => {
  const [activeTab, setActiveTab] = useState<InputTab>("ascii");

  // ASCII / Text songbook state
  const [tabText, setTabText] = useState<string>(SAMPLE_ASCII_TAB);
  const [tuningPreset, setTuningPreset] = useState<TuningPresetName | "">("");
  const [capo, setCapo] = useState<number>(0);
  const [textSongbookEntries, setTextSongbookEntries] = useState<SongEntry[]>([]);

  // Score file state
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [inspectInfo, setInspectInfo] = useState<InspectResponse | null>(null);
  const [selectedTrackIdx, setSelectedTrackIdx] = useState<number>(0);

  // Gemini Vision PDF / Sheet Scan state (single PDF or multiple sorted images)
  const [scanFiles, setScanFiles] = useState<File[]>([]);
  const [pdfSongbookEntries, setPdfSongbookEntries] = useState<SongEntry[]>([]);
  const [singlePdfEntry, setSinglePdfEntry] = useState<SongEntry | null>(null);
  const [isIndexingPdf, setIsIndexingPdf] = useState<boolean>(false);
  const [isDraggingScan, setIsDraggingScan] = useState<boolean>(false);
  const [geminiApiKey, setGeminiApiKey] = useState<string>(() => getSavedGeminiApiKey());
  const [showApiKey, setShowApiKey] = useState<boolean>(false);
  const [geminiModel, setGeminiModel] = useState<GeminiModelId>(() => getSavedGeminiModel());
  const [scanHint, setScanHint] = useState<string>("");
  const [isScanningGemini, setIsScanningGemini] = useState<boolean>(false);
  const [scanProgressText, setScanProgressText] = useState<string>("");
  const abortControllerRef = useRef<AbortController | null>(null);

  // Optional Remote homr OMR state (inside collapsible <details>)
  const [omrServerUrl, setOmrServerUrl] = useState<string>(() => getSavedOmrServerUrl());
  const [omrJob, setOmrJob] = useState<OMRJobStatusResponse | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current);
      }
      abortControllerRef.current?.abort();
    };
  }, []);

  const handleAsciiSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onError(null);
    const entries = indexTextSongbook(tabText);
    if (entries.length >= 2) {
      setTextSongbookEntries(entries);
      return;
    }
    setTextSongbookEntries([]);
    onBusyChange(true);
    try {
      const result = transposeAsciiLocal({
        tabText,
        tuningPreset: tuningPreset || undefined,
        capo: capo > 0 ? capo : undefined,
        config,
      });
      onResult(result);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Failed to transpose ASCII TAB.");
    } finally {
      onBusyChange(false);
    }
  };

  const handleTransposeTextSongEntry = (entry: SongEntry) => {
    if (!entry.rawTextSlice) return;
    onError(null);
    onBusyChange(true);
    try {
      const result = transposeAsciiLocal({
        tabText: entry.rawTextSlice,
        title: entry.title,
        artist: entry.artist ?? undefined,
        tuningPreset: tuningPreset || undefined,
        capo: capo > 0 ? capo : undefined,
        config,
      });
      onResult(result);
    } catch (err) {
      onError(err instanceof Error ? err.message : `Failed to transpose "${entry.title}".`);
    } finally {
      onBusyChange(false);
    }
  };

  const handleFilePick = async (file: File | null) => {
    setSelectedFile(file);
    setInspectInfo(null);
    onError(null);
    if (!file) return;

    onBusyChange(true);
    try {
      const info = await inspectFileLocal(file);
      setInspectInfo(info);
      const firstPitched = info.tracks.find((t) => !t.is_percussion);
      setSelectedTrackIdx(firstPitched ? firstPitched.index : 0);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Failed to inspect score file.");
    } finally {
      onBusyChange(false);
    }
  };

  const handleFileTranspose = async () => {
    if (!selectedFile) return;
    onError(null);
    onBusyChange(true);
    try {
      const result = await transposeFileLocal({
        file: selectedFile,
        trackIndex: selectedTrackIdx,
        config,
        tuningPreset: tuningPreset || null,
        capo: capo > 0 ? capo : null,
      });
      onResult(result);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Failed to transpose uploaded file.");
    } finally {
      onBusyChange(false);
    }
  };

  const normalizeSelectedScanFiles = (fileList: FileList | null): File[] => {
    if (!fileList || fileList.length === 0) return [];
    const arr = Array.from(fileList);
    // Keep single-file selection if a PDF is chosen
    const pdf = arr.find((f) => f.name.toLowerCase().endsWith(".pdf") || f.type === "application/pdf");
    if (pdf) return [pdf];
    return arr.sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }),
    );
  };

  const handleGeminiScan = async () => {
    if (scanFiles.length === 0) return;
    onError(null);
    const savedKey = saveGeminiApiKey(geminiApiKey);
    setGeminiApiKey(savedKey);
    saveGeminiModel(geminiModel);

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setIsScanningGemini(true);
    setScanProgressText(
      scanFiles.length > 1
        ? `Reading page 1 of ${scanFiles.length} with ${geminiModel}...`
        : `Reading sheet music with ${geminiModel}...`,
    );
    onBusyChange(true);

    try {
      const result = await transposeBatchWithGemini({
        files: scanFiles,
        apiKey: savedKey,
        model: geminiModel,
        scanHint: scanHint.trim() || undefined,
        startPage: scanFiles.length === 1 ? singlePdfEntry?.startPage : undefined,
        endPage: scanFiles.length === 1 ? singlePdfEntry?.endPage : undefined,
        formatHint: scanFiles.length === 1 ? singlePdfEntry?.detectedFormat : undefined,
        config,
        signal: controller.signal,
        onProgress: (pageIdx, total, name) => {
          setScanProgressText(
            total > 1
              ? `Reading Page ${pageIdx} of ${total} (${name}) with ${geminiModel}...`
              : `Reading ${name} with ${geminiModel}...`,
          );
        },
      });
      onResult(result);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Gemini Vision PDF scan failed.");
    } finally {
      abortControllerRef.current = null;
      setIsScanningGemini(false);
      setScanProgressText("");
      onBusyChange(false);
    }
  };

  const handleCancelGeminiScan = () => {
    abortControllerRef.current?.abort();
  };

  const handleRemoteOmrSubmit = async () => {
    const primaryFile = scanFiles[0];
    if (!primaryFile) return;
    onError(null);
    const savedUrl = saveOmrServerUrl(omrServerUrl);
    setOmrServerUrl(savedUrl);
    onBusyChange(true);
    try {
      const created = await submitRemoteOmrJob({
        serverUrl: savedUrl,
        file: primaryFile,
        config,
      });
      setOmrJob(created);

      if (pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current);
      }
      pollTimerRef.current = window.setInterval(async () => {
        try {
          const latest = await pollRemoteOmrJob(savedUrl, created.job_id);
          setOmrJob(latest);
          if (latest.status === "completed") {
            if (pollTimerRef.current !== null) {
              window.clearInterval(pollTimerRef.current);
              pollTimerRef.current = null;
            }
            onBusyChange(false);
            if (latest.result) {
              onResult(latest.result);
            }
          } else if (latest.status === "failed") {
            if (pollTimerRef.current !== null) {
              window.clearInterval(pollTimerRef.current);
              pollTimerRef.current = null;
            }
            onBusyChange(false);
            onError(latest.error || "Remote OMR recognition failed.");
          }
        } catch (pollErr) {
          if (pollTimerRef.current !== null) {
            window.clearInterval(pollTimerRef.current);
            pollTimerRef.current = null;
          }
          onBusyChange(false);
          onError(pollErr instanceof Error ? pollErr.message : "Failed to poll remote OMR job.");
        }
      }, 1500);
    } catch (err) {
      onBusyChange(false);
      onError(err instanceof Error ? err.message : "Failed to start remote OMR job.");
    }
  };

  const handleSelectScanFiles = async (fileList: FileList | null) => {
    const selected = normalizeSelectedScanFiles(fileList);
    setScanFiles(selected);
    setPdfSongbookEntries([]);
    setSinglePdfEntry(null);
    setOmrJob(null);
    onError(null);

    if (
      selected.length === 1 &&
      (selected[0].name.toLowerCase().endsWith(".pdf") || selected[0].type === "application/pdf")
    ) {
      setIsIndexingPdf(true);
      try {
        const entries = await indexPdfSongbook(selected[0], {
          apiKey: geminiApiKey.trim() || undefined,
          model: geminiModel,
        });
        if (entries.length >= 2) {
          setPdfSongbookEntries(entries);
        } else if (entries.length === 1) {
          setSinglePdfEntry(entries[0]);
        }
      } catch {
        // Proceed with single-song PDF workflow on index error
      } finally {
        setIsIndexingPdf(false);
      }
    }
  };

  const handleTransposePdfSongEntry = async (entry: SongEntry) => {
    const pdfFile = scanFiles[0];
    if (!pdfFile) return;
    onError(null);
    const savedKey = saveGeminiApiKey(geminiApiKey);
    setGeminiApiKey(savedKey);
    saveGeminiModel(geminiModel);

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setIsScanningGemini(true);
    setScanProgressText(
      `Reading "${entry.title}" (pages ${entry.startPage}–${entry.endPage}) with ${geminiModel}...`,
    );
    onBusyChange(true);

    try {
      const result = await transposePdfWithGemini({
        file: pdfFile,
        apiKey: savedKey,
        model: geminiModel,
        scanHint: scanHint.trim() || undefined,
        startPage: entry.startPage,
        endPage: entry.endPage,
        formatHint: entry.detectedFormat,
        config,
        signal: controller.signal,
      });
      onResult(result);
    } catch (err) {
      onError(err instanceof Error ? err.message : `Failed to scan "${entry.title}".`);
    } finally {
      abortControllerRef.current = null;
      setIsScanningGemini(false);
      setScanProgressText("");
      onBusyChange(false);
    }
  };

  const handleResetPdfScan = () => {
    setScanFiles([]);
    setPdfSongbookEntries([]);
    setOmrJob(null);
    onError(null);
  };

  const handleScanDrop = (e: React.DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    setIsDraggingScan(false);
    void handleSelectScanFiles(e.dataTransfer.files);
  };

  return (
    <section className="no-print rounded-xl border border-stone-200 bg-white p-5 shadow-sm">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 pb-3">
        <div className="flex flex-wrap gap-2">
          {(
            [
              ["ascii", "Paste TAB / Chords"],
              ["file", "Guitar Pro / MusicXML / MIDI"],
              ["omr", "PDF / Sheet Scan"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                setActiveTab(id);
                onError(null);
              }}
              className={`rounded-lg px-3.5 py-1.5 text-sm font-medium transition ${
                activeTab === id
                  ? "bg-amber-700 text-white shadow-xs"
                  : "bg-stone-100 text-stone-700 hover:bg-stone-200"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-3 text-xs text-stone-600">
          <label className="flex items-center gap-1.5">
            <span>Tuning:</span>
            <select
              value={tuningPreset}
              onChange={(e) => setTuningPreset(e.target.value as TuningPresetName | "")}
              className="rounded border border-stone-300 bg-white px-2 py-1 text-xs text-stone-800"
            >
              <option value="">Auto-detect</option>
              <option value="standard">Standard (EADGBE)</option>
              <option value="drop_d">Drop D</option>
              <option value="dadgad">DADGAD</option>
              <option value="eb">Half-Step Down (Eb)</option>
            </select>
          </label>
          <label className="flex items-center gap-1.5">
            <span>Capo:</span>
            <input
              type="number"
              min={0}
              max={12}
              value={capo}
              onChange={(e) => setCapo(Math.max(0, Math.min(12, Number(e.target.value) || 0)))}
              className="w-14 rounded border border-stone-300 px-2 py-1 text-xs text-stone-800"
            />
          </label>
        </div>
      </div>

      {activeTab === "ascii" && (
        <form onSubmit={handleAsciiSubmit} className="space-y-3">
          <textarea
            value={tabText}
            onChange={(e) => {
              setTabText(e.target.value);
              if (textSongbookEntries.length > 0) setTextSongbookEntries([]);
            }}
            rows={9}
            spellCheck={false}
            placeholder="Paste 6-string ASCII guitar TAB (e| B| G| D| A| E|), Chords & Lyrics, Chord Grids (| G / / / | % | C D7 |), ChordPro ([C]...[G]), or multi-song songbooks — works 100% offline..."
            className="min-h-0 max-h-[36vh] w-full overflow-y-auto overscroll-contain rounded-lg border border-stone-300 bg-stone-50 p-3 font-mono text-xs leading-relaxed text-stone-900 focus:border-amber-600 focus:bg-white focus:outline-none"
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => {
                  setTabText(SAMPLE_ASCII_TAB);
                  setTextSongbookEntries([]);
                }}
                className="text-xs font-medium text-amber-800 hover:underline"
              >
                Load Bluegrass Sample
              </button>
              <span className="text-[11px] text-stone-500">
                Supports TAB, Chords &amp; Lyrics, ChordPro, Chord Grids &amp; multi-song dumps
              </span>
            </div>
            <button
              type="submit"
              disabled={isBusy || !tabText.trim()}
              className="rounded-lg bg-amber-700 px-4 py-2 text-sm font-semibold text-white shadow-xs transition hover:bg-amber-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isBusy ? "Transposing..." : "Transpose to Mandolin"}
            </button>
          </div>

          {textSongbookEntries.length >= 2 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-3.5">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-amber-900">
                    Songbook / Album Tracklist ({textSongbookEntries.length} songs detected)
                  </h3>
                  <p className="text-[11px] text-stone-600">
                    Choose a track below to transpose individually.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setTextSongbookEntries([]);
                    setTabText("");
                  }}
                  className="rounded border border-stone-300 bg-white px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100"
                >
                  Reset / Load Different File
                </button>
              </div>
              <ul className="min-h-0 max-h-[42vh] divide-y divide-amber-200/70 overflow-y-auto overscroll-contain rounded-md border border-amber-200 bg-white">
                {textSongbookEntries.map((entry) => (
                  <li
                    key={entry.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-stone-900">
                        {entry.index + 1}. {entry.title}
                      </span>
                      {entry.artist && (
                        <span className="text-stone-500">by {entry.artist}</span>
                      )}
                      <span className="rounded-full bg-stone-100 px-2 py-0.5 text-[10px] font-medium text-stone-700">
                        {FORMAT_BADGE_LABELS[entry.detectedFormat]}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleTransposeTextSongEntry(entry)}
                      className="rounded-md bg-amber-700 px-3 py-1 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-50"
                    >
                      Transpose Track
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </form>
      )}

      {activeTab === "file" && (
        <div className="space-y-4">
          <label className="flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed border-stone-300 bg-stone-50 p-6 text-center transition hover:border-amber-500 hover:bg-amber-50/40">
            <span className="text-sm font-medium text-stone-700">
              {selectedFile
                ? `Selected: ${selectedFile.name}`
                : "Click to open .gp3–.gp8, .gpx, .musicxml, .xml, .mxl, .mid, or .txt (100% offline)"}
            </span>
            <span className="mt-1 text-xs text-stone-500">
              Parsed directly in your browser using alphaTab &amp; @tonejs/midi — no server upload.
            </span>
            <input
              type="file"
              accept=".gp3,.gp4,.gp5,.gpx,.gp,.xml,.musicxml,.mxl,.mid,.midi,.txt,.tab,.cho,.chordpro"
              className="hidden"
              onChange={(e) => handleFilePick(e.target.files?.[0] ?? null)}
            />
          </label>

          {inspectInfo && (
            <div className="rounded-lg border border-stone-200 bg-stone-50 p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-semibold text-stone-800">{inspectInfo.title}</p>
                  <p className="text-xs text-stone-500">
                    Format: {inspectInfo.format} · {inspectInfo.tracks.length} track(s)
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <select
                    value={selectedTrackIdx}
                    onChange={(e) => setSelectedTrackIdx(Number(e.target.value))}
                    className="rounded border border-stone-300 bg-white px-2.5 py-1.5 text-xs text-stone-800"
                  >
                    {inspectInfo.tracks.map((t) => (
                      <option key={t.index} value={t.index} disabled={t.is_percussion}>
                        #{t.index + 1}: {t.name}
                        {t.string_count ? ` (${t.string_count} str)` : ""}
                        {t.is_percussion ? " [Percussion]" : ""}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={handleFileTranspose}
                    className="rounded-lg bg-amber-700 px-4 py-1.5 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-50"
                  >
                    {isBusy ? "Transposing..." : "Transpose Track"}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {activeTab === "omr" && (
        <div className="space-y-4">
          {/* Drag-and-drop PDF / Sheet Music upload */}
          <label
            onDragOver={(e) => {
              e.preventDefault();
              setIsDraggingScan(true);
            }}
            onDragLeave={() => setIsDraggingScan(false)}
            onDrop={handleScanDrop}
            className={`flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed p-6 text-center transition ${
              isDraggingScan
                ? "border-amber-600 bg-amber-50"
                : "border-stone-300 bg-stone-50 hover:border-amber-500 hover:bg-amber-50/40"
            }`}
          >
            <span className="text-sm font-medium text-stone-800">
              {scanFiles.length === 1
                ? `Selected: ${scanFiles[0].name} (${(scanFiles[0].size / 1024).toFixed(0)} KB)`
                : scanFiles.length > 1
                  ? `Selected ${scanFiles.length} pages: ${scanFiles.map((f) => f.name).join(", ")}`
                  : "Drag & drop or click to upload a PDF or multiple sheet-music screenshots"}
            </span>
            <span className="mt-1 text-xs text-stone-500">
              Single .pdf or multiple .png / .jpg / .webp images (naturally sorted &amp; stitched) · Gemini Vision
            </span>
            <input
              type="file"
              multiple
              accept=".pdf,.png,.jpg,.jpeg,.webp,.tif,.tiff"
              className="hidden"
              onChange={(e) => {
                void handleSelectScanFiles(e.target.files);
              }}
            />
          </label>

          {isIndexingPdf && (
            <div className="rounded-lg border border-stone-200 bg-stone-50 px-3.5 py-2 text-xs text-stone-600">
              Scanning PDF pages for songbook tracks...
            </div>
          )}

          {pdfSongbookEntries.length >= 2 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-3.5">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-amber-900">
                    Songbook / Album Tracklist ({pdfSongbookEntries.length} songs detected)
                  </h3>
                  <p className="text-[11px] text-stone-600">
                    Select any song to transcribe only its page range with Gemini Vision.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleResetPdfScan}
                  className="rounded border border-stone-300 bg-white px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100"
                >
                  Reset / Load Different File
                </button>
              </div>
              <ul className="min-h-0 max-h-[42vh] divide-y divide-amber-200/70 overflow-y-auto overscroll-contain rounded-md border border-amber-200 bg-white">
                {pdfSongbookEntries.map((entry) => (
                  <li
                    key={entry.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-stone-900">
                        {entry.index + 1}. {entry.title}
                      </span>
                      <span className="text-stone-500">
                        Pages {entry.startPage}–{entry.endPage}
                      </span>
                      <span className="rounded-full bg-stone-100 px-2 py-0.5 text-[10px] font-medium text-stone-700">
                        {FORMAT_BADGE_LABELS[entry.detectedFormat]}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={isBusy || !geminiApiKey.trim()}
                      onClick={() => handleTransposePdfSongEntry(entry)}
                      className="rounded-md bg-amber-700 px-3 py-1 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-50"
                    >
                      Transpose Track
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Gemini Vision API Key & Model Controls */}
          <div className="grid grid-cols-1 gap-3 rounded-lg border border-stone-200 bg-stone-50 p-3.5 text-xs sm:grid-cols-12">
            <div className="sm:col-span-7">
              <div className="mb-1 flex items-center justify-between">
                <label className="font-medium text-stone-800">Gemini API Key</label>
                <a
                  href="https://aistudio.google.com/apikey"
                  target="_blank"
                  rel="noreferrer"
                  className="text-[11px] font-medium text-amber-800 hover:underline"
                >
                  Get key at Google AI Studio &rarr;
                </a>
              </div>
              <div className="flex gap-1.5">
                <input
                  type={showApiKey ? "text" : "password"}
                  value={geminiApiKey}
                  onChange={(e) => setGeminiApiKey(e.target.value)}
                  onBlur={() => setGeminiApiKey(saveGeminiApiKey(geminiApiKey))}
                  placeholder="AIza..."
                  autoComplete="off"
                  className="flex-1 rounded border border-stone-300 bg-white px-2.5 py-1.5 font-mono text-xs text-stone-900"
                />
                <button
                  type="button"
                  onClick={() => setShowApiKey((prev) => !prev)}
                  className="rounded border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100"
                >
                  {showApiKey ? "Hide" : "Show"}
                </button>
              </div>
            </div>

            <div className="sm:col-span-5">
              <label className="mb-1 block font-medium text-stone-800">Gemini Vision Model</label>
              <select
                value={geminiModel}
                onChange={(e) => {
                  const next = e.target.value as GeminiModelId;
                  setGeminiModel(next);
                  saveGeminiModel(next);
                }}
                className="w-full rounded border border-stone-300 bg-white px-2.5 py-1.5 font-mono text-xs text-stone-900"
              >
                {GEMINI_MODELS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>

            <div className="sm:col-span-12">
              <label className="mb-1 block font-medium text-stone-800">
                Optional Scan Hint
              </label>
              <input
                type="text"
                value={scanHint}
                onChange={(e) => setScanHint(e.target.value)}
                placeholder='e.g., "Transcribe guitar TAB on pages 1-2, ignore vocal staff"'
                className="w-full rounded border border-stone-300 bg-white px-2.5 py-1.5 text-xs text-stone-900"
              />
            </div>
          </div>

          {/* Primary Scan Action + Cancel */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-stone-500">
              {isScanningGemini
                ? scanProgressText || `Reading sheet music with ${geminiModel}...`
                : "API key is stored only in your browser's localStorage."}
            </span>
            <div className="flex items-center gap-2">
              {isScanningGemini && (
                <button
                  type="button"
                  onClick={handleCancelGeminiScan}
                  className="rounded-lg border border-red-300 bg-red-50 px-3.5 py-2 text-xs font-semibold text-red-700 hover:bg-red-100"
                >
                  Cancel
                </button>
              )}
              <button
                type="button"
                disabled={isBusy || scanFiles.length === 0 || !geminiApiKey.trim()}
                onClick={handleGeminiScan}
                className="rounded-lg bg-amber-700 px-4 py-2 text-sm font-semibold text-white shadow-xs transition hover:bg-amber-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isScanningGemini
                  ? "Scanning..."
                  : scanFiles.length > 1
                    ? `Scan ${scanFiles.length} Pages with Gemini`
                    : "Scan & Transpose with Gemini"}
              </button>
            </div>
          </div>

          {/* Collapsible Advanced Remote homr OMR Server */}
          <details className="rounded-lg border border-stone-200 bg-stone-50 px-3.5 py-2.5 text-xs">
            <summary className="cursor-pointer font-medium text-stone-700 hover:text-stone-900">
              Advanced: Remote homr OMR Server (self-hosted FastAPI)
            </summary>
            <div className="mt-3 space-y-2.5 border-t border-stone-200 pt-3">
              <div>
                <label className="mb-1 block font-medium text-stone-700">
                  Remote OMR Server URL
                </label>
                <input
                  type="url"
                  value={omrServerUrl}
                  onChange={(e) => setOmrServerUrl(e.target.value)}
                  onBlur={() => setOmrServerUrl(saveOmrServerUrl(omrServerUrl))}
                  placeholder="http://127.0.0.1:8000"
                  className="w-full rounded border border-stone-300 bg-white px-2.5 py-1.5 font-mono text-xs text-stone-900"
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                {omrJob ? (
                  <span className="text-xs text-stone-700">
                    <strong className="uppercase text-amber-800">{omrJob.status}</strong> —{" "}
                    {omrJob.progress_message}
                  </span>
                ) : (
                  <span className="text-[11px] text-stone-500">
                    Sends the selected file above to your local/LAN homr backend.
                  </span>
                )}
                <button
                  type="button"
                  disabled={isBusy || scanFiles.length === 0 || !omrServerUrl.trim()}
                  onClick={handleRemoteOmrSubmit}
                  className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-800 hover:bg-stone-100 disabled:opacity-50"
                >
                  Run Remote homr
                </button>
              </div>
            </div>
          </details>
        </div>
      )}
    </section>
  );
};
