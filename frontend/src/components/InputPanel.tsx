import React, { useEffect, useRef, useState } from "react";
import {
  getSavedOmrServerUrl,
  pollRemoteOmrJob,
  saveOmrServerUrl,
  submitRemoteOmrJob,
} from "../services/remoteOmrClient";
import {
  inspectFileLocal,
  transposeAsciiLocal,
  transposeFileLocal,
} from "../services/transposerService";
import type {
  InspectResponse,
  OMRJobStatusResponse,
  TransposeConfig,
  TransposeResponse,
  TuningPresetName,
} from "../types/transposer";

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

  // ASCII state
  const [tabText, setTabText] = useState<string>(SAMPLE_ASCII_TAB);
  const [tuningPreset, setTuningPreset] = useState<TuningPresetName | "">("");
  const [capo, setCapo] = useState<number>(0);

  // Score file state
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [inspectInfo, setInspectInfo] = useState<InspectResponse | null>(null);
  const [selectedTrackIdx, setSelectedTrackIdx] = useState<number>(0);

  // Optional Remote OMR state
  const [omrServerUrl, setOmrServerUrl] = useState<string>(() => getSavedOmrServerUrl());
  const [omrFile, setOmrFile] = useState<File | null>(null);
  const [omrJob, setOmrJob] = useState<OMRJobStatusResponse | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current);
      }
    };
  }, []);

  const handleAsciiSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onError(null);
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

  const handleOmrSubmit = async () => {
    if (!omrFile) return;
    onError(null);
    const savedUrl = saveOmrServerUrl(omrServerUrl);
    setOmrServerUrl(savedUrl);
    onBusyChange(true);
    try {
      const created = await submitRemoteOmrJob({
        serverUrl: savedUrl,
        file: omrFile,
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

  return (
    <section className="no-print rounded-xl border border-stone-200 bg-white p-5 shadow-sm">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 pb-3">
        <div className="flex flex-wrap gap-2">
          {(
            [
              ["ascii", "Paste ASCII TAB"],
              ["file", "Guitar Pro / MusicXML / MIDI"],
              ["omr", "Remote PDF / Image OMR"],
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
            onChange={(e) => setTabText(e.target.value)}
            rows={9}
            spellCheck={false}
            placeholder="Paste 6-string ASCII guitar TAB here (e|, B|, G|, D|, A|, E|)..."
            className="w-full rounded-lg border border-stone-300 bg-stone-50 p-3 font-mono text-xs leading-relaxed text-stone-900 focus:border-amber-600 focus:bg-white focus:outline-none"
          />
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => setTabText(SAMPLE_ASCII_TAB)}
              className="text-xs font-medium text-amber-800 hover:underline"
            >
              Load Bluegrass Sample
            </button>
            <button
              type="submit"
              disabled={isBusy || !tabText.trim()}
              className="rounded-lg bg-amber-700 px-4 py-2 text-sm font-semibold text-white shadow-xs transition hover:bg-amber-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isBusy ? "Transposing..." : "Transpose to Mandolin"}
            </button>
          </div>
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
              accept=".gp3,.gp4,.gp5,.gpx,.gp,.xml,.musicxml,.mxl,.mid,.midi,.txt,.tab"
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
          <div className="rounded-lg border border-stone-200 bg-stone-50 p-3 text-xs">
            <label className="block font-medium text-stone-700">
              Remote OMR Server URL (optional online feature)
            </label>
            <div className="mt-1.5 flex gap-2">
              <input
                type="url"
                value={omrServerUrl}
                onChange={(e) => setOmrServerUrl(e.target.value)}
                onBlur={() => setOmrServerUrl(saveOmrServerUrl(omrServerUrl))}
                placeholder="http://127.0.0.1:8000"
                className="flex-1 rounded border border-stone-300 bg-white px-2.5 py-1.5 font-mono text-xs text-stone-900"
              />
            </div>
            <p className="mt-1 text-[11px] text-stone-500">
              Point to your local or LAN FastAPI backend running homr. Saved in localStorage.
            </p>
          </div>

          <label className="flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed border-stone-300 bg-stone-50 p-6 text-center transition hover:border-amber-500 hover:bg-amber-50/40">
            <span className="text-sm font-medium text-stone-700">
              {omrFile
                ? `Selected Scan: ${omrFile.name}`
                : "Drop or select a Sheet Music PDF or Image (.pdf, .png, .jpg, .webp, .tif)"}
            </span>
            <span className="mt-1 text-xs text-stone-500">
              Requires an online connection to your configured Remote OMR Server.
            </span>
            <input
              type="file"
              accept=".pdf,.png,.jpg,.jpeg,.webp,.tif,.tiff"
              className="hidden"
              onChange={(e) => {
                setOmrFile(e.target.files?.[0] ?? null);
                setOmrJob(null);
              }}
            />
          </label>

          <div className="flex items-center justify-between gap-3">
            {omrJob ? (
              <div className="text-xs text-stone-700">
                <span className="font-semibold uppercase text-amber-800">{omrJob.status}</span>
                {" — "}
                {omrJob.progress_message}
                {omrJob.page_count ? ` (${omrJob.page_count} page(s))` : ""}
              </div>
            ) : (
              <span className="text-xs text-stone-500">Up to 12 pages per PDF at 300 DPI.</span>
            )}
            <button
              type="button"
              disabled={isBusy || !omrFile || !omrServerUrl.trim()}
              onClick={handleOmrSubmit}
              className="rounded-lg bg-amber-700 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-800 disabled:opacity-50"
            >
              {isBusy ? "Recognizing..." : "Run Remote OMR"}
            </button>
          </div>
        </div>
      )}
    </section>
  );
};
