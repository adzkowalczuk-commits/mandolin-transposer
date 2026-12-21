import {
  fretToMidi,
  resolveTuningPreset,
  TranspositionError,
} from "../engine/models";
import { chordSymbolToGuitarMidi } from "./chordSheetParser";
import type {
  ChordEvent,
  Measure,
  NoteEvent,
  ScoreIR,
  TechniqueType,
  TuningPresetName,
  TuningSpec,
} from "../types/transposer";

const VALID_TUNINGS = new Set<TuningPresetName>(["standard", "drop_d", "dadgad", "eb"]);
const VALID_DENOMINATORS = new Set([1, 2, 4, 8, 16, 32, 64]);
const VALID_TECHNIQUES = new Set<TechniqueType>([
  "hammer_on",
  "pull_off",
  "slide",
  "bend",
  "mute",
]);

const COMPACT_TECH_MAP: Record<string, TechniqueType> = {
  h: "hammer_on",
  p: "pull_off",
  s: "slide",
  b: "bend",
};

const COMPACT_TAB_NOTE_RE = /^([1-6]):(\d{1,2})([hpsb])?$/i;
const COMPACT_MUTED_TAB_RE = /^([1-6]):x$/i;
const COMPACT_MIDI_NOTE_RE = /^m(\d{1,3})([hpsb])?$/i;
const COMPACT_TS_PREFIX_RE = /^ts\s*:\s*(\d{1,2})\s*\/\s*(\d{1,2})$/i;
const NO_CHORD_RE = /^(?:tacet|n\.?c\.?|no\s+chord)$/i;

export class GeminiScoreParseError extends TranspositionError {
  constructor(message: string) {
    super(message);
    this.name = "GeminiScoreParseError";
  }
}

export interface GeminiRawNote {
  string_1_to_6?: number | null;
  fret?: number | null;
  midi_pitch?: number | null;
  technique?: string | null;
}

export interface GeminiRawEvent {
  offset_beats?: number;
  duration_beats?: number;
  is_rest?: boolean;
  chord_symbol?: string | null;
  notes?: GeminiRawNote[];
}

export interface GeminiRawMeasure {
  number?: number;
  time_signature?: number[];
  events?: GeminiRawEvent[];
}

export interface GeminiRawScore {
  title?: string;
  artist?: string | null;
  tuning?: string;
  capo?: number;
  tempo_bpm?: number | null;
  time_signature_num?: number;
  time_signature_den?: number;
  notes_source?: string;
  warnings?: string[];
  measures?: (string | GeminiRawMeasure)[];
}

function sanitizeTimeSignature(numRaw: unknown, denRaw: unknown): [number, number] {
  const num = Math.round(Number(numRaw));
  const den = Math.round(Number(denRaw));
  if (Number.isFinite(num) && num >= 1 && num <= 32 && VALID_DENOMINATORS.has(den)) {
    return [num, den];
  }
  return [4, 4];
}

function sanitizeTimeSignatureArray(raw: unknown, fallback: [number, number]): [number, number] {
  if (Array.isArray(raw) && raw.length >= 2) {
    return sanitizeTimeSignature(raw[0], raw[1]);
  }
  return fallback;
}

function sanitizeTechnique(raw: unknown): TechniqueType | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned in COMPACT_TECH_MAP) return COMPACT_TECH_MAP[cleaned];
  return VALID_TECHNIQUES.has(cleaned as TechniqueType) ? (cleaned as TechniqueType) : null;
}

function parseCompactMeasureString(
  measureStr: string,
  measureNumber: number,
  timeSig: [number, number],
  tempoBpm: number | null,
  sourceTuning: TuningSpec,
): { measure: Measure; soundedNotes: number; effectiveTimeSig: [number, number] } {
  const events: ChordEvent[] = [];
  let offsetBeats = 0;
  let soundedNotes = 0;
  let effectiveTimeSig: [number, number] = timeSig;

  const beatTokens = measureStr
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  for (const beatToken of beatTokens) {
    const tsMatch = COMPACT_TS_PREFIX_RE.exec(beatToken);
    if (tsMatch) {
      effectiveTimeSig = sanitizeTimeSignature(tsMatch[1], tsMatch[2]);
      continue;
    }

    const parts = beatToken.split("|");
    if (parts.length < 3) continue;

    const rawDur = Number(parts[0].trim());
    const durationBeats =
      Number.isFinite(rawDur) && rawDur > 0 ? Math.round(rawDur * 10000) / 10000 : 1.0;

    const chordText = parts[1].trim();
    const chordSymbol = chordText.length > 0 ? chordText : null;
    const notesStr = parts[2].trim();
    const rawLyric = parts.length > 3 ? parts.slice(3).join("|").replace(/\s+/g, " ").trim() : "";
    const lyric = rawLyric.length > 0 ? rawLyric : null;
    const currentOffset = Math.round(offsetBeats * 10000) / 10000;

    if (!notesStr || notesStr.toUpperCase() === "R") {
      const realizedPitches =
        chordSymbol && !NO_CHORD_RE.test(chordSymbol)
          ? chordSymbolToGuitarMidi(chordSymbol, sourceTuning.capo)
          : [];

      if (realizedPitches.length > 0) {
        const realizedNotes: NoteEvent[] = realizedPitches.map((midi, nIdx) => ({
          midi_pitch: midi,
          duration_beats: durationBeats,
          source_string: null,
          source_fret: null,
          technique: null,
          lyric: nIdx === 0 ? lyric : null,
        }));
        soundedNotes += realizedNotes.length;
        events.push({
          offset_beats: currentOffset,
          duration_beats: durationBeats,
          notes: realizedNotes,
          is_rest: false,
          chord_symbol: chordSymbol,
          lyric,
        });
      } else {
        events.push({
          offset_beats: currentOffset,
          duration_beats: durationBeats,
          notes: [],
          is_rest: true,
          chord_symbol: chordSymbol,
          lyric,
        });
      }
      offsetBeats += durationBeats;
      continue;
    }

    const noteItems = notesStr
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    const parsedNotes: NoteEvent[] = [];
    for (const item of noteItems) {
      if (COMPACT_MUTED_TAB_RE.test(item)) {
        // Rhythmic muted dead-note (e.g. 6:X): skip pitch but keep the beat's exact duration
        continue;
      }

      const tabMatch = COMPACT_TAB_NOTE_RE.exec(item);
      if (tabMatch) {
        const strNum = Number(tabMatch[1]);
        const fretNum = Number(tabMatch[2]);
        const tech = tabMatch[3] ? COMPACT_TECH_MAP[tabMatch[3].toLowerCase()] ?? null : null;
        if (strNum >= 1 && strNum <= sourceTuning.open_midi_pitches.length && fretNum <= 24) {
          try {
            const midi = fretToMidi(sourceTuning, strNum, fretNum);
            parsedNotes.push({
              midi_pitch: midi,
              duration_beats: durationBeats,
              source_string: strNum,
              source_fret: fretNum,
              technique: tech,
              lyric: parsedNotes.length === 0 ? lyric : null,
            });
            soundedNotes += 1;
          } catch {
            // Skip overflowing fret
          }
        }
        continue;
      }

      const midiMatch = COMPACT_MIDI_NOTE_RE.exec(item);
      if (midiMatch) {
        const midi = Number(midiMatch[1]);
        const tech = midiMatch[2] ? COMPACT_TECH_MAP[midiMatch[2].toLowerCase()] ?? null : null;
        if (midi >= 0 && midi <= 127) {
          parsedNotes.push({
            midi_pitch: midi,
            duration_beats: durationBeats,
            source_string: null,
            source_fret: null,
            technique: tech,
            lyric: parsedNotes.length === 0 ? lyric : null,
          });
          soundedNotes += 1;
        }
      }
    }

    if (parsedNotes.length > 0) {
      events.push({
        offset_beats: currentOffset,
        duration_beats: durationBeats,
        notes: parsedNotes,
        is_rest: false,
        chord_symbol: chordSymbol,
        lyric,
      });
    } else {
      events.push({
        offset_beats: currentOffset,
        duration_beats: durationBeats,
        notes: [],
        is_rest: true,
        chord_symbol: chordSymbol,
        lyric,
      });
    }
    offsetBeats += durationBeats;
  }

  return {
    measure: {
      number: measureNumber,
      time_signature: effectiveTimeSig,
      tempo_bpm: tempoBpm,
      events,
    },
    soundedNotes,
    effectiveTimeSig,
  };
}

function parseLegacyMeasureObject(
  rawMeasure: GeminiRawMeasure,
  fallbackNumber: number,
  defaultTimeSig: [number, number],
  tempoBpm: number | null,
  sourceTuning: TuningSpec,
): { measure: Measure; soundedNotes: number } {
  const timeSig = sanitizeTimeSignatureArray(rawMeasure.time_signature, defaultTimeSig);
  const measureNum =
    typeof rawMeasure.number === "number" &&
    Number.isInteger(rawMeasure.number) &&
    rawMeasure.number >= 1
      ? rawMeasure.number
      : fallbackNumber;

  const rawEvents = Array.isArray(rawMeasure.events) ? rawMeasure.events : [];
  const events: ChordEvent[] = [];
  let soundedNotes = 0;

  for (const rawEv of rawEvents) {
    if (!rawEv || typeof rawEv !== "object") continue;
    const offsetBeats =
      typeof rawEv.offset_beats === "number" &&
      Number.isFinite(rawEv.offset_beats) &&
      rawEv.offset_beats >= 0
        ? Math.round(rawEv.offset_beats * 10000) / 10000
        : 0;

    const durationBeats =
      typeof rawEv.duration_beats === "number" &&
      Number.isFinite(rawEv.duration_beats) &&
      rawEv.duration_beats > 0
        ? Math.round(rawEv.duration_beats * 10000) / 10000
        : 0.5;

    const chordSymbol =
      typeof rawEv.chord_symbol === "string" && rawEv.chord_symbol.trim()
        ? rawEv.chord_symbol.trim()
        : null;

    if (rawEv.is_rest) {
      events.push({
        offset_beats: offsetBeats,
        duration_beats: durationBeats,
        notes: [],
        is_rest: true,
        chord_symbol: chordSymbol,
      });
      continue;
    }

    const rawNotes = Array.isArray(rawEv.notes) ? rawEv.notes : [];
    const sanitizedNotes: NoteEvent[] = [];

    for (const rawNote of rawNotes) {
      if (!rawNote || typeof rawNote !== "object") continue;

      const strVal =
        typeof rawNote.string_1_to_6 === "number" && Number.isFinite(rawNote.string_1_to_6)
          ? Math.round(rawNote.string_1_to_6)
          : null;
      const fretVal =
        typeof rawNote.fret === "number" && Number.isFinite(rawNote.fret)
          ? Math.round(rawNote.fret)
          : null;
      const midiVal =
        typeof rawNote.midi_pitch === "number" && Number.isFinite(rawNote.midi_pitch)
          ? Math.round(rawNote.midi_pitch)
          : null;
      const technique = sanitizeTechnique(rawNote.technique);

      if (
        strVal !== null &&
        fretVal !== null &&
        strVal >= 1 &&
        strVal <= sourceTuning.open_midi_pitches.length &&
        fretVal >= 0 &&
        fretVal <= 24
      ) {
        try {
          const computedMidi = fretToMidi(sourceTuning, strVal, fretVal);
          sanitizedNotes.push({
            midi_pitch: computedMidi,
            duration_beats: durationBeats,
            source_string: strVal,
            source_fret: fretVal,
            technique,
          });
          soundedNotes += 1;
          continue;
        } catch {
          // Fall through to midi_pitch fallback
        }
      }

      if (midiVal !== null && midiVal >= 0 && midiVal <= 127) {
        sanitizedNotes.push({
          midi_pitch: midiVal,
          duration_beats: durationBeats,
          source_string: null,
          source_fret: null,
          technique,
        });
        soundedNotes += 1;
      }
    }

    if (sanitizedNotes.length > 0) {
      events.push({
        offset_beats: offsetBeats,
        duration_beats: durationBeats,
        notes: sanitizedNotes,
        is_rest: false,
        chord_symbol: chordSymbol,
      });
    } else {
      events.push({
        offset_beats: offsetBeats,
        duration_beats: durationBeats,
        notes: [],
        is_rest: true,
        chord_symbol: chordSymbol,
      });
    }
  }

  events.sort((a, b) => a.offset_beats - b.offset_beats);
  return {
    measure: {
      number: measureNum,
      time_signature: timeSig,
      tempo_bpm: tempoBpm,
      events,
    },
    soundedNotes,
  };
}

export function extractGeminiWarnings(raw: unknown): string[] {
  if (!raw || typeof raw !== "object") return [];
  const warnings = (raw as { warnings?: unknown }).warnings;
  if (!Array.isArray(warnings)) return [];
  return warnings.filter((w): w is string => typeof w === "string" && w.trim().length > 0);
}

export function parseGeminiScoreJson(
  raw: unknown,
  fallbackTitle = "Scanned Guitar Score",
): ScoreIR {
  if (!raw || typeof raw !== "object") {
    throw new GeminiScoreParseError("Gemini output must be a JSON object.");
  }

  const data = raw as GeminiRawScore;
  if (!Array.isArray(data.measures) || data.measures.length === 0) {
    throw new GeminiScoreParseError(
      "Gemini could not detect any musical measures in this file. Try a clearer image or add a scan hint.",
    );
  }

  const tuningPreset: TuningPresetName =
    typeof data.tuning === "string" && VALID_TUNINGS.has(data.tuning as TuningPresetName)
      ? (data.tuning as TuningPresetName)
      : "standard";

  const rawCapo =
    typeof data.capo === "number" && Number.isFinite(data.capo) ? Math.round(data.capo) : 0;
  const capo = Math.max(0, Math.min(12, rawCapo));
  const sourceTuning = resolveTuningPreset(tuningPreset, capo);

  const defaultTimeSig = sanitizeTimeSignature(
    data.time_signature_num ?? 4,
    data.time_signature_den ?? 4,
  );

  const tempoBpm =
    typeof data.tempo_bpm === "number" && Number.isFinite(data.tempo_bpm) && data.tempo_bpm > 0
      ? data.tempo_bpm
      : null;

  const measures: Measure[] = [];
  let totalSoundedNotes = 0;
  let activeTimeSig: [number, number] = defaultTimeSig;

  data.measures.forEach((rawMeasure, idx) => {
    const measureTempo = idx === 0 ? tempoBpm : null;
    if (typeof rawMeasure === "string") {
      const { measure, soundedNotes, effectiveTimeSig } = parseCompactMeasureString(
        rawMeasure,
        idx + 1,
        activeTimeSig,
        measureTempo,
        sourceTuning,
      );
      activeTimeSig = effectiveTimeSig;
      measures.push(measure);
      totalSoundedNotes += soundedNotes;
    } else if (rawMeasure && typeof rawMeasure === "object") {
      const { measure, soundedNotes } = parseLegacyMeasureObject(
        rawMeasure,
        idx + 1,
        activeTimeSig,
        measureTempo,
        sourceTuning,
      );
      activeTimeSig = measure.time_signature;
      measures.push(measure);
      totalSoundedNotes += soundedNotes;
    }
  });

  if (measures.length === 0 || totalSoundedNotes === 0) {
    throw new GeminiScoreParseError(
      "Gemini recognized the document structure but extracted zero playable notes. Try adding a scan hint specifying which pages or staves to read.",
    );
  }

  const title =
    typeof data.title === "string" && data.title.trim() ? data.title.trim() : fallbackTitle;
  const artist =
    typeof data.artist === "string" && data.artist.trim() ? data.artist.trim() : null;

  return {
    title,
    artist,
    source_tuning: sourceTuning,
    measures,
  };
}
