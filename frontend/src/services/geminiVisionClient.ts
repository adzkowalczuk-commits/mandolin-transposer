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
  required: [
    "title",
    "tempo_bpm",
    "time_signature_num",
    "time_signature_den",
    "tuning",
    "capo",
    "notes_source",
    "warnings",
    "measures",
  ],
  properties: {
    title: { type: "STRING" },
    tempo_bpm: { type: "NUMBER", nullable: true },
    time_signature_num: { type: "INTEGER" },
    time_signature_den: { type: "INTEGER" },
    tuning: {
      type: "STRING",
      enum: ["standard", "drop_d", "dadgad", "eb"],
    },
    capo: { type: "INTEGER" },
    notes_source: {
      type: "STRING",
      enum: ["tab", "notation", "mixed", "chords_only"],
    },
    warnings: {
      type: "ARRAY",
      items: { type: "STRING" },
    },
    measures: {
      type: "ARRAY",
      items: { type: "STRING" },
    },
  },
} as const;

function buildExtractionPrompt(scanHint?: string): string {
  const base = [
    "You are an expert guitar sheet-music, tablature, and chord-chart optical music recognition (OMR) transcriber.",
    "Read the ENTIRE attached PDF or image automatically in strict top-to-bottom reading order across all pages and extract the complete guitar part into the compact JSON schema.",
    "",
    "Hybrid & Layout Rules (NEVER treat guitar TAB and Chords-over-Lyrics as mutually exclusive):",
    "1. Read every section of the document in strict top-to-bottom order across all pages without requiring a user hint.",
    '2. Completely IGNORE chord-diagram grids/boxes at the top or side of the page (`CHORDS`, "Chords: Guitar / Ukulele / Piano", fingering diagrams, `Tuning: EADGBE`) and IGNORE parenthetical performance notes such as `(...sus4)`, `(or Bm)`, `(modulate whole-step up)`, or `(coda riff)`.',
    "3. Whenever a section contains 6-string guitar TAB (such as `INTRO:`, `SOLO:`, or `CODA Riff:`) or standard treble/grand staff notation, transcribe those measures using `<string>:<fret>` (or `m<midi>` for staff notation), skipping vocal melody/lyric staves when a guitar staff exists.",
    "4. Whenever a section contains Chords-over-Lyrics or ChordPro lines (such as `VERSE 1:`, `CHORUS:`, `VERSE 2:`, `BRIDGE:`), transcribe EVERY chord measure in sequence using the 4-field format `<duration>|<chord>|R|<lyricPhrase>` (the app automatically realizes `<chord>` into guitar MIDI pitches):",
    "   - Pace 4-chord full lyric lines across two 4/4 bars (`2` beats per chord) and 2-chord lines across one 4/4 bar (`2` beats per chord). Default `tempo_bpm` to `80` when no BPM is printed.",
    "   - Attach each chord's aligned lyric phrase in the 4th pipe-delimited segment (`<lyricPhrase>`). For spoken/tacet no-chord beats, use `N.C.` as `<chord>` (e.g. `4|N.C.|R|Spoken intro`).",
    "   - NEVER return an empty `measures` array when valid chord symbols appear above lyrics.",
    "",
    "Compact Measure Format Rules:",
    "1. Output `measures` as an array of compact strings (one string per measure, in chronological order starting at measure 1).",
    "2. Each measure string contains semicolon-separated beats in the format `<duration>|<chord>|<notes>` or `<duration>|<chord>|<notes>|<lyric>`:",
    "   - `<duration>`: beat length as a decimal number (`1`, `0.5`, `1.5`, `2`, `0.25`, `4`).",
    "   - `<chord>`: chord symbol on that beat (e.g. `G`, `Em7`, `C/G`, `N.C.`), or leave empty between the pipes (`||`).",
    "   - `<notes>`: `R` for a rest OR for a chord-only beat realized from `<chord>`; OR comma-separated `<string1to6>:<fret><optTech>` for guitar TAB (string 1 = highest E4, string 6 = lowest E2; optional suffix: `h`=hammer_on, `p`=pull_off, `s`=slide, `b`=bend); OR comma-separated `m<midi>` for standard staff notation (sounding guitar MIDI pitch, e.g. `m55,m62`).",
    "   - `<lyric>` (optional 4th field): aligned lyric phrase sung over that beat.",
    '3. Example guitar TAB measure: "1|G|3:4,1:3;0.5||3:5,1:5;0.5||3:7,1:7;1|C|5:3,4:2,3:0,2:1;1||R"',
    '   Example with techniques: "0.5|Em|6:0,5:2,4:2;0.5||2:5h;0.5||2:7p;0.5||2:5s;2||R"',
    '   Example standard-notation fallback: "1|G|m55,m59,m62;1||m64;2||R"',
    '   Example chords-over-lyrics measure: "2|G|R|See him wasted on;2|C|R|the sidewalk in his"',
    "4. Set `tuning` (`standard`, `drop_d`, `dadgad`, or `eb`), `capo` (`0..12`), `time_signature_num`, `time_signature_den`, `tempo_bpm`, `notes_source` (`tab`, `notation`, `mixed` for hybrid TAB + chords, or `chords_only`), and any `warnings`.",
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

/**
 * Attempt to salvage complete compact measure strings from a truncated Gemini JSON payload.
 * Returns null if zero complete measure strings can be recovered.
 */
export function recoverTruncatedGeminiJson(rawText: string): Record<string, unknown> | null {
  const measuresKeyMatch = /"measures"\s*:\s*\[/.exec(rawText);
  if (!measuresKeyMatch) return null;

  const startIdx = measuresKeyMatch.index + measuresKeyMatch[0].length;
  const recoveredMeasures: string[] = [];

  // Scan JSON string literals inside the measures array until we hit end-of-array or truncation
  let i = startIdx;
  const len = rawText.length;
  while (i < len) {
    // Skip whitespace and commas
    while (i < len && /[\s,]/.test(rawText[i])) i += 1;
    if (i >= len || rawText[i] === "]") break;
    if (rawText[i] !== '"') break;

    const strStart = i;
    i += 1;
    let escaped = false;
    let closed = false;
    while (i < len) {
      const ch = rawText[i];
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        closed = true;
        i += 1;
        break;
      }
      i += 1;
    }

    if (!closed) break; // Truncated mid-string; stop and keep all prior complete measures

    const literal = rawText.slice(strStart, i);
    try {
      const decoded = JSON.parse(literal);
      if (typeof decoded === "string" && decoded.trim()) {
        recoveredMeasures.push(decoded);
      }
    } catch {
      break;
    }
  }

  if (recoveredMeasures.length === 0) return null;

  const prefix = rawText.slice(0, measuresKeyMatch.index);
  const extractStr = (key: string): string | undefined => {
    const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(prefix);
    if (!m) return undefined;
    try {
      return JSON.parse(`"${m[1]}"`) as string;
    } catch {
      return m[1];
    }
  };
  const extractNum = (key: string): number | undefined => {
    const m = new RegExp(`"${key}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`).exec(prefix);
    return m ? Number(m[1]) : undefined;
  };

  const warnings: string[] = [
    `Output reached token limit; recovered the first ${recoveredMeasures.length} complete measures`,
  ];

  return {
    title: extractStr("title") ?? "Scanned Guitar Score",
    tempo_bpm: extractNum("tempo_bpm") ?? null,
    time_signature_num: extractNum("time_signature_num") ?? 4,
    time_signature_den: extractNum("time_signature_den") ?? 4,
    tuning: extractStr("tuning") ?? "standard",
    capo: extractNum("capo") ?? 0,
    notes_source: extractStr("notes_source") ?? "tab",
    warnings,
    measures: recoveredMeasures,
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
          maxOutputTokens: 65536,
          thinkingConfig: {
            thinkingLevel: "low",
          },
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
    if (
      candidate?.finishReason === "MAX_TOKENS" &&
      parsed &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { measures?: unknown[] }).measures)
    ) {
      const obj = parsed as { measures: unknown[]; warnings?: unknown[] };
      const existingWarnings = Array.isArray(obj.warnings)
        ? obj.warnings.filter((w): w is string => typeof w === "string")
        : [];
      obj.warnings = [
        ...existingWarnings,
        `Output reached token limit; recovered the first ${obj.measures.length} complete measures`,
      ];
    }
    return parsed;
  } catch {
    // Graceful partial-truncation recovery
    const recovered = recoverTruncatedGeminiJson(rawText);
    if (recovered !== null) {
      return recovered;
    }

    const reason =
      candidate?.finishReason === "MAX_TOKENS"
        ? "Response hit the output token limit before any complete measures were produced."
        : "Response was not valid JSON.";
    throw new GeminiVisionError(
      "TRUNCATED_JSON",
      `Could not parse Gemini score output: ${reason} Try adding a scan hint to transcribe fewer pages at a time.`,
    );
  }
}
