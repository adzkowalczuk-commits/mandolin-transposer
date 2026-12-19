import { Midi } from "@tonejs/midi";
import { guitarStandard, TranspositionError } from "../engine/models";
import type {
  ChordEvent,
  InspectResponse,
  Measure,
  NoteEvent,
  ScoreIR,
  TrackOrPartInfo,
  TuningSpec,
} from "../types/transposer";

const VALID_DENOMINATORS = new Set([1, 2, 4, 8, 16, 32, 64]);

export class MidiParseError extends TranspositionError {
  constructor(message: string) {
    super(message);
    this.name = "MidiParseError";
  }
}

function loadMidi(bytes: Uint8Array): Midi {
  if (!bytes || bytes.length === 0) {
    throw new MidiParseError("Uploaded MIDI file is empty.");
  }
  try {
    return new Midi(bytes);
  } catch (err) {
    throw new MidiParseError(
      `Failed to parse MIDI file: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function isPercussionMidiTrack(track: Midi["tracks"][number]): boolean {
  return track.channel === 9 || Boolean(track.instrument?.percussion);
}

export function inspectMidiBytes(bytes: Uint8Array, filename: string): InspectResponse {
  const midi = loadMidi(bytes);
  const tracks: TrackOrPartInfo[] = midi.tracks.map((track, idx) => ({
    index: idx,
    name: (track.name || track.instrument?.name || `Track ${idx + 1}`).trim(),
    is_percussion: isPercussionMidiTrack(track),
    string_count: null,
    instrument: track.instrument?.name || null,
    capo: 0,
    measure_count: null,
  }));

  return {
    filename,
    format: "midi",
    title: (midi.name || filename.replace(/\.[^.]+$/, "") || "Untitled MIDI").trim(),
    artist: null,
    tracks,
  };
}

export function parseMidiBytes(
  bytes: Uint8Array,
  filename: string,
  options: { trackIndex?: number | null; tuningOverride?: TuningSpec | null } = {},
): ScoreIR {
  const midi = loadMidi(bytes);
  if (midi.tracks.length === 0) {
    throw new MidiParseError("MIDI file contains no tracks.");
  }

  let track: Midi["tracks"][number] | undefined;
  if (options.trackIndex !== undefined && options.trackIndex !== null) {
    if (options.trackIndex < 0 || options.trackIndex >= midi.tracks.length) {
      throw new MidiParseError(
        `Track index ${options.trackIndex} out of bounds (available: 0..${midi.tracks.length - 1}).`,
      );
    }
    track = midi.tracks[options.trackIndex];
    if (isPercussionMidiTrack(track)) {
      throw new MidiParseError(`Selected track ${options.trackIndex} is a percussion track.`);
    }
  } else {
    track =
      midi.tracks.find((t) => !isPercussionMidiTrack(t) && t.notes.length > 0 && /guitar/i.test(t.name || t.instrument?.name || "")) ??
      midi.tracks.find((t) => !isPercussionMidiTrack(t) && t.notes.length > 0);
  }

  if (!track || track.notes.length === 0) {
    throw new MidiParseError("No pitched track with notes found in MIDI file.");
  }

  const ppq = midi.header.ppq || 480;
  const firstTs = midi.header.timeSignatures[0]?.timeSignature ?? [4, 4];
  const num = Math.max(1, firstTs[0] ?? 4);
  const den = VALID_DENOMINATORS.has(firstTs[1] ?? 4) ? (firstTs[1] ?? 4) : 4;
  const timeSig: [number, number] = [num, den];
  const beatsPerBar = num * (4.0 / den);
  const tempoBpm = midi.header.tempos[0]?.bpm ?? 120;

  // Quantize note starts and durations to 1/16th beat (0.25 quarter-note) grid
  const quantize = (beats: number): number => Math.round(beats * 4) / 4;

  const byMeasure = new Map<number, Map<number, NoteEvent[]>>();
  let maxMeasureIdx = 0;

  for (const n of track.notes) {
    const startBeats = quantize(n.ticks / ppq);
    const durBeats = Math.max(0.25, quantize(n.durationTicks / ppq));
    const measureIdx = Math.floor(startBeats / beatsPerBar);
    const offsetInBar = Math.round((startBeats - measureIdx * beatsPerBar) * 10000) / 10000;
    if (measureIdx > maxMeasureIdx) maxMeasureIdx = measureIdx;

    if (!byMeasure.has(measureIdx)) byMeasure.set(measureIdx, new Map());
    const offsetMap = byMeasure.get(measureIdx)!;
    const list = offsetMap.get(offsetInBar) ?? [];
    list.push({
      midi_pitch: Math.max(0, Math.min(127, n.midi)),
      duration_beats: Math.min(durBeats, beatsPerBar - offsetInBar) || 0.25,
      source_string: null,
      source_fret: null,
      technique: null,
    });
    offsetMap.set(offsetInBar, list);
  }

  const measures: Measure[] = [];
  for (let mIdx = 0; mIdx <= maxMeasureIdx; mIdx++) {
    const offsetMap = byMeasure.get(mIdx);
    if (!offsetMap || offsetMap.size === 0) {
      measures.push({
        number: mIdx + 1,
        time_signature: timeSig,
        tempo_bpm: mIdx === 0 ? tempoBpm : null,
        events: [
          {
            offset_beats: 0,
            duration_beats: beatsPerBar,
            notes: [],
            is_rest: true,
            chord_symbol: null,
          },
        ],
      });
      continue;
    }

    const sortedOffsets = Array.from(offsetMap.keys()).sort((a, b) => a - b);
    const events: ChordEvent[] = sortedOffsets.map((off) => {
      const notes = offsetMap.get(off)!;
      const dur = Math.max(...notes.map((item) => item.duration_beats));
      return {
        offset_beats: off,
        duration_beats: dur,
        notes,
        is_rest: false,
        chord_symbol: null,
      };
    });

    measures.push({
      number: mIdx + 1,
      time_signature: timeSig,
      tempo_bpm: mIdx === 0 ? tempoBpm : null,
      events,
    });
  }

  return {
    title: (midi.name || filename.replace(/\.[^.]+$/, "") || "Untitled MIDI").trim(),
    artist: null,
    source_tuning: options.tuningOverride ?? guitarStandard(),
    measures,
  };
}
