import { guitarStandard, resolveTuningPreset, TranspositionError } from "../engine/models";
import { isAsciiTabLine, parseAsciiGuitarTab, TabParseError } from "./asciiTab";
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
const TEMPO_RE = /\b(?:tempo|bpm)\s*[:=]?\s*(\d{2,3})\b/i;
const TITLE_RE = /^\s*title\s*:\s*(.+?)\s*$/i;
const ARTIST_RE = /^\s*artist\s*:\s*(.+?)\s*$/i;

// Inline section prefix such as "Intro: G B7 C G D x2" or "Chorus: G D Em C"
const INLINE_SECTION_PREFIX_RE =
  /^\s*(?:intro|verse(?:\s*\d+)?|pre-?chorus|chorus(?:\s*\([^)]*\))?|bridge|outro|solo|interlude|refrain|coda|instrumental|tag|ending)\s*:\s*(.*)$/i;

// Standalone section header without chords (e.g. "Chorus (To End):", "Verse 1", "[Verse 1]")
const STANDALONE_SECTION_HEADER_RE =
  /^\s*(?:\[[^\]]+\]|(?:intro|verse|pre-?chorus|chorus|bridge|outro|solo|interlude|refrain|coda|instrumental|tag|ending)(?:\s+\d+)?(?:\s*\([^)]*\))?\s*:?)\s*$/i;

// Chord-fingering legend lines such as "(Abm7 : x02213)", "Abm7: x02213", "G = 320003"
const CHORD_VOICING_LEGEND_RE = /\b[xX0-9]{5,6}\b/;
const TUNING_HEADER_RE = /^\s*(?:tuning\s*:\s*)?(?:E\s*A\s*D\s*G\s*B\s*E|D\s*A\s*D\s*G\s*A\s*D|D\s*A\s*D\s*G\s*B\s*E|E\s*b\s*A\s*b\s*D\s*b\s*G\s*b\s*B\s*b\s*E\s*b)\s*$/i;

const REPEAT_SUFFIX_RE = /\(?x(\d+)\)?|\(?(\d+)x\)?/i;
const REPEAT_TOKEN_RE = /^(?:x\d+|\d+x)$/i;
const NO_CHORD_DIRECTIVE_RE = /^(?:tacet|n\.?c\.?|no\s+chord)$/i;
const STANDALONE_NC_TOKEN_RE = /^n\.?c\.?$/i;
const LOWERCASE_LYRIC_WORD_RE = /[a-z]/;

const DEFAULT_BALLAD_TEMPO_BPM = 80;
const SHORT_PICKUP_MAX_CHARS = 18;

const ROOT_TO_PC: Record<string, number> = {
  C: 0, "C#": 1, Db: 1,
  D: 2, "D#": 3, Eb: 3,
  E: 4, Fb: 4,
  F: 5, "E#": 5, "F#": 6, Gb: 6,
  G: 7, "G#": 8, Ab: 8,
  A: 9, "A#": 10, Bb: 10,
  B: 11, Cb: 11,
};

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

interface PositionedChord {
  symbol: string | null;
  col: number;
  lyric: string | null;
  isRest: boolean;
  isHalfBarPickup?: boolean;
}

interface ParsedChordLine {
  chords: PositionedChord[];
  repeatCount: number;
  isChordPro: boolean;
  pairedLyricLength?: number;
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
 * Convert any valid chord symbol (including slash bass such as G/F# or A/G#)
 * into sounding guitar MIDI pitches. Returns [] for N.C., tacet, or unrecognized tokens.
 */
export function chordSymbolToGuitarMidi(chordSymbol: string, capo = 0): number[] {
  const cleaned = chordSymbol.trim();
  if (!cleaned || NO_CHORD_DIRECTIVE_RE.test(cleaned) || !CHORD_TOKEN_RE.test(cleaned)) {
    return [];
  }
  return chordSymbolToMidiPitches(cleaned, capo);
}

function isIgnorableHeaderOrLegend(trimmed: string): boolean {
  if (!trimmed) return true;
  if (TITLE_RE.test(trimmed) || ARTIST_RE.test(trimmed)) return true;
  if (CHORD_VOICING_LEGEND_RE.test(trimmed)) return true;
  if (TUNING_HEADER_RE.test(trimmed)) return true;
  if (CAPO_RE.test(trimmed) && !trimmed.includes("|")) return true;
  if (TEMPO_RE.test(trimmed) && !trimmed.includes("|")) return true;
  return false;
}

function cleanHeaderTitle(raw: string): string {
  let cleaned = raw.trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'")) ||
    (cleaned.startsWith("\u201c") && cleaned.endsWith("\u201d"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  const dqCount = (cleaned.match(/"/g) ?? []).length;
  if (dqCount % 2 === 1) {
    cleaned = cleaned.replace(/"/g, "");
  }
  const openSmart = (cleaned.match(/\u201c/g) ?? []).length;
  const closeSmart = (cleaned.match(/\u201d/g) ?? []).length;
  if (openSmart !== closeSmart) {
    cleaned = cleaned.replace(/[\u201c\u201d]/g, "");
  }
  return cleaned.replace(/\s+/g, " ").trim();
}

function parsePositionedChordLine(rawLine: string): ParsedChordLine | null {
  const trimmed = rawLine.trim();
  if (!trimmed || isIgnorableHeaderOrLegend(trimmed)) return null;

  // 1. Check ChordPro inline [Chord] or [tacet]/[N.C.] brackets first
  const bracketMatches = Array.from(rawLine.matchAll(INLINE_BRACKET_RE));
  if (bracketMatches.length > 0) {
    const validMatches = bracketMatches.filter((m) => {
      const inner = m[1].trim();
      return CHORD_TOKEN_RE.test(inner) || NO_CHORD_DIRECTIVE_RE.test(inner);
    });
    if (validMatches.length === 0) return null;

    const chords: PositionedChord[] = validMatches.map((m, idx) => {
      const inner = m[1].trim();
      const isNoChord = NO_CHORD_DIRECTIVE_RE.test(inner);
      const startAfterBracket = (m.index ?? 0) + m[0].length;
      const endPos =
        idx + 1 < validMatches.length
          ? (validMatches[idx + 1].index ?? rawLine.length)
          : rawLine.length;
      const slice = rawLine.slice(startAfterBracket, endPos).replace(/\s+/g, " ").trim();
      return {
        symbol: isNoChord ? "N.C." : inner,
        col: m.index ?? 0,
        lyric: slice.length > 0 ? slice : null,
        isRest: isNoChord,
      };
    });

    // Preserve any leading lyric text before the first [Chord] bracket
    const firstBracketIndex = validMatches[0].index ?? 0;
    const leadingText = rawLine.slice(0, firstBracketIndex).replace(/\s+/g, " ").trim();
    if (leadingText.length > 0) {
      if (leadingText.length <= SHORT_PICKUP_MAX_CHARS) {
        const first = chords[0];
        first.lyric = first.lyric ? `${leadingText} ${first.lyric}` : leadingText;
      } else {
        chords.unshift({
          symbol: null,
          col: 0,
          lyric: leadingText,
          isRest: true,
          isHalfBarPickup: true,
        });
      }
    }

    return { chords, repeatCount: 1, isChordPro: true };
  }

  // 2. Strip inline section prefix if followed by chords (e.g. "Intro: G B7 C G D x2")
  let workingLine = rawLine;
  let colOffset = 0;
  const prefixMatch = INLINE_SECTION_PREFIX_RE.exec(rawLine);
  if (prefixMatch) {
    const remainder = prefixMatch[1];
    if (!remainder.trim()) return null;
    colOffset = rawLine.length - remainder.length;
    workingLine = remainder;
  } else if (STANDALONE_SECTION_HEADER_RE.test(trimmed)) {
    return null;
  }

  // 3. Detect trailing repeat marker (x2, (x2), 2x)
  let repeatCount = 1;
  const repeatMatch = REPEAT_SUFFIX_RE.exec(workingLine);
  if (repeatMatch) {
    const parsedRepeat = Number(repeatMatch[1] ?? repeatMatch[2] ?? "1");
    if (Number.isInteger(parsedRepeat) && parsedRepeat >= 2 && parsedRepeat <= 8) {
      repeatCount = parsedRepeat;
    }
  }

  // 4. Strip parenthetical performance notes (preserving column indices) and tokenize
  const sanitizedForScan = workingLine
    .replace(/\([^)]*\)/g, (m) => " ".repeat(m.length))
    .replace(/[|()]/g, " ")
    .replace(/(^|\s)[-/]+(?=\s|$)/g, (m) => " ".repeat(m.length));

  const tokenMatches = Array.from(sanitizedForScan.matchAll(/\S+/g));
  const nonRepeatTokens: { raw: string; cleaned: string; col: number }[] = [];

  for (const m of tokenMatches) {
    const rawTok = m[0];
    const cleanTok = rawTok.replace(/^[,;:]+|[,;:]+$/g, "");
    if (!cleanTok || REPEAT_TOKEN_RE.test(cleanTok)) continue;
    nonRepeatTokens.push({
      raw: rawTok,
      cleaned: cleanTok,
      col: colOffset + (m.index ?? 0),
    });
  }

  if (nonRepeatTokens.length === 0) return null;

  const validChords: PositionedChord[] = [];
  for (const tok of nonRepeatTokens) {
    if (CHORD_TOKEN_RE.test(tok.cleaned)) {
      validChords.push({ symbol: tok.cleaned, col: tok.col, lyric: null, isRest: false });
    } else if (STANDALONE_NC_TOKEN_RE.test(tok.cleaned)) {
      validChords.push({ symbol: "N.C.", col: tok.col, lyric: null, isRest: true });
    } else if (LOWERCASE_LYRIC_WORD_RE.test(tok.cleaned)) {
      return null;
    }
  }

  if (validChords.length === 0) return null;
  if (validChords.length / nonRepeatTokens.length < 0.7) return null;

  return { chords: validChords, repeatCount, isChordPro: false };
}

export function extractChordsFromLine(rawLine: string): string[] | null {
  const parsed = parsePositionedChordLine(rawLine);
  if (!parsed) return null;
  return parsed.chords.map((c) => c.symbol).filter((s): s is string => s !== null);
}

function isLyricLineCandidate(rawLine: string): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed) return false;
  if (isIgnorableHeaderOrLegend(trimmed)) return false;
  if (STANDALONE_SECTION_HEADER_RE.test(trimmed)) return false;
  if (parsePositionedChordLine(rawLine) !== null) return false;
  return true;
}

/**
 * Snap a column cut index to the start of the word if it falls mid-word,
 * preventing lyric slices from chopping syllables awkwardly.
 */
function snapToWordStart(line: string, col: number): number {
  let idx = Math.max(0, Math.min(col, line.length));
  if (idx > 0 && idx < line.length && !/\s/.test(line[idx]) && !/\s/.test(line[idx - 1])) {
    while (idx > 0 && !/\s/.test(line[idx - 1])) {
      idx -= 1;
    }
  }
  return idx;
}

function attachLyricSlices(chords: PositionedChord[], lyricLine: string): PositionedChord[] {
  if (chords.length === 0 || !lyricLine.trim()) return chords;

  const boundaries: number[] = chords.map((c, idx) =>
    idx === 0 ? 0 : snapToWordStart(lyricLine, c.col),
  );
  // Ensure boundaries stay non-decreasing
  for (let i = 1; i < boundaries.length; i++) {
    if (boundaries[i] < boundaries[i - 1]) {
      boundaries[i] = boundaries[i - 1];
    }
  }

  return chords.map((c, idx) => {
    const start = boundaries[idx];
    const end = idx + 1 < boundaries.length ? boundaries[idx + 1] : lyricLine.length;
    const text = lyricLine.slice(start, end).replace(/\s+/g, " ").trim();
    return { ...c, lyric: text.length > 0 ? text : null };
  });
}

function durationsForBarWithColumns(chords: PositionedChord[]): number[] {
  const n = chords.length;
  if (n === 1) return [4];
  if (n === 2) return [2, 2];
  if (n === 3) {
    const g0 = chords[1].col - chords[0].col;
    const g1 = chords[2].col - chords[1].col;
    if (g0 > g1 * 1.35 && g0 > 4) {
      return [2, 1, 1];
    }
    return [1, 1, 2];
  }
  return [1, 1, 1, 1];
}

/**
 * Partition a chord line into 4/4 bars with musical beat durations:
 *   1 -> [4] (1 bar)
 *   2 -> [2, 2] (1 bar)
 *   3 -> [2, 1, 1] or [1, 1, 2] (1 bar)
 *   4 -> [1, 1, 1, 1] (1 bar)
 *   5 -> 2 bars (8 beats total): [2, 2] + [1, 1, 2] (or [1, 1, 2] + [2, 2] by spacing)
 *   6+ -> balanced across ceil(n / 4) 4-beat bars
 */
function partitionLineIntoBars(
  chords: PositionedChord[],
  pairedLyricLength = 0,
): { barChords: PositionedChord[]; durations: number[] }[] {
  const n = chords.length;
  if (n === 0) return [];

  // Half-bar vocal pickup (>18 chars before first [Chord]): beats 1-2 rest, beats 3-4 chords
  if (chords[0].isHalfBarPickup) {
    const pickup = chords[0];
    const remaining = chords.slice(1);
    if (remaining.length === 0) {
      return [{ barChords: [pickup], durations: [4] }];
    }
    if (remaining.length === 1) {
      return [{ barChords: [pickup, remaining[0]], durations: [2, 2] }];
    }
    if (remaining.length === 2) {
      return [{ barChords: [pickup, remaining[0], remaining[1]], durations: [2, 1, 1] }];
    }
    if (remaining.length === 3) {
      return [
        {
          barChords: [pickup, remaining[0], remaining[1], remaining[2]],
          durations: [2, 1, 0.5, 0.5],
        },
      ];
    }
    return [
      { barChords: [pickup, remaining[0], remaining[1]], durations: [2, 1, 1] },
      ...partitionLineIntoBars(remaining.slice(2), 0),
    ];
  }

  // Natural 2-bar pacing for full sung lyric lines paired with 3 or 4 chords
  if (n === 4 && pairedLyricLength >= 36) {
    return [
      { barChords: chords.slice(0, 2), durations: [2, 2] },
      { barChords: chords.slice(2, 4), durations: [2, 2] },
    ];
  }
  if (n === 3 && pairedLyricLength >= 42) {
    const g0 = chords[1].col - chords[0].col;
    const g1 = chords[2].col - chords[1].col;
    if (g0 > g1 * 1.35 && g0 > 4) {
      return [
        { barChords: [chords[0]], durations: [4] },
        { barChords: [chords[1], chords[2]], durations: [2, 2] },
      ];
    }
    return [
      { barChords: [chords[0], chords[1]], durations: [2, 2] },
      { barChords: [chords[2]], durations: [4] },
    ];
  }

  if (n <= 4) {
    return [{ barChords: chords, durations: durationsForBarWithColumns(chords) }];
  }

  if (n === 5) {
    const gapFirst3 = (chords[2].col - chords[0].col) / 2;
    const gapLast2 = chords[4].col - chords[3].col;
    if (gapFirst3 > 0 && gapLast2 > gapFirst3 * 1.5) {
      const bar1 = chords.slice(0, 3);
      const bar2 = chords.slice(3, 5);
      return [
        { barChords: bar1, durations: durationsForBarWithColumns(bar1) },
        { barChords: bar2, durations: durationsForBarWithColumns(bar2) },
      ];
    }
    const bar1 = chords.slice(0, 2);
    const bar2 = chords.slice(2, 5);
    return [
      { barChords: bar1, durations: durationsForBarWithColumns(bar1) },
      { barChords: bar2, durations: durationsForBarWithColumns(bar2) },
    ];
  }

  // Generalize for 6+ chords: balance evenly across ceil(n / 4) bars (1..4 chords per bar)
  const numBars = Math.ceil(n / 4);
  const bars: { barChords: PositionedChord[]; durations: number[] }[] = [];
  let cursor = 0;
  for (let b = 0; b < numBars; b++) {
    const remainingChords = n - cursor;
    const remainingBars = numBars - b;
    const take = Math.floor(remainingChords / remainingBars);
    const slice = chords.slice(cursor, cursor + take);
    cursor += take;
    bars.push({ barChords: slice, durations: durationsForBarWithColumns(slice) });
  }
  return bars;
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
  let hasExplicitTitle = Boolean(options.title);
  let detectedArtist: string | null = options.artist ?? null;
  let detectedTempo = DEFAULT_BALLAD_TEMPO_BPM;
  const uiCapo = options.capo ?? 0;
  let effectiveCapo = uiCapo;
  const warnings: string[] = [];

  for (const line of lines) {
    const mTitle = TITLE_RE.exec(line);
    if (mTitle && !options.title) {
      detectedTitle = mTitle[1].trim();
      hasExplicitTitle = true;
    }
    const mArtist = ARTIST_RE.exec(line);
    if (mArtist && detectedArtist === null) detectedArtist = mArtist[1].trim();

    const mTempo = TEMPO_RE.exec(line);
    if (mTempo) {
      const bpm = Number(mTempo[1]);
      if (bpm >= 30 && bpm <= 300) detectedTempo = bpm;
    }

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

  if (!hasExplicitTitle) {
    const headerLines: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        if (headerLines.length > 0) break;
        continue;
      }
      if (
        isIgnorableHeaderOrLegend(trimmed) ||
        STANDALONE_SECTION_HEADER_RE.test(trimmed) ||
        INLINE_SECTION_PREFIX_RE.test(trimmed) ||
        parsePositionedChordLine(line) !== null
      ) {
        break;
      }
      headerLines.push(trimmed);
      if (headerLines.length >= 2) break;
    }
    if (headerLines.length > 0) {
      const candidate = cleanHeaderTitle(headerLines.join(" — "));
      if (candidate.length > 0) {
        detectedTitle = candidate;
      }
    }
  }

  const parsedLines: ParsedChordLine[] = [];
  let i = 0;
  while (i < lines.length) {
    const parsed = parsePositionedChordLine(lines[i]);
    if (parsed) {
      let chordsWithLyrics = parsed.chords;
      let pairedLyricLength = 0;
      if (!parsed.isChordPro && i + 1 < lines.length && isLyricLineCandidate(lines[i + 1])) {
        pairedLyricLength = lines[i + 1].trim().length;
        chordsWithLyrics = attachLyricSlices(parsed.chords, lines[i + 1]);
        i += 2;
      } else {
        i += 1;
      }
      parsedLines.push({
        chords: chordsWithLyrics,
        repeatCount: parsed.repeatCount,
        isChordPro: parsed.isChordPro,
        pairedLyricLength,
      });
    } else {
      i += 1;
    }
  }

  if (parsedLines.length === 0) {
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

  for (const lineEntry of parsedLines) {
    const bars = partitionLineIntoBars(lineEntry.chords, lineEntry.pairedLyricLength ?? 0);
    for (let rep = 0; rep < lineEntry.repeatCount; rep++) {
      for (const { barChords, durations } of bars) {
        let offset = 0;
        const events: ChordEvent[] = barChords.map((item, idx) => {
          const dur = durations[idx];
          if (item.isRest || !item.symbol) {
            const restEv: ChordEvent = {
              offset_beats: offset,
              duration_beats: dur,
              notes: [],
              is_rest: true,
              chord_symbol: item.symbol,
              lyric: item.lyric,
            };
            offset += dur;
            return restEv;
          }
          const pitches = chordSymbolToMidiPitches(item.symbol, effectiveCapo);
          const notes: NoteEvent[] = pitches.map((midi, nIdx) => ({
            midi_pitch: midi,
            duration_beats: dur,
            source_string: null,
            source_fret: null,
            technique: null,
            lyric: nIdx === 0 ? item.lyric : null,
          }));
          const ev: ChordEvent = {
            offset_beats: offset,
            duration_beats: dur,
            notes,
            is_rest: false,
            chord_symbol: item.symbol,
            lyric: item.lyric,
          };
          offset += dur;
          return ev;
        });

        measures.push({
          number: measureNum++,
          time_signature: [4, 4],
          tempo_bpm: measureNum === 2 ? detectedTempo : null,
          events,
        });
      }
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

export interface ParsedHybridTextResult {
  score: ScoreIR;
  warnings: string[];
  format: "ascii_tab" | "chord_sheet" | "hybrid";
}

interface TextDocumentSegment {
  kind: "tab" | "text";
  lines: string[];
}

/**
 * Parse pasted text or .txt/.tab files that may contain:
 * - Pure 6-string ASCII guitar TAB
 * - Pure Chords-over-Lyrics / ChordPro / barred chord charts
 * - Hybrid sheets mixing ASCII TAB blocks (e.g. INTRO / CODA Riff) with Chords-over-Lyrics sections
 *
 * Preserves exact top-to-bottom section order and continuous 1..N measure numbering.
 */
export function parseHybridTextWithWarnings(
  text: string,
  options: ParseChordSheetOptions = {},
): ParsedHybridTextResult {
  if (!text || !text.trim()) {
    throw new TranspositionError("Input text is empty.");
  }

  const lines = text.split(/\r?\n/);

  // 1. Locate all 6-line ASCII guitar TAB blocks (including optional chord header line directly above)
  const tabSpans: { start: number; end: number }[] = [];
  let idx = 0;
  while (idx < lines.length) {
    if (isAsciiTabLine(lines[idx])) {
      let scan = idx;
      while (scan < lines.length && scan - idx < 6 && isAsciiTabLine(lines[scan])) {
        scan += 1;
      }
      if (scan - idx === 6) {
        let blockStart = idx;
        if (
          idx > 0 &&
          !isAsciiTabLine(lines[idx - 1]) &&
          (tabSpans.length === 0 || idx - 1 > tabSpans[tabSpans.length - 1].end) &&
          extractChordsFromLine(lines[idx - 1]) !== null
        ) {
          blockStart = idx - 1;
        }
        tabSpans.push({ start: blockStart, end: scan - 1 });
        idx = scan;
        continue;
      }
    }
    idx += 1;
  }

  // No 6-line TAB blocks -> pure chord sheet
  if (tabSpans.length === 0) {
    try {
      const parsed = parseChordSheetWithWarnings(text, options);
      return { ...parsed, format: "chord_sheet" };
    } catch (err) {
      if (err instanceof ChordSheetParseError) {
        throw new TranspositionError(
          "Could not find valid 6-string ASCII guitar TAB blocks or recognizable chord lines (Chords-over-Lyrics, barred charts, or ChordPro [Chord] brackets).",
        );
      }
      throw err;
    }
  }

  // 2. Partition document into alternating text / tab segments in strict top-to-bottom order
  const segments: TextDocumentSegment[] = [];
  let cursor = 0;
  for (const span of tabSpans) {
    if (span.start > cursor) {
      segments.push({ kind: "text", lines: lines.slice(cursor, span.start) });
    }
    segments.push({ kind: "tab", lines: lines.slice(span.start, span.end + 1) });
    cursor = span.end + 1;
  }
  if (cursor < lines.length) {
    segments.push({ kind: "text", lines: lines.slice(cursor) });
  }

  // Check if any non-TAB segment actually contains recognizable chord lines
  const hasChordSections = segments.some(
    (seg) =>
      seg.kind === "text" && seg.lines.some((line) => parsePositionedChordLine(line) !== null),
  );

  // Pure ASCII TAB (no separate chord-sheet sections)
  if (!hasChordSections) {
    const score = parseAsciiGuitarTab(text, {
      title: options.title,
      artist: options.artist,
      tuning: options.tuning,
      capo: options.capo,
    });
    return { score, warnings: [], format: "ascii_tab" };
  }

  // 3. Hybrid document: extract document-level metadata once, then parse every segment in order
  let detectedTitle = options.title || "Untitled Guitar Sheet";
  let hasExplicitTitle = Boolean(options.title);
  let detectedArtist: string | null = options.artist ?? null;
  let detectedTempo = DEFAULT_BALLAD_TEMPO_BPM;
  const uiCapo = options.capo ?? 0;
  let effectiveCapo = uiCapo;
  const warnings: string[] = [];

  for (const line of lines) {
    if (isAsciiTabLine(line)) continue;
    const mTitle = TITLE_RE.exec(line);
    if (mTitle && !options.title) {
      detectedTitle = mTitle[1].trim();
      hasExplicitTitle = true;
    }
    const mArtist = ARTIST_RE.exec(line);
    if (mArtist && detectedArtist === null) detectedArtist = mArtist[1].trim();
    const mTempo = TEMPO_RE.exec(line);
    if (mTempo) {
      const bpm = Number(mTempo[1]);
      if (bpm >= 30 && bpm <= 300) detectedTempo = bpm;
    }
    if (uiCapo === 0) {
      const mCapo = CAPO_RE.exec(line);
      if (mCapo) {
        const parsedCapo = Number(mCapo[1]);
        if (parsedCapo >= 1 && parsedCapo <= 12 && effectiveCapo === 0) {
          effectiveCapo = parsedCapo;
          warnings.push(
            `Detected Capo ${parsedCapo} in sheet header; applied +${parsedCapo} semitones automatically.`,
          );
        }
      }
    }
  }

  if (!hasExplicitTitle) {
    const headerLines: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        if (headerLines.length > 0) break;
        continue;
      }
      if (
        isAsciiTabLine(line) ||
        isIgnorableHeaderOrLegend(trimmed) ||
        STANDALONE_SECTION_HEADER_RE.test(trimmed) ||
        INLINE_SECTION_PREFIX_RE.test(trimmed) ||
        parsePositionedChordLine(line) !== null
      ) {
        break;
      }
      headerLines.push(trimmed);
      if (headerLines.length >= 2) break;
    }
    if (headerLines.length > 0) {
      const candidate = cleanHeaderTitle(headerLines.join(" — "));
      if (candidate.length > 0) detectedTitle = candidate;
    }
  }

  let sourceTuning: TuningSpec | null =
    options.tuning ??
    (options.tuningPreset ? resolveTuningPreset(options.tuningPreset, effectiveCapo) : null);

  const combinedMeasures: Measure[] = [];
  let measureNum = 1;

  for (const seg of segments) {
    const segText = seg.lines.join("\n");
    if (seg.kind === "tab") {
      try {
        const tabScore = parseAsciiGuitarTab(segText, {
          title: detectedTitle,
          artist: detectedArtist,
          tuning: sourceTuning,
          capo: effectiveCapo,
        });
        if (!sourceTuning) {
          sourceTuning = tabScore.source_tuning;
        }
        for (const m of tabScore.measures) {
          combinedMeasures.push({
            ...m,
            number: measureNum++,
            tempo_bpm: measureNum === 2 ? detectedTempo : null,
          });
        }
      } catch (err) {
        if (!(err instanceof TabParseError)) throw err;
      }
    } else {
      const hasChords = seg.lines.some((line) => parsePositionedChordLine(line) !== null);
      if (!hasChords) continue;
      try {
        const chordRes = parseChordSheetWithWarnings(segText, {
          title: detectedTitle,
          artist: detectedArtist,
          tuning: sourceTuning,
          tuningPreset: options.tuningPreset ?? null,
          capo: effectiveCapo,
        });
        if (!sourceTuning) {
          sourceTuning = chordRes.score.source_tuning;
        }
        for (const m of chordRes.score.measures) {
          combinedMeasures.push({
            ...m,
            number: measureNum++,
            tempo_bpm: measureNum === 2 ? detectedTempo : null,
          });
        }
        for (const w of chordRes.warnings) {
          if (!warnings.includes(w)) warnings.push(w);
        }
      } catch (err) {
        if (!(err instanceof ChordSheetParseError)) throw err;
      }
    }
  }

  if (combinedMeasures.length === 0) {
    throw new TranspositionError(
      "Could not extract any playable measures from the hybrid TAB/chord sheet.",
    );
  }

  return {
    score: {
      title: detectedTitle,
      artist: detectedArtist,
      source_tuning: sourceTuning ?? guitarStandard(effectiveCapo),
      measures: combinedMeasures,
    },
    warnings,
    format: "hybrid",
  };
}
