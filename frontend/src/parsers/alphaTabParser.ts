import * as alphaTab from "@coderline/alphatab";
import { guitarStandard, TranspositionError, validateTuning } from "../engine/models";
import type {
  ChordEvent,
  InspectResponse,
  Measure,
  NoteEvent,
  ScoreIR,
  TechniqueType,
  TrackOrPartInfo,
  TuningSpec,
} from "../types/transposer";

const QUARTER_TICKS = 960; // alphaTab MidiUtils.QuarterTime = 960
const VALID_DENOMINATORS = new Set([1, 2, 4, 8, 16, 32, 64]);

export class AlphaTabParseError extends TranspositionError {
  constructor(message: string) {
    super(message);
    this.name = "AlphaTabParseError";
  }
}

function loadAlphaTabScore(bytes: Uint8Array): alphaTab.model.Score {
  if (!bytes || bytes.length === 0) {
    throw new AlphaTabParseError("Uploaded score file is empty.");
  }
  try {
    const settings = new alphaTab.Settings();
    return alphaTab.importer.ScoreLoader.loadScoreFromBytes(bytes, settings);
  } catch (err) {
    throw new AlphaTabParseError(
      `Failed to parse score file with alphaTab: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function isTrackPercussion(track: alphaTab.model.Track): boolean {
  if (track.playbackInfo?.primaryChannel === 9) return true;
  return track.staves.every((s) => s.isPercussion);
}

function extractTrackTuning(track: alphaTab.model.Track): TuningSpec {
  const staff = track.staves.find((s) => s.stringTuning.tunings.length > 0) ?? track.staves[0];
  const rawTuning = staff?.stringTuning?.tunings ?? [];
  const capo = Math.max(0, Math.min(12, staff?.capo ?? 0));

  if (rawTuning.length === 0) {
    return guitarStandard(capo);
  }
  // alphaTab stores string tunings high-to-low; reverse to canonical low-to-high
  const lowToHigh = [...rawTuning].reverse().map((p) => Math.max(0, Math.min(127, Math.round(p))));
  return validateTuning({
    name: `${(track.name || "Track").trim()} Tuning`,
    open_midi_pitches: lowToHigh,
    capo,
  });
}

function extractNoteTechnique(note: alphaTab.model.Note): TechniqueType | null {
  if (note.isHammerPullOrigin || note.isHammerPullDestination) return "hammer_on";
  if (
    note.slideInType !== alphaTab.model.SlideInType.None ||
    note.slideOutType !== alphaTab.model.SlideOutType.None
  ) {
    return "slide";
  }
  if (note.hasBend) return "bend";
  if (note.isPalmMute) return "mute";
  return null;
}

export function inspectAlphaTabBytes(
  bytes: Uint8Array,
  filename: string,
): InspectResponse {
  const score = loadAlphaTabScore(bytes);
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  const format = ["xml", "musicxml", "mxl"].includes(ext) ? "musicxml" : "guitar_pro";

  const tracks: TrackOrPartInfo[] = score.tracks.map((track, idx) => {
    const staff = track.staves[0];
    const stringCount = staff?.stringTuning?.tunings?.length || null;
    return {
      index: idx,
      name: (track.name || `Track ${idx + 1}`).trim(),
      is_percussion: isTrackPercussion(track),
      string_count: stringCount,
      instrument: null,
      capo: staff?.capo ?? 0,
      measure_count: staff?.bars.length ?? 0,
    };
  });

  return {
    filename,
    format,
    title: (score.title || filename.replace(/\.[^.]+$/, "") || "Untitled Score").trim(),
    artist: (score.artist || "").trim() || null,
    tracks,
  };
}

export function parseAlphaTabBytes(
  bytes: Uint8Array,
  filename: string,
  options: { trackIndex?: number | null; tuningOverride?: TuningSpec | null } = {},
): ScoreIR {
  const score = loadAlphaTabScore(bytes);
  if (score.tracks.length === 0) {
    throw new AlphaTabParseError("Score contains no tracks.");
  }

  let track: alphaTab.model.Track | undefined;
  if (options.trackIndex !== undefined && options.trackIndex !== null) {
    if (options.trackIndex < 0 || options.trackIndex >= score.tracks.length) {
      throw new AlphaTabParseError(
        `Track index ${options.trackIndex} out of bounds (available: 0..${score.tracks.length - 1}).`,
      );
    }
    track = score.tracks[options.trackIndex];
    if (isTrackPercussion(track)) {
      throw new AlphaTabParseError(`Selected track ${options.trackIndex} is a percussion track.`);
    }
  } else {
    track =
      score.tracks.find((t) => !isTrackPercussion(t) && (t.staves[0]?.stringTuning.tunings.length ?? 0) === 6) ??
      score.tracks.find((t) => !isTrackPercussion(t));
  }

  if (!track) {
    throw new AlphaTabParseError("No pitched (non-percussion) track found in score.");
  }

  const staff = track.staves.find((s) => !s.isPercussion) ?? track.staves[0];
  if (!staff || staff.bars.length === 0) {
    throw new AlphaTabParseError("Selected track contains no measures.");
  }

  const tuning = options.tuningOverride ?? extractTrackTuning(track);
  const measures: Measure[] = [];

  staff.bars.forEach((bar, barIdx) => {
    const masterBar = score.masterBars[barIdx];
    const num = Math.max(1, masterBar?.timeSignatureNumerator ?? 4);
    const rawDen = masterBar?.timeSignatureDenominator ?? 4;
    const den = VALID_DENOMINATORS.has(rawDen) ? rawDen : 4;
    const tempoBpm =
      masterBar?.tempoAutomation?.value && masterBar.tempoAutomation.value > 0
        ? masterBar.tempoAutomation.value
        : barIdx === 0 && score.tempo > 0
          ? score.tempo
          : null;

    const primaryVoice = bar.voices[0];
    const events: ChordEvent[] = [];

    if (primaryVoice && primaryVoice.beats.length > 0) {
      let offsetBeats = 0;
      for (const beat of primaryVoice.beats) {
        const durationBeats = Math.max(
          0.0625,
          Math.round((beat.playbackDuration / QUARTER_TICKS) * 10000) / 10000,
        );
        const chordSymbol = beat.chord?.name?.trim() || null;

        if (beat.isRest || beat.isEmpty) {
          events.push({
            offset_beats: Math.round(offsetBeats * 10000) / 10000,
            duration_beats: durationBeats,
            notes: [],
            is_rest: true,
            chord_symbol: chordSymbol,
          });
          offsetBeats += durationBeats;
          continue;
        }

        const notes: NoteEvent[] = [];
        for (const note of beat.notes) {
          if (note.isDead || note.isTieDestination) continue;
          const midiPitch = Math.round(note.realValue);
          if (midiPitch < 0 || midiPitch > 127) continue;

          // alphaTab numbers strings 1=lowest..N=highest on note.string; map to TAB 1=highest
          const nStrings = tuning.open_midi_pitches.length;
          const sourceString =
            note.string >= 1 && note.string <= nStrings ? nStrings - note.string + 1 : null;
          const sourceFret = note.fret >= 0 ? note.fret : null;

          notes.push({
            midi_pitch: midiPitch,
            duration_beats: durationBeats,
            source_string: sourceString,
            source_fret: sourceFret,
            technique: extractNoteTechnique(note),
          });
        }

        if (notes.length > 0) {
          events.push({
            offset_beats: Math.round(offsetBeats * 10000) / 10000,
            duration_beats: durationBeats,
            notes,
            is_rest: false,
            chord_symbol: chordSymbol,
          });
        } else {
          events.push({
            offset_beats: Math.round(offsetBeats * 10000) / 10000,
            duration_beats: durationBeats,
            notes: [],
            is_rest: true,
            chord_symbol: chordSymbol,
          });
        }

        offsetBeats += durationBeats;
      }
    }

    measures.push({
      number: barIdx + 1,
      time_signature: [num, den],
      tempo_bpm: tempoBpm,
      events,
    });
  });

  return {
    title: (score.title || filename.replace(/\.[^.]+$/, "") || "Untitled Score").trim(),
    artist: (score.artist || "").trim() || null,
    source_tuning: tuning,
    measures,
  };
}
