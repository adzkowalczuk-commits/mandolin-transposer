import type {
  ChordDictionaryEntry,
  EventOverride,
  HealthResponse,
  InspectResponse,
  OMRJobStatusResponse,
  ScoreIR,
  SkillPresetInfo,
  TransposeConfig,
  TransposeOverrideResponse,
  TransposeResponse,
  TransposedScore,
  TuningPresetName,
} from "../types/transposer";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function parseJsonOrThrow<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let detail = `Request failed (${response.status})`;
    try {
      const errBody = (await response.json()) as { detail?: unknown };
      if (typeof errBody.detail === "string") {
        detail = errBody.detail;
      } else if (errBody.detail !== undefined) {
        detail = JSON.stringify(errBody.detail);
      }
    } catch {
      // Fall back to HTTP status text
    }
    throw new ApiError(response.status, detail);
  }
  return (await response.json()) as T;
}

export async function fetchHealth(): Promise<HealthResponse> {
  const res = await fetch("/api/health");
  return parseJsonOrThrow<HealthResponse>(res);
}

export async function fetchSkillPresets(): Promise<SkillPresetInfo[]> {
  const res = await fetch("/api/presets");
  const data = await parseJsonOrThrow<{ presets: SkillPresetInfo[] }>(res);
  return data.presets;
}

export async function fetchChords(): Promise<ChordDictionaryEntry[]> {
  const res = await fetch("/api/chords");
  const data = await parseJsonOrThrow<{ chords: ChordDictionaryEntry[] }>(res);
  return data.chords;
}

export async function inspectScoreFile(file: File): Promise<InspectResponse> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch("/api/inspect", { method: "POST", body: form });
  return parseJsonOrThrow<InspectResponse>(res);
}

export async function transposeAsciiTab(params: {
  tabText: string;
  title?: string;
  artist?: string;
  tuningPreset?: TuningPresetName;
  capo?: number;
  config: TransposeConfig;
}): Promise<TransposeResponse> {
  const res = await fetch("/api/transpose/ascii", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tab_text: params.tabText,
      title: params.title || null,
      artist: params.artist || null,
      tuning_preset: params.tuningPreset ?? null,
      capo: params.capo ?? null,
      config: params.config,
    }),
  });
  return parseJsonOrThrow<TransposeResponse>(res);
}

export async function transposeScoreIR(
  score: ScoreIR,
  config: TransposeConfig,
): Promise<TransposeResponse> {
  const res = await fetch("/api/transpose/score", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ score, config }),
  });
  return parseJsonOrThrow<TransposeResponse>(res);
}

export async function transposeScoreFile(params: {
  file: File;
  trackIndex?: number | null;
  config: TransposeConfig;
  tuningPreset?: TuningPresetName | null;
  capo?: number | null;
}): Promise<TransposeResponse> {
  const form = new FormData();
  form.append("file", params.file);
  if (params.trackIndex !== undefined && params.trackIndex !== null) {
    form.append("track_index", String(params.trackIndex));
  }
  form.append("config_json", JSON.stringify(params.config));
  if (params.tuningPreset) {
    form.append("tuning_preset", params.tuningPreset);
  }
  if (params.capo !== undefined && params.capo !== null) {
    form.append("capo", String(params.capo));
  }
  const res = await fetch("/api/transpose/file", { method: "POST", body: form });
  return parseJsonOrThrow<TransposeResponse>(res);
}

export async function applyFingeringOverrides(
  transposedScore: TransposedScore,
  overrides: EventOverride[],
): Promise<TransposeOverrideResponse> {
  const res = await fetch("/api/transpose/override", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      transposed_score: transposedScore,
      overrides,
    }),
  });
  return parseJsonOrThrow<TransposeOverrideResponse>(res);
}

export async function submitOmrJob(params: {
  file: File;
  config: TransposeConfig;
  title?: string;
}): Promise<OMRJobStatusResponse> {
  const form = new FormData();
  form.append("file", params.file);
  form.append("config_json", JSON.stringify(params.config));
  if (params.title) {
    form.append("title", params.title);
  }
  const res = await fetch("/api/omr/jobs", { method: "POST", body: form });
  return parseJsonOrThrow<OMRJobStatusResponse>(res);
}

export async function fetchOmrJobStatus(jobId: string): Promise<OMRJobStatusResponse> {
  const res = await fetch(`/api/omr/jobs/${encodeURIComponent(jobId)}`);
  return parseJsonOrThrow<OMRJobStatusResponse>(res);
}
