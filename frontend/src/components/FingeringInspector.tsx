import React, { useState } from "react";
import type {
  EventOverride,
  PlacementOverride,
  TransposedEvent,
  TransposedScore,
} from "../types/transposer";

const COURSE_NAMES: Record<number, string> = {
  1: "E5 (Course 1)",
  2: "A4 (Course 2)",
  3: "D4 (Course 3)",
  4: "G3 (Course 4)",
};

interface FingeringInspectorProps {
  score: TransposedScore | null;
  asciiTab: string | null;
  isBusy: boolean;
  onApplyOverride: (override: EventOverride) => Promise<void>;
}

export const FingeringInspector: React.FC<FingeringInspectorProps> = ({
  score,
  asciiTab,
  isBusy,
  onApplyOverride,
}) => {
  const [selectedLoc, setSelectedLoc] = useState<{
    measureIdx: number;
    eventIdx: number;
  } | null>(null);
  const [draftFrets, setDraftFrets] = useState<Record<number, string>>({
    1: "",
    2: "",
    3: "",
    4: "",
  });

  if (!score || !asciiTab) {
    return null;
  }

  const openEditor = (measureIdx: number, eventIdx: number, ev: TransposedEvent) => {
    setSelectedLoc({ measureIdx, eventIdx });
    const next: Record<number, string> = { 1: "", 2: "", 3: "", 4: "" };
    for (const p of ev.placements) {
      next[p.course] = String(p.fret);
    }
    setDraftFrets(next);
  };

  const handleSaveOverride = async () => {
    if (!selectedLoc) return;
    const placements: PlacementOverride[] = [];
    for (const course of [4, 3, 2, 1]) {
      const raw = draftFrets[course]?.trim();
      if (raw !== "") {
        const fret = Number(raw);
        if (Number.isInteger(fret) && fret >= 0 && fret <= 20) {
          placements.push({ course, fret });
        }
      }
    }
    if (placements.length === 0) return;

    await onApplyOverride({
      measure_index: selectedLoc.measureIdx,
      event_index: selectedLoc.eventIdx,
      placements,
    });
    setSelectedLoc(null);
  };

  return (
    <section className="rounded-xl border border-stone-200 bg-white p-5 shadow-sm">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 pb-3">
        <div>
          <h2 className="text-sm font-semibold uppercase tracking-wide text-stone-800">
            Aligned ASCII Mandolin TAB &amp; Fingering Inspector
          </h2>
          <p className="text-xs text-stone-500">
            Click any event chip below to inspect or manually override its (course, fret) fingering.
          </p>
        </div>
      </div>

      <div className="min-h-0 max-h-[38vh] space-y-4 overflow-y-auto overscroll-contain pr-1">
        <pre className="overflow-x-auto rounded-lg border border-stone-200 bg-stone-950 p-4 font-mono text-xs leading-relaxed text-amber-100">
          {asciiTab}
        </pre>

        <div className="no-print space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wide text-stone-600">
            Click an Event to Override Fingering
          </p>
          <div className="flex flex-wrap gap-1.5">
            {score.measures.map((m, mIdx) =>
              m.events.map((ev, eIdx) => {
                if (ev.placements.length === 0) return null;
                const isSelected =
                  selectedLoc?.measureIdx === mIdx && selectedLoc?.eventIdx === eIdx;
                const summary = ev.placements
                  .map((p) => `${["", "E", "A", "D", "G"][p.course]}${p.fret}`)
                  .join(" ");
                return (
                  <button
                    key={`${m.number}-${eIdx}`}
                    type="button"
                    onClick={() => openEditor(mIdx, eIdx, ev)}
                    className={`rounded-md border px-2 py-1 font-mono text-[11px] transition ${
                      isSelected
                        ? "border-amber-700 bg-amber-100 text-amber-950"
                        : "border-stone-200 bg-stone-50 text-stone-700 hover:border-amber-400 hover:bg-amber-50"
                    }`}
                  >
                    M{m.number}.{eIdx + 1}
                    {ev.chord_symbol ? ` [${ev.chord_symbol}]` : ""}: {summary}
                  </button>
                );
              }),
            )}
          </div>
        </div>
      </div>

      {selectedLoc && (
        <div className="no-print mt-4 rounded-lg border border-amber-300 bg-amber-50/70 p-4">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-amber-950">
              Override Measure {score.measures[selectedLoc.measureIdx]?.number}, Event{" "}
              {selectedLoc.eventIdx + 1}
            </h3>
            <button
              type="button"
              onClick={() => setSelectedLoc(null)}
              className="text-xs text-stone-600 hover:text-stone-900"
            >
              Cancel
            </button>
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[1, 2, 3, 4].map((course) => (
              <label key={course} className="block text-xs">
                <span className="mb-1 block font-medium text-stone-700">
                  {COURSE_NAMES[course]}
                </span>
                <input
                  type="number"
                  min={0}
                  max={20}
                  placeholder="muted"
                  value={draftFrets[course]}
                  onChange={(e) =>
                    setDraftFrets((prev) => ({ ...prev, [course]: e.target.value }))
                  }
                  className="w-full rounded border border-stone-300 bg-white px-2 py-1 font-mono text-xs text-stone-900"
                />
              </label>
            ))}
          </div>
          <div className="mt-3 flex justify-end">
            <button
              type="button"
              disabled={isBusy}
              onClick={handleSaveOverride}
              className="rounded-lg bg-amber-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-50"
            >
              {isBusy ? "Applying..." : "Apply Fret Override"}
            </button>
          </div>
        </div>
      )}

      {score.summary_warnings.length > 0 && (
        <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
          <p className="font-semibold">Engine Notes &amp; Warnings:</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            {score.summary_warnings.map((w, idx) => (
              <li key={idx}>{w}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
};
