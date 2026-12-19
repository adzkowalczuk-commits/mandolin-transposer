import React from "react";
import type { SavedSongEntry } from "../services/songbookStorage";

interface SongbookDrawerProps {
  isOpen: boolean;
  songs: SavedSongEntry[];
  onClose: () => void;
  onLoad: (entry: SavedSongEntry) => void;
  onDelete: (id: string) => void;
}

export const SongbookDrawer: React.FC<SongbookDrawerProps> = ({
  isOpen,
  songs,
  onClose,
  onLoad,
  onDelete,
}) => {
  if (!isOpen) return null;

  return (
    <div className="no-print fixed inset-0 z-50 flex justify-end bg-stone-950/40 backdrop-blur-[1px]">
      <div className="flex h-full w-full max-w-md flex-col bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-stone-200 px-5 py-4">
          <div>
            <h2 className="text-sm font-bold uppercase tracking-wide text-stone-900">
              Offline Songbook
            </h2>
            <p className="text-xs text-stone-500">
              Saved locally on this device ({songs.length} tune{songs.length === 1 ? "" : "s"})
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-stone-200 px-2.5 py-1 text-xs font-medium text-stone-600 hover:bg-stone-100"
          >
            Close
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          {songs.length === 0 ? (
            <div className="rounded-lg border border-dashed border-stone-200 bg-stone-50 p-6 text-center text-xs text-stone-500">
              No saved tunes yet. Transpose a song and click <strong>Save to Songbook</strong> to
              keep it available offline.
            </div>
          ) : (
            <ul className="space-y-2.5">
              {songs.map((song) => (
                <li
                  key={song.id}
                  className="rounded-lg border border-stone-200 bg-stone-50 p-3 transition hover:border-amber-400"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-sm font-semibold text-stone-900">{song.title}</p>
                      <p className="text-[11px] text-stone-500">
                        {song.artist ? `${song.artist} · ` : ""}
                        {song.source_score.measures.length} bar(s) · Preset:{" "}
                        <span className="capitalize">{song.config.skill_level}</span>
                      </p>
                      <p className="mt-0.5 text-[10px] text-stone-400">
                        Saved {new Date(song.savedAt).toLocaleString()}
                      </p>
                    </div>
                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          onLoad(song);
                          onClose();
                        }}
                        className="rounded bg-amber-700 px-2.5 py-1 text-xs font-semibold text-white hover:bg-amber-800"
                      >
                        Load
                      </button>
                      <button
                        type="button"
                        onClick={() => onDelete(song.id)}
                        className="rounded border border-stone-300 bg-white px-2 py-1 text-xs text-stone-600 hover:bg-red-50 hover:text-red-700"
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
};
