import type { ChordEvent, Measure, NoteEvent, ScoreIR, TransposeConfig } from "../types/transposer";

const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

const OPEN_MANDOLIN_PCS = new Set([7, 2, 9, 4]);
const OPEN_MAJOR_KEYS = new Set([7, 2, 9, 0]);
const OPEN_MINOR_KEYS = new Set([4, 11, 9, 2]);

const FLAT_MAJOR_KEYS = new Set([5, 10, 3, 8, 1, 6]);
const FLAT_MINOR_KEYS = new Set([2, 7, 0, 5, 10, 3]);

const SHARP_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const FLAT_NAMES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];

const NOTE_NAME_TO_PC: Record<string, number> = {
  C: 0, "B#": 0,
  "C#": 1, Db: 1,
  D: 2,
  "D#": 3, Eb: 3,
  E: 4, Fb: 4,
  F: 5, "E#": 5,
  "F#": 6, Gb: 6,
  G: 7,
  "G#": 8, Ab: 8,
  A: 9,
  "A#": 10, Bb: 10,
  B: 11, Cb: 11,
};

const CHORD_TRANSPOSE_RE = /^([A-G][#b]?)(.*?)(?:\/([A-G][#b]?))?$/;

export type KeyMode = "major" | "minor";

export interface KeyShiftResult {
  score: ScoreIR;
  applied_semitone_shift: number;
  detected_key_before: string | null;
  effective_key_after: string | null;
  warnings: string[];
}

function mod12(n: number): number {
  return ((n % 12) + 12) % 12;
}

function preferFlats(tonicPc: number, mode: KeyMode): boolean {
  return mode === "major" ? FLAT_MAJOR_KEYS.has(tonicPc) : FLAT_MINOR_KEYS.has(tonicPc);
}

function formatKeyName(tonicPc: number, mode: KeyMode): string {
  const names = preferFlats(tonicPc, mode) ? FLAT_NAMES : SHARP_NAMES;
  return `${names[mod12(tonicPc)]} ${mode}`;
}

function roll12(arr: readonly number[], shift: number): number[] {
  const out = new Array<number>(12);
  for (let i = 0; i < 12; i++) {
    out[mod12(i + shift)] = arr[i];
  }
  return out;
}

function pearsonCorr(x: readonly number[], y: readonly number[]): number {
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < 12; i++) {
    sumX += x[i];
    sumY += y[i];
  }
  const meanX = sumX / 12;
  const meanY = sumY / 12;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < 12; i++) {
    const dx = x[i] - meanX;
    const dy = y[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const denom = Math.sqrt(denX * denY);
  return denom === 0 ? 0 : num / denom;
}

function buildPcHistogram(score: ScoreIR): number[] {
  const hist = new Array<number>(12).fill(0);
  for (const measure of score.measures) {
    for (const ev of measure.events) {
      if (ev.is_rest) continue;
      for (const note of ev.notes) {
        hist[mod12(note.midi_pitch)] += note.duration_beats;
      }
    }
  }
  return hist;
}

export function detectKey(score: ScoreIR): [number, KeyMode] | null {
  const hist = buildPcHistogram(score);
  const total = hist.reduce((a, b) => a + b, 0);
  if (total <= 0) return null;

  const mean = total / 12;
  const variance = hist.reduce((acc, v) => acc + (v - mean) * (v - mean), 0);
  if (variance === 0) return [0, "major"];

  let bestScore = -Infinity;
  let bestKey: [number, KeyMode] = [0, "major"];

  for (let tonic = 0; tonic < 12; tonic++) {
    const majCorr = pearsonCorr(hist, roll12(MAJOR_PROFILE, tonic));
    if (majCorr > bestScore) {
      bestScore = majCorr;
      bestKey = [tonic, "major"];
    }
    const minCorr = pearsonCorr(hist, roll12(MINOR_PROFILE, tonic));
    if (minCorr > bestScore) {
      bestScore = minCorr;
      bestKey = [tonic, "minor"];
    }
  }
  return bestKey;
}

export function transposeChordSymbol(
  symbol: string | null,
  semitones: number,
  useFlats = false,
): string | null {
  if (symbol === null || semitones === 0) return symbol;
  const cleaned = symbol.trim();
  if (!cleaned) return symbol;

  const m = CHORD_TRANSPOSE_RE.exec(cleaned);
  if (!m) return symbol;

  const [, rootStr, quality, bassStr] = m;
  if (!(rootStr in NOTE_NAME_TO_PC)) return symbol;

  const names = useFlats ? FLAT_NAMES : SHARP_NAMES;
  const newRoot = names[mod12(NOTE_NAME_TO_PC[rootStr] + semitones)];
  if (bassStr && bassStr in NOTE_NAME_TO_PC) {
    const newBass = names[mod12(NOTE_NAME_TO_PC[bassStr] + semitones)];
    return `${newRoot}${quality}/${newBass}`;
  }
  return `${newRoot}${quality}`;
}

function openCourseFriendliness(
  hist: readonly number[],
  detectedKey: [number, KeyMode] | null,
  delta: number,
): number {
  const shifted = roll12(hist, delta);
  let score = 0;
  for (let pc = 0; pc < 12; pc++) {
    const weight = shifted[pc];
    if (weight <= 0) continue;
    score += OPEN_MANDOLIN_PCS.has(pc) ? 3.0 * weight : 1.0 * weight;
  }

  if (detectedKey !== null) {
    const [tonicPc, mode] = detectedKey;
    const shiftedTonic = mod12(tonicPc + delta);
    const isTarget =
      mode === "major" ? OPEN_MAJOR_KEYS.has(shiftedTonic) : OPEN_MINOR_KEYS.has(shiftedTonic);
    if (isTarget) {
      score += 2.0;
    }
  }

  score -= 0.5 * Math.abs(delta);
  return score;
}

export function shiftScoreKey(score: ScoreIR, config: TransposeConfig): KeyShiftResult {
  const hist = buildPcHistogram(score);
  const totalWeight = hist.reduce((a, b) => a + b, 0);
  const detected = detectKey(score);
  const keyBefore = detected ? formatKeyName(detected[0], detected[1]) : null;

  let delta = 0;
  if (config.semitone_shift !== 0) {
    delta = config.semitone_shift;
  } else if (config.auto_open_key && totalWeight > 0) {
    const maxShift = config.max_key_shift_semitones;
    let bestScore = -Infinity;
    let bestDelta = 0;
    for (let d = -maxShift; d <= maxShift; d++) {
      const s = openCourseFriendliness(hist, detected, d);
      if (s > bestScore || (s === bestScore && Math.abs(d) < Math.abs(bestDelta))) {
        bestScore = s;
        bestDelta = d;
      }
    }
    delta = bestDelta;
  }

  if (delta === 0) {
    return {
      score,
      applied_semitone_shift: 0,
      detected_key_before: keyBefore,
      effective_key_after: keyBefore,
      warnings: [],
    };
  }

  let keyAfter: string | null = null;
  let useFlats = false;
  if (detected !== null) {
    const newTonic = mod12(detected[0] + delta);
    const newMode = detected[1];
    keyAfter = formatKeyName(newTonic, newMode);
    useFlats = preferFlats(newTonic, newMode);
  }

  const shiftedMeasures: Measure[] = score.measures.map((measure) => {
    const shiftedEvents: ChordEvent[] = measure.events.map((ev) => {
      const newSymbol = transposeChordSymbol(ev.chord_symbol, delta, useFlats);
      if (ev.is_rest) {
        return { ...ev, chord_symbol: newSymbol };
      }
      const shiftedNotes: NoteEvent[] = ev.notes.map((note) => ({
        ...note,
        midi_pitch: Math.max(0, Math.min(127, note.midi_pitch + delta)),
      }));
      return { ...ev, notes: shiftedNotes, chord_symbol: newSymbol };
    });
    return { ...measure, events: shiftedEvents };
  });

  const sign = delta > 0 ? "+" : "";
  const unit = Math.abs(delta) === 1 ? "semitone" : "semitones";
  const warn =
    keyBefore && keyAfter
      ? `Key shifted by ${sign}${delta} ${unit} (${keyBefore} -> ${keyAfter}) ${
          config.semitone_shift === 0
            ? "for open mandolin courses"
            : "per manual transpose setting"
        }.`
      : `Key shifted by ${sign}${delta} ${unit}.`;

  return {
    score: { ...score, measures: shiftedMeasures },
    applied_semitone_shift: delta,
    detected_key_before: keyBefore,
    effective_key_after: keyAfter,
    warnings: [warn],
  };
}
