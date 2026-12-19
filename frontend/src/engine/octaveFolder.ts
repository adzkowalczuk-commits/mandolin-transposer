import {
  DEFAULT_TRANSPOSE_CONFIG,
  type ChordEvent,
  type ScoreIR,
  type TechniqueType,
  type TransposeConfig,
  type TuningSpec,
} from "../types/transposer";
import {
  beatsPerMeasure,
  effectiveOpenMidiPitches,
  mandolinStandard,
  UnplayablePitchError,
} from "./models";

const OCTAVE_CANDIDATE_SHIFTS = [-3, -2, -1, 0, 1, 2, 3] as const;

export interface FoldedNote {
  original_midi: number;
  folded_midi: number;
  octave_shift_applied: number;
  duration_beats: number;
  source_string: number | null;
  source_fret: number | null;
  technique: TechniqueType | null;
  warning: string | null;
}

export interface FoldedEvent {
  measure_index: number;
  measure_number: number;
  event_index: number;
  offset_beats: number;
  abs_start_beats: number;
  duration_beats: number;
  is_rest: boolean;
  phrase_id: number | null;
  chord_symbol: string | null;
  lyric?: string | null;
  notes: FoldedNote[];
  warnings: string[];
}

interface TimelineItem {
  flatIndex: number;
  measureIndex: number;
  measureNumber: number;
  eventIndex: number;
  absStart: number;
  absEnd: number;
  event: ChordEvent;
}

function validPitchBounds(config: TransposeConfig, targetTuning: TuningSpec): [number, number] {
  const effective = effectiveOpenMidiPitches(targetTuning);
  const minValid = Math.min(...effective);
  const maxValid = Math.max(...effective) + config.max_fret;
  if (maxValid - minValid < 12) {
    throw new UnplayablePitchError(
      `Target instrument range [${minValid}, ${maxValid}] is narrower than one octave.`,
    );
  }
  return [minValid, maxValid];
}

function isPitchReachable(
  midiPitch: number,
  effectiveOpen: readonly number[],
  maxFret: number,
): boolean {
  return effectiveOpen.some((openMidi) => {
    const fret = midiPitch - openMidi;
    return fret >= 0 && fret <= maxFret;
  });
}

function bestReachableOctave(
  pitch: number,
  effectiveOpen: readonly number[],
  maxFret: number,
  prevPitch: number | null = null,
): [number, number] {
  if (isPitchReachable(pitch, effectiveOpen, maxFret)) {
    return [pitch, 0];
  }

  const candidates: { absK: number; leap: number; k: number }[] = [];
  for (const k of OCTAVE_CANDIDATE_SHIFTS) {
    if (k === 0) continue;
    const cand = pitch + 12 * k;
    if (cand >= 0 && cand <= 127 && isPitchReachable(cand, effectiveOpen, maxFret)) {
      const leap = prevPitch !== null ? Math.abs(cand - prevPitch) : 0;
      candidates.push({ absK: Math.abs(k), leap, k });
    }
  }

  if (candidates.length === 0) {
    throw new UnplayablePitchError(
      `MIDI pitch ${pitch} has no reachable octave within max_fret=${maxFret}.`,
    );
  }

  candidates.sort((a, b) => {
    if (a.absK !== b.absK) return a.absK - b.absK;
    if (a.leap !== b.leap) return a.leap - b.leap;
    return b.k - a.k;
  });

  const shift = 12 * candidates[0].k;
  return [pitch + shift, shift];
}

function rangesDivergeSharply(prevEvent: ChordEvent, currEvent: ChordEvent): boolean {
  const prevN = prevEvent.notes.length;
  const currN = currEvent.notes.length;
  const isSwitch = (prevN === 1 && currN > 2) || (prevN > 2 && currN === 1);
  if (!isSwitch) return false;
  const prevMin = Math.min(...prevEvent.notes.map((n) => n.midi_pitch));
  const currMin = Math.min(...currEvent.notes.map((n) => n.midi_pitch));
  return Math.abs(prevMin - currMin) >= 12;
}

function flattenScore(score: ScoreIR): TimelineItem[] {
  const items: TimelineItem[] = [];
  let measureStart = 0;
  let flatIdx = 0;

  score.measures.forEach((measure, mIdx) => {
    const indexed = measure.events.map((ev, eIdx) => ({ eIdx, ev }));
    indexed.sort((a, b) => a.ev.offset_beats - b.ev.offset_beats);
    for (const { eIdx, ev } of indexed) {
      const absStart = measureStart + ev.offset_beats;
      const absEnd = absStart + ev.duration_beats;
      items.push({
        flatIndex: flatIdx++,
        measureIndex: mIdx,
        measureNumber: measure.number,
        eventIndex: eIdx,
        absStart,
        absEnd,
        event: ev,
      });
    }
    measureStart += beatsPerMeasure(measure.time_signature);
  });

  return items;
}

function segmentPhrases(items: TimelineItem[], restGapBeats: number): TimelineItem[][] {
  const nonRests = items.filter((item) => !item.event.is_rest);
  if (nonRests.length === 0) return [];

  const phrases: TimelineItem[][] = [[nonRests[0]]];
  for (let i = 1; i < nonRests.length; i++) {
    const curr = nonRests[i];
    const lastPhrase = phrases[phrases.length - 1];
    const prev = lastPhrase[lastPhrase.length - 1];
    const gap = curr.absStart - prev.absEnd;
    if (gap >= restGapBeats || rangesDivergeSharply(prev.event, curr.event)) {
      phrases.push([curr]);
    } else {
      lastPhrase.push(curr);
    }
  }
  return phrases;
}

export function foldScore(
  score: ScoreIR,
  config: TransposeConfig = DEFAULT_TRANSPOSE_CONFIG,
  targetTuning: TuningSpec = mandolinStandard(),
): FoldedEvent[] {
  const effectiveOpen = effectiveOpenMidiPitches(targetTuning);
  const [minValid, maxValid] = validPitchBounds(config, targetTuning);
  const timeline = flattenScore(score);
  if (timeline.length === 0) return [];

  const foldedByFlat = new Map<number, FoldedEvent>();

  for (const item of timeline) {
    if (item.event.is_rest) {
      foldedByFlat.set(item.flatIndex, {
        measure_index: item.measureIndex,
        measure_number: item.measureNumber,
        event_index: item.eventIndex,
        offset_beats: item.event.offset_beats,
        abs_start_beats: item.absStart,
        duration_beats: item.event.duration_beats,
        is_rest: true,
        phrase_id: null,
        chord_symbol: item.event.chord_symbol,
        lyric: item.event.lyric ?? null,
        notes: [],
        warnings: [],
      });
    }
  }

  if (config.octave_mode === "note_level") {
    let prevPitch: number | null = null;
    for (const item of timeline) {
      if (item.event.is_rest) continue;
      const foldedNotes: FoldedNote[] = item.event.notes.map((note) => {
        const [foldedPitch, shift] = bestReachableOctave(
          note.midi_pitch,
          effectiveOpen,
          config.max_fret,
          prevPitch,
        );
        prevPitch = foldedPitch;
        return {
          original_midi: note.midi_pitch,
          folded_midi: foldedPitch,
          octave_shift_applied: shift,
          duration_beats: note.duration_beats,
          source_string: note.source_string,
          source_fret: note.source_fret,
          technique: note.technique,
          warning: null,
        };
      });
      foldedByFlat.set(item.flatIndex, {
        measure_index: item.measureIndex,
        measure_number: item.measureNumber,
        event_index: item.eventIndex,
        offset_beats: item.event.offset_beats,
        abs_start_beats: item.absStart,
        duration_beats: item.event.duration_beats,
        is_rest: false,
        phrase_id: 0,
        chord_symbol: item.event.chord_symbol,
        lyric: item.event.lyric ?? item.event.notes.find((n) => n.lyric)?.lyric ?? null,
        notes: foldedNotes,
        warnings: [],
      });
    }
  } else {
    const phrases = segmentPhrases(timeline, config.phrase_rest_gap_beats);
    phrases.forEach((phraseItems, phraseId) => {
      let minPitch = Infinity;
      for (const item of phraseItems) {
        for (const note of item.event.notes) {
          if (note.midi_pitch < minPitch) minPitch = note.midi_pitch;
        }
      }
      const uniformShift =
        minPitch < minValid ? Math.ceil((minValid - minPitch) / 12) * 12 : 0;
      let prevPitch: number | null = null;

      for (const item of phraseItems) {
        const foldedNotes: FoldedNote[] = [];
        const eventWarnings: string[] = [];

        for (const note of item.event.notes) {
          let shifted = note.midi_pitch + uniformShift;
          let totalShift = uniformShift;
          let noteWarning: string | null = null;

          if (shifted > maxValid) {
            const [repaired, extraShift] = bestReachableOctave(
              shifted,
              effectiveOpen,
              config.max_fret,
              prevPitch,
            );
            totalShift += extraShift;
            shifted = repaired;
            noteWarning = `Clamped high outlier note by ${extraShift} semitones after phrase shift`;
            eventWarnings.push(noteWarning);
          } else if (!isPitchReachable(shifted, effectiveOpen, config.max_fret)) {
            const [repaired, extraShift] = bestReachableOctave(
              shifted,
              effectiveOpen,
              config.max_fret,
              prevPitch,
            );
            totalShift += extraShift;
            shifted = repaired;
            const sign = extraShift > 0 ? "+" : "";
            noteWarning = `Folded out-of-range note by ${sign}${extraShift} semitones to fit max_fret`;
            eventWarnings.push(noteWarning);
          }

          prevPitch = shifted;
          foldedNotes.push({
            original_midi: note.midi_pitch,
            folded_midi: shifted,
            octave_shift_applied: totalShift,
            duration_beats: note.duration_beats,
            source_string: note.source_string,
            source_fret: note.source_fret,
            technique: note.technique,
            warning: noteWarning,
          });
        }

        foldedByFlat.set(item.flatIndex, {
          measure_index: item.measureIndex,
          measure_number: item.measureNumber,
          event_index: item.eventIndex,
          offset_beats: item.event.offset_beats,
          abs_start_beats: item.absStart,
          duration_beats: item.event.duration_beats,
          is_rest: false,
          phrase_id: phraseId,
          chord_symbol: item.event.chord_symbol,
          lyric: item.event.lyric ?? item.event.notes.find((n) => n.lyric)?.lyric ?? null,
          notes: foldedNotes,
          warnings: eventWarnings,
        });
      }
    });
  }

  return timeline.map((item) => foldedByFlat.get(item.flatIndex)!);
}
