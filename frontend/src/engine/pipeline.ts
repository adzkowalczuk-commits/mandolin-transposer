import {
  DEFAULT_TRANSPOSE_CONFIG,
  type ChordEvent,
  type EventOverride,
  type MandolinPlacement,
  type Measure,
  type ScoreIR,
  type TransposeConfig,
  type TransposedEvent,
  type TransposedMeasure,
  type TransposedScore,
} from "../types/transposer";
import { reduceFoldedEvent, simplifyChordSymbol } from "./chordReducer";
import { singlePitchPositions, solveFretboard } from "./fretboardSolver";
import { shiftScoreKey } from "./keyShifter";
import {
  fretToMidi,
  mandolinStandard,
  TranspositionError,
  validateConfig,
} from "./models";
import { foldScore } from "./octaveFolder";

function preprocessBeginnerSimplifications(
  score: ScoreIR,
  config: TransposeConfig,
): [ScoreIR, string[]] {
  if (
    !config.simplify_chord_extensions &&
    !config.reduce_passing_chords &&
    !config.simplify_fast_ornaments
  ) {
    return [score, []];
  }

  const warnings: string[] = [];
  let simplifiedChordCount = 0;
  let droppedPassingChords = 0;
  let droppedOrnaments = 0;

  const newMeasures: Measure[] = score.measures.map((measure) => {
    let events = [...measure.events];

    if (config.simplify_chord_extensions) {
      events = events.map((ev) => {
        if (!ev.chord_symbol) return ev;
        const simplified = simplifyChordSymbol(ev.chord_symbol);
        if (simplified && simplified !== ev.chord_symbol) {
          simplifiedChordCount += 1;
          return { ...ev, chord_symbol: simplified };
        }
        return ev;
      });
    }

    if (config.reduce_passing_chords) {
      const hasAnchor = events.some((ev) => ev.chord_symbol !== null && ev.duration_beats >= 1.0);
      if (hasAnchor) {
        events = events.map((ev) => {
          if (ev.chord_symbol !== null && ev.duration_beats < 1.0) {
            droppedPassingChords += 1;
            return { ...ev, chord_symbol: null };
          }
          return ev;
        });
      }
    }

    if (config.simplify_fast_ornaments && events.length >= 2) {
      const pruned: ChordEvent[] = [];
      let i = 0;
      while (i < events.length) {
        const ev = events[i];
        const isFastOrnament =
          !ev.is_rest &&
          ev.notes.length === 1 &&
          ev.chord_symbol === null &&
          ev.duration_beats < 0.25;

        if (isFastOrnament) {
          if (i + 1 < events.length && events[i + 1].duration_beats >= 0.25) {
            const nxt = events[i + 1];
            events[i + 1] = {
              ...nxt,
              offset_beats: ev.offset_beats,
              duration_beats: Math.round((nxt.duration_beats + ev.duration_beats) * 10000) / 10000,
            };
            droppedOrnaments += 1;
            i += 1;
            continue;
          }
          if (pruned.length > 0 && pruned[pruned.length - 1].duration_beats >= 0.25) {
            const prev = pruned[pruned.length - 1];
            pruned[pruned.length - 1] = {
              ...prev,
              duration_beats: Math.round((prev.duration_beats + ev.duration_beats) * 10000) / 10000,
            };
            droppedOrnaments += 1;
            i += 1;
            continue;
          }
        }
        pruned.push(ev);
        i += 1;
      }
      events = pruned;
    }

    return { ...measure, events };
  });

  if (simplifiedChordCount > 0) {
    warnings.push(
      `Simplified ${simplifiedChordCount} extended chord symbol(s) to core major/minor shapes.`,
    );
  }
  if (droppedPassingChords > 0) {
    warnings.push(
      `Reduced ${droppedPassingChords} brief passing chord change(s) (< 1 beat) for beginner playability.`,
    );
  }
  if (droppedOrnaments > 0) {
    warnings.push(
      `Simplified ${droppedOrnaments} fast ornament note(s) (< 0.25 beats) for beginner playability.`,
    );
  }

  return [{ ...score, measures: newMeasures }, warnings];
}

export function transposeScore(
  score: ScoreIR,
  config: TransposeConfig = DEFAULT_TRANSPOSE_CONFIG,
): TransposedScore {
  const cfg = validateConfig(config);
  const targetTuning = mandolinStandard();

  const keyResult = shiftScoreKey(score, cfg);
  let workingScore = keyResult.score;

  const [simplifiedScore, prepWarnings] = preprocessBeginnerSimplifications(workingScore, cfg);
  workingScore = simplifiedScore;

  const foldedEvents = foldScore(workingScore, cfg, targetTuning);
  const reducedEvents = foldedEvents.map((fe) => reduceFoldedEvent(fe, cfg, targetTuning));
  let solvedEvents = solveFretboard(reducedEvents, cfg, targetTuning);

  if (cfg.strip_techniques) {
    solvedEvents = solvedEvents.map((ev) => ({
      ...ev,
      placements: ev.placements.map((p) => ({ ...p, technique: null })),
    }));
  }

  const eventsByMeasure: TransposedEvent[][] = workingScore.measures.map(() => []);
  foldedEvents.forEach((fe, idx) => {
    eventsByMeasure[fe.measure_index].push(solvedEvents[idx]);
  });

  const transposedMeasures: TransposedMeasure[] = [];
  const summaryWarnings: string[] = [];
  const seenWarnings = new Set<string>();

  const addSummary = (msg: string) => {
    if (!seenWarnings.has(msg)) {
      seenWarnings.add(msg);
      summaryWarnings.push(msg);
    }
  };

  for (const w of keyResult.warnings) addSummary(w);
  for (const w of prepWarnings) addSummary(w);

  workingScore.measures.forEach((measure, mIdx) => {
    const mEvents = eventsByMeasure[mIdx];
    transposedMeasures.push({
      number: measure.number,
      time_signature: measure.time_signature,
      tempo_bpm: measure.tempo_bpm,
      events: mEvents,
    });
    for (const ev of mEvents) {
      for (const w of ev.warnings) {
        addSummary(`Measure ${measure.number}: ${w}`);
      }
    }
  });

  return {
    title: workingScore.title,
    artist: workingScore.artist,
    target_tuning: targetTuning,
    config: cfg,
    measures: transposedMeasures,
    summary_warnings: summaryWarnings,
    applied_semitone_shift: keyResult.applied_semitone_shift,
    detected_key_before: keyResult.detected_key_before,
    effective_key_after: keyResult.effective_key_after,
  };
}

/**
 * Apply manual (course, fret) overrides to an existing TransposedScore.
 */
export function overridePlacement(
  score: TransposedScore,
  overrides: readonly EventOverride[],
): TransposedScore {
  const tuning = score.target_tuning;
  const overrideMap = new Map<string, MandolinPlacement[]>();

  for (const ov of overrides) {
    if (ov.measure_index < 0 || ov.measure_index >= score.measures.length) {
      throw new TranspositionError(
        `measure_index ${ov.measure_index} out of bounds (score has ${score.measures.length} measures).`,
      );
    }
    const measure = score.measures[ov.measure_index];
    if (ov.event_index < 0 || ov.event_index >= measure.events.length) {
      throw new TranspositionError(
        `event_index ${ov.event_index} out of bounds for measure ${measure.number}.`,
      );
    }
    const seenCourses = new Set<number>();
    const placements: MandolinPlacement[] = [];
    for (const p of ov.placements) {
      if (seenCourses.has(p.course)) {
        throw new TranspositionError(`Duplicate mandolin course ${p.course} in override.`);
      }
      seenCourses.add(p.course);
      placements.push({
        course: p.course,
        fret: p.fret,
        midi_pitch: fretToMidi(tuning, p.course, p.fret),
        octave_shift_applied: 0,
        technique: p.technique ?? null,
      });
    }
    placements.sort((a, b) => b.course - a.course);
    overrideMap.set(`${ov.measure_index}:${ov.event_index}`, placements);
  }

  const updatedMeasures: TransposedMeasure[] = score.measures.map((measure, mIdx) => ({
    ...measure,
    events: measure.events.map((ev, eIdx) => {
      const key = `${mIdx}:${eIdx}`;
      if (!overrideMap.has(key)) return ev;
      return {
        ...ev,
        placements: overrideMap.get(key)!,
        used_dictionary_voicing: false,
      };
    }),
  }));

  return { ...score, measures: updatedMeasures };
}

/**
 * List all playable (course, fret) alternatives on the mandolin for a given MIDI pitch.
 */
export function listPitchAlternatives(
  midiPitch: number,
  maxFret = 20,
  targetTuning = mandolinStandard(),
): { course: number; fret: number }[] {
  return singlePitchPositions(midiPitch, targetTuning, maxFret).map(([course, fret]) => ({
    course,
    fret,
  }));
}
