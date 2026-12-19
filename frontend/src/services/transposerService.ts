import {
  resolveTuningPreset,
  SKILL_PRESETS,
  TranspositionError,
} from "../engine/models";
import { overridePlacement, transposeScore } from "../engine/pipeline";
import { exportAsciiMandolin } from "../exporters/asciiMando";
import { exportMusicxmlMandolin } from "../exporters/musicxmlMando";
import { inspectAlphaTabBytes, parseAlphaTabBytes } from "../parsers/alphaTabParser";
import { parseAsciiGuitarTab, TabParseError } from "../parsers/asciiTab";
import {
  ChordSheetParseError,
  parseChordSheetWithWarnings,
} from "../parsers/chordSheetParser";
import {
  extractGeminiWarnings,
  parseGeminiScoreJson,
} from "../parsers/geminiScoreParser";
import { inspectMidiBytes, parseMidiBytes } from "../parsers/midiParser";
import {
  extractScoreWithGemini,
  type GeminiModelId,
} from "./geminiVisionClient";
import type {
  EventOverride,
  InspectResponse,
  Measure,
  ScoreIR,
  SkillPresetInfo,
  TransposeConfig,
  TransposeOverrideResponse,
  TransposeResponse,
  TransposedScore,
  TuningPresetName,
} from "../types/transposer";

const ALPHATAB_EXTS = new Set(["gp3", "gp4", "gp5", "gpx", "gp", "xml", "musicxml", "mxl"]);
const MIDI_EXTS = new Set(["mid", "midi"]);
const ASCII_EXTS = new Set(["txt", "tab"]);

function getExtension(filename: string): string {
  return filename.split(".").pop()?.toLowerCase() ?? "";
}

export function getLocalSkillPresets(): SkillPresetInfo[] {
  return [...SKILL_PRESETS];
}

export function transposeScoreLocal(
  score: ScoreIR,
  config: TransposeConfig,
): TransposeResponse {
  const transposed = transposeScore(score, config);
  return {
    source_score: score,
    transposed_score: transposed,
    ascii_tab: exportAsciiMandolin(transposed),
    musicxml: exportMusicxmlMandolin(transposed),
  };
}

function attachExtraWarnings(
  result: TransposeResponse,
  extraWarnings: string[],
): TransposeResponse {
  if (extraWarnings.length === 0) return result;
  const mergedWarnings = Array.from(
    new Set([...extraWarnings, ...result.transposed_score.summary_warnings]),
  );
  const updatedTransposed = {
    ...result.transposed_score,
    summary_warnings: mergedWarnings,
  };
  return {
    ...result,
    transposed_score: updatedTransposed,
    ascii_tab: exportAsciiMandolin(updatedTransposed),
  };
}

export function transposeAsciiLocal(params: {
  tabText: string;
  title?: string;
  artist?: string;
  tuningPreset?: TuningPresetName;
  capo?: number;
  config: TransposeConfig;
}): TransposeResponse {
  const tuning = params.tuningPreset
    ? resolveTuningPreset(params.tuningPreset, params.capo ?? 0)
    : null;

  try {
    const score = parseAsciiGuitarTab(params.tabText, {
      title: params.title,
      artist: params.artist,
      tuning,
      capo: params.capo,
    });
    return transposeScoreLocal(score, params.config);
  } catch (err) {
    if (!(err instanceof TabParseError)) {
      throw err;
    }
    try {
      const { score, warnings } = parseChordSheetWithWarnings(params.tabText, {
        title: params.title,
        artist: params.artist,
        tuning,
        tuningPreset: params.tuningPreset ?? null,
        capo: params.capo ?? null,
      });
      return attachExtraWarnings(transposeScoreLocal(score, params.config), warnings);
    } catch (chordErr) {
      if (chordErr instanceof ChordSheetParseError) {
        throw new TranspositionError(
          "Could not find valid 6-string ASCII guitar TAB blocks or recognizable chord lines (Chords-over-Lyrics, barred charts, or ChordPro [Chord] brackets).",
        );
      }
      throw chordErr;
    }
  }
}

export async function inspectFileLocal(file: File): Promise<InspectResponse> {
  const ext = getExtension(file.name);
  const bytes = new Uint8Array(await file.arrayBuffer());

  if (ALPHATAB_EXTS.has(ext)) {
    return inspectAlphaTabBytes(bytes, file.name);
  }
  if (MIDI_EXTS.has(ext)) {
    return inspectMidiBytes(bytes, file.name);
  }
  if (ASCII_EXTS.has(ext)) {
    const text = new TextDecoder().decode(bytes);
    let score: ScoreIR;
    let format = "ascii_tab";
    try {
      score = parseAsciiGuitarTab(text);
    } catch (err) {
      if (!(err instanceof TabParseError)) throw err;
      score = parseChordSheetWithWarnings(text).score;
      format = "chord_sheet";
    }
    return {
      filename: file.name,
      format,
      title: score.title,
      artist: score.artist,
      tracks: [
        {
          index: 0,
          name: score.source_tuning.name,
          is_percussion: false,
          string_count: score.source_tuning.open_midi_pitches.length,
          instrument: null,
          capo: score.source_tuning.capo,
          measure_count: score.measures.length,
        },
      ],
    };
  }

  throw new TranspositionError(
    `Unsupported file extension '.${ext}'. Supported: .gp3-.gp, .musicxml, .xml, .mxl, .mid, .midi, .txt, .tab.`,
  );
}

export async function transposeFileLocal(params: {
  file: File;
  trackIndex?: number | null;
  config: TransposeConfig;
  tuningPreset?: TuningPresetName | null;
  capo?: number | null;
}): Promise<TransposeResponse> {
  const ext = getExtension(params.file.name);
  const bytes = new Uint8Array(await params.file.arrayBuffer());
  const tuningOverride = params.tuningPreset
    ? resolveTuningPreset(params.tuningPreset, params.capo ?? 0)
    : null;

  let score: ScoreIR;
  if (ALPHATAB_EXTS.has(ext)) {
    score = parseAlphaTabBytes(bytes, params.file.name, {
      trackIndex: params.trackIndex,
      tuningOverride,
    });
  } else if (MIDI_EXTS.has(ext)) {
    score = parseMidiBytes(bytes, params.file.name, {
      trackIndex: params.trackIndex,
      tuningOverride,
    });
  } else if (ASCII_EXTS.has(ext)) {
    const text = new TextDecoder().decode(bytes);
    try {
      score = parseAsciiGuitarTab(text, {
        tuning: tuningOverride,
        capo: params.capo,
      });
    } catch (err) {
      if (!(err instanceof TabParseError)) throw err;
      const parsed = parseChordSheetWithWarnings(text, {
        tuning: tuningOverride,
        tuningPreset: params.tuningPreset ?? null,
        capo: params.capo ?? null,
      });
      return attachExtraWarnings(transposeScoreLocal(parsed.score, params.config), parsed.warnings);
    }
  } else {
    throw new TranspositionError(`Unsupported file extension '.${ext}'.`);
  }

  return transposeScoreLocal(score, params.config);
}

export function applyOverridesLocal(
  transposedScore: TransposedScore,
  overrides: readonly EventOverride[],
): TransposeOverrideResponse {
  const updated = overridePlacement(transposedScore, overrides);
  return {
    transposed_score: updated,
    ascii_tab: exportAsciiMandolin(updated),
    musicxml: exportMusicxmlMandolin(updated),
  };
}

export async function transposePdfWithGemini(params: {
  file: File;
  apiKey: string;
  model: GeminiModelId;
  scanHint?: string;
  config: TransposeConfig;
  signal?: AbortSignal;
}): Promise<TransposeResponse> {
  return transposeBatchWithGemini({
    files: [params.file],
    apiKey: params.apiKey,
    model: params.model,
    scanHint: params.scanHint,
    config: params.config,
    signal: params.signal,
  });
}

export async function transposeBatchWithGemini(params: {
  files: readonly File[];
  apiKey: string;
  model: GeminiModelId;
  scanHint?: string;
  config: TransposeConfig;
  signal?: AbortSignal;
  onProgress?: (pageIndex: number, totalPages: number, filename: string) => void;
}): Promise<TransposeResponse> {
  if (params.files.length === 0) {
    throw new TranspositionError("No PDF or image files selected for Gemini Vision scanning.");
  }

  const orderedFiles =
    params.files.length > 1
      ? [...params.files].sort((a, b) =>
          a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }),
        )
      : [...params.files];

  const totalPages = orderedFiles.length;
  const combinedMeasures: Measure[] = [];
  const combinedWarnings: string[] = [];
  let title = orderedFiles[0].name.replace(/\.[^.]+$/, "") || "Scanned Guitar Score";
  let artist: string | null = null;
  let sourceTuning = resolveTuningPreset("standard", 0);
  let measureCounter = 1;

  for (let idx = 0; idx < totalPages; idx++) {
    const file = orderedFiles[idx];
    params.onProgress?.(idx + 1, totalPages, file.name);

    const pagePrefix =
      totalPages > 1 ? `Page ${idx + 1} of ${totalPages} (${file.name}).` : "";
    const combinedHint = [pagePrefix, params.scanHint?.trim() ?? ""]
      .filter((s) => s.length > 0)
      .join(" ");

    const rawScore = await extractScoreWithGemini({
      file,
      apiKey: params.apiKey,
      model: params.model,
      scanHint: combinedHint || undefined,
      signal: params.signal,
    });

    const fallbackTitle = file.name.replace(/\.[^.]+$/, "") || "Scanned Guitar Score";
    const pageScore = parseGeminiScoreJson(rawScore, fallbackTitle);
    const pageWarnings = extractGeminiWarnings(rawScore);

    if (idx === 0) {
      title = pageScore.title;
      artist = pageScore.artist;
      sourceTuning = pageScore.source_tuning;
    } else if (!artist && pageScore.artist) {
      artist = pageScore.artist;
    }

    for (const m of pageScore.measures) {
      combinedMeasures.push({
        ...m,
        number: measureCounter++,
        tempo_bpm: measureCounter === 2 ? m.tempo_bpm : null,
      });
    }

    for (const w of pageWarnings) {
      combinedWarnings.push(totalPages > 1 ? `Page ${idx + 1}: ${w}` : w);
    }
  }

  const mergedScore: ScoreIR = {
    title,
    artist,
    source_tuning: sourceTuning,
    measures: combinedMeasures,
  };

  return attachExtraWarnings(transposeScoreLocal(mergedScore, params.config), combinedWarnings);
}

