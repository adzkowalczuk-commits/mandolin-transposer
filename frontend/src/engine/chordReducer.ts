import rawChords from "./mandolin_chords.json";
import {
  DEFAULT_TRANSPOSE_CONFIG,
  type ChordVoicingTier,
  type MandolinPlacement,
  type TransposeConfig,
  type TuningSpec,
} from "../types/transposer";
import {
  fretToMidi,
  MANDOLIN_COURSE_COUNT,
  mandolinStandard,
  TranspositionError,
} from "./models";
import type { FoldedEvent, FoldedNote } from "./octaveFolder";

export type VoicingTuple = [number | null, number | null, number | null, number | null];
export type TieredChordDict = Record<string, Record<ChordVoicingTier, VoicingTuple>>;

const GUIDE_TONE_INTERVALS = new Set([3, 4, 10, 11]);
const COLOR_EXTENSION_INTERVALS = new Set([2, 5, 6, 8, 9]);
const TIERS: readonly ChordVoicingTier[] = ["beginner", "intermediate", "expert"];
const CHORD_ROOT_RE = /^([A-G][#b]?)(.*)$/;

export interface ReducedEvent {
  folded_event: FoldedEvent;
  retained_notes: FoldedNote[];
  dropped_midi_pitches: number[];
  used_dictionary_voicing: boolean;
  dictionary_placements: MandolinPlacement[] | null;
  warnings: string[];
}

function parseVoicingList(symbol: string, frets: unknown): VoicingTuple {
  if (!Array.isArray(frets) || frets.length !== 4) {
    throw new TranspositionError(
      `Invalid chord dictionary entry for '${symbol}': expected 4-element fret list.`,
    );
  }
  const parsed: (number | null)[] = frets.map((f) => {
    if (f === null) return null;
    if (typeof f === "number" && Number.isInteger(f) && f >= 0 && f <= 20) return f;
    throw new TranspositionError(`Invalid fret value ${String(f)} in chord '${symbol}'.`);
  });
  return [parsed[0], parsed[1], parsed[2], parsed[3]];
}

let cachedTieredDict: TieredChordDict | null = null;

export function loadTieredChordDictionary(): TieredChordDict {
  if (cachedTieredDict) return cachedTieredDict;
  const tiered: TieredChordDict = {};
  for (const [symbol, entry] of Object.entries(rawChords as Record<string, unknown>)) {
    if (Array.isArray(entry)) {
      const voicing = parseVoicingList(symbol, entry);
      tiered[symbol] = { beginner: voicing, intermediate: voicing, expert: voicing };
    } else if (entry && typeof entry === "object") {
      const obj = entry as Record<string, unknown>;
      const tierMap = {} as Record<ChordVoicingTier, VoicingTuple>;
      for (const tier of TIERS) {
        if (!(tier in obj)) {
          throw new TranspositionError(`Chord '${symbol}' missing required tier '${tier}'.`);
        }
        tierMap[tier] = parseVoicingList(`${symbol}.${tier}`, obj[tier]);
      }
      tiered[symbol] = tierMap;
    } else {
      throw new TranspositionError(`Invalid chord dictionary entry for '${symbol}'.`);
    }
  }
  cachedTieredDict = tiered;
  return tiered;
}

export function loadChordDictionary(
  tier: ChordVoicingTier = "intermediate",
): Record<string, VoicingTuple> {
  const tiered = loadTieredChordDictionary();
  const flat: Record<string, VoicingTuple> = {};
  for (const [symbol, tierMap] of Object.entries(tiered)) {
    flat[symbol] = tierMap[tier];
  }
  return flat;
}

export function simplifyChordSymbol(symbol: string | null): string | null {
  if (symbol === null) return null;
  const cleaned = symbol.trim();
  if (!cleaned) return null;
  const base = cleaned.split("/")[0].replace("_chop", "").trim();
  const m = CHORD_ROOT_RE.exec(base);
  if (!m) return cleaned;
  const [, root, suffix] = m;
  const lower = suffix.toLowerCase();
  if (lower.startsWith("m") && !lower.startsWith("maj")) {
    return `${root}m`;
  }
  return root;
}

export function normalizeChordSymbol(
  symbol: string | null,
  simplifyExtensions = false,
): string | null {
  if (symbol === null) return null;
  const cleaned = symbol.trim();
  if (!cleaned) return null;
  if (simplifyExtensions) return simplifyChordSymbol(cleaned);
  if (cleaned.endsWith("maj") && cleaned.length > 3 && !cleaned.endsWith("maj7")) {
    return cleaned.slice(0, -3);
  }
  if (cleaned.endsWith("min") && cleaned.length > 3) {
    return `${cleaned.slice(0, -3)}m`;
  }
  return cleaned;
}

function voicingRespectsConfig(voicing: VoicingTuple, config: TransposeConfig): boolean {
  const sounded = voicing.filter((f): f is number => f !== null);
  if (sounded.length === 0) return false;
  if (sounded.some((f) => f > config.max_fret)) return false;
  const fretted = sounded.filter((f) => f > 0);
  if (fretted.length >= 2 && Math.max(...fretted) - Math.min(...fretted) > config.max_chord_stretch) {
    return false;
  }
  return true;
}

function buildDictionaryPlacements(
  voicing: VoicingTuple,
  targetTuning: TuningSpec,
): MandolinPlacement[] {
  const placements: MandolinPlacement[] = [];
  voicing.forEach((fret, idx) => {
    if (fret === null) return;
    const course = MANDOLIN_COURSE_COUNT - idx;
    placements.push({
      course,
      fret,
      midi_pitch: fretToMidi(targetTuning, course, fret),
      octave_shift_applied: 0,
      technique: null,
    });
  });
  return placements;
}

export function reducePitches(
  pitches: readonly number[],
  targetCount = MANDOLIN_COURSE_COUNT,
): [number[], number[]] {
  if (targetCount < 1) {
    throw new Error(`targetCount must be >= 1, got ${targetCount}.`);
  }
  const uniqueSorted = Array.from(new Set(pitches)).sort((a, b) => a - b);
  if (uniqueSorted.length <= targetCount) {
    return [uniqueSorted, []];
  }
  if (targetCount === 1) {
    const highest = uniqueSorted[uniqueSorted.length - 1];
    return [[highest], uniqueSorted.filter((p) => p !== highest)];
  }

  const highest = uniqueSorted[uniqueSorted.length - 1];
  const lowest = uniqueSorted[0];
  const rootPc = ((lowest % 12) + 12) % 12;

  const selected: number[] = [lowest, highest];
  const coveredPcs = new Set<number>([rootPc, ((highest % 12) + 12) % 12]);
  const remaining = uniqueSorted.slice(1, -1);

  const rankTier = (pitch: number): number => {
    const pc = ((pitch % 12) + 12) % 12;
    if (coveredPcs.has(pc)) return 6;
    const interval = ((pc - rootPc) % 12 + 12) % 12;
    if (GUIDE_TONE_INTERVALS.has(interval)) return 3;
    if (COLOR_EXTENSION_INTERVALS.has(interval)) return 4;
    if (interval === 7) return 5;
    return 6;
  };

  while (selected.length < targetCount && remaining.length > 0) {
    remaining.sort((a, b) => {
      const tierDiff = rankTier(a) - rankTier(b);
      return tierDiff !== 0 ? tierDiff : b - a;
    });
    const chosen = remaining.shift()!;
    selected.push(chosen);
    coveredPcs.add(((chosen % 12) + 12) % 12);
  }

  const retainedSorted = selected.sort((a, b) => a - b);
  const retainedSet = new Set(retainedSorted);
  const droppedSorted = uniqueSorted.filter((p) => !retainedSet.has(p));
  return [retainedSorted, droppedSorted];
}

export function reduceFoldedEvent(
  event: FoldedEvent,
  config: TransposeConfig = DEFAULT_TRANSPOSE_CONFIG,
  targetTuning: TuningSpec = mandolinStandard(),
): ReducedEvent {
  if (event.is_rest || event.notes.length === 0) {
    return {
      folded_event: event,
      retained_notes: [],
      dropped_midi_pitches: [],
      used_dictionary_voicing: false,
      dictionary_placements: null,
      warnings: [...event.warnings],
    };
  }

  if (config.use_chord_dictionary && event.notes.length >= 3 && event.chord_symbol) {
    const normSymbol = normalizeChordSymbol(
      event.chord_symbol,
      config.simplify_chord_extensions,
    );
    const chordDict = loadChordDictionary(config.chord_voicing_tier);
    if (normSymbol !== null && normSymbol in chordDict) {
      const voicing = chordDict[normSymbol];
      if (voicingRespectsConfig(voicing, config)) {
        return {
          folded_event: event,
          retained_notes: [...event.notes],
          dropped_midi_pitches: [],
          used_dictionary_voicing: true,
          dictionary_placements: buildDictionaryPlacements(voicing, targetTuning),
          warnings: [...event.warnings],
        };
      }
    }
  }

  const byPitch = new Map<number, FoldedNote>();
  for (const note of event.notes) {
    if (!byPitch.has(note.folded_midi)) {
      byPitch.set(note.folded_midi, note);
    }
  }

  const [retainedPitches, droppedPitches] = reducePitches(
    Array.from(byPitch.keys()),
    config.max_simultaneous_notes,
  );
  const retainedNotes = retainedPitches.map((p) => byPitch.get(p)!);

  return {
    folded_event: event,
    retained_notes: retainedNotes,
    dropped_midi_pitches: droppedPitches,
    used_dictionary_voicing: false,
    dictionary_placements: null,
    warnings: [...event.warnings],
  };
}
