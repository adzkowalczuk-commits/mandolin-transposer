import {
  SKILL_PRESET_CONFIGS,
  type ChordVoicingTier,
  type DetectedMusicFormat,
  type SkillPresetInfo,
  type SongEntry,
  type TransposeConfig,
  type TuningPresetName,
  type TuningSpec,
} from "../types/transposer";

export type { DetectedMusicFormat, SongEntry };

export const MANDOLIN_OPEN_MIDI: readonly [number, number, number, number] = [55, 62, 69, 76];
export const MANDOLIN_MIN_MIDI = 55;
export const MANDOLIN_MAX_PHYSICAL_FRET = 20;
export const MANDOLIN_MAX_MIDI = 96;
export const MANDOLIN_COURSE_COUNT = 4;

export const GUITAR_STANDARD_MIDI: readonly number[] = [40, 45, 50, 55, 59, 64];
export const GUITAR_DROP_D_MIDI: readonly number[] = [38, 45, 50, 55, 59, 64];
export const GUITAR_DADGAD_MIDI: readonly number[] = [38, 45, 50, 55, 57, 62];
export const GUITAR_EB_MIDI: readonly number[] = [39, 44, 49, 54, 58, 63];

export class TranspositionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranspositionError";
  }
}

export class InvalidTuningError extends TranspositionError {
  constructor(message: string) {
    super(message);
    this.name = "InvalidTuningError";
  }
}

export class UnplayablePitchError extends TranspositionError {
  constructor(message: string) {
    super(message);
    this.name = "UnplayablePitchError";
  }
}

export function validateTuning(tuning: TuningSpec): TuningSpec {
  if (!tuning.name.trim()) {
    throw new InvalidTuningError("Tuning name must be non-empty.");
  }
  if (tuning.open_midi_pitches.length === 0) {
    throw new InvalidTuningError("Tuning must have at least one open MIDI pitch.");
  }
  if (!Number.isInteger(tuning.capo) || tuning.capo < 0 || tuning.capo > 12) {
    throw new InvalidTuningError(`Capo must be an integer in 0..12, got ${tuning.capo}.`);
  }
  for (const pitch of tuning.open_midi_pitches) {
    if (!Number.isInteger(pitch) || pitch < 0 || pitch > 127) {
      throw new InvalidTuningError(`Open MIDI pitch ${pitch} is out of valid range 0..127.`);
    }
    if (pitch + tuning.capo > 127) {
      throw new InvalidTuningError(
        `Effective open pitch ${pitch + tuning.capo} exceeds MIDI maximum 127.`,
      );
    }
  }
  return tuning;
}

export function effectiveOpenMidiPitches(tuning: TuningSpec): number[] {
  return tuning.open_midi_pitches.map((p) => p + tuning.capo);
}

/**
 * Convert a 1-based TAB string index (1 = highest, N = lowest) and fret into a MIDI pitch.
 */
export function fretToMidi(tuning: TuningSpec, stringIndex1Based: number, fret: number): number {
  const n = tuning.open_midi_pitches.length;
  if (!Number.isInteger(stringIndex1Based) || stringIndex1Based < 1 || stringIndex1Based > n) {
    throw new InvalidTuningError(
      `String index ${stringIndex1Based} out of bounds for tuning '${tuning.name}' (valid range: 1..${n}).`,
    );
  }
  if (!Number.isInteger(fret) || fret < 0) {
    throw new UnplayablePitchError(`Fret number must be a non-negative integer, got ${fret}.`);
  }
  const lowToHighIdx = n - stringIndex1Based;
  const midi = tuning.open_midi_pitches[lowToHighIdx] + tuning.capo + fret;
  if (midi > 127) {
    throw new UnplayablePitchError(
      `Resulting MIDI pitch ${midi} (string ${stringIndex1Based}, fret ${fret}, capo ${tuning.capo}) exceeds MIDI maximum 127.`,
    );
  }
  return midi;
}

export function guitarStandard(capo = 0): TuningSpec {
  return validateTuning({
    name: "Guitar Standard",
    open_midi_pitches: [...GUITAR_STANDARD_MIDI],
    capo,
  });
}

export function guitarDropD(capo = 0): TuningSpec {
  return validateTuning({
    name: "Guitar Drop D",
    open_midi_pitches: [...GUITAR_DROP_D_MIDI],
    capo,
  });
}

export function guitarDadgad(capo = 0): TuningSpec {
  return validateTuning({
    name: "Guitar DADGAD",
    open_midi_pitches: [...GUITAR_DADGAD_MIDI],
    capo,
  });
}

export function guitarEb(capo = 0): TuningSpec {
  return validateTuning({
    name: "Guitar Half-Step Down (Eb)",
    open_midi_pitches: [...GUITAR_EB_MIDI],
    capo,
  });
}

export function mandolinStandard(capo = 0): TuningSpec {
  return validateTuning({
    name: "Mandolin Standard",
    open_midi_pitches: [...MANDOLIN_OPEN_MIDI],
    capo,
  });
}

export function resolveTuningPreset(preset: TuningPresetName, capo = 0): TuningSpec {
  switch (preset) {
    case "standard":
      return guitarStandard(capo);
    case "drop_d":
      return guitarDropD(capo);
    case "dadgad":
      return guitarDadgad(capo);
    case "eb":
      return guitarEb(capo);
  }
}

export function beatsPerMeasure(timeSignature: [number, number]): number {
  const [num, den] = timeSignature;
  return num * (4.0 / den);
}

export function getSkillPreset(level: ChordVoicingTier): TransposeConfig {
  return { ...SKILL_PRESET_CONFIGS[level] };
}

export const SKILL_PRESETS: readonly SkillPresetInfo[] = [
  {
    id: "beginner",
    label: "Beginner",
    description:
      "First-position frets (<=6, prefers 0-3), note-level octave folding, single-note melody lines, open chords, simplified extensions, fewer passing chords, and auto open-key shift.",
    config: getSkillPreset("beginner"),
  },
  {
    id: "intermediate",
    label: "Intermediate",
    description:
      "Balanced open and closed voicings up to fret 12, full 4-course chords, and preserved guitar techniques.",
    config: getSkillPreset("intermediate"),
  },
  {
    id: "expert",
    label: "Expert",
    description:
      "Full 20-fret neck range, closed bluegrass chop voicings, wide stretches, and minimal hand-position constraints.",
    config: getSkillPreset("expert"),
  },
];

export function validateConfig(config: TransposeConfig): TransposeConfig {
  if (config.max_fret < 5 || config.max_fret > MANDOLIN_MAX_PHYSICAL_FRET) {
    throw new TranspositionError(`max_fret must be in 5..${MANDOLIN_MAX_PHYSICAL_FRET}.`);
  }
  if (config.preferred_max_fret < 1 || config.preferred_max_fret > config.max_fret) {
    throw new TranspositionError(
      `preferred_max_fret (${config.preferred_max_fret}) must be in 1..${config.max_fret}.`,
    );
  }
  if (config.max_chord_stretch < 2 || config.max_chord_stretch > 7) {
    throw new TranspositionError("max_chord_stretch must be in 2..7.");
  }
  if (config.max_simultaneous_notes < 1 || config.max_simultaneous_notes > MANDOLIN_COURSE_COUNT) {
    throw new TranspositionError("max_simultaneous_notes must be in 1..4.");
  }
  if (config.semitone_shift < -6 || config.semitone_shift > 6) {
    throw new TranspositionError("semitone_shift must be in -6..6.");
  }
  return config;
}
