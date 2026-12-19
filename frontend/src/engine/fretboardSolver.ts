import {
  DEFAULT_TRANSPOSE_CONFIG,
  type MandolinPlacement,
  type TransposeConfig,
  type TransposedEvent,
  type TuningSpec,
} from "../types/transposer";
import { reducePitches, type ReducedEvent } from "./chordReducer";
import {
  effectiveOpenMidiPitches,
  MANDOLIN_COURSE_COUNT,
  mandolinStandard,
  UnplayablePitchError,
} from "./models";
import type { FoldedNote } from "./octaveFolder";

const COURSE_JUMP_TIEBREAKER_WEIGHT = 0.15;

interface EventCandidates {
  reducedEvent: ReducedEvent;
  candidates: MandolinPlacement[][];
  droppedPitches: number[];
  warnings: string[];
}

export function singlePitchPositions(
  midiPitch: number,
  targetTuning: TuningSpec,
  maxFret: number,
): [number, number][] {
  const positions: [number, number][] = [];
  const effective = effectiveOpenMidiPitches(targetTuning);
  const nCourses = effective.length;
  for (let lowToHighIdx = 0; lowToHighIdx < nCourses; lowToHighIdx++) {
    const fret = midiPitch - effective[lowToHighIdx];
    if (fret >= 0 && fret <= maxFret) {
      const course = nCourses - lowToHighIdx;
      positions.push([course, fret]);
    }
  }
  return positions;
}

function cartesianProduct<T>(arrays: T[][]): T[][] {
  if (arrays.length === 0) return [[]];
  return arrays.reduce<T[][]>(
    (acc, curr) => {
      const next: T[][] = [];
      for (const a of acc) {
        for (const b of curr) {
          next.push([...a, b]);
        }
      }
      return next;
    },
    [[]],
  );
}

function generateCombinations(
  notes: readonly FoldedNote[],
  targetTuning: TuningSpec,
  config: TransposeConfig,
): MandolinPlacement[][] {
  const perNoteOptions: [number, number, FoldedNote][][] = [];
  for (const note of notes) {
    const opts = singlePitchPositions(note.folded_midi, targetTuning, config.max_fret);
    if (opts.length === 0) return [];
    perNoteOptions.push(opts.map(([course, fret]) => [course, fret, note]));
  }

  const validStates: MandolinPlacement[][] = [];
  for (const combo of cartesianProduct(perNoteOptions)) {
    const courses = new Set<number>();
    let duplicate = false;
    for (const [course] of combo) {
      if (courses.has(course)) {
        duplicate = true;
        break;
      }
      courses.add(course);
    }
    if (duplicate) continue;

    const fretted = combo.map((item) => item[1]).filter((f) => f > 0);
    if (fretted.length >= 2 && Math.max(...fretted) - Math.min(...fretted) > config.max_chord_stretch) {
      continue;
    }

    const placements: MandolinPlacement[] = combo
      .map(([course, fret, note]) => ({
        course,
        fret,
        midi_pitch: note.folded_midi,
        octave_shift_applied: note.octave_shift_applied,
        technique: note.technique,
      }))
      .sort((a, b) => b.course - a.course); // Lowest course (4) -> highest course (1)

    validStates.push(placements);
  }
  return validStates;
}

function resolveEventCandidates(
  reduced: ReducedEvent,
  targetTuning: TuningSpec,
  config: TransposeConfig,
): EventCandidates {
  if (reduced.used_dictionary_voicing && reduced.dictionary_placements !== null) {
    const sortedDict = [...reduced.dictionary_placements].sort((a, b) => b.course - a.course);
    return {
      reducedEvent: reduced,
      candidates: [sortedDict],
      droppedPitches: [...reduced.dropped_midi_pitches],
      warnings: [...reduced.warnings],
    };
  }

  let currentNotes = [...reduced.retained_notes];
  const dropped = [...reduced.dropped_midi_pitches];
  const warnings = [...reduced.warnings];

  while (currentNotes.length > 0) {
    const candidates = generateCombinations(currentNotes, targetTuning, config);
    if (candidates.length > 0) {
      return {
        reducedEvent: reduced,
        candidates,
        droppedPitches: dropped.sort((a, b) => a - b),
        warnings,
      };
    }

    if (currentNotes.length === 1) {
      throw new UnplayablePitchError(
        `MIDI pitch ${currentNotes[0].folded_midi} cannot be placed on '${targetTuning.name}' within max_fret=${config.max_fret}.`,
      );
    }

    const byPitch = new Map<number, FoldedNote>(currentNotes.map((n) => [n.folded_midi, n]));
    const [retainedPitches, newlyDropped] = reducePitches(
      Array.from(byPitch.keys()),
      currentNotes.length - 1,
    );
    for (const pitch of newlyDropped) {
      dropped.push(pitch);
      warnings.push(
        `Dropped MIDI pitch ${pitch} for playability (exceeded max_chord_stretch=${config.max_chord_stretch} or course constraints)`,
      );
    }
    currentNotes = retainedPitches.map((p) => byPitch.get(p)!);
  }

  throw new UnplayablePitchError("Unable to generate any playable mandolin placement for event.");
}

function stateAnchor(state: readonly MandolinPlacement[]): number | null {
  const fretted = state.filter((p) => p.fret > 0).map((p) => p.fret);
  if (fretted.length === 0) return null;
  return fretted.reduce((a, b) => a + b, 0) / fretted.length;
}

function meanCourse(state: readonly MandolinPlacement[]): number {
  return state.reduce((sum, p) => sum + p.course, 0) / state.length;
}

function emissionCost(state: readonly MandolinPlacement[], config: TransposeConfig): number {
  let cost = 0;
  const fretted: number[] = [];
  for (const p of state) {
    if (p.fret === 0) {
      cost += config.open_course_bonus;
    } else if (p.fret <= config.preferred_max_fret) {
      cost += 0.5 * p.fret;
      fretted.push(p.fret);
    } else {
      cost += 0.5 * config.preferred_max_fret + 1.5 * (p.fret - config.preferred_max_fret);
      fretted.push(p.fret);
    }
  }
  if (fretted.length >= 2) {
    cost += config.chord_stretch_weight * (Math.max(...fretted) - Math.min(...fretted));
  }
  return cost;
}

function transitionCost(
  prevState: readonly MandolinPlacement[],
  prevAnchor: number | null,
  currState: readonly MandolinPlacement[],
  config: TransposeConfig,
): [number, number | null] {
  const currAnchor = stateAnchor(currState);
  let shiftCost = 0;
  let nextAnchor: number | null = currAnchor;

  if (currAnchor === null) {
    shiftCost = 0;
    nextAnchor = prevAnchor;
  } else if (prevAnchor === null) {
    shiftCost = 0;
    nextAnchor = currAnchor;
  } else {
    shiftCost = config.hand_shift_weight * Math.abs(currAnchor - prevAnchor);
    nextAnchor = currAnchor;
  }

  const courseTiebreak =
    COURSE_JUMP_TIEBREAKER_WEIGHT * Math.abs(meanCourse(currState) - meanCourse(prevState));
  return [shiftCost + courseTiebreak, nextAnchor];
}

export function solveFretboard(
  reducedEvents: readonly ReducedEvent[],
  config: TransposeConfig = DEFAULT_TRANSPOSE_CONFIG,
  targetTuning: TuningSpec = mandolinStandard(),
): TransposedEvent[] {
  if (targetTuning.open_midi_pitches.length !== MANDOLIN_COURSE_COUNT) {
    throw new UnplayablePitchError(
      `Mandolin fretboard solver requires 4 courses, got ${targetTuning.open_midi_pitches.length}.`,
    );
  }
  if (reducedEvents.length === 0) return [];

  const nonRestIndices: number[] = [];
  const resolvedNonRests: EventCandidates[] = [];
  reducedEvents.forEach((ev, idx) => {
    if (!ev.folded_event.is_rest) {
      nonRestIndices.push(idx);
      resolvedNonRests.push(resolveEventCandidates(ev, targetTuning, config));
    }
  });

  const chosenStates = new Map<number, MandolinPlacement[]>();
  const resolvedByOrigIdx = new Map<number, EventCandidates>();

  if (resolvedNonRests.length > 0) {
    const nSteps = resolvedNonRests.length;
    const dpCosts: number[][] = [];
    const dpAnchors: (number | null)[][] = [];
    const backpointers: number[][] = [];

    const firstCands = resolvedNonRests[0].candidates;
    dpCosts.push(firstCands.map((s) => emissionCost(s, config)));
    dpAnchors.push(firstCands.map((s) => stateAnchor(s)));
    backpointers.push(new Array<number>(firstCands.length).fill(-1));

    for (let t = 1; t < nSteps; t++) {
      const prevEv = resolvedNonRests[t - 1];
      const currEv = resolvedNonRests[t];
      const samePhrase =
        prevEv.reducedEvent.folded_event.phrase_id === currEv.reducedEvent.folded_event.phrase_id;

      const prevCands = prevEv.candidates;
      const currCands = currEv.candidates;
      const currCosts = new Array<number>(currCands.length).fill(Infinity);
      const currAnchors = new Array<number | null>(currCands.length).fill(null);
      const currBp = new Array<number>(currCands.length).fill(0);

      for (let j = 0; j < currCands.length; j++) {
        const currState = currCands[j];
        const emCost = emissionCost(currState, config);

        if (!samePhrase) {
          let bestPrevIdx = 0;
          for (let i = 1; i < dpCosts[t - 1].length; i++) {
            if (dpCosts[t - 1][i] < dpCosts[t - 1][bestPrevIdx]) bestPrevIdx = i;
          }
          currCosts[j] = dpCosts[t - 1][bestPrevIdx] + emCost;
          currAnchors[j] = stateAnchor(currState);
          currBp[j] = bestPrevIdx;
          continue;
        }

        let bestTotal = Infinity;
        let bestPrevIdx = 0;
        let bestAnchor: number | null = null;
        for (let i = 0; i < prevCands.length; i++) {
          const [tCost, nextAnchor] = transitionCost(
            prevCands[i],
            dpAnchors[t - 1][i],
            currState,
            config,
          );
          const total = dpCosts[t - 1][i] + tCost + emCost;
          if (total < bestTotal) {
            bestTotal = total;
            bestPrevIdx = i;
            bestAnchor = nextAnchor;
          }
        }
        currCosts[j] = bestTotal;
        currAnchors[j] = bestAnchor;
        currBp[j] = bestPrevIdx;
      }

      dpCosts.push(currCosts);
      dpAnchors.push(currAnchors);
      backpointers.push(currBp);
    }

    const bestStateIndices = new Array<number>(nSteps).fill(0);
    let lastBest = 0;
    for (let i = 1; i < dpCosts[nSteps - 1].length; i++) {
      if (dpCosts[nSteps - 1][i] < dpCosts[nSteps - 1][lastBest]) lastBest = i;
    }
    bestStateIndices[nSteps - 1] = lastBest;
    for (let t = nSteps - 2; t >= 0; t--) {
      bestStateIndices[t] = backpointers[t + 1][bestStateIndices[t + 1]];
    }

    nonRestIndices.forEach((origIdx, t) => {
      const evCands = resolvedNonRests[t];
      chosenStates.set(origIdx, evCands.candidates[bestStateIndices[t]]);
      resolvedByOrigIdx.set(origIdx, evCands);
    });
  }

  return reducedEvents.map((reduced, idx): TransposedEvent => {
    const fe = reduced.folded_event;
    if (fe.is_rest) {
      return {
        offset_beats: fe.offset_beats,
        duration_beats: fe.duration_beats,
        placements: [],
        original_midi_pitches: [],
        dropped_midi_pitches: [],
        chord_symbol: fe.chord_symbol,
        lyric: fe.lyric ?? null,
        used_dictionary_voicing: false,
        warnings: [...fe.warnings],
      };
    }
    const evCands = resolvedByOrigIdx.get(idx)!;
    return {
      offset_beats: fe.offset_beats,
      duration_beats: fe.duration_beats,
      placements: chosenStates.get(idx)!,
      original_midi_pitches: fe.notes.map((n) => n.original_midi),
      dropped_midi_pitches: evCands.droppedPitches,
      chord_symbol: fe.chord_symbol,
      lyric: fe.lyric ?? null,
      used_dictionary_voicing: reduced.used_dictionary_voicing,
      warnings: evCands.warnings,
    };
  });
}
