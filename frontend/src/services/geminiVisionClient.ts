import type { DetectedMusicFormat, SongEntry } from "../types/transposer";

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

interface PromptOptions {
  scanHint?: string;
  startPage?: number;
  endPage?: number;
  totalPages?: number;
  formatHint?: DetectedMusicFormat | string;
  priorChunkContext?: {
    tempo_bpm?: number | null;
    key_signature?: string | null;
    time_signature_num?: number;
    time_signature_den?: number;
    tuning?: string;
    capo?: number;
  };
}

function buildExtractionPrompt(opts: PromptOptions = {}): string {
  const base = [
    "You are an expert multi-format music sheet, tablature, and chord-chart optical music recognition (OMR) transcriber.",
    "Read the attached PDF or image in strict top-to-bottom reading order and extract the complete guitar/melody part into the compact JSON schema.",
    "",
    "Master 8-Format Extraction Rules (NEVER treat guitar TAB and Chords-over-Lyrics as mutually exclusive):",
    "1. PVG 3-Staff Grand Staff (Piano / Vocal / Guitar): Extract ONLY the Vocal Melody treble staff + Chord Symbols + Lyrics (`m<midi>` with `<chord>` and `<lyric>`). Explicitly IGNORE the Piano Left-Hand bass clef staff, piano right-hand accompaniment chords, and miniature guitar chord diagram boxes.",
    "2. Dual-Staff Guitar Notation + TAB: Read pitches from the 6-string TAB staff (`<string>:<fret>`), rhythm from the stems, and lyrics underneath as ONE unified voice. NEVER duplicate notes across both the treble and TAB staves.",
    "3. Hybrid TAB + Chords-over-Lyrics (e.g., INTRO/SOLO/CODA Riff TAB + VERSE/CHORUS Chords-over-Lyrics): Read every section sequentially from top to bottom. Transcribe TAB blocks as `<string>:<fret>` and Chords-over-Lyrics blocks as `<duration>|<chord>|R|<lyricPhrase>` (the app automatically realizes `<chord>` into guitar MIDI pitches).",
    "4. Chord Grids & Single-Staff Lead Sheets: Expand `%` repeat-measure symbols by repeating the prior bar's chords, respect `2/4`, `3/4` (waltz), `4/4`, and `6/8` time signatures, preserve pickup (anacrusis) bars, and transcribe single-staff melodies as `m<midi>` with chord symbols and lyrics.",
    "5. Chords-over-Lyrics / ChordPro pacing: Pace 4-chord full lyric lines across two 4/4 bars (`2` beats per chord) and 2-chord lines across one 4/4 bar (`2` beats per chord). Default `tempo_bpm` to `80` when no BPM is printed. For spoken/tacet no-chord beats use `N.C.` (e.g. `4|N.C.|R|Spoken intro`). NEVER return empty `measures` when valid chord symbols appear.",
    '6. Always IGNORE chord-diagram grids/boxes at the top or side of the page (`CHORDS`, "Chords: Guitar / Ukulele / Piano", fingering diagrams, `Tuning: EADGBE`) and IGNORE parenthetical performance notes such as `(...sus4)`, `(or Bm)`, `(modulate whole-step up)`, or `(coda riff)`.',
    "",
    "Universal 4-Slot Beat Contract (`<duration>|<chord>|<notes>|<lyric>`):",
    "1. Output `measures` as an array of compact strings (one string per measure, in chronological order starting at measure 1).",
    "2. Transcribe EVERY numbered measure on the page individually in exact bar order—NEVER merge, skip, or summarize repeated riff bars, and include every syllable printed beneath the TAB stems across the entire page.",
    "3. EVERY beat—including 6-string TAB, standard notation, chord-only beats, muted `X` chucks, and rests—MUST use the 4-slot format `<duration>|<chord>|<notes>|<lyric>` separated by semicolons (`;`):",
    "   - `<duration>`: beat length as a decimal number (`1`, `0.5`, `1.5`, `2`, `0.25`, `4`).",
    "   - `<chord>`: chord symbol on that beat (e.g. `G`, `E5`, `Em7`, `C/G`, `N.C.`), or empty between pipes (`||`).",
    "   - `<notes>`: `R` for a rest OR for a chord-only beat realized from `<chord>`; OR comma-separated `<string1to6>:<fret><optTech>` for guitar TAB (string 1 = highest E4, string 6 = lowest E2; use `<string>:X` for muted dead-note rhythmic chucks like `6:X,5:X,4:X`; optional suffix: `h`=hammer_on, `p`=pull_off, `s`=slide, `b`=bend); OR comma-separated `m<midi>` for standard staff / vocal melody notation (sounding MIDI pitch, e.g. `m55,m62`).",
    "   - `<lyric>`: attach ANY word or hyphenated syllable printed beneath that TAB stem or staff note (such as `Is`, `it`, `my`, `i-`, `ma-`, `gi-`, `na-`, `tion`) into this 4th slot; leave empty if no lyric sits under that beat.",
    "   - If a measure changes time signature mid-song (e.g. `3/4` -> `4/4` or `6/8`), prefix that measure string with `ts:<num>/<den>;` (e.g. `ts:4/4;1|G|6:3|...`).",
    '3. Example 6-string TAB with syllable lyrics: "0.5|E5|6:0,5:2|Is;0.5||6:0,5:2|it;0.5||6:0,5:2|my;0.5||6:X,5:X,4:X|"',
    '   Example with techniques: "0.5|Em|6:0,5:2,4:2|;0.5||2:5h|;0.5||2:7p|;0.5||2:5s|;2||R|"',
    '   Example PVG / single-staff melody: "1|G|m67|Some;1||m71|where;2|C|m72|over"',
    '   Example chords-over-lyrics measure: "2|G|R|See him wasted on;2|C|R|the sidewalk in his"',
    "4. Set `tuning` (`standard`, `drop_d`, `dadgad`, or `eb`), `capo` (`0..12`), `time_signature_num`, `time_signature_den`, `tempo_bpm`, `notes_source` (`tab`, `notation`, `mixed` for hybrid TAB + chords, or `chords_only`), and any `warnings`.",
  ];

  if (opts.startPage !== undefined && opts.endPage !== undefined) {
    const ofTotal = opts.totalPages ? ` of ${opts.totalPages}` : "";
    if (opts.startPage === opts.endPage) {
      base.push(
        `Page Range Restriction: Transcribe ONLY Page ${opts.startPage}${ofTotal} of the attached PDF. Ignore all other pages.`,
      );
    } else {
      base.push(
        `Page Range Restriction: Transcribe ONLY Pages ${opts.startPage}–${opts.endPage}${ofTotal} of the attached PDF. Ignore all other pages.`,
      );
    }
  } else if (opts.startPage !== undefined) {
    base.push(`Page Range Restriction: Start transcribing at page ${opts.startPage}.`);
  }

  if (opts.priorChunkContext) {
    const ctx = opts.priorChunkContext;
    const parts: string[] = [];
    if (ctx.tempo_bpm) parts.push(`tempo_bpm=${ctx.tempo_bpm}`);
    if (ctx.key_signature) parts.push(`key_signature=${ctx.key_signature}`);
    if (ctx.time_signature_num && ctx.time_signature_den) {
      parts.push(`time_signature=${ctx.time_signature_num}/${ctx.time_signature_den}`);
    }
    if (ctx.tuning) parts.push(`tuning=${ctx.tuning}`);
    if (typeof ctx.capo === "number") parts.push(`capo=${ctx.capo}`);
    if (parts.length > 0) {
      base.push(
        `Continuity from prior pages (${parts.join(", ")}): Keep locked to this groove unless an explicit meter/tempo change is printed.`,
      );
    }
  }

  if (opts.formatHint) {
    base.push(`Detected Page Format Hint: ${opts.formatHint}`);
  }

  const hint = opts.scanHint?.trim();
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
  startPage?: number;
  endPage?: number;
  totalPages?: number;
  formatHint?: DetectedMusicFormat | string;
  priorChunkContext?: PromptOptions["priorChunkContext"];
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
                text: buildExtractionPrompt({
                  scanHint: params.scanHint,
                  startPage: params.startPage,
                  endPage: params.endPage,
                  totalPages: params.totalPages,
                  formatHint: params.formatHint,
                  priorChunkContext: params.priorChunkContext,
                }),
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

  const isSinglePageChunk =
    params.startPage !== undefined &&
    params.endPage !== undefined &&
    params.startPage === params.endPage;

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
      const truncMsg = isSinglePageChunk
        ? `Page ${params.startPage} hit output token limit; partial bars recovered`
        : `Output reached token limit; recovered the first ${obj.measures.length} complete measures`;
      obj.warnings = [...existingWarnings, truncMsg];
    }
    return parsed;
  } catch {
    // Graceful partial-truncation recovery
    const recovered = recoverTruncatedGeminiJson(rawText);
    if (recovered !== null) {
      if (isSinglePageChunk && candidate?.finishReason === "MAX_TOKENS") {
        const existing = Array.isArray(recovered.warnings)
          ? recovered.warnings.filter((w): w is string => typeof w === "string")
          : [];
        recovered.warnings = [
          `Page ${params.startPage} hit output token limit; partial bars recovered`,
          ...existing,
        ];
      }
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

export interface TranscribeWithGeminiParams extends ExtractWithGeminiParams {
  onChunkProgress?: (chunkStart: number, chunkEnd: number, totalEnd: number) => void;
}

/**
 * High-level Gemini Vision transcription helper.
 * Whenever a PDF page range spans more than 1 page (endPage - startPage + 1 > 1),
 * automatically splits into sequential 1-page chunks ("Page X of Y") passing prior
 * tempo/key/meter/tuning context, concatenating measures continuously and merging warnings.
 */
export async function transcribeWithGemini(
  params: TranscribeWithGeminiParams,
): Promise<unknown> {
  const effectiveStart = params.startPage;
  const effectiveEnd = params.endPage;

  if (
    effectiveStart === undefined ||
    effectiveEnd === undefined ||
    effectiveEnd - effectiveStart + 1 <= 1
  ) {
    return extractScoreWithGemini(params);
  }

  const totalRangePages = effectiveEnd - effectiveStart + 1;
  const combinedMeasures: unknown[] = [];
  const combinedWarnings: string[] = [];
  let baseObj: Record<string, unknown> | null = null;
  let priorChunkContext: PromptOptions["priorChunkContext"];

  for (let p = effectiveStart; p <= effectiveEnd; p += 1) {
    params.onChunkProgress?.(p, p, effectiveEnd);

    const chunkRaw = await extractScoreWithGemini({
      ...params,
      startPage: p,
      endPage: p,
      totalPages: params.totalPages ?? effectiveEnd,
      priorChunkContext,
    });

    if (chunkRaw && typeof chunkRaw === "object") {
      const obj = chunkRaw as Record<string, unknown>;
      if (!baseObj) {
        baseObj = { ...obj };
      }
      if (Array.isArray(obj.measures)) {
        combinedMeasures.push(...obj.measures);
      }
      if (Array.isArray(obj.warnings)) {
        for (const w of obj.warnings) {
          if (typeof w === "string" && w.trim()) {
            const trimmed = w.trim();
            combinedWarnings.push(
              trimmed.startsWith(`Page ${p}`) ? trimmed : `Page ${p}: ${trimmed}`,
            );
          }
        }
      }
      const prevCtx: NonNullable<PromptOptions["priorChunkContext"]> = priorChunkContext ?? {};
      priorChunkContext = {
        tempo_bpm: typeof obj.tempo_bpm === "number" ? obj.tempo_bpm : prevCtx.tempo_bpm,
        key_signature:
          typeof obj.key_signature === "string" ? obj.key_signature : prevCtx.key_signature,
        time_signature_num:
          typeof obj.time_signature_num === "number"
            ? obj.time_signature_num
            : prevCtx.time_signature_num,
        time_signature_den:
          typeof obj.time_signature_den === "number"
            ? obj.time_signature_den
            : prevCtx.time_signature_den,
        tuning: typeof obj.tuning === "string" ? obj.tuning : prevCtx.tuning,
        capo: typeof obj.capo === "number" ? obj.capo : prevCtx.capo,
      };
    }
  }

  if (!baseObj) {
    throw new GeminiVisionError(
      "TRUNCATED_JSON",
      `Failed to transcribe ${totalRangePages}-page PDF across 1-page chunks.`,
    );
  }

  return {
    ...baseObj,
    warnings: combinedWarnings,
    measures: combinedMeasures,
  };
}

const VALID_DETECTED_FORMATS = new Set<DetectedMusicFormat>([
  "ascii_tab",
  "chords_lyrics",
  "chordpro",
  "hybrid",
  "single_staff",
  "pvg_grand_staff",
  "dual_staff_tab",
  "chord_grid",
]);

const GEMINI_TOC_SCHEMA = {
  type: "OBJECT",
  required: ["songs"],
  properties: {
    songs: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        required: ["title", "startPage", "endPage", "detectedFormat"],
        properties: {
          title: { type: "STRING" },
          artist: { type: "STRING", nullable: true },
          startPage: { type: "INTEGER" },
          endPage: { type: "INTEGER" },
          detectedFormat: {
            type: "STRING",
            enum: [
              "ascii_tab",
              "chords_lyrics",
              "chordpro",
              "hybrid",
              "single_staff",
              "pvg_grand_staff",
              "dual_staff_tab",
              "chord_grid",
            ],
          },
        },
      },
    },
  },
} as const;

/**
 * Lightweight Gemini Vision fallback to index song boundaries in image-only / scanned PDFs
 * when pdfjs-dist extracts no embedded text.
 */
export async function indexPdfWithGeminiToc(params: {
  file: File;
  apiKey: string;
  model: GeminiModelId;
  totalPages: number;
  signal?: AbortSignal;
}): Promise<SongEntry[]> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return [];
  }
  const apiKey = params.apiKey.trim();
  if (!apiKey || params.file.size === 0 || params.file.size > MAX_GEMINI_FILE_BYTES) {
    return [];
  }

  const base64Data = await fileToBase64(params.file);
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    params.model,
  )}:generateContent`;

  const response = await fetch(endpoint, {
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
            { inline_data: { mime_type: "application/pdf", data: base64Data } },
            {
              text: [
                `Inspect all ${params.totalPages} pages of this music PDF and list every distinct song (title, artist if shown, startPage, endPage, and detectedFormat).`,
                "Do NOT transcribe any notes — only identify song boundaries and page ranges.",
                "Use detectedFormat from: pvg_grand_staff, dual_staff_tab, single_staff, hybrid, chords_lyrics, chordpro, chord_grid, ascii_tab.",
              ].join("\n"),
            },
          ],
        },
      ],
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: GEMINI_TOC_SCHEMA,
        temperature: 0.1,
        maxOutputTokens: 4096,
        thinkingConfig: { thinkingLevel: "low" },
      },
    }),
  });

  if (!response.ok) return [];
  const body = (await response.json()) as GeminiGenerateContentResponse;
  const rawText =
    body?.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("").trim() ?? "";
  if (!rawText) return [];

  try {
    const parsed = JSON.parse(rawText) as {
      songs?: {
        title?: string;
        artist?: string | null;
        startPage?: number;
        endPage?: number;
        detectedFormat?: string;
      }[];
    };
    if (!Array.isArray(parsed.songs) || parsed.songs.length === 0) return [];

    return parsed.songs.map((s, idx): SongEntry => {
      const sp = Math.max(1, Math.min(params.totalPages, Math.round(Number(s.startPage) || 1)));
      const ep = Math.max(sp, Math.min(params.totalPages, Math.round(Number(s.endPage) || sp)));
      const fmt =
        typeof s.detectedFormat === "string" &&
        VALID_DETECTED_FORMATS.has(s.detectedFormat as DetectedMusicFormat)
          ? (s.detectedFormat as DetectedMusicFormat)
          : "single_staff";
      return {
        id: `pdf-song-${idx + 1}`,
        index: idx,
        title: (s.title || `Song ${idx + 1}`).trim(),
        artist: s.artist ? s.artist.trim() : null,
        startPage: sp,
        endPage: ep,
        rawTextSlice: null,
        detectedFormat: fmt,
      };
    });
  } catch {
    return [];
  }
}
