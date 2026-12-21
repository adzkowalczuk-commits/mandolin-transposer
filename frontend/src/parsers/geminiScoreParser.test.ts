import { afterEach, describe, expect, it, vi } from "vitest";
import { getSkillPreset } from "../engine/models";
import {
  extractScoreWithGemini,
  GeminiVisionError,
  MAX_GEMINI_FILE_BYTES,
  recoverTruncatedGeminiJson,
  transcribeWithGemini,
} from "../services/geminiVisionClient";
import {
  transposeBatchWithGemini,
  transposePdfWithGemini,
  transposeScoreLocal,
} from "../services/transposerService";
import { chordSymbolToGuitarMidi } from "./chordSheetParser";
import {
  extractGeminiWarnings,
  GeminiScoreParseError,
  parseGeminiScoreJson,
} from "./geminiScoreParser";
import { indexPdfPagesText, stripPrintRunningHeaders } from "./songbookIndexer";

const SAMPLE_COMPACT_TAB_JSON = {
  title: "Brown Eyed Girl",
  tempo_bpm: 148,
  time_signature_num: 4,
  time_signature_den: 4,
  tuning: "standard",
  capo: 2,
  notes_source: "tab",
  warnings: [],
  measures: [
    "1|G|3:4,1:3;0.5||3:5h,1:5;0.5||3:7s,1:7;1|C|5:3,4:2,3:0,2:1;1||R",
    "0.5|D|4:0,3:2,2:3,1:2;0.5||1:5p;1||1:3b;2||R",
  ],
};

const SAMPLE_COMPACT_NOTATION_JSON = {
  title: "Standard Notation Tune",
  tempo_bpm: 112,
  time_signature_num: 3,
  time_signature_den: 4,
  tuning: "standard",
  capo: 0,
  notes_source: "notation",
  warnings: [],
  measures: ["1|G|m55,m59,m62;1||m64;1||R"],
};

const SAMPLE_LEGACY_STRUCTURED_JSON = {
  title: "Legacy Format Tune",
  artist: "Traditional",
  tuning: "standard",
  capo: 0,
  tempo_bpm: 120,
  measures: [
    {
      number: 1,
      time_signature: [4, 4],
      events: [
        {
          offset_beats: 0,
          duration_beats: 2,
          is_rest: false,
          chord_symbol: "G",
          notes: [
            { string_1_to_6: 1, fret: 3, midi_pitch: null, technique: "hammer_on" },
            { string_1_to_6: 3, fret: 0, midi_pitch: null, technique: null },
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

describe("geminiScoreParser.ts (compact & legacy formats)", () => {
  it("parses compact guitar TAB strings with chords, simultaneous notes, h/p/s/b techniques, and rests", () => {
    const score = parseGeminiScoreJson(SAMPLE_COMPACT_TAB_JSON);
    expect(score.title).toBe("Brown Eyed Girl");
    expect(score.source_tuning.capo).toBe(2);
    expect(score.measures).toHaveLength(2);
    expect(score.measures[0].tempo_bpm).toBe(148);
    expect(score.measures[0].time_signature).toEqual([4, 4]);

    const m1 = score.measures[0].events;
    expect(m1).toHaveLength(5);
    // Beat 1: 1|G|3:4,1:3 -> G3(55)+2+4=61, E4(64)+2+3=69
    expect(m1[0].offset_beats).toBe(0);
    expect(m1[0].duration_beats).toBe(1);
    expect(m1[0].chord_symbol).toBe("G");
    expect(m1[0].notes.map((n) => n.midi_pitch)).toEqual([61, 69]);
    // Beat 2: 0.5||3:5h,1:5
    expect(m1[1].offset_beats).toBe(1);
    expect(m1[1].duration_beats).toBe(0.5);
    expect(m1[1].notes[0].technique).toBe("hammer_on");
    // Beat 3: 0.5||3:7s,1:7
    expect(m1[2].offset_beats).toBe(1.5);
    expect(m1[2].notes[0].technique).toBe("slide");
    // Beat 4: 1|C|5:3,4:2,3:0,2:1
    expect(m1[3].offset_beats).toBe(2);
    expect(m1[3].chord_symbol).toBe("C");
    expect(m1[3].notes).toHaveLength(4);
    // Beat 5: 1||R
    expect(m1[4].offset_beats).toBe(3);
    expect(m1[4].is_rest).toBe(true);

    // Measure 2 techniques: pull_off and bend
    const m2 = score.measures[1].events;
    expect(m2[1].notes[0].technique).toBe("pull_off");
    expect(m2[2].notes[0].technique).toBe("bend");

    // Feeds cleanly into local mandolin transposition pipeline
    const transposed = transposeScoreLocal(score, getSkillPreset("intermediate"));
    expect(transposed.ascii_tab).toContain("E|");
    expect(transposed.musicxml).toContain("<staff-lines>4</staff-lines>");
  });

  it("parses compact standard-notation m<midi> fallback strings", () => {
    const score = parseGeminiScoreJson(SAMPLE_COMPACT_NOTATION_JSON);
    expect(score.measures[0].time_signature).toEqual([3, 4]);
    const [ev0, ev1, ev2] = score.measures[0].events;
    expect(ev0.chord_symbol).toBe("G");
    expect(ev0.notes.map((n) => n.midi_pitch)).toEqual([55, 59, 62]);
    expect(ev0.notes[0].source_string).toBeNull();
    expect(ev1.notes.map((n) => n.midi_pitch)).toEqual([64]);
    expect(ev2.is_rest).toBe(true);
  });

  it("retains backwards compatibility with legacy structured measure objects", () => {
    const score = parseGeminiScoreJson(SAMPLE_LEGACY_STRUCTURED_JSON);
    expect(score.title).toBe("Legacy Format Tune");
    expect(score.measures[0].events[0].notes.map((n) => n.midi_pitch)).toEqual([67, 55]);
    expect(score.measures[0].events[1].is_rest).toBe(true);
  });

  it("rejects empty or note-less Gemini JSON payloads", () => {
    expect(() => parseGeminiScoreJson(null)).toThrow(GeminiScoreParseError);
    expect(() => parseGeminiScoreJson({ title: "Empty", measures: [] })).toThrow(
      GeminiScoreParseError,
    );
    expect(() =>
      parseGeminiScoreJson({ title: "Rests Only", measures: ["4||R"] }),
    ).toThrow(GeminiScoreParseError);
  });
});

describe("geminiVisionClient.ts & graceful MAX_TOKENS recovery", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("sends compact schema with maxOutputTokens=65536 and transposes end-to-end", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [{ text: JSON.stringify(SAMPLE_COMPACT_TAB_JSON) }],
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
      scanHint: "Skip vocal staff",
      config: getSkillPreset("beginner"),
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:generateContent",
    );
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("AIzaTestKey123");

    const reqBody = JSON.parse(String(init.body));
    expect(reqBody.generationConfig.maxOutputTokens).toBe(65536);
    expect(reqBody.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low" });
    expect(reqBody.generationConfig.thinkingConfig.thinkingBudget).toBeUndefined();
    expect(reqBody.generationConfig.responseSchema.properties.measures.items.type).toBe("STRING");
    expect(reqBody.contents[0].parts[1].text).toContain("Skip vocal staff");

    expect(res.transposed_score.title).toBe("Brown Eyed Girl");
    expect(res.ascii_tab).toContain("E|");
  });

  it("recovers complete measures when MAX_TOKENS truncates mid-JSON", async () => {
    const truncatedJson =
      '{"title":"Long Song","tempo_bpm":130,"time_signature_num":4,"time_signature_den":4,"tuning":"standard","capo":0,"notes_source":"tab","warnings":[],"measures":["1|G|6:3,3:0,1:3;3||R","2|C|5:3,4:2,2:1;2|D|4:0,3:2,2:3,1:2","1|Em|6:0,5:2,4';

    // Unit test the recovery helper directly
    const salvaged = recoverTruncatedGeminiJson(truncatedJson);
    expect(salvaged).not.toBeNull();
    expect((salvaged!.measures as string[])).toHaveLength(2);
    expect(extractGeminiWarnings(salvaged)[0]).toContain(
      "Output reached token limit; recovered the first 2 complete measures",
    );

    // End-to-end test via mocked fetch returning finishReason=MAX_TOKENS
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: "MAX_TOKENS",
                content: { parts: [{ text: truncatedJson }] },
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    const res = await transposePdfWithGemini({
      file: makeFakePdfFile(),
      apiKey: "ok",
      model: "gemini-helium",
      config: getSkillPreset("intermediate"),
    });

    expect(res.transposed_score.title).toBe("Long Song");
    expect(res.transposed_score.measures).toHaveLength(2);
    expect(res.transposed_score.summary_warnings).toContain(
      "Output reached token limit; recovered the first 2 complete measures",
    );
    expect(res.ascii_tab).toContain(
      "Output reached token limit; recovered the first 2 complete measures",
    );
  });

  it("throws TRUNCATED_JSON when zero complete measures can be recovered, plus 401/429/400/offline/size/abort", async () => {
    const file = makeFakePdfFile();

    // Unrecoverable truncation (zero complete measures)
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: "MAX_TOKENS",
                content: { parts: [{ text: '{"title":"Cut","measures":["1|G|3:4' }] },
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    );
    await expect(
      extractScoreWithGemini({ file, apiKey: "ok", model: "gemini-helium" }),
    ).rejects.toMatchObject({ code: "TRUNCATED_JSON" });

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

    // AbortSignal
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new DOMException("The operation was aborted.", "AbortError")),
    );
    const controller = new AbortController();
    controller.abort();
    await expect(
      extractScoreWithGemini({ file, apiKey: "ok", model: "gemini-helium", signal: controller.signal }),
    ).rejects.toMatchObject({ code: "ABORTED" });

    // Oversized file
    const hugeFile = { name: "huge.pdf", type: "application/pdf", size: MAX_GEMINI_FILE_BYTES + 1 } as File;
    await expect(
      extractScoreWithGemini({ file: hugeFile, apiKey: "ok", model: "gemini-helium" }),
    ).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });

    // Offline
    vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
    await expect(
      extractScoreWithGemini({ file, apiKey: "ok", model: "gemini-helium" }),
    ).rejects.toBeInstanceOf(GeminiVisionError);
  });

  it("sorts multiple screenshots naturally and concatenates measures continuously via transposeBatchWithGemini", async () => {
    const pageResponses = [
      {
        title: "Creep Full Song",
        tempo_bpm: 92,
        time_signature_num: 4,
        time_signature_den: 4,
        tuning: "standard",
        capo: 0,
        notes_source: "tab",
        warnings: ["Page 1 note"],
        measures: ["2|G|6:3,3:0,1:3;2||R", "4|B|5:2,4:4,3:4,2:4"],
      },
      {
        title: "Creep Page 2",
        tempo_bpm: 92,
        time_signature_num: 4,
        time_signature_den: 4,
        tuning: "standard",
        capo: 0,
        notes_source: "tab",
        warnings: [],
        measures: ["4|C|5:3,4:2,3:0,2:1"],
      },
      {
        title: "Creep Page 10",
        tempo_bpm: 92,
        time_signature_num: 4,
        time_signature_den: 4,
        tuning: "standard",
        capo: 0,
        notes_source: "tab",
        warnings: [],
        measures: ["4|Cm|5:3,4:5,3:5,2:4"],
      },
    ];

    let callIdx = 0;
    const fetchMock = vi.fn().mockImplementation(async () => {
      const payload = pageResponses[callIdx++];
      return new Response(
        JSON.stringify({
          candidates: [
            { finishReason: "STOP", content: { parts: [{ text: JSON.stringify(payload) }] } },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    // Deliberately pass files out of natural order: page10, page2, page1
    const files = [
      new File([new Uint8Array([1, 2, 3])], "page10.png", { type: "image/png" }),
      new File([new Uint8Array([1, 2, 3])], "page2.png", { type: "image/png" }),
      new File([new Uint8Array([1, 2, 3])], "page1.png", { type: "image/png" }),
    ];

    const progressLog: string[] = [];
    const res = await transposeBatchWithGemini({
      files,
      apiKey: "AIzaBatchTest",
      model: "gemini-helium",
      config: getSkillPreset("intermediate"),
      onProgress: (p, total, name) => progressLog.push(`${p}/${total}:${name}`),
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    // Natural numeric sort: page1.png -> page2.png -> page10.png
    expect(progressLog).toEqual(["1/3:page1.png", "2/3:page2.png", "3/3:page10.png"]);

    // Verify page context hint was sent to Gemini
    const firstReq = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(firstReq.contents[0].parts[1].text).toContain("Page 1 of 3");

    // Combined score has 2 + 1 + 1 = 4 continuous measures numbered 1..4
    expect(res.transposed_score.title).toBe("Creep Full Song");
    expect(res.transposed_score.measures.map((m) => m.number)).toEqual([1, 2, 3, 4]);
    expect(res.transposed_score.summary_warnings).toContain("Page 1: Page 1 note");
  });

  it("transcribes Chords-over-Lyrics screenshots (notes_source=chords_only with m<midi> chords) cleanly", async () => {
    const chordsOnlyPayload = {
      title: "The Pilgrim, Chapter 33",
      tempo_bpm: 80,
      time_signature_num: 4,
      time_signature_den: 4,
      tuning: "standard",
      capo: 0,
      notes_source: "chords_only",
      warnings: [],
      measures: [
        "2|G|m43,m47,m50,m55;2|G|m43,m47,m50,m55",
        "2|C|m48,m52,m55,m60;2|D|m50,m54,m57,m62",
      ],
    };

    const parsed = parseGeminiScoreJson(chordsOnlyPayload);
    expect(parsed.title).toBe("The Pilgrim, Chapter 33");
    expect(parsed.measures).toHaveLength(2);
    expect(parsed.measures[0].tempo_bpm).toBe(80);
    expect(parsed.measures[0].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["G", 2],
      ["G", 2],
    ]);
    expect(parsed.measures[0].events[0].notes.map((n) => n.midi_pitch)).toEqual([43, 47, 50, 55]);
    expect(parsed.measures[1].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["C", 2],
      ["D", 2],
    ]);

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: { parts: [{ text: JSON.stringify(chordsOnlyPayload) }] },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const screenshot = new File([new Uint8Array([137, 80, 78, 71])], "pilgrim_ug.png", {
      type: "image/png",
    });
    const res = await transposePdfWithGemini({
      file: screenshot,
      apiKey: "AIzaChordsOnlyTest",
      model: "gemini-helium",
      config: getSkillPreset("intermediate"),
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const reqBody = JSON.parse(String(init.body));
    expect(reqBody.generationConfig.responseSchema.properties.notes_source.enum).toContain(
      "chords_only",
    );
    expect(reqBody.contents[0].parts[1].text).toContain("Chords-over-Lyrics");

    expect(res.transposed_score.measures).toHaveLength(2);
    expect(res.transposed_score.measures[0].events.map((e) => e.chord_symbol)).toEqual(["G", "G"]);
    expect(res.transposed_score.measures[1].events.map((e) => e.chord_symbol)).toEqual(["C", "D"]);
    expect(res.ascii_tab).toContain("E|");
    expect(res.musicxml).toContain("<staff-lines>4</staff-lines>");
  });

  it("realizes chord-only R beats with 4th lyric field, supports hybrid TAB + Chords-over-Lyrics, and keeps N.C. as a true rest", () => {
    // 1. chordSymbolToGuitarMidi helper (including slash bass & no-chord tokens)
    expect(chordSymbolToGuitarMidi("G")).toEqual([43, 47, 50, 55]);
    expect(chordSymbolToGuitarMidi("G/F#")[0]).toBe(42);
    expect(chordSymbolToGuitarMidi("A/G#")[0]).toBe(44);
    expect(chordSymbolToGuitarMidi("N.C.")).toEqual([]);
    expect(chordSymbolToGuitarMidi("tacet")).toEqual([]);
    expect(chordSymbolToGuitarMidi("not-a-chord")).toEqual([]);

    // 2. Chord-only beats ("2|G|R|See him wasted on;2|G|R|the sidewalk in his")
    const chordOnlyScore = parseGeminiScoreJson({
      title: "Pilgrim Verse",
      tempo_bpm: 80,
      time_signature_num: 4,
      time_signature_den: 4,
      tuning: "standard",
      capo: 0,
      notes_source: "chords_only",
      warnings: [],
      measures: ["2|G|R|See him wasted on;2|G|R|the sidewalk in his"],
    });
    expect(chordOnlyScore.measures).toHaveLength(1);
    const [b1, b2] = chordOnlyScore.measures[0].events;
    expect(b1.is_rest).toBe(false);
    expect(b1.chord_symbol).toBe("G");
    expect(b1.notes.map((n) => n.midi_pitch)).toEqual([43, 47, 50, 55]);
    expect(b1.lyric).toBe("See him wasted on");
    expect(b1.notes[0].lyric).toBe("See him wasted on");
    expect(b2.is_rest).toBe(false);
    expect(b2.lyric).toBe("the sidewalk in his");

    // 3. Hybrid TAB + Chords-over-Lyrics + N.C. spoken intro rest
    const hybridScore = parseGeminiScoreJson({
      title: "The Pilgrim Hybrid",
      tempo_bpm: 80,
      time_signature_num: 4,
      time_signature_den: 4,
      tuning: "standard",
      capo: 0,
      notes_source: "mixed",
      warnings: [],
      measures: [
        "4|N.C.|R|Spoken intro",
        "1|G|6:3;1||4:0,3:0,2:0,1:3",
        "2|C|R|Wearin' yesterday's;2|G|R|misfortunes",
      ],
    });
    expect(hybridScore.measures).toHaveLength(3);

    // Measure 1: N.C. stays a true rest with lyric preserved
    const m1Ev = hybridScore.measures[0].events[0];
    expect(m1Ev.is_rest).toBe(true);
    expect(m1Ev.notes).toEqual([]);
    expect(m1Ev.chord_symbol).toBe("N.C.");
    expect(m1Ev.lyric).toBe("Spoken intro");

    // Measure 2: TAB measure
    expect(hybridScore.measures[1].events[0].is_rest).toBe(false);
    expect(hybridScore.measures[1].events[0].notes[0].source_string).toBe(6);

    // Measure 3: Realized C & G chord beats with lyrics (zero silent chord bars)
    const [m3Ev0, m3Ev1] = hybridScore.measures[2].events;
    expect(m3Ev0.is_rest).toBe(false);
    expect(m3Ev0.chord_symbol).toBe("C");
    expect(m3Ev0.notes.length).toBeGreaterThanOrEqual(3);
    expect(m3Ev0.lyric).toBe("Wearin' yesterday's");
    expect(m3Ev1.is_rest).toBe(false);
    expect(m3Ev1.chord_symbol).toBe("G");
    expect(m3Ev1.lyric).toBe("misfortunes");

    // End-to-end transposition exports lyrics into MusicXML for alphaTab
    const transposed = transposeScoreLocal(hybridScore, getSkillPreset("intermediate"));
    expect(transposed.musicxml).toContain("<text>Spoken intro</text>");
    expect(transposed.musicxml).toContain("<text>Wearin&apos; yesterday&apos;s</text>");
    expect(transposed.musicxml).toContain("<text>misfortunes</text>");
  });

  it("includes startPage/endPage range and 8-format PVG/Dual-Staff rules in Gemini Vision request", async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      title: "Songbook Track 2",
                      tempo_bpm: 96,
                      time_signature_num: 3,
                      time_signature_den: 4,
                      tuning: "standard",
                      capo: 0,
                      notes_source: "notation",
                      warnings: [],
                      measures: ["1|G|m67|Some;1||m71|where;1|C|m72|over"],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await transposePdfWithGemini({
      file: makeFakePdfFile(128, "Songbook.pdf"),
      apiKey: "AIzaSongbookKey",
      model: "gemini-helium",
      startPage: 4,
      endPage: 6,
      formatHint: "pvg_grand_staff",
      config: getSkillPreset("intermediate"),
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const reqBody = JSON.parse(String(init.body));
    const promptText: string = reqBody.contents[0].parts[1].text;
    expect(promptText).toContain("Page 4 of 6");
    expect(promptText).toContain("Transcribe EVERY numbered measure on the page individually");
    expect(promptText).toContain("pvg_grand_staff");
    expect(promptText).toContain("PVG 3-Staff Grand Staff");
    expect(promptText).toContain("Dual-Staff Guitar Notation + TAB");

    expect(res.transposed_score.title).toBe("Songbook Track 2");
    expect(res.transposed_score.measures[0].time_signature).toEqual([3, 4]);
    expect(res.musicxml).toContain("<text>Some</text>");
  });

  it("preserves TAB syllable lyrics, all-X muted chucks, pickup bars, and mid-song 3/4 -> 4/4 meter changes", () => {
    const score = parseGeminiScoreJson({
      title: "Zombie Rhythm & Meter Test",
      tempo_bpm: 84,
      time_signature_num: 3,
      time_signature_den: 4,
      tuning: "standard",
      capo: 0,
      notes_source: "tab",
      warnings: [],
      measures: [
        // Measure 1: 1.5-beat pickup bar in 3/4 with syllable lyrics
        "0.5|E5|6:0,5:2|Is;0.5||6:0,5:2|it;0.5||6:0,5:2|my",
        // Measure 2: includes an all-X muted chuck (0.5 beats) + hyphenated syllables + stray --
        "0.5|E5|6:0,5:2|i-;0.5||6:X,5:X,4:X|;1||6:0,5:2|ma- --;1||6:0,5:2|gi-",
        // Measure 3: mid-song meter change 3/4 -> 4/4
        "ts:4/4;2|C|5:3,4:2,3:0|na-;2|G|6:3,3:0,1:3|tion",
      ],
    });

    expect(score.measures).toHaveLength(3);

    // Measure 1: 3 syllable beats totaling 1.5 beats (pickup)
    expect(score.measures[0].time_signature).toEqual([3, 4]);
    expect(score.measures[0].events.map((e) => e.notes[0].lyric)).toEqual(["Is", "it", "my"]);
    expect(score.measures[0].events.reduce((s, e) => s + e.duration_beats, 0)).toBe(1.5);

    // Measure 2: all-X muted beat at index 1 preserves its 0.5 beat duration as a rest
    const m2 = score.measures[1].events;
    expect(m2).toHaveLength(4);
    expect(m2[1]).toMatchObject({
      offset_beats: 0.5,
      duration_beats: 0.5,
      is_rest: true,
      notes: [],
    });
    expect(m2.reduce((s, e) => s + e.duration_beats, 0)).toBe(3);

    // Measure 3: time signature switches cleanly to 4/4
    expect(score.measures[2].time_signature).toEqual([4, 4]);

    // MusicXML export: pickup implicit="yes", <lyric> tags preserved, stray -- stripped, <time> change emitted
    const transposed = transposeScoreLocal(score, getSkillPreset("intermediate"));
    expect(transposed.musicxml).toContain(`<measure number="1" implicit="yes">`);
    expect(transposed.musicxml).toContain(`<lyric number="1"><text>Is</text></lyric>`);
    expect(transposed.musicxml).toContain(`<lyric number="1"><text>it</text></lyric>`);
    expect(transposed.musicxml).toContain(`<lyric number="1"><text>my</text></lyric>`);
    expect(transposed.musicxml).toContain(`<lyric number="1"><text>i-</text></lyric>`);
    expect(transposed.musicxml).toContain(`<lyric number="1"><text>ma-</text></lyric>`);
    expect(transposed.musicxml).not.toContain(`--`);
    expect(transposed.musicxml).toContain(
      `<attributes><time><beats>4</beats><beat-type>4</beat-type></time></attributes>`,
    );
  });

  it("splits multi-page PDFs into 1-page chunks preserving continuous bar numbering, lyrics, and MAX_TOKENS page warnings", async () => {
    const chunkPayloads = [
      {
        finishReason: "STOP",
        body: {
          title: "Five Page Official TAB",
          tempo_bpm: 84,
          time_signature_num: 4,
          time_signature_den: 4,
          tuning: "standard",
          capo: 0,
          notes_source: "tab",
          warnings: [],
          measures: ["2|Em|6:0,5:2|An-;2||6:0,5:2|o-", "4|Em|6:0,5:2|ther"],
        },
      },
      {
        finishReason: "STOP",
        body: {
          title: "Five Page Official TAB",
          tempo_bpm: 84,
          time_signature_num: 4,
          time_signature_den: 4,
          tuning: "standard",
          capo: 0,
          notes_source: "tab",
          warnings: [],
          measures: ["4|C|5:3,4:2,3:0|head"],
        },
      },
      {
        finishReason: "MAX_TOKENS",
        body: {
          title: "Five Page Official TAB",
          tempo_bpm: 84,
          time_signature_num: 4,
          time_signature_den: 4,
          tuning: "standard",
          capo: 0,
          notes_source: "tab",
          warnings: [],
          measures: ["4|G|6:3,3:0,1:3|hangs"],
        },
      },
      {
        finishReason: "STOP",
        body: {
          title: "Five Page Official TAB",
          tempo_bpm: 84,
          time_signature_num: 4,
          time_signature_den: 4,
          tuning: "standard",
          capo: 0,
          notes_source: "tab",
          warnings: [],
          measures: ["4|D|4:0,3:2,2:3|low-"],
        },
      },
      {
        finishReason: "STOP",
        body: {
          title: "Five Page Official TAB",
          tempo_bpm: 84,
          time_signature_num: 4,
          time_signature_den: 4,
          tuning: "standard",
          capo: 0,
          notes_source: "tab",
          warnings: [],
          measures: ["4|Em|6:0,5:2|ly"],
        },
      },
    ];

    let idx = 0;
    const fetchMock = vi.fn().mockImplementation(async () => {
      const item = chunkPayloads[idx++];
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: item.finishReason,
              content: { parts: [{ text: JSON.stringify(item.body) }] },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const rawCombined = await transcribeWithGemini({
      file: makeFakePdfFile(256, "Zombie_5p.pdf"),
      apiKey: "AIzaChunkTest",
      model: "gemini-helium",
      startPage: 1,
      endPage: 5,
    });

    // 5 pages -> 5 sequential 1-page chunks: Page 1..5 of 5
    expect(fetchMock).toHaveBeenCalledTimes(5);
    const req1 = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    const req2 = JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body));
    const req5 = JSON.parse(String((fetchMock.mock.calls[4] as [string, RequestInit])[1].body));

    expect(req1.generationConfig.maxOutputTokens).toBe(65536);
    expect(req1.contents[0].parts[1].text).toContain("Page 1 of 5");
    expect(req2.contents[0].parts[1].text).toContain("Page 2 of 5");
    expect(req2.contents[0].parts[1].text).toContain("tempo_bpm=84");
    expect(req2.contents[0].parts[1].text).toContain("time_signature=4/4");
    expect(req5.contents[0].parts[1].text).toContain("Page 5 of 5");

    const score = parseGeminiScoreJson(rawCombined);
    // 2 + 1 + 1 + 1 + 1 = 6 continuous measures numbered 1..6 with lyrics intact across pages
    expect(score.measures.map((m) => m.number)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(score.measures.map((m) => m.events[0].lyric)).toEqual([
      "An-",
      "ther",
      "head",
      "hangs",
      "low-",
      "ly",
    ]);
    expect(extractGeminiWarnings(rawCombined)).toContain(
      "Page 3 hit output token limit; partial bars recovered",
    );
  });

  it("strips Ultimate Guitar browser print-to-PDF running headers so a 5-page TAB stays 1 continuous song", () => {
    const ugPages = [1, 2, 3, 4, 5].map((p) =>
      [
        "21/12/2026, 14:30",
        "Zombie Official Tab by The Cranberries @ Ultimate-Guitar.Com",
        p === 1 ? "Intro:" : `Measure ${p * 12}`,
        "e|---0---0---0---0---|",
        "https://tabs.ultimate-guitar.com/tab/the-cranberries/zombie-official-1934581",
        `${p}/5`,
      ].join("\n"),
    );

    const strippedPage2 = stripPrintRunningHeaders(ugPages[1].split("\n"));
    expect(strippedPage2).toEqual(["Measure 24", "e|---0---0---0---0---|"]);

    const entries = indexPdfPagesText(ugPages, "Zombie Official Tab");
    expect(entries).toHaveLength(1);
    expect(entries[0].startPage).toBe(1);
    expect(entries[0].endPage).toBe(5);
  });
});
