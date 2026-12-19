import {
  fretToMidi,
  resolveTuningPreset,
  TranspositionError,
} from "../engine/models";
import type {
  ChordEvent,
  Measure,
  NoteEvent,
  ScoreIR,
  TechniqueType,
  TuningPresetName,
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
  measures?: GeminiRawMeasure[];
}

function sanitizeTimeSignature(raw: unknown): [number, number] {
  if (Array.isArray(raw) && raw.length >= 2) {
    const num = Math.round(Number(raw[0]));
    const den = Math.round(Number(raw[1]));
    if (Number.isFinite(num) && num >= 1 && num <= 32 && VALID_DENOMINATORS.has(den)) {
      return [num, den];
    }
  }
  return [4, 4];
}

function sanitizeTechnique(raw: unknown): TechniqueType | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase() as TechniqueType;
  return VALID_TECHNIQUES.has(cleaned) ? cleaned : null;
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

  const rawCapo = typeof data.capo === "number" && Number.isFinite(data.capo) ? Math.round(data.capo) : 0;
  const capo = Math.max(0, Math.min(12, rawCapo));
  const sourceTuning = resolveTuningPreset(tuningPreset, capo);

  const tempoBpm =
    typeof data.tempo_bpm === "number" && Number.isFinite(data.tempo_bpm) && data.tempo_bpm > 0
      ? data.tempo_bpm
      : null;

  const measures: Measure[] = [];
  let totalSoundedNotes = 0;

  data.measures.forEach((rawMeasure, idx) => {
    if (!rawMeasure || typeof rawMeasure !== "object") return;
    const timeSig = sanitizeTimeSignature(rawMeasure.time_signature);
    const measureNum =
      typeof rawMeasure.number === "number" &&
      Number.isInteger(rawMeasure.number) &&
      rawMeasure.number >= 1
        ? rawMeasure.number
        : idx + 1;

    const rawEvents = Array.isArray(rawMeasure.events) ? rawMeasure.events : [];
    const events: ChordEvent[] = [];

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

        // Priority 1: Guitar TAB (string_1_to_6 + fret + tuning + capo)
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
            totalSoundedNotes += 1;
            continue;
          } catch {
            // Fall through to midi_pitch fallback if fretToMidi overflows 127
          }
        }

        // Priority 2: Standard notation midi_pitch fallback
        if (midiVal !== null && midiVal >= 0 && midiVal <= 127) {
          sanitizedNotes.push({
            midi_pitch: midiVal,
            duration_beats: durationBeats,
            source_string: null,
            source_fret: null,
            technique,
          });
          totalSoundedNotes += 1;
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
    measures.push({
      number: measureNum,
      time_signature: timeSig,
      tempo_bpm: idx === 0 ? tempoBpm : null,
      events,
    });
  });

  if (measures.length === 0 || totalSoundedNotes === 0) {
    throw new GeminiScoreParseError(
      "Gemini recognized the document structure but extracted zero playable notes. Try adding a scan hint specifying which pages or staves to read.",
    );
  }

  const title =
    typeof data.title === "string" && data.title.trim()
      ? data.title.trim()
      : fallbackTitle;
  const artist =
    typeof data.artist === "string" && data.artist.trim() ? data.artist.trim() : null;

  return {
    title,
    artist,
    source_tuning: sourceTuning,
    measures,
  };
}
