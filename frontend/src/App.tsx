import React, { useEffect, useState } from "react";
import { AlphaTabViewer } from "./components/AlphaTabViewer";
import { ConfigSidebar } from "./components/ConfigSidebar";
import { ExportToolbar } from "./components/ExportToolbar";
import { FingeringInspector } from "./components/FingeringInspector";
import { InputPanel } from "./components/InputPanel";
import { PwaStatusBar } from "./components/PwaStatusBar";
import { SongbookDrawer } from "./components/SongbookDrawer";
import {
  deleteSongFromSongbook,
  loadSongbook,
  saveSongToSongbook,
  type SavedSongEntry,
} from "./services/songbookStorage";
import {
  applyOverridesLocal,
  getLocalSkillPresets,
  transposeFileLocal,
  transposeScoreLocal,
} from "./services/transposerService";
import {
  DEFAULT_TRANSPOSE_CONFIG,
  type EventOverride,
  type TransposeConfig,
  type TransposeResponse,
} from "./types/transposer";

interface LaunchParamsLike {
  files?: { getFile: () => Promise<File> }[];
}

interface LaunchQueueLike {
  setConsumer: (consumer: (params: LaunchParamsLike) => void) => void;
}

declare global {
  interface Window {
    launchQueue?: LaunchQueueLike;
  }
}

export const App: React.FC = () => {
  const presets = getLocalSkillPresets();
  const [config, setConfig] = useState<TransposeConfig>(DEFAULT_TRANSPOSE_CONFIG);
  const [result, setResult] = useState<TransposeResponse | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [songbookOpen, setSongbookOpen] = useState(false);
  const [songs, setSongs] = useState<SavedSongEntry[]>(() => loadSongbook());

  // ChromeOS / PWA File Handling API ("Open with Mandolin Transposer")
  useEffect(() => {
    if (!window.launchQueue) return;
    window.launchQueue.setConsumer((launchParams) => {
      const handle = launchParams.files?.[0];
      if (!handle) return;
      handle
        .getFile()
        .then((file) => transposeFileLocal({ file, config }))
        .then((res) => {
          setResult(res);
          setError(null);
        })
        .catch((err) => {
          setError(err instanceof Error ? err.message : "Failed to open launched file.");
        });
    });
  }, [config]);

  const reapplyWithConfig = (nextConfig: TransposeConfig) => {
    if (!result) return;
    setError(null);
    setIsBusy(true);
    try {
      const updated = transposeScoreLocal(result.source_score, nextConfig);
      setResult(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to re-transpose score.");
    } finally {
      setIsBusy(false);
    }
  };

  const handleReapplyConfig = () => {
    reapplyWithConfig(config);
  };

  const handleSelectPreset = (nextConfig: TransposeConfig) => {
    setConfig(nextConfig);
    if (result) {
      reapplyWithConfig(nextConfig);
    }
  };

  const handleApplyOverride = async (override: EventOverride) => {
    if (!result) return;
    setError(null);
    setIsBusy(true);
    try {
      const updated = applyOverridesLocal(result.transposed_score, [override]);
      setResult({
        ...result,
        transposed_score: updated.transposed_score,
        ascii_tab: updated.ascii_tab,
        musicxml: updated.musicxml,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to apply fret override.");
    } finally {
      setIsBusy(false);
    }
  };

  const handleSaveToSongbook = () => {
    if (!result) return;
    try {
      saveSongToSongbook(result.source_score, config);
      setSongs(loadSongbook());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save to local songbook.");
    }
  };

  const handleLoadFromSongbook = (entry: SavedSongEntry) => {
    setConfig(entry.config);
    setError(null);
    try {
      setResult(transposeScoreLocal(entry.source_score, entry.config));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load saved song.");
    }
  };

  const handleDeleteFromSongbook = (id: string) => {
    setSongs(deleteSongFromSongbook(id));
  };

  return (
    <div className="min-h-screen bg-stone-50 text-stone-900">
      <header className="no-print border-b border-stone-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-4 py-4 sm:px-6">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-lg font-bold tracking-tight text-stone-900">
                Guitar &rarr; 8-String Mandolin Transposer
              </h1>
              <PwaStatusBar />
            </div>
            <p className="text-xs text-stone-500">
              100% In-Browser · Phrase-aware octave folding · 6-to-4 chord reduction · Viterbi G3-D4-A4-E5 solver
            </p>
          </div>

          <ExportToolbar
            title={result?.transposed_score.title ?? null}
            asciiTab={result?.ascii_tab ?? null}
            musicxml={result?.musicxml ?? null}
            onSaveToSongbook={handleSaveToSongbook}
            onOpenSongbook={() => setSongbookOpen(true)}
            songbookCount={songs.length}
          />
        </div>
      </header>

      <main className="mx-auto grid max-w-7xl grid-cols-1 gap-6 px-4 py-6 sm:px-6 lg:grid-cols-12">
        <div className="min-h-0 space-y-6 lg:col-span-8 xl:col-span-9">
          <InputPanel
            config={config}
            isBusy={isBusy}
            onBusyChange={setIsBusy}
            onResult={(next) => {
              setResult(next);
              setError(null);
            }}
            onError={setError}
          />

          {error && (
            <div className="no-print rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-800">
              {error}
            </div>
          )}

          <AlphaTabViewer musicxml={result?.musicxml ?? null} />

          <FingeringInspector
            score={result?.transposed_score ?? null}
            asciiTab={result?.ascii_tab ?? null}
            isBusy={isBusy}
            onApplyOverride={handleApplyOverride}
          />
        </div>

        <div className="min-h-0 lg:col-span-4 xl:col-span-3">
          <div className="sticky top-6 max-h-[calc(100vh-3rem)] overflow-y-auto overscroll-contain">
            <ConfigSidebar
              config={config}
              presets={presets}
              hasScore={result !== null}
              isBusy={isBusy}
              appliedSemitoneShift={result?.transposed_score.applied_semitone_shift ?? 0}
              detectedKeyBefore={result?.transposed_score.detected_key_before ?? null}
              effectiveKeyAfter={result?.transposed_score.effective_key_after ?? null}
              onChange={setConfig}
              onSelectPreset={handleSelectPreset}
              onReapply={handleReapplyConfig}
            />
          </div>
        </div>
      </main>

      <SongbookDrawer
        isOpen={songbookOpen}
        songs={songs}
        onClose={() => setSongbookOpen(false)}
        onLoad={handleLoadFromSongbook}
        onDelete={handleDeleteFromSongbook}
      />
    </div>
  );
};

export default App;
