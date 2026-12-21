export type TuningPresetName = "standard" | "drop_d" | "dadgad" | "eb";
export type OctaveMode = "phrase_aware" | "note_level";
export type TechniqueType = "hammer_on" | "pull_off" | "slide" | "bend" | "mute";
export type ChordVoicingTier = "beginner" | "intermediate" | "expert";
export type SkillLevel = ChordVoicingTier | "custom";

export type DetectedMusicFormat =
  | "ascii_tab"
  | "chords_lyrics"
  | "chordpro"
  | "hybrid"
  | "single_staff"
  | "pvg_grand_staff"
  | "dual_staff_tab"
  | "chord_grid";

export interface SongEntry {
  id: string;
  index: number;
  title: string;
  artist: string | null;
  startPage: number;
  endPage: number;
  rawTextSlice: string | null;
  detectedFormat: DetectedMusicFormat;
}

export interface TuningSpec {
  name: string;
  open_midi_pitches: number[];
  capo: number;
}

export interface TransposeConfig {
  skill_level: SkillLevel;
  octave_mode: OctaveMode;
  phrase_rest_gap_beats: number;
  max_fret: number;
  preferred_max_fret: number;
  max_chord_stretch: number;
  max_simultaneous_notes: number;
  chord_voicing_tier: ChordVoicingTier;
  use_chord_dictionary: boolean;
  strip_techniques: boolean;
  simplify_fast_ornaments: boolean;
  simplify_chord_extensions: boolean;
  reduce_passing_chords: boolean;
  auto_open_key: boolean;
  max_key_shift_semitones: number;
  semitone_shift: number;
  open_course_bonus: number;
  hand_shift_weight: number;
  chord_stretch_weight: number;
  ascii_line_width: number;
}

export const SKILL_PRESET_CONFIGS: Record<ChordVoicingTier, TransposeConfig> = {
  beginner: {
    skill_level: "beginner",
    octave_mode: "note_level",
    phrase_rest_gap_beats: 2.0,
    max_fret: 6,
    preferred_max_fret: 3,
    max_chord_stretch: 2,
    max_simultaneous_notes: 1,
    chord_voicing_tier: "beginner",
    use_chord_dictionary: true,
    strip_techniques: true,
    simplify_fast_ornaments: true,
    simplify_chord_extensions: true,
    reduce_passing_chords: true,
    auto_open_key: true,
    max_key_shift_semitones: 2,
    semitone_shift: 0,
    open_course_bonus: -3.0,
    hand_shift_weight: 2.5,
    chord_stretch_weight: 1.2,
    ascii_line_width: 80,
  },
  intermediate: {
    skill_level: "intermediate",
    octave_mode: "phrase_aware",
    phrase_rest_gap_beats: 2.0,
    max_fret: 12,
    preferred_max_fret: 7,
    max_chord_stretch: 5,
    max_simultaneous_notes: 4,
    chord_voicing_tier: "intermediate",
    use_chord_dictionary: true,
    strip_techniques: false,
    simplify_fast_ornaments: false,
    simplify_chord_extensions: false,
    reduce_passing_chords: false,
    auto_open_key: false,
    max_key_shift_semitones: 2,
    semitone_shift: 0,
    open_course_bonus: -1.5,
    hand_shift_weight: 1.2,
    chord_stretch_weight: 0.8,
    ascii_line_width: 80,
  },
  expert: {
    skill_level: "expert",
    octave_mode: "phrase_aware",
    phrase_rest_gap_beats: 2.0,
    max_fret: 20,
    preferred_max_fret: 12,
    max_chord_stretch: 6,
    max_simultaneous_notes: 4,
    chord_voicing_tier: "expert",
    use_chord_dictionary: true,
    strip_techniques: false,
    simplify_fast_ornaments: false,
    simplify_chord_extensions: false,
    reduce_passing_chords: false,
    auto_open_key: false,
    max_key_shift_semitones: 2,
    semitone_shift: 0,
    open_course_bonus: 0.0,
    hand_shift_weight: 0.7,
    chord_stretch_weight: 0.5,
    ascii_line_width: 80,
  },
};

export const DEFAULT_TRANSPOSE_CONFIG: TransposeConfig = SKILL_PRESET_CONFIGS.intermediate;

export interface SkillPresetInfo {
  id: ChordVoicingTier;
  label: string;
  description: string;
  config: TransposeConfig;
}

export interface NoteEvent {
  midi_pitch: number;
  duration_beats: number;
  source_string: number | null;
  source_fret: number | null;
  technique: TechniqueType | null;
  lyric?: string | null;
}

export interface ChordEvent {
  offset_beats: number;
  duration_beats: number;
  notes: NoteEvent[];
  is_rest: boolean;
  chord_symbol: string | null;
  lyric?: string | null;
}

export interface Measure {
  number: number;
  time_signature: [number, number];
  tempo_bpm: number | null;
  events: ChordEvent[];
}

export interface ScoreIR {
  title: string;
  artist: string | null;
  source_tuning: TuningSpec;
  measures: Measure[];
}

export interface MandolinPlacement {
  course: number;
  fret: number;
  midi_pitch: number;
  octave_shift_applied: number;
  technique: string | null;
}

export interface TransposedEvent {
  offset_beats: number;
  duration_beats: number;
  placements: MandolinPlacement[];
  original_midi_pitches: number[];
  dropped_midi_pitches: number[];
  chord_symbol: string | null;
  lyric?: string | null;
  used_dictionary_voicing: boolean;
  warnings: string[];
}

export interface TransposedMeasure {
  number: number;
  time_signature: [number, number];
  tempo_bpm?: number | null;
  events: TransposedEvent[];
}

export interface TransposedScore {
  title: string;
  artist: string | null;
  target_tuning: TuningSpec;
  config: TransposeConfig;
  measures: TransposedMeasure[];
  summary_warnings: string[];
  applied_semitone_shift: number;
  detected_key_before: string | null;
  effective_key_after: string | null;
}

export interface HealthResponse {
  status: string;
  version: string;
}

export interface TrackOrPartInfo {
  index: number;
  name: string;
  is_percussion: boolean;
  string_count: number | null;
  instrument: string | null;
  capo: number | null;
  measure_count: number | null;
}

export interface InspectResponse {
  filename: string;
  format: string;
  title: string;
  artist: string | null;
  tracks: TrackOrPartInfo[];
}

export interface TransposeResponse {
  source_score: ScoreIR;
  transposed_score: TransposedScore;
  ascii_tab: string;
  musicxml: string;
}

export interface PlacementOverride {
  course: number;
  fret: number;
  technique?: string | null;
}

export interface EventOverride {
  measure_index: number;
  event_index: number;
  placements: PlacementOverride[];
}

export interface TransposeOverrideResponse {
  transposed_score: TransposedScore;
  ascii_tab: string;
  musicxml: string;
}

export interface ChordDictionaryEntry {
  symbol: string;
  frets: [number | null, number | null, number | null, number | null];
  midi_pitches: number[];
}

export type OMRJobState =
  | "queued"
  | "rasterizing"
  | "recognizing"
  | "transposing"
  | "completed"
  | "failed";

export interface OMRJobStatusResponse {
  job_id: string;
  filename: string;
  status: OMRJobState;
  progress_message: string;
  page_count: number | null;
  created_at: string;
  updated_at: string;
  error: string | null;
  result: TransposeResponse | null;
}
