import {
  fretToMidi,
  guitarDadgad,
  guitarDropD,
  guitarEb,
  guitarStandard,
  TranspositionError,
} from "../engine/models";
import type {
  ChordEvent,
  Measure,
  NoteEvent,
  ScoreIR,
  TechniqueType,
  TuningSpec,
} from "../types/transposer";

const TAB_LINE_RE = /^\s*([A-Ga-g][#b]?[0-9]?)?\s*\|([0-9A-Za-z\-/\\|~^*().\s]+)\|?\s*$/;

export function isAsciiTabLine(line: string): boolean {
  return TAB_LINE_RE.test(line);
}
const CHORD_TOKEN_RE =
  /\b([A-G][#b]?(?:maj7|min7|maj|min|dim|aug|sus[24]?|add[0-9]+|m7|m|7|9|11|13|6|5)?(?:_chop)?(?:\/[A-G][#b]?)?)\b/g;
const CAPO_RE = /\bcapo\s*[:=]?\s*(\d{1,2})\b/i;
const TITLE_RE = /^\s*title\s*:\s*(.+?)\s*$/i;
const ARTIST_RE = /^\s*artist\s*:\s*(.+?)\s*$/i;

export class TabParseError extends TranspositionError {
  constructor(message: string) {
    super(message);
    this.name = "TabParseError";
  }
}

interface ParsedToken {
  startCol: number;
  endCol: number;
  fret: number;
  technique: TechniqueType | null;
  isMuted?: boolean;
}

function detectTuningFromLabels(labels: string[], capo = 0): TuningSpec {
  const norm = labels.map((l) => l.trim().toLowerCase());
  const key = norm.join(",");
  if (key === "e,b,g,d,a,d") return guitarDropD(capo);
  if (key === "d,a,g,d,a,d") return guitarDadgad(capo);
  if (key === "eb,bb,gb,db,ab,eb" || key === "d#,a#,f#,c#,g#,d#") return guitarEb(capo);
  return guitarStandard(capo);
}

function extractChordPositions(line: string): [number, string][] {
  if (!line.trim() || line.includes("|")) return [];
  const matches = Array.from(line.matchAll(CHORD_TOKEN_RE));
  if (matches.length === 0) return [];
  const strippedNoWs = line.replace(/\s+/g, "");
  const matchedChars = matches.reduce((sum, m) => sum + m[1].length, 0);
  if (matchedChars < strippedNoWs.length * 0.8) return [];
  return matches.map((m) => [m.index ?? 0, m[1]]);
}

function extractStringTokens(segment: string): ParsedToken[] {
  const tokens: ParsedToken[] = [];
  let idx = 0;
  let pendingTechnique: TechniqueType | null = null;

  while (idx < segment.length) {
    const ch = segment[idx];
    if (ch >= "0" && ch <= "9") {
      const start = idx;
      while (idx < segment.length && segment[idx] >= "0" && segment[idx] <= "9") {
        idx += 1;
      }
      const fret = Number(segment.slice(start, idx));
      let technique = pendingTechnique;
      pendingTechnique = null;
      if (idx < segment.length && (segment[idx] === "b" || segment[idx] === "B")) {
        technique = "bend";
      }
      tokens.push({ startCol: start, endCol: idx, fret, technique });
      continue;
    }

    if (ch === "x" || ch === "X") {
      tokens.push({
        startCol: idx,
        endCol: idx + 1,
        fret: -1,
        technique: "mute",
        isMuted: true,
      });
      pendingTechnique = null;
      idx += 1;
      continue;
    }

    if (ch === "h" || ch === "H") pendingTechnique = "hammer_on";
    else if (ch === "p" || ch === "P") pendingTechnique = "pull_off";
    else if (ch === "/" || ch === "\\" || ch === "s" || ch === "S") pendingTechnique = "slide";
    else if (ch === "b" || ch === "B") pendingTechnique = "bend";
    else if (ch === "-" || ch === " " || ch === "|") pendingTechnique = null;
    idx += 1;
  }
  return tokens;
}

function splitSystemIntoMeasures(
  bodyLines: string[],
  chordHeader: string | null,
  bodyStartCol: number,
): [string[], [number, string][]][] {
  const maxLen = Math.max(...bodyLines.map((l) => l.length));
  const padded = bodyLines.map((l) => l.padEnd(maxLen, "-"));

  const barCols: number[] = [];
  for (let col = 0; col < maxLen; col++) {
    let pipes = 0;
    for (const line of padded) {
      if (line[col] === "|") pipes += 1;
    }
    if (pipes >= 4) barCols.push(col);
  }

  const boundaries = [-1, ...barCols, maxLen];
  const spans: [number, number][] = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const left = boundaries[i];
    const right = boundaries[i + 1];
    if (right - left > 1) {
      const slices = padded.map((l) => l.slice(left + 1, right));
      const hasContent = slices.some((s) => s.replace(/[\s\-|:]/g, "").length > 0);
      if (hasContent || (left >= 0 && right < maxLen)) {
        spans.push([left + 1, right]);
      }
    }
  }

  const rawChords = chordHeader ? extractChordPositions(chordHeader) : [];
  return spans.map(([start, end]) => {
    const segments = padded.map((l) => l.slice(start, end));
    const localChords: [number, string][] = [];
    for (const [absCol, symbol] of rawChords) {
      const relCol = absCol - bodyStartCol;
      if (relCol >= start - 1 && relCol < end) {
        localChords.push([Math.max(0, relCol - start), symbol]);
      }
    }
    return [segments, localChords];
  });
}

export interface ParseAsciiOptions {
  title?: string;
  artist?: string | null;
  tuning?: TuningSpec | null;
  capo?: number | null;
  timeSignature?: [number, number];
}

export function parseAsciiGuitarTab(
  tabText: string,
  options: ParseAsciiOptions = {},
): ScoreIR {
  if (!tabText || !tabText.trim()) {
    throw new TabParseError("ASCII TAB input is empty.");
  }

  const lines = tabText.split(/\r?\n/);
  let detectedTitle = options.title || "Untitled Guitar TAB";
  let detectedArtist: string | null = options.artist ?? null;
  let detectedCapo = options.capo ?? 0;

  for (const line of lines) {
    if (line.includes("|")) continue;
    const mTitle = TITLE_RE.exec(line);
    if (mTitle && !options.title) detectedTitle = mTitle[1];
    const mArtist = ARTIST_RE.exec(line);
    if (mArtist && detectedArtist === null) detectedArtist = mArtist[1];
    if (options.capo === undefined || options.capo === null) {
      const mCapo = CAPO_RE.exec(line);
      if (mCapo) {
        const parsed = Number(mCapo[1]);
        if (parsed >= 0 && parsed <= 12) detectedCapo = parsed;
      }
    }
  }

  const systems: {
    labels: string[];
    bodies: string[];
    chordHeader: string | null;
    bodyStartCol: number;
  }[] = [];

  let idx = 0;
  while (idx < lines.length) {
    if (TAB_LINE_RE.test(lines[idx])) {
      const block: { line: string; match: RegExpExecArray }[] = [];
      let scan = idx;
      while (scan < lines.length && block.length < 6) {
        const m = TAB_LINE_RE.exec(lines[scan]);
        if (!m) break;
        block.push({ line: lines[scan], match: m });
        scan += 1;
      }
      if (block.length === 6) {
        const labels = block.map((b) => b.match[1] || "");
        const bodies = block.map((b) => b.match[2]);
        const firstPipe = block[0].line.indexOf("|");
        const bodyStartCol = firstPipe >= 0 ? firstPipe + 1 : 0;
        const chordHeader = idx > 0 ? lines[idx - 1] : null;
        systems.push({ labels, bodies, chordHeader, bodyStartCol });
        idx = scan;
        continue;
      }
    }
    idx += 1;
  }

  if (systems.length === 0) {
    throw new TabParseError(
      "No valid 6-string ASCII guitar TAB blocks found. Expected 6 consecutive string lines (e|, B|, G|, D|, A|, E|).",
    );
  }

  const effectiveTuning =
    options.tuning ?? detectTuningFromLabels(systems[0].labels, detectedCapo);
  const timeSig: [number, number] = options.timeSignature ?? [4, 4];
  const measureBeats = timeSig[0] * (4.0 / timeSig[1]);

  const measures: Measure[] = [];
  let measureNum = 1;

  for (const sys of systems) {
    const rawMeasures = splitSystemIntoMeasures(sys.bodies, sys.chordHeader, sys.bodyStartCol);
    for (const [segments, localChords] of rawMeasures) {
      const measureWidth = Math.max(...segments.map((s) => s.length));
      if (measureWidth === 0) continue;

      const eventsByCol = new Map<number, [number, ParsedToken][]>();
      segments.forEach((seg, strIdx0) => {
        const string1Based = strIdx0 + 1;
        for (const tok of extractStringTokens(seg)) {
          const list = eventsByCol.get(tok.startCol) ?? [];
          list.push([string1Based, tok]);
          eventsByCol.set(tok.startCol, list);
        }
      });

      if (eventsByCol.size === 0) {
        measures.push({
          number: measureNum++,
          time_signature: timeSig,
          tempo_bpm: null,
          events: [
            {
              offset_beats: 0,
              duration_beats: measureBeats,
              notes: [],
              is_rest: true,
              chord_symbol: null,
            },
          ],
        });
        continue;
      }

      const sortedCols = Array.from(eventsByCol.keys()).sort((a, b) => a - b);
      const nEvents = sortedCols.length;
      const rawOffsets = sortedCols.map(
        (col) => Math.round((col / Math.max(measureWidth, 1)) * measureBeats * 4) / 4.0,
      );

      const offsets: number[] = [];
      const minStep = Math.min(0.25, measureBeats / Math.max(nEvents, 1));
      for (let i = 0; i < nEvents; i++) {
        let off = rawOffsets[i];
        if (i === 0) {
          offsets.push(Math.max(0, Math.min(off, measureBeats - minStep)));
        } else {
          const prev = offsets[offsets.length - 1];
          if (off <= prev) off = prev + minStep;
          const maxAllowed = measureBeats - minStep * (nEvents - i);
          offsets.push(Math.min(off, maxAllowed));
        }
      }

      const chordByCol = new Map<number, string>();
      for (const [chordCol, symbol] of localChords) {
        let nearest = sortedCols[0];
        let minDist = Math.abs(nearest - chordCol);
        for (const ec of sortedCols) {
          const d = Math.abs(ec - chordCol);
          if (d < minDist) {
            minDist = d;
            nearest = ec;
          }
        }
        if (minDist <= 2 && !chordByCol.has(nearest)) {
          chordByCol.set(nearest, symbol);
        }
      }

      const chordEvents: ChordEvent[] = sortedCols.map((col, i) => {
        const startBeat = offsets[i];
        const endBeat = i + 1 < nEvents ? offsets[i + 1] : measureBeats;
        const duration = Math.max(0.25, Math.round((endBeat - startBeat) * 1000) / 1000);
        const pitchedTokens = eventsByCol
          .get(col)!
          .filter(([, tok]) => !tok.isMuted && tok.fret >= 0);

        if (pitchedTokens.length === 0) {
          // All-X muted rhythmic chuck: preserve exact beat duration as a rest/percussive beat
          return {
            offset_beats: startBeat,
            duration_beats: duration,
            notes: [],
            is_rest: true,
            chord_symbol: chordByCol.get(col) ?? null,
          };
        }

        const notes: NoteEvent[] = pitchedTokens.map(([string1Based, tok]) => ({
          midi_pitch: fretToMidi(effectiveTuning, string1Based, tok.fret),
          duration_beats: duration,
          source_string: string1Based,
          source_fret: tok.fret,
          technique: tok.technique,
        }));

        return {
          offset_beats: startBeat,
          duration_beats: duration,
          notes,
          is_rest: false,
          chord_symbol: chordByCol.get(col) ?? null,
        };
      });

      measures.push({
        number: measureNum++,
        time_signature: timeSig,
        tempo_bpm: null,
        events: chordEvents,
      });
    }
  }

  if (measures.length === 0) {
    throw new TabParseError("ASCII TAB blocks contained no parseable measures.");
  }

  return {
    title: detectedTitle,
    artist: detectedArtist,
    source_tuning: effectiveTuning,
    measures,
  };
}
