export type TuningPresetName = "standard" | "drop_d" | "dadgad" | "eb";
export type OctaveMode = "phrase_aware" | "note_level";
export type TechniqueType = "hammer_on" | "pull_off" | "slide" | "bend" | "mute";

export interface TuningSpec {
  name: string;
  open_midi_pitches: number[];
  capo: number;
}

export interface TransposeConfig {
  octave_mode: OctaveMode;
  phrase_rest_gap_beats: number;
  max_fret: number;
  preferred_max_fret: number;
  max_chord_stretch: number;
  use_chord_dictionary: boolean;
  open_course_bonus: number;
  hand_shift_weight: number;
  chord_stretch_weight: number;
  ascii_line_width: number;
}

export const DEFAULT_TRANSPOSE_CONFIG: TransposeConfig = {
  octave_mode: "phrase_aware",
  phrase_rest_gap_beats: 2.0,
  max_fret: 15,
  preferred_max_fret: 7,
  max_chord_stretch: 5,
  use_chord_dictionary: true,
  open_course_bonus: -1.5,
  hand_shift_weight: 1.2,
  chord_stretch_weight: 0.8,
  ascii_line_width: 80,
};

export interface NoteEvent {
  midi_pitch: number;
  duration_beats: number;
  source_string: number | null;
  source_fret: number | null;
  technique: TechniqueType | null;
}

export interface ChordEvent {
  offset_beats: number;
  duration_beats: number;
  notes: NoteEvent[];
  is_rest: boolean;
  chord_symbol: string | null;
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
  used_dictionary_voicing: boolean;
  warnings: string[];
}

export interface TransposedMeasure {
  number: number;
  time_signature: [number, number];
  events: TransposedEvent[];
}

export interface TransposedScore {
  title: string;
  artist: string | null;
  target_tuning: TuningSpec;
  config: TransposeConfig;
  measures: TransposedMeasure[];
  summary_warnings: string[];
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
