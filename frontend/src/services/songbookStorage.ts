import type { ScoreIR, TransposeConfig } from "../types/transposer";

const STORAGE_KEY = "mandolin_transposer_songbook_v1";

export interface SavedSongEntry {
  id: string;
  title: string;
  artist: string | null;
  savedAt: string;
  source_score: ScoreIR;
  config: TransposeConfig;
}

export function loadSongbook(): SavedSongEntry[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed as SavedSongEntry[];
  } catch {
    return [];
  }
}

export function saveSongToSongbook(
  sourceScore: ScoreIR,
  config: TransposeConfig,
): SavedSongEntry {
  const existing = loadSongbook();
  const entry: SavedSongEntry = {
    id:
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `song_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    title: sourceScore.title,
    artist: sourceScore.artist,
    savedAt: new Date().toISOString(),
    source_score: sourceScore,
    config,
  };

  const next = [entry, ...existing.filter((item) => item.title !== entry.title)];
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch (err) {
    throw new Error(
      `Unable to save song to local songbook (storage quota exceeded): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  return entry;
}

export function deleteSongFromSongbook(id: string): SavedSongEntry[] {
  const next = loadSongbook().filter((item) => item.id !== id);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage error on delete
  }
  return next;
}
