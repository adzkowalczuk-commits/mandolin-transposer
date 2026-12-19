import React, { useEffect, useState } from "react";
import {
  applyFingeringOverrides,
  fetchHealth,
  fetchSkillPresets,
  transposeScoreIR,
} from "./api/client";
import { AlphaTabViewer } from "./components/AlphaTabViewer";
import { ConfigSidebar } from "./components/ConfigSidebar";
import { ExportToolbar } from "./components/ExportToolbar";
import { FingeringInspector } from "./components/FingeringInspector";
import { InputPanel } from "./components/InputPanel";
import {
  DEFAULT_TRANSPOSE_CONFIG,
  type EventOverride,
  type SkillPresetInfo,
  type TransposeConfig,
  type TransposeResponse,
} from "./types/transposer";

export const App: React.FC = () => {
  const [config, setConfig] = useState<TransposeConfig>(DEFAULT_TRANSPOSE_CONFIG);
  const [presets, setPresets] = useState<SkillPresetInfo[]>([]);
  const [result, setResult] = useState<TransposeResponse | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [apiStatus, setApiStatus] = useState<"checking" | "online" | "offline">("checking");

  useEffect(() => {
    let active = true;
    fetchHealth()
      .then(() => {
        if (active) setApiStatus("online");
      })
      .catch(() => {
        if (active) setApiStatus("offline");
      });
    fetchSkillPresets()
      .then((list) => {
        if (active) setPresets(list);
      })
      .catch(() => {
        // Local SKILL_PRESET_CONFIGS fallback handles offline startup
      });
    return () => {
      active = false;
    };
  }, []);

  const reapplyWithConfig = async (nextConfig: TransposeConfig) => {
    if (!result) return;
    setError(null);
    setIsBusy(true);
    try {
      const updated = await transposeScoreIR(result.source_score, nextConfig);
      setResult(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to re-transpose score.");
    } finally {
      setIsBusy(false);
    }
  };

  const handleReapplyConfig = async () => {
    await reapplyWithConfig(config);
  };

  const handleSelectPreset = async (nextConfig: TransposeConfig) => {
    setConfig(nextConfig);
    if (result) {
      await reapplyWithConfig(nextConfig);
    }
  };

  const handleApplyOverride = async (override: EventOverride) => {
    if (!result) return;
    setError(null);
    setIsBusy(true);
    try {
      const updated = await applyFingeringOverrides(result.transposed_score, [override]);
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

  return (
    <div className="min-h-screen bg-stone-50 text-stone-900">
      <header className="no-print border-b border-stone-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-4 py-4 sm:px-6">
          <div>
            <div className="flex items-center gap-2.5">
              <h1 className="text-lg font-bold tracking-tight text-stone-900">
                Guitar &rarr; 8-String Mandolin Transposer
              </h1>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  apiStatus === "online"
                    ? "bg-emerald-100 text-emerald-800"
                    : apiStatus === "offline"
                      ? "bg-red-100 text-red-800"
                      : "bg-stone-100 text-stone-600"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    apiStatus === "online"
                      ? "bg-emerald-600"
                      : apiStatus === "offline"
                        ? "bg-red-600"
                        : "bg-stone-400"
                  }`}
                />
                API {apiStatus}
              </span>
            </div>
            <p className="text-xs text-stone-500">
              Phrase-aware octave folding · 6-to-4 chord reduction · Viterbi G3-D4-A4-E5 fretboard solver
            </p>
          </div>

          <ExportToolbar
            title={result?.transposed_score.title ?? null}
            asciiTab={result?.ascii_tab ?? null}
            musicxml={result?.musicxml ?? null}
          />
        </div>
      </header>

      <main className="mx-auto grid max-w-7xl grid-cols-1 gap-6 px-4 py-6 sm:px-6 lg:grid-cols-12">
        <div className="space-y-6 lg:col-span-8 xl:col-span-9">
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

        <div className="lg:col-span-4 xl:col-span-3">
          <div className="sticky top-6">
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
    </div>
  );
};

export default App;
