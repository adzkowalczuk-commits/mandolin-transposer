import React, { useState } from "react";

interface ExportToolbarProps {
  title: string | null;
  asciiTab: string | null;
  musicxml: string | null;
  onSaveToSongbook: () => void;
  onOpenSongbook: () => void;
  songbookCount: number;
}

function downloadBlob(content: string, filename: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export const ExportToolbar: React.FC<ExportToolbarProps> = ({
  title,
  asciiTab,
  musicxml,
  onSaveToSongbook,
  onOpenSongbook,
  songbookCount,
}) => {
  const [copied, setCopied] = useState(false);
  const [savedToast, setSavedToast] = useState(false);

  const safeSlug = (title || "mandolin_score")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");

  const handleCopy = async () => {
    if (!asciiTab) return;
    await navigator.clipboard.writeText(asciiTab);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const handleSave = () => {
    onSaveToSongbook();
    setSavedToast(true);
    window.setTimeout(() => setSavedToast(false), 1800);
  };

  return (
    <div className="no-print flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={onOpenSongbook}
        className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-900 shadow-2xs transition hover:bg-amber-100"
      >
        Songbook ({songbookCount})
      </button>
      <button
        type="button"
        disabled={!asciiTab}
        onClick={handleSave}
        className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium text-stone-800 shadow-2xs transition hover:bg-stone-100 disabled:opacity-40"
      >
        {savedToast ? "Saved!" : "Save to Songbook"}
      </button>
      <button
        type="button"
        disabled={!asciiTab}
        onClick={handleCopy}
        className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium text-stone-800 shadow-2xs transition hover:bg-stone-100 disabled:opacity-40"
      >
        {copied ? "Copied ASCII!" : "Copy ASCII"}
      </button>
      <button
        type="button"
        disabled={!asciiTab}
        onClick={() =>
          asciiTab && downloadBlob(asciiTab, `${safeSlug}.txt`, "text/plain;charset=utf-8")
        }
        className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium text-stone-800 shadow-2xs transition hover:bg-stone-100 disabled:opacity-40"
      >
        Download .txt
      </button>
      <button
        type="button"
        disabled={!musicxml}
        onClick={() =>
          musicxml &&
          downloadBlob(
            musicxml,
            `${safeSlug}.musicxml`,
            "application/vnd.recordare.musicxml+xml;charset=utf-8",
          )
        }
        className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium text-stone-800 shadow-2xs transition hover:bg-stone-100 disabled:opacity-40"
      >
        Download .musicxml
      </button>
      <button
        type="button"
        disabled={!musicxml && !asciiTab}
        onClick={() => window.print()}
        className="rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-semibold text-white shadow-2xs transition hover:bg-stone-800 disabled:opacity-40"
      >
        Print PDF
      </button>
    </div>
  );
};
