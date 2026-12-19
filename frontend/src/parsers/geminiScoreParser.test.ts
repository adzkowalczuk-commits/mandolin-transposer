import { afterEach, describe, expect, it, vi } from "vitest";
import { getSkillPreset } from "../engine/models";
import {
  extractScoreWithGemini,
  GeminiVisionError,
  MAX_GEMINI_FILE_BYTES,
} from "../services/geminiVisionClient";
import { transposePdfWithGemini, transposeScoreLocal } from "../services/transposerService";
import { GeminiScoreParseError, parseGeminiScoreJson } from "./geminiScoreParser";

const SAMPLE_GEMINI_TAB_JSON = {
  title: "Brown Eyed Girl",
  artist: "Van Morrison",
  tuning: "standard",
  capo: 2,
  tempo_bpm: 148,
  measures: [
    {
      number: 1,
      time_signature: [4, 4],
      events: [
        {
          offset_beats: 0,
          duration_beats: 1,
          is_rest: false,
          chord_symbol: "G",
          notes: [
            // String 1 (high E4 = 64) + capo 2 + fret 3 = 69 (A4), overriding bogus midi_pitch 10
            { string_1_to_6: 1, fret: 3, midi_pitch: 10, technique: "hammer_on" },
            // String 2 (B3 = 59) + capo 2 + fret 3 = 64 (E4)
            { string_1_to_6: 2, fret: 3, midi_pitch: null, technique: null },
          ],
        },
        {
          offset_beats: 1,
          duration_beats: 1,
          is_rest: false,
          chord_symbol: null,
          notes: [
            // Standard notation fallback (no TAB string/fret)
            { string_1_to_6: null, fret: null, midi_pitch: 67, technique: "unknown_tech" },
          ],
        },
        {
          offset_beats: 2,
          duration_beats: 2,
          is_rest: true,
          chord_symbol: null,
          notes: [],
        },
      ],
    },
  ],
};

function makeFakePdfFile(sizeBytes = 64, name = "Brown Eyed Girl.pdf"): File {
  const bytes = new Uint8Array(sizeBytes);
  bytes.set([0x25, 0x50, 0x44, 0x46]); // %PDF
  return new File([bytes], name, { type: "application/pdf" });
}

describe("geminiScoreParser.ts", () => {
  it("prioritizes guitar TAB string+fret+capo and falls back to midi_pitch", () => {
    const score = parseGeminiScoreJson(SAMPLE_GEMINI_TAB_JSON);
    expect(score.title).toBe("Brown Eyed Girl");
    expect(score.artist).toBe("Van Morrison");
    expect(score.source_tuning.capo).toBe(2);
    expect(score.measures).toHaveLength(1);
    expect(score.measures[0].tempo_bpm).toBe(148);

    const [ev0, ev1, ev2] = score.measures[0].events;
    expect(ev0.chord_symbol).toBe("G");
    expect(ev0.notes[0].midi_pitch).toBe(69); // 64 + 2 + 3
    expect(ev0.notes[0].source_string).toBe(1);
    expect(ev0.notes[0].source_fret).toBe(3);
    expect(ev0.notes[0].technique).toBe("hammer_on");
    expect(ev0.notes[1].midi_pitch).toBe(64); // 59 + 2 + 3

    // Fallback to midi_pitch and sanitize invalid technique
    expect(ev1.notes[0].midi_pitch).toBe(67);
    expect(ev1.notes[0].source_string).toBeNull();
    expect(ev1.notes[0].technique).toBeNull();

    expect(ev2.is_rest).toBe(true);

    // Feeds cleanly into local mandolin transposition pipeline
    const transposed = transposeScoreLocal(score, getSkillPreset("intermediate"));
    expect(transposed.ascii_tab).toContain("E|");
    expect(transposed.musicxml).toContain("<staff-lines>4</staff-lines>");
  });

  it("rejects empty or note-less Gemini JSON payloads", () => {
    expect(() => parseGeminiScoreJson(null)).toThrow(GeminiScoreParseError);
    expect(() => parseGeminiScoreJson({ title: "Empty", measures: [] })).toThrow(
      GeminiScoreParseError,
    );
    expect(() =>
      parseGeminiScoreJson({
        title: "Rests Only",
        measures: [{ number: 1, time_signature: [4, 4], events: [{ offset_beats: 0, duration_beats: 4, is_rest: true, notes: [] }] }],
      }),
    ).toThrow(GeminiScoreParseError);
  });
});

describe("geminiVisionClient.ts & transposePdfWithGemini()", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("calls Gemini v1beta generateContent with x-goog-api-key, responseSchema, and transposes end-to-end", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [{ text: JSON.stringify(SAMPLE_GEMINI_TAB_JSON) }],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const file = makeFakePdfFile();
    const res = await transposePdfWithGemini({
      file,
      apiKey: "AIzaTestKey123",
      model: "gemini-helium",
      scanHint: "Page 1 intro riff",
      config: getSkillPreset("beginner"),
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:generateContent",
    );
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("AIzaTestKey123");

    const reqBody = JSON.parse(String(init.body));
    expect(reqBody.contents[0].parts[0].inline_data.mime_type).toBe("application/pdf");
    expect(reqBody.contents[0].parts[1].text).toContain("Page 1 intro riff");
    expect(reqBody.generationConfig.responseMimeType).toBe("application/json");
    expect(reqBody.generationConfig.responseSchema).toBeDefined();

    expect(res.transposed_score.title).toBe("Brown Eyed Girl");
    expect(res.ascii_tab).toContain("E|");
    expect(res.musicxml).toContain("<score-partwise");
  });

  it("handles 401/403, 429, 400, truncated JSON, oversized files, offline, and AbortSignal", async () => {
    const file = makeFakePdfFile();

    // 401 invalid API key
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { message: "API key not valid" } }), { status: 401 }),
      ),
    );
    await expect(
      extractScoreWithGemini({ file, apiKey: "bad", model: "gemini-helium" }),
    ).rejects.toMatchObject({ code: "INVALID_API_KEY", status: 401 });

    // 429 rate limited
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { message: "Quota exceeded" } }), { status: 429 }),
      ),
    );
    await expect(
      extractScoreWithGemini({ file, apiKey: "ok", model: "gemini-4-neon" }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED", status: 429 });

    // 400 bad request
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { message: "Invalid argument" } }), { status: 400 }),
      ),
    );
    await expect(
      extractScoreWithGemini({ file, apiKey: "ok", model: "gemini-3.5-flash-lite" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", status: 400 });

    // Truncated JSON (MAX_TOKENS)
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            candidates: [
              { finishReason: "MAX_TOKENS", content: { parts: [{ text: '{"title":"Cut' }] } },
            ],
          }),
          { status: 200 },
        ),
      ),
    );
    await expect(
      extractScoreWithGemini({ file, apiKey: "ok", model: "gemini-helium" }),
    ).rejects.toMatchObject({ code: "TRUNCATED_JSON" });

    // AbortSignal cancellation
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new DOMException("The operation was aborted.", "AbortError")),
    );
    const controller = new AbortController();
    controller.abort();
    await expect(
      extractScoreWithGemini({
        file,
        apiKey: "ok",
        model: "gemini-helium",
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "ABORTED" });

    // Oversized file (> 18 MiB)
    const hugeFile = { name: "huge.pdf", type: "application/pdf", size: MAX_GEMINI_FILE_BYTES + 1 } as File;
    await expect(
      extractScoreWithGemini({ file: hugeFile, apiKey: "ok", model: "gemini-helium" }),
    ).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });

    // Offline detection
    vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
    await expect(
      extractScoreWithGemini({ file, apiKey: "ok", model: "gemini-helium" }),
    ).rejects.toBeInstanceOf(GeminiVisionError);
    await expect(
      extractScoreWithGemini({ file, apiKey: "ok", model: "gemini-helium" }),
    ).rejects.toMatchObject({ code: "OFFLINE" });
  });
});
