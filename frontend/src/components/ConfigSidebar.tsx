import React from "react";
import type { OctaveMode, TransposeConfig } from "../types/transposer";

interface ConfigSidebarProps {
  config: TransposeConfig;
  hasScore: boolean;
  isBusy: boolean;
  onChange: (next: TransposeConfig) => void;
  onReapply: () => void;
}

export const ConfigSidebar: React.FC<ConfigSidebarProps> = ({
  config,
  hasScore,
  isBusy,
  onChange,
  onReapply,
}) => {
  const update = <K extends keyof TransposeConfig>(key: K, value: TransposeConfig[K]) => {
    const next = { ...config, [key]: value };
    if (key === "max_fret" && next.preferred_max_fret > next.max_fret) {
      next.preferred_max_fret = next.max_fret;
    }
    onChange(next);
  };

  return (
    <aside className="no-print rounded-xl border border-stone-200 bg-white p-5 shadow-sm">
      <div className="mb-4 flex items-center justify-between border-b border-stone-200 pb-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-stone-800">
          Mandolin Engine Settings
        </h2>
        <span className="rounded bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-900">
          G3-D4-A4-E5
        </span>
      </div>

      <div className="space-y-4 text-xs text-stone-700">
        <div>
          <label className="mb-1 block font-medium text-stone-800">Octave Folding Mode</label>
          <select
            value={config.octave_mode}
            onChange={(e) => update("octave_mode", e.target.value as OctaveMode)}
            className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs text-stone-900"
          >
            <option value="phrase_aware">Phrase-Aware (Preserve Contour)</option>
            <option value="note_level">Note-Level (Independent Fold)</option>
          </select>
        </div>

        <div>
          <div className="mb-1 flex justify-between">
            <label className="font-medium text-stone-800">Max Fret Ceiling</label>
            <span className="font-mono font-semibold text-amber-800">{config.max_fret}</span>
          </div>
          <input
            type="range"
            min={7}
            max={20}
            value={config.max_fret}
            onChange={(e) => update("max_fret", Number(e.target.value))}
            className="w-full accent-amber-700"
          />
        </div>

        <div>
          <div className="mb-1 flex justify-between">
            <label className="font-medium text-stone-800">Preferred First-Position Limit</label>
            <span className="font-mono font-semibold text-amber-800">
              {config.preferred_max_fret}
            </span>
          </div>
          <input
            type="range"
            min={1}
            max={config.max_fret}
            value={config.preferred_max_fret}
            onChange={(e) => update("preferred_max_fret", Number(e.target.value))}
            className="w-full accent-amber-700"
          />
        </div>

        <div>
          <div className="mb-1 flex justify-between">
            <label className="font-medium text-stone-800">Max Chord Stretch (Frets)</label>
            <span className="font-mono font-semibold text-amber-800">
              {config.max_chord_stretch}
            </span>
          </div>
          <input
            type="range"
            min={2}
            max={7}
            value={config.max_chord_stretch}
            onChange={(e) => update("max_chord_stretch", Number(e.target.value))}
            className="w-full accent-amber-700"
          />
        </div>

        <div>
          <div className="mb-1 flex justify-between">
            <label className="font-medium text-stone-800">Hand Shift Penalty</label>
            <span className="font-mono font-semibold text-amber-800">
              {config.hand_shift_weight.toFixed(1)}
            </span>
          </div>
          <input
            type="range"
            min={0}
            max={3}
            step={0.1}
            value={config.hand_shift_weight}
            onChange={(e) => update("hand_shift_weight", Number(e.target.value))}
            className="w-full accent-amber-700"
          />
        </div>

        <div>
          <div className="mb-1 flex justify-between">
            <label className="font-medium text-stone-800">ASCII Wrap Width</label>
            <span className="font-mono font-semibold text-amber-800">
              {config.ascii_line_width} cols
            </span>
          </div>
          <input
            type="range"
            min={40}
            max={120}
            step={5}
            value={config.ascii_line_width}
            onChange={(e) => update("ascii_line_width", Number(e.target.value))}
            className="w-full accent-amber-700"
          />
        </div>

        <label className="flex items-center justify-between rounded-lg border border-stone-200 bg-stone-50 px-3 py-2">
          <span className="font-medium text-stone-800">Use Mandolin Chord Dictionary</span>
          <input
            type="checkbox"
            checked={config.use_chord_dictionary}
            onChange={(e) => update("use_chord_dictionary", e.target.checked)}
            className="h-4 w-4 accent-amber-700"
          />
        </label>

        {hasScore && (
          <button
            type="button"
            disabled={isBusy}
            onClick={onReapply}
            className="w-full rounded-lg bg-stone-900 px-3 py-2 text-xs font-semibold text-white transition hover:bg-stone-800 disabled:opacity-50"
          >
            {isBusy ? "Recalculating..." : "Re-Transpose Current Score"}
          </button>
        )}
      </div>
    </aside>
  );
};
