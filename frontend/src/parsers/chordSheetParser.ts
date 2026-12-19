import { guitarStandard, resolveTuningPreset, TranspositionError } from "../engine/models";
import type {
  ChordEvent,
  Measure,
  NoteEvent,
  ScoreIR,
  TuningPresetName,
  TuningSpec,
} from "../types/transposer";

const CHORD_TOKEN_RE =
  /^[A-G](#|b)?(m|maj|min|dim|aug|sus[24]?|add\d+|\d+)*(\/[A-G](#|b)?)?$/;

const INLINE_BRACKET_RE = /\[([^\]]+)\]/g;
const CAPO_RE = /\bcapo(?:\s*[:=]|\s+on)?\s*(\d{1,2})\b/i;
const TITLE_RE = /^\s*title\s*:\s*(.+?)\s*$/i;
const ARTIST_RE = /^\s*artist\s*:\s*(.+?)\s*$/i;
const SECTION_HEADER_RE =
  /^\s*(?:intro|verse|pre-?chorus|chorus|bridge|outro|solo|interlude|refrain|coda|instrumental|tag|ending)\b.*[:)]?\s*$/i;
const REPEAT_TOKEN_RE = /^(?:x\d+|\d+x|n\.?c\.?)$/i;
const LOWERCASE_LYRIC_WORD_RE = /[a-z]/;

const ROOT_TO_PC: Record<string, number> = {
  C: 0, "C#": 1, Db: 1,
  D: 2, "D#": 3, Eb: 3,
  E: 4, Fb: 4,
  F: 5, "E#": 5, "F#": 6, Gb: 6,
  G: 7, "G#": 8, Ab: 8,
  A: 9, "A#": 10, Bb: 10,
  B: 11, Cb: 11,
};

// Natural guitar chord root octaves (E2=40 .. Eb3=51)
const PC_TO_GUITAR_ROOT_MIDI: readonly number[] = [
  48, // C3
  49, // C#3
  50, // D3
  51, // Eb3
  40, // E2
  41, // F2
  42, // F#2
  43, // G2
  44, // Ab2
  45, // A2
  46, // Bb2
  47, // B2
];

export class ChordSheetParseError extends TranspositionError {
  constructor(message: string) {
    super(message);
    this.name = "ChordSheetParseError";
  }
}

export interface ParseChordSheetOptions {
  title?: string;
  artist?: string | null;
  tuning?: TuningSpec | null;
  tuningPreset?: TuningPresetName | null;
  capo?: number | null;
}

export interface ParsedChordSheetResult {
  score: ScoreIR;
  warnings: string[];
}

export function isValidChordToken(token: string): boolean {
  return CHORD_TOKEN_RE.test(token.trim());
}

/**
 * Convert a chord symbol (e.g. G, Em7, Dsus4, C/G) into sounding guitar MIDI pitches
 * including capo transposition.
 */
export function chordSymbolToMidiPitches(symbol: string, capo = 0): number[] {
  const cleaned = symbol.trim();
  const [mainPart, bassPart] = cleaned.split("/");
  const rootMatch = /^([A-G][#b]?)(.*)$/.exec(mainPart);
  if (!rootMatch) {
    return [43 + capo, 47 + capo, 50 + capo, 55 + capo];
  }

  const [, rootStr, qualityRaw] = rootMatch;
  const rootPc = ROOT_TO_PC[rootStr] ?? 7;
  const rootMidi = PC_TO_GUITAR_ROOT_MIDI[rootPc];
  const q = qualityRaw.toLowerCase();

  let intervals: number[];
  if (q.startsWith("dim")) {
    intervals = [0, 3, 6];
  } else if (q.startsWith("aug")) {
    intervals = [0, 4, 8];
  } else if (q.includes("sus2")) {
    intervals = [0, 2, 7];
  } else if (q.includes("sus4") || q.includes("sus")) {
    intervals = [0, 5, 7];
  } else if (q === "5") {
    intervals = [0, 7, 12];
  } else if (q.startsWith("m") && !q.startsWith("maj")) {
    intervals = [0, 3, 7];
  } else {
    intervals = [0, 4, 7];
  }

  if (q.includes("maj7") || q.includes("maj9")) {
    intervals.push(11);
  } else if (q.includes("7") || q.includes("9") || q.includes("11") || q.includes("13")) {
    if (!q.includes("add9")) {
      intervals.push(10);
    }
  }
  if (q.includes("6")) {
    intervals.push(9);
  }
  if (q.includes("9")) {
    intervals.push(14);
  }
  // Ensure at least 4 notes with upper octave root so chord dictionary and 6-to-4 reducer work seamlessly
  if (!intervals.includes(12)) {
    intervals.push(12);
  }

  const pitches = intervals.map((iv) => Math.max(0, Math.min(127, rootMidi + iv + capo)));

  if (bassPart && bassPart in ROOT_TO_PC) {
    const bassPc = ROOT_TO_PC[bassPart];
    let bassMidi = PC_TO_GUITAR_ROOT_MIDI[bassPc] + capo;
    while (bassMidi >= pitches[0]) bassMidi -= 12;
    if (bassMidi >= 28 && bassMidi <= 127) {
      pitches.unshift(bassMidi);
    }
  }

  return Array.from(new Set(pitches)).sort((a, b) => a - b);
}

/**
 * Extract chords from a single line if it is a ChordPro inline-bracket line,
 * a barred chord chart line, or a Chords-over-Lyrics line. Returns null for lyric/header lines.
 */
export function extractChordsFromLine(rawLine: string): string[] | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;

  // 1. Check for ChordPro inline [Chord] brackets first
  const bracketMatches = Array.from(trimmed.matchAll(INLINE_BRACKET_RE));
  if (bracketMatches.length > 0) {
    const bracketChords = bracketMatches
      .map((m) => m[1].trim())
      .filter((tok) => CHORD_TOKEN_RE.test(tok));
    if (bracketChords.length > 0) {
      return bracketChords;
    }
    // Only section headers like [Verse 1] or [Chorus] were inside brackets
    return null;
  }

  // 2. Skip metadata / section header lines
  if (TITLE_RE.test(trimmed) || ARTIST_RE.test(trimmed) || SECTION_HEADER_RE.test(trimmed)) {
    return null;
  }
  if (CAPO_RE.test(trimmed) && !trimmed.includes("|")) {
    return null;
  }

  // 3. Strip barlines, standalone '-' / '/', parentheses, and repeat markers
  const cleaned = trimmed
    .replace(/[|()]/g, " ")
    .replace(/(^|\s)[-/]+(?=\s|$)/g, " ");

  const rawTokens = cleaned
    .split(/\s+/)
    .map((t) => t.replace(/^[,;:]+|[,;:]+$/g, ""))
    .filter((t) => t.length > 0 && !REPEAT_TOKEN_RE.test(t));

  if (rawTokens.length === 0) return null;

  const validChords: string[] = [];
  for (const tok of rawTokens) {
    if (CHORD_TOKEN_RE.test(tok)) {
      validChords.push(tok);
    } else if (LOWERCASE_LYRIC_WORD_RE.test(tok)) {
      // Any regular lowercase lyric word disqualifies a non-bracketed line from being a chord line
      return null;
    }
  }

  if (validChords.length === 0) return null;
  const ratio = validChords.length / rawTokens.length;
  if (ratio < 0.7) return null;

  return validChords;
}

function durationsForBar(count: number): number[] {
  if (count === 1) return [4];
  if (count === 2) return [2, 2];
  if (count === 3) return [1, 1, 2];
  return [1, 1, 1, 1];
}

export function parseChordSheetWithWarnings(
  text: string,
  options: ParseChordSheetOptions = {},
): ParsedChordSheetResult {
  if (!text || !text.trim()) {
    throw new ChordSheetParseError("Chord sheet input is empty.");
  }

  const lines = text.split(/\r?\n/);
  let detectedTitle = options.title || "Untitled Chord Sheet";
  let detectedArtist: string | null = options.artist ?? null;
  const uiCapo = options.capo ?? 0;
  let effectiveCapo = uiCapo;
  const warnings: string[] = [];

  for (const line of lines) {
    const mTitle = TITLE_RE.exec(line);
    if (mTitle && !options.title) detectedTitle = mTitle[1].trim();
    const mArtist = ARTIST_RE.exec(line);
    if (mArtist && detectedArtist === null) detectedArtist = mArtist[1].trim();

    if (uiCapo === 0) {
      const mCapo = CAPO_RE.exec(line);
      if (mCapo) {
        const parsedCapo = Number(mCapo[1]);
        if (parsedCapo >= 1 && parsedCapo <= 12 && effectiveCapo === 0) {
          effectiveCapo = parsedCapo;
          warnings.push(
            `Detected Capo ${parsedCapo} in chord sheet header; applied +${parsedCapo} semitones automatically.`,
          );
        }
      }
    }
  }

  const chordLines: string[][] = [];
  for (const line of lines) {
    const chords = extractChordsFromLine(line);
    if (chords && chords.length > 0) {
      chordLines.push(chords);
    }
  }

  if (chordLines.length === 0) {
    throw new ChordSheetParseError(
      "No recognizable chord lines, barred progressions, or ChordPro [Chord] brackets found.",
    );
  }

  const sourceTuning =
    options.tuning ??
    (options.tuningPreset
      ? resolveTuningPreset(options.tuningPreset, effectiveCapo)
      : guitarStandard(effectiveCapo));

  const measures: Measure[] = [];
  let measureNum = 1;

  for (const lineChords of chordLines) {
    // Split lines with > 4 chords into 4-beat measures
    for (let start = 0; start < lineChords.length; start += 4) {
      const chunk = lineChords.slice(start, start + 4);
      const durations = durationsForBar(chunk.length);
      let offset = 0;

      const events: ChordEvent[] = chunk.map((symbol, idx) => {
        const dur = durations[idx];
        const pitches = chordSymbolToMidiPitches(symbol, effectiveCapo);
        const notes: NoteEvent[] = pitches.map((midi) => ({
          midi_pitch: midi,
          duration_beats: dur,
          source_string: null,
          source_fret: null,
          technique: null,
        }));
        const ev: ChordEvent = {
          offset_beats: offset,
          duration_beats: dur,
          notes,
          is_rest: false,
          chord_symbol: symbol,
        };
        offset += dur;
        return ev;
      });

      measures.push({
        number: measureNum++,
        time_signature: [4, 4],
        tempo_bpm: measureNum === 2 ? 120 : null,
        events,
      });
    }
  }

  return {
    score: {
      title: detectedTitle,
      artist: detectedArtist,
      source_tuning: sourceTuning,
      measures,
    },
    warnings,
  };
}

export function parseChordSheet(
  text: string,
  options: ParseChordSheetOptions = {},
): ScoreIR {
  return parseChordSheetWithWarnings(text, options).score;
}
