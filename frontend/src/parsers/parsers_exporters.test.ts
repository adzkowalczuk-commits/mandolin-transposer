import { Midi } from "@tonejs/midi";
import { describe, expect, it } from "vitest";
import { getSkillPreset, guitarDropD, TranspositionError } from "../engine/models";
import { transposeScore } from "../engine/pipeline";
import { exportAsciiMandolin } from "../exporters/asciiMando";
import { exportMusicxmlMandolin } from "../exporters/musicxmlMando";
import { transposeAsciiLocal } from "../services/transposerService";
import { inspectAlphaTabBytes, parseAlphaTabBytes } from "./alphaTabParser";
import { parseAsciiGuitarTab, TabParseError } from "./asciiTab";
import {
  extractChordsFromLine,
  parseChordSheet,
  parseChordSheetWithWarnings,
  parseHybridTextWithWarnings,
} from "./chordSheetParser";
import { inspectMidiBytes, MidiParseError, parseMidiBytes } from "./midiParser";
import { indexTextSongbook } from "./songbookIndexer";
import { parseUnifiedText } from "./unifiedTextParser";

const SAMPLE_FOLK_TAB = `Title: Wagon & Wheel <Test>
Artist: Traditional
Capo: 2

   G     D     Em    C
e|-3-----2-----0-----0-|
B|-0-----3-----0-----1-|
G|-0-----2-----0-----0-|
D|-0-----0-----2-----2-|
A|-2-----------2-----3-|
E|-3-----------0-------|
`;

describe("asciiTab.ts", () => {
  it("parses metadata, capo, chords, and double-digit frets", () => {
    const score = parseAsciiGuitarTab(SAMPLE_FOLK_TAB);
    expect(score.title).toBe("Wagon & Wheel <Test>");
    expect(score.artist).toBe("Traditional");
    expect(score.source_tuning.capo).toBe(2);
    expect(score.measures[0].events.map((e) => e.chord_symbol)).toEqual(["G", "D", "Em", "C"]);
    expect(Math.min(...score.measures[0].events[0].notes.map((n) => n.midi_pitch))).toBe(45);

    const dropD = parseAsciiGuitarTab("e|---|\nB|---|\nG|---|\nD|-0-|\nA|-0-|\nD|-0-|\n");
    expect(dropD.source_tuning.open_midi_pitches).toEqual(guitarDropD().open_midi_pitches);

    expect(() => parseAsciiGuitarTab("")).toThrow(TabParseError);
    expect(() => parseAsciiGuitarTab("no tab lines here")).toThrow(TabParseError);
  });
});

describe("asciiMando.ts & musicxmlMando.ts", () => {
  it("renders strictly aligned 4-line ASCII TAB and valid dual-staff MusicXML 4.0", () => {
    const score = parseAsciiGuitarTab(SAMPLE_FOLK_TAB);
    const transposed = transposeScore(score, getSkillPreset("intermediate"));

    const ascii = exportAsciiMandolin(transposed);
    const lines = ascii.split("\n");
    const eIdx = lines.findIndex((l) => l.startsWith("E|"));
    expect(eIdx).toBeGreaterThan(-1);
    const staff = lines.slice(eIdx, eIdx + 4);
    expect(new Set(staff.map((l) => l.length)).size).toBe(1);

    const xml = exportMusicxmlMandolin(transposed);
    expect(xml).toContain(`<score-partwise version="4.0">`);
    expect(xml).toContain(`Wagon &amp; Wheel &lt;Test&gt;`);
    expect(xml).toContain(`<staves>2</staves>`);
    expect(xml).toContain(`<staff-lines>4</staff-lines>`);
    expect(xml).toContain(`<midi-program>26</midi-program>`);
    expect(xml).toContain(`<tuning-step>G</tuning-step><tuning-octave>3</tuning-octave>`);
    expect(xml).toContain(`<tuning-step>E</tuning-step><tuning-octave>5</tuning-octave>`);
    expect(xml).toContain(`<string>4</string><fret>0</fret>`);
  });
});

describe("alphaTabParser.ts", () => {
  it("inspects and parses MusicXML bytes via alphaTab ScoreLoader", () => {
    const source = parseAsciiGuitarTab(SAMPLE_FOLK_TAB);
    const xml = exportMusicxmlMandolin(transposeScore(source));
    const bytes = new TextEncoder().encode(xml);

    const info = inspectAlphaTabBytes(bytes, "wagon.musicxml");
    expect(info.format).toBe("musicxml");
    expect(info.tracks.length).toBeGreaterThanOrEqual(1);
    expect(info.tracks[0].is_percussion).toBe(false);

    const parsed = parseAlphaTabBytes(bytes, "wagon.musicxml");
    expect(parsed.measures.length).toBeGreaterThanOrEqual(1);
    expect(parsed.measures[0].events.length).toBeGreaterThanOrEqual(1);
  });
});

describe("midiParser.ts", () => {
  it("inspects tracks, skips percussion, and parses MIDI notes into ScoreIR", () => {
    const midi = new Midi();
    midi.name = "Porch MIDI";
    const drumTrack = midi.addTrack();
    drumTrack.name = "Drums";
    drumTrack.channel = 9;
    drumTrack.addNote({ midi: 36, ticks: 0, durationTicks: 480 });

    const guitarTrack = midi.addTrack();
    guitarTrack.name = "Acoustic Guitar";
    guitarTrack.channel = 0;
    guitarTrack.addNote({ midi: 43, ticks: 0, durationTicks: 480 });
    guitarTrack.addNote({ midi: 45, ticks: 480, durationTicks: 480 });
    guitarTrack.addNote({ midi: 47, ticks: 960, durationTicks: 480 });
    guitarTrack.addNote({ midi: 50, ticks: 1440, durationTicks: 480 });

    const bytes = midi.toArray();
    const info = inspectMidiBytes(bytes, "porch.mid");
    expect(info.format).toBe("midi");
    expect(info.tracks[0].is_percussion).toBe(true);
    expect(info.tracks[1].is_percussion).toBe(false);

    const parsed = parseMidiBytes(bytes, "porch.mid");
    expect(parsed.measures[0].events.map((e) => e.notes[0].midi_pitch)).toEqual([43, 45, 47, 50]);

    const transposed = transposeScore(parsed, getSkillPreset("beginner"));
    expect(transposed.measures[0].events.map((e) => e.placements[0].midi_pitch)).toEqual([
      55, 57, 59, 62,
    ]);

    expect(() => parseMidiBytes(new Uint8Array(), "empty.mid")).toThrow(MidiParseError);
  });
});

describe("chordSheetParser.ts & automatic text fallback", () => {
  it("distinguishes lyric lines containing 'I' or 'A' from standalone chord lines and detects Capo", () => {
    const sheet = `Title: Acoustic Ballad
Capo 2

[Verse 1]
Maybe I can see
A
The road ahead of me
C      D      G
Walking home tonight
Chorus (To End):
Em7    C/G    Dsus4
`;
    expect(extractChordsFromLine("Maybe I can see")).toBeNull();
    expect(extractChordsFromLine("A")).toEqual(["A"]);
    expect(extractChordsFromLine("[Verse 1]")).toBeNull();
    expect(extractChordsFromLine("Chorus (To End):")).toBeNull();

    const { score, warnings } = parseChordSheetWithWarnings(sheet);
    expect(score.title).toBe("Acoustic Ballad");
    expect(score.source_tuning.capo).toBe(2);
    expect(warnings[0]).toContain("Detected Capo 2");

    // Measure 1: standalone "A" = 4 beats
    expect(score.measures[0].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["A", 4],
    ]);
    // Measure 2: "C D G" = 1, 1, 2 beats
    expect(score.measures[1].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["C", 1],
      ["D", 1],
      ["G", 2],
    ]);
    // Measure 3: "Em7 C/G Dsus4" = 1, 1, 2 beats
    expect(score.measures[2].events.map((e) => e.chord_symbol)).toEqual([
      "Em7",
      "C/G",
      "Dsus4",
    ]);
  });

  it("parses barred chord charts and ChordPro inline brackets", () => {
    const barred = parseChordSheet("| G | Em | C | D |\nG - D - Em - C (x2)\n");
    // Line 1 = 1 bar, Line 2 with (x2) = 2 repeated bars -> 3 measures total
    expect(barred.measures).toHaveLength(3);
    expect(barred.measures[0].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["G", 1],
      ["Em", 1],
      ["C", 1],
      ["D", 1],
    ]);
    expect(barred.measures[1].events.map((e) => e.chord_symbol)).toEqual(["G", "D", "Em", "C"]);
    expect(barred.measures[2].events.map((e) => e.chord_symbol)).toEqual(["G", "D", "Em", "C"]);

    const chordPro = parseChordSheet("[C]They only seem to [D]come and go a[G]way");
    expect(chordPro.measures).toHaveLength(1);
    expect(chordPro.measures[0].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["C", 1],
      ["D", 1],
      ["G", 2],
    ]);
  });

  it("auto-falls back from ASCII TAB to chord sheet in transposeAsciiLocal under beginner and intermediate presets", () => {
    const chordSheet = `Title: Campfire Song
[Chorus]
G     D     Em7    Cmaj7
Singing by the fire tonight
`;
    const beg = transposeAsciiLocal({
      tabText: chordSheet,
      config: getSkillPreset("beginner"),
    });
    expect(beg.transposed_score.title).toBe("Campfire Song");
    expect(beg.ascii_tab).toContain("E|");
    expect(beg.musicxml).toContain("<staff-lines>4</staff-lines>");
    // Beginner simplifies Em7 -> Em, Cmaj7 -> C and keeps frets <= 5
    for (const m of beg.transposed_score.measures) {
      for (const ev of m.events) {
        for (const p of ev.placements) {
          expect(p.fret).toBeLessThanOrEqual(5);
        }
      }
    }

    const inter = transposeAsciiLocal({
      tabText: chordSheet,
      config: getSkillPreset("intermediate"),
    });
    expect(inter.transposed_score.measures[0].events[0].used_dictionary_voicing).toBe(true);
    expect(inter.transposed_score.measures[0].events[0].placements).toHaveLength(4);

    // Pure lyrics with neither TAB nor chords throws clean TranspositionError
    expect(() =>
      transposeAsciiLocal({
        tabText: "Maybe I can see the stars tonight\nNothing but plain lyrics here",
        config: getSkillPreset("intermediate"),
      }),
    ).toThrow(TranspositionError);
  });

  it("handles Oasis Stand By Me: ignores voicing legends, repeats Intro x2, paces 5-chord bars, aligns lyrics, and avoids doubled chord labels", () => {
    const oasisSnippet = `Title: Stand By Me
Artist: Oasis
EADGBE
(Abm7 : x02213)
Intro: G B7 C G D x2

[Verse 1]
G                 B7             C        G         D
Made a meal and threw it up on Sunday, I've got a lot of things to learn
`;

    const score = parseChordSheet(oasisSnippet);
    expect(score.title).toBe("Stand By Me");
    expect(score.measures[0].tempo_bpm).toBe(80);

    // Intro: G B7 C G D x2 -> 2 bars * 2 repeats = 4 measures, plus Verse 5-chord line = 2 measures -> 6 total
    expect(score.measures).toHaveLength(6);

    // Measure 1 starts with G (NOT phantom Abm7 from voicing legend)
    expect(score.measures[0].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["G", 2],
      ["B7", 2],
    ]);
    expect(score.measures[1].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["C", 1],
      ["G", 1],
      ["D", 2],
    ]);
    // Second repeat of Intro
    expect(score.measures[2].events.map((e) => e.chord_symbol)).toEqual(["G", "B7"]);
    expect(score.measures[3].events.map((e) => e.chord_symbol)).toEqual(["C", "G", "D"]);

    // Verse 5-chord line spans 2 bars (8 beats total) with word-aligned lyric slices
    const verseBar1 = score.measures[4].events;
    const verseBar2 = score.measures[5].events;
    const totalVerseBeats = [...verseBar1, ...verseBar2].reduce((s, e) => s + e.duration_beats, 0);
    expect(totalVerseBeats).toBe(8);
    expect(verseBar1[0].lyric).toContain("Made a meal");
    expect(verseBar1[1].lyric).toContain("threw it up");
    expect(verseBar2[0].lyric).toContain("Sunday");
    expect(verseBar2[2].lyric).toContain("learn");

    // End-to-end MusicXML export: verify single non-duplicated chord labels, lyrics, and 80 BPM tempo
    const res = transposeAsciiLocal({
      tabText: oasisSnippet,
      config: getSkillPreset("intermediate"),
    });
    expect(res.musicxml).toContain(`<sound tempo="80"/>`);
    // Root "G" must have empty kind text "" (NOT "G" which caused "GG" in alphaTab)
    expect(res.musicxml).toContain(`<root-step>G</root-step></root><kind text="">major</kind>`);
    // "B7" must have root "B" and kind text "7" (NOT "B7" which caused "BB7")
    expect(res.musicxml).toContain(`<root-step>B</root-step></root><kind text="7">dominant</kind>`);
    expect(res.musicxml).not.toContain(`<kind text="G">`);
    expect(res.musicxml).not.toContain(`<kind text="B7">`);
    // Lyrics emitted in MusicXML for alphaTab
    expect(res.musicxml).toContain(`<lyric number="1"><text>Made a meal`);
  });

  it("splits long whole-bar lyrics across two tied half-duration beats without truncating words", () => {
    const creepSnippet = `Title: Creep Study
G
When you were here before
B
Couldn't look you in the eye
`;
    const res = transposeAsciiLocal({
      tabText: creepSnippet,
      config: getSkillPreset("intermediate"),
    });

    // Both whole-bar lyrics (>22 chars) must split into two tied half-notes each
    expect(res.musicxml).toContain(`<tie type="start"/>`);
    expect(res.musicxml).toContain(`<tie type="stop"/>`);
    expect(res.musicxml).toContain(`<tied type="start"/>`);
    expect(res.musicxml).toContain(`<tied type="stop"/>`);

    // Extract all <lyric><text>...</text></lyric> values and confirm no words were lost
    const lyricTexts = Array.from(
      res.musicxml.matchAll(/<lyric number="1"><text>([^<]+)<\/text><\/lyric>/g),
    ).map((m) => m[1]);

    expect(lyricTexts).toHaveLength(4);
    expect(`${lyricTexts[0]} ${lyricTexts[1]}`).toBe("When you were here before");
    expect(`${lyricTexts[2]} ${lyricTexts[3]}`).toBe("Couldn&apos;t look you in the eye");
    // Each split piece is shorter than the original 25+ char line
    for (const piece of lyricTexts) {
      expect(piece.length).toBeLessThanOrEqual(20);
    }
  });

  it("preserves ChordPro leading lyrics, aligns pickups to 4/4 bars, supports [tacet]/[N.C.] rests, and extracts top header title (Help Me, Rhonda)", () => {
    const rhondaSnippet = `Help Me Rhonda" by the Beach Boys

Verse 1:
Well,[C]since she put me down, [F]I've been going out of my [C]head
I come in late at night and every [F]mornin' I just lay in [C]bed
[Am]Rhonda you look so fine
And I [F]know it wouldn't take much time
For you to [C]help me Rhonda
[tacet]Bau bau bau bau bau Ahhhh
`;

    const score = parseChordSheet(rhondaSnippet);

    // 1. Extracted title from top header line with stray unmatched quote cleaned
    expect(score.title).toBe("Help Me Rhonda by the Beach Boys");
    expect(score.title).not.toBe("Untitled Chord Sheet");

    // 6 lyric lines -> 6 complete 4/4 measures (every measure sums to 4 beats)
    expect(score.measures).toHaveLength(6);
    for (const m of score.measures) {
      const totalBeats = m.events.reduce((sum, ev) => sum + ev.duration_beats, 0);
      expect(totalBeats).toBe(4);
    }

    // Measure 1: short pickup "Well," prepended to [C] on Beat 1
    expect(score.measures[0].events[0].chord_symbol).toBe("C");
    expect(score.measures[0].events[0].offset_beats).toBe(0);
    expect(score.measures[0].events[0].lyric).toBe("Well, since she put me down,");

    // Measure 2: >18 char vocal pickup -> 2-beat rest on beats 1-2, then F (1) + C (1) on beats 3-4
    expect(score.measures[1].events).toHaveLength(3);
    expect(score.measures[1].events[0]).toMatchObject({
      offset_beats: 0,
      duration_beats: 2,
      is_rest: true,
      notes: [],
      chord_symbol: null,
      lyric: "I come in late at night and every",
    });
    expect(score.measures[1].events[1]).toMatchObject({
      offset_beats: 2,
      duration_beats: 1,
      chord_symbol: "F",
    });
    expect(score.measures[1].events[2]).toMatchObject({
      offset_beats: 3,
      duration_beats: 1,
      chord_symbol: "C",
    });

    // Measure 3: [Am]Rhonda you look so fine starts cleanly on Beat 1 of Measure 3
    expect(score.measures[2].number).toBe(3);
    expect(score.measures[2].events[0]).toMatchObject({
      offset_beats: 0,
      duration_beats: 4,
      chord_symbol: "Am",
      lyric: "Rhonda you look so fine",
    });

    // Measure 4 & 5: short pickups "And I" and "For you to" preserved
    expect(score.measures[3].events[0].lyric).toBe("And I know it wouldn't take much time");
    expect(score.measures[4].events[0].lyric).toBe("For you to help me Rhonda");

    // Measure 6: [tacet] parsed as rest with chord_symbol "N.C." and intact lyric
    expect(score.measures[5].events).toHaveLength(1);
    expect(score.measures[5].events[0]).toMatchObject({
      offset_beats: 0,
      duration_beats: 4,
      is_rest: true,
      notes: [],
      chord_symbol: "N.C.",
      lyric: "Bau bau bau bau bau Ahhhh",
    });

    // Also verify standalone N.C. on a chord line and [no chord] directive
    const ncChart = parseChordSheet("G   N.C.   C   D\nSing stop now go\n[no chord]Quiet bar\n");
    expect(ncChart.measures[0].events[1]).toMatchObject({
      is_rest: true,
      notes: [],
      chord_symbol: "N.C.",
      lyric: "stop",
    });
    expect(ncChart.measures[1].events[0]).toMatchObject({
      is_rest: true,
      notes: [],
      chord_symbol: "N.C.",
      lyric: "Quiet bar",
    });

    // End-to-end transposition & MusicXML export
    const res = transposeAsciiLocal({
      tabText: rhondaSnippet,
      config: getSkillPreset("intermediate"),
    });

    expect(res.transposed_score.title).toBe("Help Me Rhonda by the Beach Boys");
    expect(res.musicxml).toContain("Well, since she put me down,");
    expect(res.musicxml).toContain(
      `<rest/><duration>960</duration><voice>1</voice><type>half</type><staff>1</staff><lyric number="1"><text>I come in late at night and every</text></lyric>`,
    );
    expect(res.musicxml).toContain("And I");
    expect(res.musicxml).toContain("For you to");
    expect(res.musicxml).toContain(
      `<rest/><duration>1920</duration><voice>1</voice><type>whole</type><staff>1</staff><lyric number="1"><text>Bau bau bau bau bau Ahhhh</text></lyric>`,
    );
  });

  it("strips Ultimate Guitar parenthetical annotations and paces 4-chord & 3-chord full lyric lines across 2 bars (The Pilgrim)", () => {
    const pilgrimSnippet = `Title: The Pilgrim, Chapter 33
Artist: Kris Kristofferson

[Verse 1]
A (...sus4)    D (or Bm)    E7            A
He's a poet, he's a picker, he's a prophet, he's a pusher
A / G# F# (coda riff)
He's a pilgrim and a preacher, and a problem when he's stoned
(modulate whole-step up)
`;

    // Direct line extraction checks for UG annotations and standalone "/" separator
    expect(extractChordsFromLine("A (...sus4)    D (or Bm)    E7            A")).toEqual([
      "A",
      "D",
      "E7",
      "A",
    ]);
    expect(extractChordsFromLine("A / G# F# (coda riff)")).toEqual(["A", "G#", "F#"]);
    expect(extractChordsFromLine("(modulate whole-step up)")).toBeNull();

    const score = parseChordSheet(pilgrimSnippet);
    expect(score.title).toBe("The Pilgrim, Chapter 33");

    // Line 1 (4 chords + 57-char lyric >= 36) -> 2 bars ([2, 2] + [2, 2] = 8 beats)
    // Line 2 (3 chords + 61-char lyric >= 42) -> 2 bars ([2, 2] + [4] = 8 beats)
    expect(score.measures).toHaveLength(4);

    // First 2 measures: 4-chord full lyric line paced as half notes across 2 bars (8 beats total)
    expect(score.measures[0].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["A", 2],
      ["D", 2],
    ]);
    expect(score.measures[1].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["E7", 2],
      ["A", 2],
    ]);
    const line1Beats = [...score.measures[0].events, ...score.measures[1].events].reduce(
      (s, e) => s + e.duration_beats,
      0,
    );
    expect(line1Beats).toBe(8);

    // Next 2 measures: 3-chord full lyric line paced across 2 bars (8 beats total)
    expect(score.measures[2].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["A", 2],
      ["G#", 2],
    ]);
    expect(score.measures[3].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["F#", 4],
    ]);

    // End-to-end transposition succeeds cleanly with zero manual editing
    const res = transposeAsciiLocal({
      tabText: pilgrimSnippet,
      config: getSkillPreset("intermediate"),
    });
    expect(res.transposed_score.measures).toHaveLength(4);
    expect(res.musicxml).toContain("He&apos;s a poet");
  });

  it("parses hybrid sheets mixing INTRO TAB + VERSE Chords-over-Lyrics + CODA Riff TAB in sequence (The Pilgrim Chapter 33)", () => {
    const hybridPilgrim = `Title: The Pilgrim, Chapter 33
Artist: Kris Kristofferson

INTRO:
e|---0---0---0---0---|
B|---2---3---2---0---|
G|---2---2---2---2---|
D|---2---2---2---2---|
A|---0---0---0---0---|
E|-------------------|

VERSE 1:
A (...sus4)    D (or Bm)    E7            A
He's a poet, he's a picker, he's a prophet, he's a pusher
A / G# F# (coda riff)
He's a pilgrim and a preacher, and a problem when he's stoned

CODA Riff:
e|---0-------0---|---0-----------|
B|---2-------3---|---2-----------|
G|---2-------2---|---2-----------|
D|---2-------2---|---2-----------|
A|---0-------0---|---0-----------|
E|---------------|---------------|
`;

    const { score, format } = parseHybridTextWithWarnings(hybridPilgrim);
    expect(format).toBe("hybrid");
    expect(score.title).toBe("The Pilgrim, Chapter 33");
    expect(score.artist).toBe("Kris Kristofferson");

    // 1-bar INTRO TAB + 4-bar VERSE (2 bars + 2 bars) + 2-bar CODA Riff TAB = 7 continuous measures
    expect(score.measures).toHaveLength(7);
    expect(score.measures.map((m) => m.number)).toEqual([1, 2, 3, 4, 5, 6, 7]);

    // Measure 1: INTRO guitar TAB (4 events with source_string populated)
    expect(score.measures[0].events).toHaveLength(4);
    expect(score.measures[0].events[0].notes[0].source_string).toBe(1);

    // Measures 2-5: VERSE 1 Chords-over-Lyrics with aligned lyrics
    expect(score.measures[1].events.map((e) => e.chord_symbol)).toEqual(["A", "D"]);
    expect(score.measures[1].events[0].lyric).toContain("He's a poet");
    expect(score.measures[2].events.map((e) => e.chord_symbol)).toEqual(["E7", "A"]);
    expect(score.measures[3].events.map((e) => e.chord_symbol)).toEqual(["A", "G#"]);
    expect(score.measures[4].events.map((e) => e.chord_symbol)).toEqual(["F#"]);

    // Measures 6-7: CODA Riff guitar TAB (2 measures with source_string populated)
    expect(score.measures[5].events).toHaveLength(2);
    expect(score.measures[5].events[0].notes[0].source_string).toBe(1);
    expect(score.measures[6].events).toHaveLength(1);
    expect(score.measures[6].events[0].notes[0].source_string).toBe(1);

    // End-to-end transposeAsciiLocal preserves all 7 measures
    const res = transposeAsciiLocal({
      tabText: hybridPilgrim,
      config: getSkillPreset("intermediate"),
    });
    expect(res.transposed_score.measures).toHaveLength(7);
    expect(res.musicxml).toContain("He&apos;s a poet");
    expect(res.ascii_tab).toContain("E|");
  });

  it("indexes multi-song text songbooks on {new_song}, === dividers, and new Title/Verse 1 restarts", () => {
    const multiSongDump = `{title: Wagon Wheel}
{artist: Old Crow Medicine Show}
[G]Headed down south to the [D]land of the pines
{new_song}
Title: Red River Valley
===
Amazing Grace
Verse 1:
G        C        G
Amazing grace how sweet the sound
`;
    const entries = indexTextSongbook(multiSongDump);
    expect(entries).toHaveLength(2);
    expect(entries[0].title).toBe("Wagon Wheel");
    expect(entries[0].artist).toBe("Old Crow Medicine Show");
    expect(entries[0].detectedFormat).toBe("chordpro");
    expect(entries[1].title).toBe("Amazing Grace");
    expect(entries[1].detectedFormat).toBe("chords_lyrics");

    // Explicit === divider between two full songs
    const dividedSongs = `Title: Song One
G   C   D
First song lyrics here
===
Title: Song Two
Am  F   C   G
Second song lyrics here
`;
    const dividedEntries = indexTextSongbook(dividedSongs);
    expect(dividedEntries).toHaveLength(2);
    expect(dividedEntries.map((e) => e.title)).toEqual(["Song One", "Song Two"]);

    // Single song returns exactly 1 entry
    const single = indexTextSongbook("Title: Solo Song\nG  D  Em  C\nJust one song here\n");
    expect(single).toHaveLength(1);
    expect(single[0].title).toBe("Solo Song");
  });

  it("parses Chord Grids with % repeat-measure expansion, / beat continuations, and 3/4 waltz time", () => {
    // 4/4 chord grid: | G / / / | % | C D7 |
    const grid44 = parseUnifiedText(`Title: Bluegrass Grid
| G / / / | % | C D7 |
`);
    expect(grid44.detectedFormat).toBe("chord_grid");
    expect(grid44.score.measures).toHaveLength(3);
    expect(grid44.score.measures[0].time_signature).toEqual([4, 4]);
    expect(grid44.score.measures[0].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["G", 4],
    ]);
    // Measure 2 expands `%` repeat of Measure 1 (G for 4 beats)
    expect(grid44.score.measures[1].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["G", 4],
    ]);
    // Measure 3 splits C and D7 evenly across 4 beats
    expect(grid44.score.measures[2].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["C", 2],
      ["D7", 2],
    ]);

    // 3/4 waltz chord grid: | G / / | % | C D7 / |
    const waltz = parseUnifiedText(`Title: Tennessee Waltz Grid
Time: 3/4
| G / / | % | C D7 / |
`);
    expect(waltz.detectedFormat).toBe("chord_grid");
    expect(waltz.score.measures).toHaveLength(3);
    for (const m of waltz.score.measures) {
      expect(m.time_signature).toEqual([3, 4]);
    }
    expect(waltz.score.measures[0].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["G", 3],
    ]);
    expect(waltz.score.measures[1].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["G", 3],
    ]);
    expect(waltz.score.measures[2].events.map((e) => [e.chord_symbol, e.duration_beats])).toEqual([
      ["C", 1],
      ["D7", 2],
    ]);
  });

  it("preserves rhythmic X dead-notes in ASCII guitar TAB without shrinking bar duration", () => {
    const tabWithChucks = `e|3---x---3---x---|
B|0---x---0---x---|
G|0---x---0---x---|
D|0---x---0---x---|
A|2---x---2---x---|
E|3---x---3---x---|
`;
    const score = parseAsciiGuitarTab(tabWithChucks);
    expect(score.measures).toHaveLength(1);
    const events = score.measures[0].events;
    expect(events).toHaveLength(4);
    expect(events[0].is_rest).toBe(false);
    expect(events[1].is_rest).toBe(true);
    expect(events[1].notes).toEqual([]);
    expect(events[2].is_rest).toBe(false);
    expect(events[3].is_rest).toBe(true);
    const totalBeats = events.reduce((sum, e) => sum + e.duration_beats, 0);
    expect(totalBeats).toBeCloseTo(4.0, 2);
  });
});
