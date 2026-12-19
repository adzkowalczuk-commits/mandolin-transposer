import React from "react";
import {
  SKILL_PRESET_CONFIGS,
  type ChordVoicingTier,
  type OctaveMode,
  type SkillPresetInfo,
  type TransposeConfig,
} from "../types/transposer";

interface ConfigSidebarProps {
  config: TransposeConfig;
  presets: SkillPresetInfo[];
  hasScore: boolean;
  isBusy: boolean;
  appliedSemitoneShift?: number;
  detectedKeyBefore?: string | null;
  effectiveKeyAfter?: string | null;
  onChange: (next: TransposeConfig) => void;
  onSelectPreset: (nextConfig: TransposeConfig) => void;
  onReapply: () => void;
}

const PRESET_ORDER: { id: ChordVoicingTier; label: string }[] = [
  { id: "beginner", label: "Beginner" },
  { id: "intermediate", label: "Intermediate" },
  { id: "expert", label: "Expert" },
];

export const ConfigSidebar: React.FC<ConfigSidebarProps> = ({
  config,
  presets,
  hasScore,
  isBusy,
  appliedSemitoneShift = 0,
  detectedKeyBefore = null,
  effectiveKeyAfter = null,
  onChange,
  onSelectPreset,
  onReapply,
}) => {
  const updateField = <K extends keyof TransposeConfig>(
    key: K,
    value: TransposeConfig[K],
    marksCustom = true,
  ) => {
    const next: TransposeConfig = {
      ...config,
      [key]: value,
      ...(marksCustom ? { skill_level: "custom" as const } : {}),
    };
    if (key === "max_fret" && next.preferred_max_fret > next.max_fret) {
      next.preferred_max_fret = next.max_fret;
    }
    onChange(next);
  };

  const handlePresetClick = (tier: ChordVoicingTier) => {
    const serverPreset = presets.find((p) => p.id === tier)?.config;
    const base = serverPreset ?? SKILL_PRESET_CONFIGS[tier];
    // Preserve user's independent Key Shift settings when switching skill presets
    const nextConfig: TransposeConfig = {
      ...base,
      skill_level: tier,
      auto_open_key: config.auto_open_key,
      max_key_shift_semitones: config.max_key_shift_semitones,
      semitone_shift: config.semitone_shift,
    };
    onSelectPreset(nextConfig);
  };

  const activePresetInfo = presets.find((p) => p.id === config.skill_level);

  return (
    <aside className="no-print space-y-4">
      {/* Skill Level Presets & Fine-Tune Controls */}
      <div className="rounded-xl border border-stone-200 bg-white p-5 shadow-sm">
        <div className="mb-3 flex items-center justify-between border-b border-stone-200 pb-3">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-stone-800">
            Skill &amp; Playability
          </h2>
          {config.skill_level === "custom" ? (
            <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-[11px] font-semibold text-indigo-800">
              Custom
            </span>
          ) : (
            <span className="rounded bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-900">
              G3-D4-A4-E5
            </span>
          )}
        </div>

        {/* 3-Button Segmented Control */}
        <div className="mb-2 grid grid-cols-3 gap-1 rounded-lg bg-stone-100 p-1">
          {PRESET_ORDER.map(({ id, label }) => {
            const isActive = config.skill_level === id;
            return (
              <button
                key={id}
                type="button"
                disabled={isBusy}
                onClick={() => handlePresetClick(id)}
                className={`rounded-md px-2 py-1.5 text-xs font-semibold transition ${
                  isActive
                    ? "bg-amber-700 text-white shadow-xs"
                    : "text-stone-700 hover:bg-stone-200"
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>

        {activePresetInfo && (
          <p className="mb-4 text-[11px] leading-relaxed text-stone-500">
            {activePresetInfo.description}
          </p>
        )}

        {/* All tweak controls remain visible and freely editable */}
        <div className="space-y-3.5 text-xs text-stone-700">
          <div>
            <label className="mb-1 block font-medium text-stone-800">Octave Folding Mode</label>
            <select
              value={config.octave_mode}
              onChange={(e) => updateField("octave_mode", e.target.value as OctaveMode)}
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
              onChange={(e) => updateField("max_fret", Number(e.target.value))}
              className="w-full accent-amber-700"
            />
          </div>

          <div>
            <div className="mb-1 flex justify-between">
              <label className="font-medium text-stone-800">Preferred Position Limit</label>
              <span className="font-mono font-semibold text-amber-800">
                {config.preferred_max_fret}
              </span>
            </div>
            <input
              type="range"
              min={1}
              max={config.max_fret}
              value={config.preferred_max_fret}
              onChange={(e) => updateField("preferred_max_fret", Number(e.target.value))}
              className="w-full accent-amber-700"
            />
          </div>

          <div>
            <div className="mb-1 flex justify-between">
              <label className="font-medium text-stone-800">Max Chord Stretch</label>
              <span className="font-mono font-semibold text-amber-800">
                {config.max_chord_stretch} frets
              </span>
            </div>
            <input
              type="range"
              min={2}
              max={7}
              value={config.max_chord_stretch}
              onChange={(e) => updateField("max_chord_stretch", Number(e.target.value))}
              className="w-full accent-amber-700"
            />
          </div>

          <div>
            <div className="mb-1 flex justify-between">
              <label className="font-medium text-stone-800">Max Simultaneous Notes</label>
              <span className="font-mono font-semibold text-amber-800">
                {config.max_simultaneous_notes === 1
                  ? "1 (Melody Only)"
                  : `${config.max_simultaneous_notes} courses`}
              </span>
            </div>
            <input
              type="range"
              min={1}
              max={4}
              value={config.max_simultaneous_notes}
              onChange={(e) => updateField("max_simultaneous_notes", Number(e.target.value))}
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
              onChange={(e) => updateField("hand_shift_weight", Number(e.target.value))}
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
              onChange={(e) => updateField("ascii_line_width", Number(e.target.value), false)}
              className="w-full accent-amber-700"
            />
          </div>

          <div className="space-y-2 pt-1">
            <label className="flex items-center justify-between rounded-lg border border-stone-200 bg-stone-50 px-3 py-2">
              <span className="font-medium text-stone-800">Use Chord Dictionary</span>
              <input
                type="checkbox"
                checked={config.use_chord_dictionary}
                onChange={(e) => updateField("use_chord_dictionary", e.target.checked)}
                className="h-4 w-4 accent-amber-700"
              />
            </label>

            <label className="flex items-center justify-between rounded-lg border border-stone-200 bg-stone-50 px-3 py-2">
              <span className="font-medium text-stone-800">Simplify Chord Extensions</span>
              <input
                type="checkbox"
                checked={config.simplify_chord_extensions}
                onChange={(e) => updateField("simplify_chord_extensions", e.target.checked)}
                className="h-4 w-4 accent-amber-700"
              />
            </label>

            <label className="flex items-center justify-between rounded-lg border border-stone-200 bg-stone-50 px-3 py-2">
              <span className="font-medium text-stone-800">Reduce Passing Chords</span>
              <input
                type="checkbox"
                checked={config.reduce_passing_chords}
                onChange={(e) => updateField("reduce_passing_chords", e.target.checked)}
                className="h-4 w-4 accent-amber-700"
              />
            </label>

            <label className="flex items-center justify-between rounded-lg border border-stone-200 bg-stone-50 px-3 py-2">
              <span className="font-medium text-stone-800">Simplify Fast Ornaments</span>
              <input
                type="checkbox"
                checked={config.simplify_fast_ornaments}
                onChange={(e) => updateField("simplify_fast_ornaments", e.target.checked)}
                className="h-4 w-4 accent-amber-700"
              />
            </label>

            <label className="flex items-center justify-between rounded-lg border border-stone-200 bg-stone-50 px-3 py-2">
              <span className="font-medium text-stone-800">Strip Techniques (h/p/slide)</span>
              <input
                type="checkbox"
                checked={config.strip_techniques}
                onChange={(e) => updateField("strip_techniques", e.target.checked)}
                className="h-4 w-4 accent-amber-700"
              />
            </label>
          </div>
        </div>
      </div>

      {/* Independent Mandolin-Friendly Key Shift Card */}
      <div className="rounded-xl border border-stone-200 bg-white p-5 shadow-sm">
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-stone-800">
          Mandolin-Friendly Key Shift
        </h3>

        <label className="flex items-center justify-between rounded-lg border border-stone-200 bg-stone-50 px-3 py-2 text-xs">
          <span className="font-medium text-stone-800">
            Snap to Open Key (G / D / A / C)
          </span>
          <input
            type="checkbox"
            checked={config.auto_open_key}
            onChange={(e) => updateField("auto_open_key", e.target.checked, false)}
            className="h-4 w-4 accent-amber-700"
          />
        </label>
        <p className="mt-1.5 text-[11px] text-stone-500">
          Off = original pitch for play-along. On = shifts &plusmn;2 semitones for open strings.
        </p>

        <div className="mt-3 flex items-center justify-between text-xs">
          <span className="font-medium text-stone-800">Manual Semitone Shift</span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() =>
                updateField("semitone_shift", Math.max(-6, config.semitone_shift - 1), false)
              }
              className="rounded border border-stone-300 bg-white px-2 py-0.5 font-mono text-xs hover:bg-stone-100"
            >
              -
            </button>
            <span className="w-10 text-center font-mono font-semibold text-amber-800">
              {config.semitone_shift > 0 ? `+${config.semitone_shift}` : config.semitone_shift}
            </span>
            <button
              type="button"
              onClick={() =>
                updateField("semitone_shift", Math.min(6, config.semitone_shift + 1), false)
              }
              className="rounded border border-stone-300 bg-white px-2 py-0.5 font-mono text-xs hover:bg-stone-100"
            >
              +
            </button>
          </div>
        </div>

        {appliedSemitoneShift !== 0 && detectedKeyBefore && effectiveKeyAfter && (
          <div className="mt-3 rounded-lg bg-emerald-50 px-2.5 py-1.5 text-[11px] font-medium text-emerald-900">
            Key shifted: {detectedKeyBefore} &rarr; {effectiveKeyAfter} (
            {appliedSemitoneShift > 0 ? `+${appliedSemitoneShift}` : appliedSemitoneShift} st)
          </div>
        )}

        {hasScore && (
          <button
            type="button"
            disabled={isBusy}
            onClick={onReapply}
            className="mt-4 w-full rounded-lg bg-stone-900 px-3 py-2 text-xs font-semibold text-white transition hover:bg-stone-800 disabled:opacity-50"
          >
            {isBusy ? "Recalculating..." : "Re-Transpose Current Score"}
          </button>
        )}
      </div>
    </aside>
  );
};
