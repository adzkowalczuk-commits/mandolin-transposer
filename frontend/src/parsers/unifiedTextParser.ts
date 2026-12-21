import {
  guitarDadgad,
  guitarDropD,
  guitarEb,
  guitarStandard,
  resolveTuningPreset,
  TranspositionError,
} from "../engine/models";
import type {
  ChordEvent,
  DetectedMusicFormat,
  Measure,
  NoteEvent,
  ScoreIR,
  TuningSpec,
} from "../types/transposer";
import { isAsciiTabLine, parseAsciiGuitarTab, TabParseError } from "./asciiTab";
import {
  ChordSheetParseError,
  chordSymbolToGuitarMidi,
  extractChordsFromLine,
  isValidChordToken,
  parseChordSheetWithWarnings,
  type ParseChordSheetOptions,
} from "./chordSheetParser";

export type TextBlockKind =
  | "TAB_BLOCK"
  | "CHORD_LYRIC_BLOCK"
  | "CHORDPRO_BLOCK"
  | "CHORD_GRID_BLOCK";

export interface ParsedTextBlock {
  kind: TextBlockKind;
  startLine: number;
  endLine: number;
  lines: string[];
}

export interface ParsedUnifiedTextResult {
  score: ScoreIR;
  warnings: string[];
  detectedFormat: DetectedMusicFormat;
  blocks: ParsedTextBlock[];
}

const TITLE_RE = /^\s*(?:title\s*:\s*|\{(?:title|t)\s*:\s*)(.+?)\}?\s*$/i;
const ARTIST_RE = /^\s*(?:artist\s*:\s*|\{(?:artist|subtitle|st|a)\s*:\s*)(.+?)\}?\s*$/i;
const CAPO_RE = /\bcapo(?:\s*[:=]|\s+on)?\s*(\d{1,2})\b/i;
const TEMPO_RE = /\b(?:tempo|bpm)\s*[:=]?\s*(\d{2,3})\b/i;
const TIME_SIG_RE =
  /^\s*(?:(?:time(?:\s*signature)?|meter)\s*[:=]?\s*|\{time\s*:\s*)?(?:(2|3|4)\s*\/\s*(4)|(6)\s*\/\s*(8))\s*\}?\s*$/i;
const TUNING_LINE_RE = /^\s*tuning\s*[:=]?\s*(.+?)\s*$/i;
const INLINE_CHORDPRO_BRACKET_RE = /\[([^\]]+)\]/g;
const NO_CHORD_GRID_RE = /^(?:tacet|n\.?c\.?|no\s+chord)$/i;
const STANDALONE_SECTION_RE =
  /^\s*(?:\[[^\]]+\]|(?:intro|verse|pre-?chorus|chorus|bridge|outro|solo|interlude|refrain|coda|instrumental|tag|ending)(?:\s+\d+)?(?:\s*\([^)]*\))?\s*:?)\s*$/i;

const DEFAULT_BALLAD_TEMPO_BPM = 80;

function parseTimeSigMatch(m: RegExpExecArray): [number, number] {
  if (m[1] && m[2]) return [Number(m[1]), Number(m[2])];
  return [Number(m[3]), Number(m[4])];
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
  return cleaned.replace(/\s+/g, " ").trim();
}

function detectTuningFromHeaderText(text: string, capo: number): TuningSpec | null {
  const norm = text.toLowerCase().replace(/\s+/g, "");
  if (norm.includes("dadgad")) return guitarDadgad(capo);
  if (norm.includes("dropd") || norm.includes("dadgbe")) return guitarDropD(capo);
  if (norm.includes("eb") || norm.includes("halfstep") || norm.includes("d#g#c#f#a#d#")) {
    return guitarEb(capo);
  }
  if (norm.includes("standard") || norm.includes("eadgbe")) return guitarStandard(capo);
  return null;
}

/**
 * Determine whether a line is a bar-per-cell Chord Grid line such as:
 *   `| G / / / | % | C D7 |`
 *   `| G / / | % | C D7 / |`
 * Requires pipe barlines and valid grid cells (chords, `/`, `%`, `N.C.`),
 * and distinguishes true grids from simple single-bar progressions like `| G | Em | C | D |`
 * unless `%`, `/` beat continuations, multi-chord cells, or non-4/4 time signatures are present.
 */
export function isChordGridLine(rawLine: string, timeSig: [number, number] = [4, 4]): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed.includes("|") || isAsciiTabLine(rawLine)) return false;

  // Strip optional repeat markers like (x2) or x2 at the end
  const withoutRepeat = trimmed.replace(/\s*\(?x\d+\)?\s*$/i, "").trim();
  const rawCells = withoutRepeat.split("|").map((c) => c.trim());
  const nonEmptyCells = rawCells.filter((c) => c.length > 0);
  if (nonEmptyCells.length === 0) return false;

  let hasRepeatSign = false;
  let hasBeatSlash = false;
  let hasMultiChordCell = false;
  let validCellCount = 0;

  for (const cell of nonEmptyCells) {
    const tokens = cell.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;

    let cellValid = true;
    let chordsInCell = 0;
    for (const tok of tokens) {
      if (tok === "%") {
        hasRepeatSign = true;
      } else if (tok === "/") {
        hasBeatSlash = true;
      } else if (isValidChordToken(tok) || NO_CHORD_GRID_RE.test(tok)) {
        chordsInCell += 1;
      } else {
        cellValid = false;
        break;
      }
    }
    if (!cellValid) return false;
    if (chordsInCell >= 2) hasMultiChordCell = true;
    validCellCount += 1;
  }

  if (validCellCount === 0) return false;
  return hasRepeatSign || hasBeatSlash || hasMultiChordCell || timeSig[0] !== 4;
}

function isChordProLine(rawLine: string): boolean {
  const matches = Array.from(rawLine.matchAll(INLINE_CHORDPRO_BRACKET_RE));
  if (matches.length === 0) return false;
  return matches.some((m) => {
    const inner = m[1].trim();
    return isValidChordToken(inner) || NO_CHORD_GRID_RE.test(inner);
  });
}

function distributeBarBeats(count: number, beatsPerBar: number): number[] {
  if (count <= 1) return [beatsPerBar];
  if (beatsPerBar === 4) {
    if (count === 2) return [2, 2];
    if (count === 3) return [1, 1, 2];
    if (count === 4) return [1, 1, 1, 1];
  } else if (beatsPerBar === 3) {
    if (count === 2) return [2, 1];
    if (count === 3) return [1, 1, 1];
  } else if (beatsPerBar === 2) {
    if (count === 2) return [1, 1];
  }
  const unit = Math.round((beatsPerBar / count) * 10000) / 10000;
  return Array.from({ length: count }, () => unit);
}

function parseChordGridBlock(
  lines: string[],
  timeSig: [number, number],
  capo: number,
  startMeasureNum: number,
  initialTempo: number | null,
): Measure[] {
  const beatsPerBar = timeSig[0] * (4.0 / timeSig[1]);
  const measures: Measure[] = [];
  let measureNum = startMeasureNum;
  let lastGridEvents: ChordEvent[] | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    let repeatLine = 1;
    const repeatMatch = /\(?x(\d+)\)?\s*$/i.exec(trimmed);
    if (repeatMatch) {
      const r = Number(repeatMatch[1]);
      if (Number.isInteger(r) && r >= 2 && r <= 8) repeatLine = r;
    }
    const cleanLine = trimmed.replace(/\s*\(?x\d+\)?\s*$/i, "").trim();
    const cells = cleanLine
      .split("|")
      .map((c) => c.trim())
      .filter((c) => c.length > 0);

    for (let rep = 0; rep < repeatLine; rep++) {
      for (const cell of cells) {
        const tokens = cell.split(/\s+/).filter(Boolean);
        if (tokens.length === 0) continue;

        // `%` repeat-measure symbol: clone immediately preceding measure's events
        if (tokens.length === 1 && tokens[0] === "%") {
          const clonedEvents: ChordEvent[] = lastGridEvents
            ? lastGridEvents.map((ev) => ({
                ...ev,
                notes: ev.notes.map((n) => ({ ...n })),
              }))
            : [
                {
                  offset_beats: 0,
                  duration_beats: beatsPerBar,
                  notes: [],
                  is_rest: true,
                  chord_symbol: null,
                  lyric: null,
                },
              ];
          measures.push({
            number: measureNum++,
            time_signature: timeSig,
            tempo_bpm: measureNum === 2 ? initialTempo : null,
            events: clonedEvents,
          });
          continue;
        }

        const hasSlashes = tokens.includes("/");
        const events: ChordEvent[] = [];

        if (hasSlashes) {
          // Each token (chord or `/`) represents one rhythmic slot in the bar;
          // consecutive `/` tokens extend the duration of the preceding chord.
          const slotBeats = Math.round((beatsPerBar / tokens.length) * 10000) / 10000;
          interface SlotGroup {
            symbol: string | null;
            isRest: boolean;
            slots: number;
          }
          const groups: SlotGroup[] = [];
          for (const tok of tokens) {
            if (tok === "/") {
              if (groups.length > 0) {
                groups[groups.length - 1].slots += 1;
              } else {
                groups.push({ symbol: null, isRest: true, slots: 1 });
              }
            } else if (NO_CHORD_GRID_RE.test(tok)) {
              groups.push({ symbol: "N.C.", isRest: true, slots: 1 });
            } else {
              groups.push({ symbol: tok, isRest: false, slots: 1 });
            }
          }

          let offset = 0;
          for (const g of groups) {
            const dur = Math.round(g.slots * slotBeats * 10000) / 10000;
            if (g.isRest || !g.symbol) {
              events.push({
                offset_beats: Math.round(offset * 10000) / 10000,
                duration_beats: dur,
                notes: [],
                is_rest: true,
                chord_symbol: g.symbol,
                lyric: null,
              });
            } else {
              const pitches = chordSymbolToGuitarMidi(g.symbol, capo);
              const notes: NoteEvent[] = pitches.map((midi) => ({
                midi_pitch: midi,
                duration_beats: dur,
                source_string: null,
                source_fret: null,
                technique: null,
                lyric: null,
              }));
              events.push({
                offset_beats: Math.round(offset * 10000) / 10000,
                duration_beats: dur,
                notes,
                is_rest: notes.length === 0,
                chord_symbol: g.symbol,
                lyric: null,
              });
            }
            offset += dur;
          }
        } else {
          const durations = distributeBarBeats(tokens.length, beatsPerBar);
          let offset = 0;
          tokens.forEach((tok, idx) => {
            const dur = durations[idx];
            if (NO_CHORD_GRID_RE.test(tok)) {
              events.push({
                offset_beats: Math.round(offset * 10000) / 10000,
                duration_beats: dur,
                notes: [],
                is_rest: true,
                chord_symbol: "N.C.",
                lyric: null,
              });
            } else {
              const pitches = chordSymbolToGuitarMidi(tok, capo);
              const notes: NoteEvent[] = pitches.map((midi) => ({
                midi_pitch: midi,
                duration_beats: dur,
                source_string: null,
                source_fret: null,
                technique: null,
                lyric: null,
              }));
              events.push({
                offset_beats: Math.round(offset * 10000) / 10000,
                duration_beats: dur,
                notes,
                is_rest: notes.length === 0,
                chord_symbol: tok,
                lyric: null,
              });
            }
            offset += dur;
          });
        }

        lastGridEvents = events;
        measures.push({
          number: measureNum++,
          time_signature: timeSig,
          tempo_bpm: measureNum === 2 ? initialTempo : null,
          events,
        });
      }
    }
  }

  return measures;
}

/**
 * Segment a single-song text document into ordered typed blocks:
 * TAB_BLOCK, CHORD_GRID_BLOCK, CHORDPRO_BLOCK, CHORD_LYRIC_BLOCK.
 */
export function segmentTextIntoBlocks(
  lines: string[],
  timeSig: [number, number] = [4, 4],
): ParsedTextBlock[] {
  // 1. Identify all 6-line ASCII TAB blocks first (including immediate chord header line)
  const tabLineMask = new Array<boolean>(lines.length).fill(false);
  const tabBlocks: ParsedTextBlock[] = [];

  let i = 0;
  while (i < lines.length) {
    if (isAsciiTabLine(lines[i])) {
      let scan = i;
      while (scan < lines.length && scan - i < 6 && isAsciiTabLine(lines[scan])) {
        scan += 1;
      }
      if (scan - i === 6) {
        let blockStart = i;
        if (
          i > 0 &&
          !tabLineMask[i - 1] &&
          !isAsciiTabLine(lines[i - 1]) &&
          !isChordGridLine(lines[i - 1], timeSig) &&
          extractChordsFromLine(lines[i - 1]) !== null
        ) {
          blockStart = i - 1;
        }
        for (let k = blockStart; k < scan; k++) tabLineMask[k] = true;
        tabBlocks.push({
          kind: "TAB_BLOCK",
          startLine: blockStart,
          endLine: scan - 1,
          lines: lines.slice(blockStart, scan),
        });
        i = scan;
        continue;
      }
    }
    i += 1;
  }

  // 2. Walk the document top-to-bottom emitting typed blocks in reading order
  const blocks: ParsedTextBlock[] = [];
  let tabCursor = 0;
  let lineIdx = 0;

  while (lineIdx < lines.length) {
    if (tabCursor < tabBlocks.length && lineIdx === tabBlocks[tabCursor].startLine) {
      blocks.push(tabBlocks[tabCursor]);
      lineIdx = tabBlocks[tabCursor].endLine + 1;
      tabCursor += 1;
      continue;
    }

    const line = lines[lineIdx];
    if (isChordGridLine(line, timeSig)) {
      const start = lineIdx;
      const gridLines: string[] = [];
      while (
        lineIdx < lines.length &&
        !tabLineMask[lineIdx] &&
        isChordGridLine(lines[lineIdx], timeSig)
      ) {
        gridLines.push(lines[lineIdx]);
        lineIdx += 1;
      }
      blocks.push({
        kind: "CHORD_GRID_BLOCK",
        startLine: start,
        endLine: lineIdx - 1,
        lines: gridLines,
      });
      continue;
    }

    if (isChordProLine(line)) {
      const start = lineIdx;
      const cpLines: string[] = [];
      while (
        lineIdx < lines.length &&
        !tabLineMask[lineIdx] &&
        !isChordGridLine(lines[lineIdx], timeSig) &&
        (isChordProLine(lines[lineIdx]) ||
          !lines[lineIdx].trim() ||
          STANDALONE_SECTION_RE.test(lines[lineIdx].trim()))
      ) {
        cpLines.push(lines[lineIdx]);
        lineIdx += 1;
      }
      blocks.push({
        kind: "CHORDPRO_BLOCK",
        startLine: start,
        endLine: lineIdx - 1,
        lines: cpLines,
      });
      continue;
    }

    // Collect contiguous non-TAB, non-grid, non-ChordPro lines as a candidate CHORD_LYRIC_BLOCK
    const start = lineIdx;
    const textLines: string[] = [];
    while (
      lineIdx < lines.length &&
      !tabLineMask[lineIdx] &&
      !isChordGridLine(lines[lineIdx], timeSig) &&
      !isChordProLine(lines[lineIdx])
    ) {
      textLines.push(lines[lineIdx]);
      lineIdx += 1;
    }
    const hasChords = textLines.some((l) => extractChordsFromLine(l) !== null);
    if (hasChords) {
      blocks.push({
        kind: "CHORD_LYRIC_BLOCK",
        startLine: start,
        endLine: lineIdx - 1,
        lines: textLines,
      });
    }
  }

  return blocks;
}

/**
 * Block-based unified parser for any single-song text input (pure ASCII TAB,
 * Chords-over-Lyrics, ChordPro, Chord Grids, or hybrid combinations).
 */
export function parseUnifiedText(
  text: string,
  options: ParseChordSheetOptions = {},
): ParsedUnifiedTextResult {
  if (!text || !text.trim()) {
    throw new TranspositionError("Input text is empty.");
  }

  const lines = text.split(/\r?\n/);

  // 1. Extract document-level metadata (title, artist, tempo, capo, time signature, tuning)
  let detectedTitle = options.title || "";
  let hasExplicitTitle = Boolean(options.title);
  let detectedArtist: string | null = options.artist ?? null;
  let detectedTempo = DEFAULT_BALLAD_TEMPO_BPM;
  let detectedTimeSig: [number, number] = [4, 4];
  let headerTuning: TuningSpec | null = null;
  const uiCapo = options.capo ?? 0;
  let effectiveCapo = uiCapo;
  const warnings: string[] = [];

  for (const line of lines) {
    if (isAsciiTabLine(line)) continue;
    const trimmed = line.trim();
    const mTitle = TITLE_RE.exec(trimmed);
    if (mTitle && !options.title) {
      detectedTitle = cleanHeaderTitle(mTitle[1]);
      hasExplicitTitle = true;
    }
    const mArtist = ARTIST_RE.exec(trimmed);
    if (mArtist && detectedArtist === null) {
      detectedArtist = mArtist[1].trim();
    }
    const mTempo = TEMPO_RE.exec(trimmed);
    if (mTempo) {
      const bpm = Number(mTempo[1]);
      if (bpm >= 30 && bpm <= 300) detectedTempo = bpm;
    }
    const mTs = TIME_SIG_RE.exec(trimmed);
    if (mTs) {
      detectedTimeSig = parseTimeSigMatch(mTs);
    }
    if (uiCapo === 0) {
      const mCapo = CAPO_RE.exec(trimmed);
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
    const mTuning = TUNING_LINE_RE.exec(trimmed);
    if (mTuning && !headerTuning) {
      headerTuning = detectTuningFromHeaderText(mTuning[1], effectiveCapo);
    }
  }

  // Fallback top-header title extraction when no explicit Title: directive is present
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
        isChordGridLine(line, detectedTimeSig) ||
        isChordProLine(line) ||
        STANDALONE_SECTION_RE.test(trimmed) ||
        TITLE_RE.test(trimmed) ||
        ARTIST_RE.test(trimmed) ||
        CAPO_RE.test(trimmed) ||
        TEMPO_RE.test(trimmed) ||
        TIME_SIG_RE.test(trimmed) ||
        TUNING_LINE_RE.test(trimmed) ||
        extractChordsFromLine(line) !== null
      ) {
        break;
      }
      headerLines.push(trimmed);
      if (headerLines.length >= 2) break;
    }
    if (headerLines.length > 0) {
      detectedTitle = cleanHeaderTitle(headerLines.join(" — "));
    }
  }

  // 2. Segment document into typed blocks in reading order
  const blocks = segmentTextIntoBlocks(lines, detectedTimeSig);
  if (blocks.length === 0) {
    throw new TranspositionError(
      "Could not find valid 6-string ASCII guitar TAB blocks, Chord Grids, ChordPro [Chord] lines, or recognizable Chords-over-Lyrics sections.",
    );
  }

  const blockKinds = new Set<TextBlockKind>(blocks.map((b) => b.kind));
  let detectedFormat: DetectedMusicFormat;
  if (blockKinds.size > 1) {
    detectedFormat = "hybrid";
  } else if (blockKinds.has("TAB_BLOCK")) {
    detectedFormat = "ascii_tab";
  } else if (blockKinds.has("CHORD_GRID_BLOCK")) {
    detectedFormat = "chord_grid";
  } else if (blockKinds.has("CHORDPRO_BLOCK")) {
    detectedFormat = "chordpro";
  } else {
    detectedFormat = "chords_lyrics";
  }

  if (!detectedTitle) {
    detectedTitle =
      detectedFormat === "ascii_tab" ? "Untitled Guitar TAB" : "Untitled Chord Sheet";
  }

  // Fast path for pure ASCII TAB (preserves exact legacy behavior including Drop D label detection)
  if (detectedFormat === "ascii_tab") {
    const score = parseAsciiGuitarTab(text, {
      title: detectedTitle,
      artist: detectedArtist,
      tuning:
        options.tuning ??
        (options.tuningPreset
          ? resolveTuningPreset(options.tuningPreset, effectiveCapo)
          : headerTuning),
      capo: options.capo ?? (effectiveCapo > 0 ? effectiveCapo : undefined),
      timeSignature: detectedTimeSig,
    });
    return { score, warnings: [], detectedFormat, blocks };
  }

  let sourceTuning: TuningSpec | null =
    options.tuning ??
    (options.tuningPreset
      ? resolveTuningPreset(options.tuningPreset, effectiveCapo)
      : headerTuning);

  const combinedMeasures: Measure[] = [];
  let measureNum = 1;

  for (const block of blocks) {
    const blockText = block.lines.join("\n");
    if (block.kind === "TAB_BLOCK") {
      try {
        const tabScore = parseAsciiGuitarTab(blockText, {
          title: detectedTitle,
          artist: detectedArtist,
          tuning: sourceTuning,
          capo: effectiveCapo,
          timeSignature: detectedTimeSig,
        });
        if (!sourceTuning) sourceTuning = tabScore.source_tuning;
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
    } else if (block.kind === "CHORD_GRID_BLOCK") {
      const gridMeasures = parseChordGridBlock(
        block.lines,
        detectedTimeSig,
        effectiveCapo,
        measureNum,
        measureNum === 1 ? detectedTempo : null,
      );
      combinedMeasures.push(...gridMeasures);
      measureNum += gridMeasures.length;
    } else {
      // CHORDPRO_BLOCK or CHORD_LYRIC_BLOCK
      try {
        const chordRes = parseChordSheetWithWarnings(blockText, {
          title: detectedTitle,
          artist: detectedArtist,
          tuning: sourceTuning,
          tuningPreset: options.tuningPreset ?? null,
          capo: effectiveCapo,
        });
        if (!sourceTuning) sourceTuning = chordRes.score.source_tuning;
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
      "Could not extract any playable measures from the pasted text.",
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
    detectedFormat,
    blocks,
  };
}
