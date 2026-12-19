export const GEMINI_MODELS = [
  "gemini-helium",
  "gemini-4-neon",
  "gemini-3.5-flash-lite",
] as const;

export type GeminiModelId = (typeof GEMINI_MODELS)[number];

export const DEFAULT_GEMINI_MODEL: GeminiModelId = "gemini-helium";
export const MAX_GEMINI_FILE_BYTES = 18 * 1024 * 1024; // 18 MiB safe inline limit

const GEMINI_API_KEY_STORAGE = "mandolin_transposer_gemini_api_key";
const GEMINI_MODEL_STORAGE = "mandolin_transposer_gemini_model";

const EXT_TO_MIME: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  tif: "image/tiff",
  tiff: "image/tiff",
};

const SUPPORTED_MIME_TYPES = new Set(Object.values(EXT_TO_MIME));

export type GeminiErrorCode =
  | "OFFLINE"
  | "MISSING_API_KEY"
  | "FILE_TOO_LARGE"
  | "UNSUPPORTED_TYPE"
  | "BAD_REQUEST"
  | "INVALID_API_KEY"
  | "RATE_LIMITED"
  | "ABORTED"
  | "TRUNCATED_JSON"
  | "NETWORK_ERROR"
  | "API_ERROR";

export class GeminiVisionError extends Error {
  code: GeminiErrorCode;
  status?: number;

  constructor(code: GeminiErrorCode, message: string, status?: number) {
    super(message);
    this.name = "GeminiVisionError";
    this.code = code;
    this.status = status;
  }
}

export function getSavedGeminiApiKey(): string {
  try {
    return window.localStorage.getItem(GEMINI_API_KEY_STORAGE) ?? "";
  } catch {
    return "";
  }
}

export function saveGeminiApiKey(key: string): string {
  const cleaned = key.trim();
  try {
    if (cleaned) {
      window.localStorage.setItem(GEMINI_API_KEY_STORAGE, cleaned);
    } else {
      window.localStorage.removeItem(GEMINI_API_KEY_STORAGE);
    }
  } catch {
    // Ignore storage quota errors
  }
  return cleaned;
}

export function getSavedGeminiModel(): GeminiModelId {
  try {
    const raw = window.localStorage.getItem(GEMINI_MODEL_STORAGE);
    if (raw && (GEMINI_MODELS as readonly string[]).includes(raw)) {
      return raw as GeminiModelId;
    }
  } catch {
    // Ignore storage errors
  }
  return DEFAULT_GEMINI_MODEL;
}

export function saveGeminiModel(model: GeminiModelId): GeminiModelId {
  try {
    window.localStorage.setItem(GEMINI_MODEL_STORAGE, model);
  } catch {
    // Ignore storage errors
  }
  return model;
}

export function resolveSupportedMimeType(file: File): string {
  if (file.type && SUPPORTED_MIME_TYPES.has(file.type.toLowerCase())) {
    return file.type.toLowerCase();
  }
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  const mapped = EXT_TO_MIME[ext];
  if (!mapped) {
    throw new GeminiVisionError(
      "UNSUPPORTED_TYPE",
      `Unsupported file type '${file.name}'. Please upload a PDF or image (.pdf, .png, .jpg, .webp, .tif).`,
    );
  }
  return mapped;
}

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result;
      if (typeof dataUrl !== "string") {
        reject(new GeminiVisionError("API_ERROR", "Failed to read file as base64 data URL."));
        return;
      }
      const commaIdx = dataUrl.indexOf(",");
      resolve(commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl);
    };
    reader.onerror = () => {
      reject(new GeminiVisionError("API_ERROR", "Browser FileReader failed to read the file."));
    };
    reader.readAsDataURL(file);
  });
}

export const GEMINI_SCORE_RESPONSE_SCHEMA = {
  type: "OBJECT",
  required: ["title", "measures"],
  properties: {
    title: { type: "STRING" },
    artist: { type: "STRING", nullable: true },
    tuning: {
      type: "STRING",
      enum: ["standard", "drop_d", "dadgad", "eb"],
    },
    capo: { type: "INTEGER" },
    tempo_bpm: { type: "NUMBER", nullable: true },
    measures: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        required: ["number", "time_signature", "events"],
        properties: {
          number: { type: "INTEGER" },
          time_signature: {
            type: "ARRAY",
            items: { type: "INTEGER" },
          },
          events: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              required: ["offset_beats", "duration_beats", "is_rest", "notes"],
              properties: {
                offset_beats: { type: "NUMBER" },
                duration_beats: { type: "NUMBER" },
                is_rest: { type: "BOOLEAN" },
                chord_symbol: { type: "STRING", nullable: true },
                notes: {
                  type: "ARRAY",
                  items: {
                    type: "OBJECT",
                    properties: {
                      string_1_to_6: { type: "INTEGER", nullable: true },
                      fret: { type: "INTEGER", nullable: true },
                      midi_pitch: { type: "INTEGER", nullable: true },
                      technique: { type: "STRING", nullable: true },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
} as const;

function buildExtractionPrompt(scanHint?: string): string {
  const base = [
    "You are an expert guitar sheet-music and tablature optical music recognition (OMR) transcriber.",
    "Carefully read the attached PDF or sheet-music image and extract the guitar part into the exact JSON schema.",
    "Rules:",
    "1. If 6-string guitar TAB is present, prioritize exact `string_1_to_6` (1 = highest E4 string, 6 = lowest E2 string) and `fret` (0..24) for every note.",
    "2. If only standard musical notation (treble clef) is present without TAB, provide exact `midi_pitch` (0..127, sounding guitar pitch; note guitar treble clef sounds one octave lower than written) and set `string_1_to_6` and `fret` to null.",
    "3. Include chord symbols (e.g., G, C, D, Em, G7, D/F#) on the beat event where they appear.",
    "4. Detect tuning (`standard`, `drop_d`, `dadgad`, or `eb`), capo fret (`0..12`), tempo_bpm, and each measure's `[numerator, denominator]` time_signature.",
    "5. Keep `offset_beats` (0-based within each measure) and `duration_beats` (> 0) rhythmically accurate in quarter-note beats.",
    "6. For techniques, use only `hammer_on`, `pull_off`, `slide`, `bend`, `mute`, or null.",
  ];
  const hint = scanHint?.trim();
  if (hint) {
    base.push(`User scan hint: ${hint}`);
  }
  return base.join("\n");
}

interface GeminiGenerateContentResponse {
  candidates?: {
    finishReason?: string;
    content?: {
      parts?: { text?: string }[];
    };
  }[];
  error?: {
    message?: string;
    status?: string;
  };
}

export interface ExtractWithGeminiParams {
  file: File;
  apiKey: string;
  model: GeminiModelId;
  scanHint?: string;
  signal?: AbortSignal;
}

export async function extractScoreWithGemini(
  params: ExtractWithGeminiParams,
): Promise<unknown> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    throw new GeminiVisionError(
      "OFFLINE",
      "You are currently offline. Gemini PDF/image scanning requires an internet connection.",
    );
  }

  const apiKey = params.apiKey.trim();
  if (!apiKey) {
    throw new GeminiVisionError(
      "MISSING_API_KEY",
      "Please enter your Gemini API key (free at Google AI Studio) to scan PDFs or images.",
    );
  }

  if (params.file.size === 0) {
    throw new GeminiVisionError("BAD_REQUEST", "Uploaded file is empty.");
  }

  if (params.file.size > MAX_GEMINI_FILE_BYTES) {
    const mb = (params.file.size / (1024 * 1024)).toFixed(1);
    throw new GeminiVisionError(
      "FILE_TOO_LARGE",
      `File is ${mb} MB, which exceeds the 18 MB inline Gemini Vision limit. Try splitting the PDF into fewer pages.`,
    );
  }

  const mimeType = resolveSupportedMimeType(params.file);
  const base64Data = await fileToBase64(params.file);

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    params.model,
  )}:generateContent`;

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      signal: params.signal,
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              {
                inline_data: {
                  mime_type: mimeType,
                  data: base64Data,
                },
              },
              {
                text: buildExtractionPrompt(params.scanHint),
              },
            ],
          },
        ],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: GEMINI_SCORE_RESPONSE_SCHEMA,
          temperature: 0.1,
          maxOutputTokens: 16384,
        },
      }),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new GeminiVisionError("ABORTED", "Gemini PDF scan was cancelled.");
    }
    if (err instanceof Error && err.name === "AbortError") {
      throw new GeminiVisionError("ABORTED", "Gemini PDF scan was cancelled.");
    }
    throw new GeminiVisionError(
      "NETWORK_ERROR",
      `Network error reaching Gemini API: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let body: GeminiGenerateContentResponse | null = null;
  try {
    body = (await response.json()) as GeminiGenerateContentResponse;
  } catch {
    body = null;
  }

  if (!response.ok) {
    const apiMsg = body?.error?.message || `HTTP ${response.status}`;
    if (response.status === 401 || response.status === 403) {
      throw new GeminiVisionError(
        "INVALID_API_KEY",
        `Gemini API authentication failed (${response.status}): ${apiMsg}. Check your API key in Google AI Studio.`,
        response.status,
      );
    }
    if (response.status === 429) {
      throw new GeminiVisionError(
        "RATE_LIMITED",
        `Gemini API rate limit reached (429): ${apiMsg}. Wait a moment or switch to a lighter model.`,
        429,
      );
    }
    if (response.status === 400) {
      throw new GeminiVisionError(
        "BAD_REQUEST",
        `Gemini API rejected the request (400): ${apiMsg}`,
        400,
      );
    }
    throw new GeminiVisionError(
      "API_ERROR",
      `Gemini API error (${response.status}): ${apiMsg}`,
      response.status,
    );
  }

  const candidate = body?.candidates?.[0];
  const rawText = candidate?.content?.parts?.map((p) => p.text ?? "").join("").trim() ?? "";

  if (!rawText) {
    throw new GeminiVisionError(
      "TRUNCATED_JSON",
      "Gemini returned an empty response. Try adding a scan hint or using a clearer scan.",
    );
  }

  try {
    const parsed: unknown = JSON.parse(rawText);
    return parsed;
  } catch {
    const reason =
      candidate?.finishReason === "MAX_TOKENS"
        ? "Response hit the output token limit and was truncated."
        : "Response was not valid JSON.";
    throw new GeminiVisionError(
      "TRUNCATED_JSON",
      `Could not parse Gemini score output: ${reason} Try adding a scan hint to transcribe fewer pages at a time.`,
    );
  }
}
