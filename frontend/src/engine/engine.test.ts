import { describe, expect, it } from "vitest";
import {
  loadTieredChordDictionary,
  reduceFoldedEvent,
  reducePitches,
  simplifyChordSymbol,
} from "./chordReducer";
import { solveFretboard } from "./fretboardSolver";
import { shiftScoreKey, transposeChordSymbol } from "./keyShifter";
import {
  fretToMidi,
  getSkillPreset,
  guitarDropD,
  guitarStandard,
  InvalidTuningError,
  MANDOLIN_OPEN_MIDI,
  mandolinStandard,
  UnplayablePitchError,
} from "./models";
import { foldScore } from "./octaveFolder";
import { listPitchAlternatives, overridePlacement, transposeScore } from "./pipeline";
import { DEFAULT_TRANSPOSE_CONFIG, type ChordEvent, type Measure, type ScoreIR } from "../types/transposer";

const EXPECTED_CHORD_PCS: Record<string, number[]> = {
  G: [7, 11, 2],
  C: [0, 4, 7],
  D: [2, 6, 9],
  A: [9, 1, 4],
  E: [4, 8, 11],
  F: [5, 9, 0],
  Em: [4, 7, 11],
  Am: [9, 0, 4],
  Dm: [2, 5, 9],
  Bm: [11, 2, 6],
  G7: [7, 11, 2, 5],
  C7: [0, 4, 7, 10],
  D7: [2, 6, 9, 0],
  A7: [9, 1, 4, 7],
  E7: [4, 8, 11, 2],
  G_chop: [7, 11, 2],
  C_chop: [0, 4, 7],
  D_chop: [2, 6, 9],
  A_chop: [9, 1, 4],
};

const EXPECTED_ROOT_PC: Record<string, number> = {
  G: 7, C: 0, D: 2, A: 9, E: 4, F: 5,
  Em: 4, Am: 9, Dm: 2, Bm: 11,
  G7: 7, C7: 0, D7: 2, A7: 9, E7: 4,
  G_chop: 7, C_chop: 0, D_chop: 2, A_chop: 9,
};

const TIER_MAX_STRETCH: Record<string, number> = {
  beginner: 3,
  intermediate: 5,
  expert: 6,
};

function singleNoteScore(pitches: number[], title = "Test"): ScoreIR {
  return {
    title,
    artist: null,
    source_tuning: guitarStandard(),
    measures: [
      {
        number: 1,
        time_signature: [4, 4],
        tempo_bpm: 120,
        events: pitches.map((p, idx) => ({
          offset_beats: idx,
          duration_beats: 1,
          is_rest: false,
          chord_symbol: null,
          notes: [{ midi_pitch: p, duration_beats: 1, source_string: null, source_fret: null, technique: null }],
        })),
      },
    ],
  };
}

describe("models.ts", () => {
  it("computes guitar & mandolin fretToMidi with capo", () => {
    const g = guitarStandard(2);
    expect(fretToMidi(g, 6, 0)).toBe(42);
    expect(fretToMidi(g, 1, 3)).toBe(69);
    expect(guitarDropD().open_midi_pitches[0]).toBe(38);
    expect(fretToMidi(mandolinStandard(), 4, 0)).toBe(55);
    expect(fretToMidi(mandolinStandard(), 1, 0)).toBe(76);
    expect(() => fretToMidi(mandolinStandard(), 5, 0)).toThrow(InvalidTuningError);
    expect(() => fretToMidi(mandolinStandard(), 1, -1)).toThrow(UnplayablePitchError);
  });
});

describe("octaveFolder.ts", () => {
  it("shifts low G2-A2-B2-D3 riff uniformly by +12", () => {
    const folded = foldScore(singleNoteScore([43, 45, 47, 50]));
    expect(folded.map((e) => e.notes[0].folded_midi)).toEqual([55, 57, 59, 62]);
    expect(folded.map((e) => e.notes[0].octave_shift_applied)).toEqual([12, 12, 12, 12]);
  });

  it("shifts low E2-G2-A2-B2 riff uniformly by +24", () => {
    const folded = foldScore(singleNoteScore([40, 43, 45, 47]));
    expect(folded.map((e) => e.notes[0].folded_midi)).toEqual([64, 67, 69, 71]);
  });

  it("clamps high outlier without shifting entire phrase down", () => {
    const cfg = { ...DEFAULT_TRANSPOSE_CONFIG, max_fret: 15 };
    const folded = foldScore(singleNoteScore([40, 55, 72, 50]), cfg);
    expect(folded.map((e) => e.notes[0].folded_midi)).toEqual([64, 79, 84, 74]);
    expect(folded[2].warnings[0]).toContain("Clamped high outlier note by -12");
  });
});

describe("chordReducer.ts & mandolin_chords.json", () => {
  it("verifies every chord across all 3 tiers mathematically", () => {
    const tiered = loadTieredChordDictionary();
    expect(Object.keys(tiered).sort()).toEqual(Object.keys(EXPECTED_CHORD_PCS).sort());

    for (const [symbol, tierMap] of Object.entries(tiered)) {
      const expectedSet = new Set(EXPECTED_CHORD_PCS[symbol]);
      const rootPc = EXPECTED_ROOT_PC[symbol];

      for (const [tier, frets] of Object.entries(tierMap)) {
        const midi = frets
          .map((f, idx) => (f === null ? null : MANDOLIN_OPEN_MIDI[idx] + f))
          .filter((v): v is number => v !== null);
        const pcs = new Set(midi.map((m) => m % 12));

        for (const pc of pcs) {
          expect(expectedSet.has(pc)).toBe(true);
        }
        expect(pcs.has(rootPc)).toBe(true);
        if (symbol.endsWith("7")) {
          expect(pcs.has((rootPc + 10) % 12)).toBe(true);
        } else {
          expect(pcs.size).toBe(expectedSet.size);
        }

        const fretted = frets.filter((f): f is number => f !== null && f > 0);
        if (fretted.length >= 2) {
          expect(Math.max(...fretted) - Math.min(...fretted)).toBeLessThanOrEqual(
            TIER_MAX_STRETCH[tier],
          );
        }
      }
    }
  });

  it("reduces 6-string open G and simplifies chord extensions", () => {
    const [retained, dropped] = reducePitches([43, 47, 50, 55, 59, 67], 4);
    expect(retained).toHaveLength(4);
    expect(dropped).toHaveLength(2);
    expect(retained).toContain(67);
    expect(retained).toContain(43);

    expect(simplifyChordSymbol("Cmaj7")).toBe("C");
    expect(simplifyChordSymbol("G6")).toBe("G");
    expect(simplifyChordSymbol("Dsus4")).toBe("D");
    expect(simplifyChordSymbol("Am7")).toBe("Am");
  });
});

describe("fretboardSolver.ts", () => {
  it("solves 1-octave G major scale cleanly to first position", () => {
    const folded = foldScore(singleNoteScore([55, 57, 59, 60, 62, 64, 66, 67]));
    const reduced = folded.map((fe) => reduceFoldedEvent(fe));
    const solved = solveFretboard(reduced);
    expect(solved.map((e) => [e.placements[0].course, e.placements[0].fret])).toEqual([
      [4, 0], [4, 2], [4, 4], [4, 5],
      [3, 0], [3, 2], [3, 4], [3, 5],
    ]);
  });

  it("gracefully drops unplayable note on impossible 4-note stretch", () => {
    const cfg = { ...DEFAULT_TRANSPOSE_CONFIG, max_chord_stretch: 3, max_fret: 15 };
    const score: ScoreIR = {
      title: "Wide",
      artist: null,
      source_tuning: guitarStandard(),
      measures: [
        {
          number: 1,
          time_signature: [4, 4],
          tempo_bpm: null,
          events: [
            {
              offset_beats: 0,
              duration_beats: 1,
              is_rest: false,
              chord_symbol: null,
              notes: [56, 68, 80, 87].map((p) => ({
                midi_pitch: p,
                duration_beats: 1,
                source_string: null,
                source_fret: null,
                technique: null,
              })),
            },
          ],
        },
      ],
    };
    const ts = transposeScore(score, cfg);
    const ev = ts.measures[0].events[0];
    expect(ev.placements.length).toBeLessThan(4);
    expect(ev.warnings.some((w) => w.includes("Dropped MIDI pitch"))).toBe(true);
  });
});

describe("keyShifter.ts", () => {
  it("shifts Eb major by -1 to D major and transposes chords", () => {
    const score: ScoreIR = {
      title: "Eb Tune",
      artist: null,
      source_tuning: guitarStandard(),
      measures: [
        {
          number: 1,
          time_signature: [4, 4],
          tempo_bpm: null,
          events: [
            {
              offset_beats: 0, duration_beats: 1, is_rest: false, chord_symbol: "Eb",
              notes: [63, 67, 70].map((m) => ({ midi_pitch: m, duration_beats: 1, source_string: null, source_fret: null, technique: null })),
            },
            {
              offset_beats: 1, duration_beats: 1, is_rest: false, chord_symbol: "Ab",
              notes: [68, 72, 75].map((m) => ({ midi_pitch: m, duration_beats: 1, source_string: null, source_fret: null, technique: null })),
            },
            {
              offset_beats: 2, duration_beats: 1, is_rest: false, chord_symbol: "Bb7",
              notes: [70, 65, 68].map((m) => ({ midi_pitch: m, duration_beats: 1, source_string: null, source_fret: null, technique: null })),
            },
            {
              offset_beats: 3, duration_beats: 1, is_rest: false, chord_symbol: "Eb/G",
              notes: [67, 70, 75].map((m) => ({ midi_pitch: m, duration_beats: 1, source_string: null, source_fret: null, technique: null })),
            },
          ],
        },
      ],
    };
    const res = shiftScoreKey(score, { ...DEFAULT_TRANSPOSE_CONFIG, auto_open_key: true });
    expect(res.applied_semitone_shift).toBe(-1);
    expect(res.detected_key_before).toBe("Eb major");
    expect(res.effective_key_after).toBe("D major");
    expect(res.score.measures[0].events.map((e) => e.chord_symbol)).toEqual([
      "D", "G", "A7", "D/F#",
    ]);
    expect(transposeChordSymbol("Eb/G", -1, false)).toBe("D/F#");
  });
});

describe("pipeline.ts presets & overrides", () => {
  it("applies beginner vs expert presets and supports manual overrides", () => {
    const g = guitarStandard();
    const chord = (offset: number, dur: number, symbol: string | null, pairs: [number, number][]): ChordEvent => ({
      offset_beats: offset,
      duration_beats: dur,
      is_rest: false,
      chord_symbol: symbol,
      notes: pairs.map(([s, f]) => ({
        midi_pitch: fretToMidi(g, s, f),
        duration_beats: dur,
        source_string: s,
        source_fret: f,
        technique: null,
      })),
    });

    const m1: Measure = {
      number: 1,
      time_signature: [4, 4],
      tempo_bpm: 120,
      events: [
        chord(0, 2, "G6", [[6, 3], [5, 2], [4, 0], [3, 0], [2, 0], [1, 3]]),
        chord(2, 0.5, "Dsus4", [[4, 0], [3, 2], [2, 3], [1, 3]]),
        chord(2.5, 1.5, "Cmaj7", [[5, 3], [4, 2], [3, 0], [2, 0], [1, 0]]),
      ],
    };
    const score: ScoreIR = { title: "Study", artist: null, source_tuning: g, measures: [m1] };

    const beg = transposeScore(score, getSkillPreset("beginner"));
    expect(beg.measures[0].events.map((e) => e.chord_symbol)).toEqual(["G", null, "C"]);
    for (const ev of beg.measures[0].events) {
      for (const p of ev.placements) {
        expect(p.fret).toBeLessThanOrEqual(6);
      }
      if (!ev.used_dictionary_voicing) {
        expect(ev.placements.length).toBeLessThanOrEqual(1);
      }
    }

    const overridden = overridePlacement(beg, [
      {
        measure_index: 0,
        event_index: 0,
        placements: [
          { course: 4, fret: 7 },
          { course: 3, fret: 5 },
          { course: 2, fret: 2 },
          { course: 1, fret: 3 },
        ],
      },
    ]);
    expect(overridden.measures[0].events[0].placements.map((p) => p.fret)).toEqual([7, 5, 2, 3]);
    expect(listPitchAlternatives(69, 12)).toEqual([
      { course: 3, fret: 7 },
      { course: 2, fret: 0 },
    ]);
  });

  it("beginner reduces double-stop riff to single melody, prefers open strings, strips techniques, and auto-shifts key", () => {
    const begPreset = getSkillPreset("beginner");
    expect(begPreset.max_simultaneous_notes).toBe(1);
    expect(begPreset.octave_mode).toBe("note_level");
    expect(begPreset.max_fret).toBe(6);
    expect(begPreset.preferred_max_fret).toBe(3);
    expect(begPreset.max_chord_stretch).toBe(2);
    expect(begPreset.auto_open_key).toBe(true);
    expect(getSkillPreset("intermediate").octave_mode).toBe("phrase_aware");
    expect(getSkillPreset("intermediate").auto_open_key).toBe(false);
    expect(getSkillPreset("expert").octave_mode).toBe("phrase_aware");
    expect(getSkillPreset("expert").auto_open_key).toBe(false);

    const score: ScoreIR = {
      title: "Eb Double-Stop Riff",
      artist: null,
      source_tuning: guitarStandard(),
      measures: [
        {
          number: 1,
          time_signature: [4, 4],
          tempo_bpm: 120,
          events: [
            {
              offset_beats: 0, duration_beats: 1, is_rest: false, chord_symbol: null,
              notes: [
                { midi_pitch: 63, duration_beats: 1, source_string: null, source_fret: null, technique: "slide" },
                { midi_pitch: 67, duration_beats: 1, source_string: null, source_fret: null, technique: null },
              ],
            },
            {
              offset_beats: 1, duration_beats: 1, is_rest: false, chord_symbol: null,
              notes: [
                { midi_pitch: 65, duration_beats: 1, source_string: null, source_fret: null, technique: null },
                { midi_pitch: 68, duration_beats: 1, source_string: null, source_fret: null, technique: null },
              ],
            },
            {
              offset_beats: 2, duration_beats: 0.125, is_rest: false, chord_symbol: null,
              notes: [
                { midi_pitch: 67, duration_beats: 0.125, source_string: null, source_fret: null, technique: "hammer_on" },
              ],
            },
            {
              offset_beats: 2.125, duration_beats: 0.875, is_rest: false, chord_symbol: null,
              notes: [
                { midi_pitch: 67, duration_beats: 0.875, source_string: null, source_fret: null, technique: null },
                { midi_pitch: 70, duration_beats: 0.875, source_string: null, source_fret: null, technique: null },
              ],
            },
            {
              offset_beats: 3, duration_beats: 1, is_rest: false, chord_symbol: null,
              notes: [
                { midi_pitch: 70, duration_beats: 1, source_string: null, source_fret: null, technique: null },
                { midi_pitch: 75, duration_beats: 1, source_string: null, source_fret: null, technique: null },
              ],
            },
          ],
        },
      ],
    };

    const ts = transposeScore(score, begPreset);
    expect(ts.applied_semitone_shift).toBe(-1);
    expect(ts.detected_key_before).toBe("Eb major");
    expect(ts.effective_key_after).toBe("D major");
    expect(ts.measures[0].events).toHaveLength(4);

    for (const ev of ts.measures[0].events) {
      expect(ev.placements).toHaveLength(1);
      expect(ev.placements[0].fret).toBeLessThanOrEqual(6);
      expect(ev.placements[0].technique).toBeNull();
    }

    // Event 3 top note Bb4(70) - 1 = A4(69) -> open Course 2 fret 0
    expect([ts.measures[0].events[2].placements[0].course, ts.measures[0].events[2].placements[0].fret]).toEqual([2, 0]);
  });

  it("folds 2-octave Creep arpeggio (C3..E5 + C6) bidirectionally in beginner and intermediate without errors", () => {
    const arpeggio = singleNoteScore([48, 55, 60, 64, 67, 72, 76, 84], "Creep Arpeggio");

    // Beginner (note_level, max_fret=6, disable auto_open_key to assert exact pitches)
    const begCfg = { ...getSkillPreset("beginner"), auto_open_key: false };
    const begTs = transposeScore(arpeggio, begCfg);
    const begPitches = begTs.measures[0].events.map((e) => e.placements[0].midi_pitch);
    expect(begPitches).toEqual([60, 55, 60, 64, 67, 72, 76, 72]);
    for (const ev of begTs.measures[0].events) {
      expect(ev.placements[0].fret).toBeLessThanOrEqual(6);
    }

    // Intermediate (phrase_aware, max_fret=12)
    const interTs = transposeScore(arpeggio, getSkillPreset("intermediate"));
    const interPitches = interTs.measures[0].events.map((e) => e.placements[0].midi_pitch);
    expect(interPitches[0]).toBe(60); // C3 shifted +12
    expect(interPitches[interPitches.length - 1]).toBe(84); // C6+12=96 clamped -12 back to 84
    for (const ev of interTs.measures[0].events) {
      expect(ev.placements[0].fret).toBeLessThanOrEqual(12);
    }
  });
});
