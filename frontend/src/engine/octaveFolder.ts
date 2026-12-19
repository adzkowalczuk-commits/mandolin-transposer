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

function foldSinglePitch(pitch: number, minValid: number, maxValid: number): [number, number] {
  let shift = 0;
  let current = pitch;
  while (current < minValid) {
    current += 12;
    shift += 12;
  }
  while (current > maxValid) {
    current -= 12;
    shift -= 12;
  }
  if (current < minValid || current > maxValid) {
    throw new UnplayablePitchError(
      `MIDI pitch ${pitch} cannot be folded into range [${minValid}, ${maxValid}].`,
    );
  }
  return [current, shift];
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
    for (const item of timeline) {
      if (item.event.is_rest) continue;
      const foldedNotes: FoldedNote[] = item.event.notes.map((note) => {
        const [foldedPitch, shift] = foldSinglePitch(note.midi_pitch, minValid, maxValid);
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

      for (const item of phraseItems) {
        const foldedNotes: FoldedNote[] = [];
        const eventWarnings: string[] = [];

        for (const note of item.event.notes) {
          let shifted = note.midi_pitch + uniformShift;
          let totalShift = uniformShift;
          let noteWarning: string | null = null;

          if (shifted > maxValid) {
            let clampSemitones = 0;
            while (shifted > maxValid) {
              shifted -= 12;
              totalShift -= 12;
              clampSemitones += 12;
            }
            noteWarning = `Clamped high outlier note by -${clampSemitones} semitones after phrase shift`;
            eventWarnings.push(noteWarning);
          }

          if (shifted < minValid) {
            throw new UnplayablePitchError(
              `MIDI pitch ${note.midi_pitch} could not be folded cleanly into [${minValid}, ${maxValid}].`,
            );
          }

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
