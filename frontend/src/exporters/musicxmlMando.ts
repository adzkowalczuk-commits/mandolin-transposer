import { effectiveOpenMidiPitches } from "../engine/models";
import type {
  MandolinPlacement,
  TransposedEvent,
  TransposedScore,
} from "../types/transposer";

const DIVISIONS = 480;

const PC_TO_STEP_ALTER: readonly [string, number][] = [
  ["C", 0], ["C", 1], ["D", 0], ["D", 1], ["E", 0], ["F", 0],
  ["F", 1], ["G", 0], ["G", 1], ["A", 0], ["B", -1], ["B", 0],
];

const DURATION_TABLE: readonly [number, string, boolean][] = [
  [4.0, "whole", false],
  [3.0, "half", true],
  [2.0, "half", false],
  [1.5, "quarter", true],
  [1.0, "quarter", false],
  [0.75, "eighth", true],
  [0.5, "eighth", false],
  [0.375, "16th", true],
  [0.25, "16th", false],
  [0.125, "32nd", false],
];

const CHORD_PARSE_RE = /^([A-G])([#b]?)(.*)$/;

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sanitizeLyricText(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.replace(/--+/g, "").replace(/\s+/g, " ").trim();
}

function midiToPitchParts(midi: number): [string, number, number] {
  const [step, alter] = PC_TO_STEP_ALTER[((midi % 12) + 12) % 12];
  const octave = Math.floor(midi / 12) - 1;
  return [step, alter, octave];
}

function durationToTypeAndDot(beats: number): [string, boolean] {
  let best = DURATION_TABLE[0];
  let bestDiff = Math.abs(best[0] - beats);
  for (const entry of DURATION_TABLE) {
    const diff = Math.abs(entry[0] - beats);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = entry;
    }
  }
  return [best[1], best[2]];
}

function beatsToTicks(beats: number): number {
  return Math.max(1, Math.round(beats * DIVISIONS));
}

function renderHarmony(chordSymbol: string): string {
  const cleaned = chordSymbol.trim();
  if (!cleaned) return "";
  const noChop = cleaned.replace(/_chop$/i, "");
  const [mainPart, bassPart] = noChop.split("/");
  const m = CHORD_PARSE_RE.exec(mainPart);
  if (!m) return "";
  const [, step, accidental, suffix] = m;
  const alter = accidental === "#" ? 1 : accidental === "b" ? -1 : 0;

  let kindVal = "major";
  if (suffix.startsWith("m7")) kindVal = "minor-seventh";
  else if (suffix.startsWith("maj7")) kindVal = "major-seventh";
  else if (suffix.startsWith("m") && !suffix.startsWith("maj")) kindVal = "minor";
  else if (suffix.startsWith("7")) kindVal = "dominant";
  else if (suffix.startsWith("dim")) kindVal = "diminished";
  else if (suffix.startsWith("aug")) kindVal = "augmented";
  else if (suffix.startsWith("sus4")) kindVal = "suspended-fourth";
  else if (suffix.startsWith("sus2")) kindVal = "suspended-second";

  const alterXml = alter !== 0 ? `<root-alter>${alter}</root-alter>` : "";

  let bassXml = "";
  if (bassPart) {
    const bm = /^([A-G])([#b]?)$/.exec(bassPart.trim());
    if (bm) {
      const bassAlter = bm[2] === "#" ? 1 : bm[2] === "b" ? -1 : 0;
      const bassAlterXml = bassAlter !== 0 ? `<bass-alter>${bassAlter}</bass-alter>` : "";
      bassXml = `<bass><bass-step>${bm[1]}</bass-step>${bassAlterXml}</bass>`;
    }
  }

  // MusicXML <kind text="..."> holds ONLY the chord suffix (never the root letter),
  // preventing alphaTab from duplicating root names (e.g. "GG", "AbAbm").
  return `      <harmony><root><root-step>${step}</root-step>${alterXml}</root><kind text="${escapeXml(suffix)}">${kindVal}</kind>${bassXml}</harmony>`;
}

function renderRest(
  ticks: number,
  voice: number,
  staff: number,
  lyricText: string | null = null,
): string {
  const [noteType, dotted] = durationToTypeAndDot(ticks / DIVISIONS);
  const dotXml = dotted ? "<dot/>" : "";
  const cleanLyric = sanitizeLyricText(lyricText);
  const lyricXml = cleanLyric
    ? `<lyric number="1"><text>${escapeXml(cleanLyric)}</text></lyric>`
    : "";
  return `      <note><rest/><duration>${ticks}</duration><voice>${voice}</voice><type>${noteType}</type>${dotXml}<staff>${staff}</staff>${lyricXml}</note>`;
}

function splitLyricAtMidpoint(lyric: string): [string, string] | null {
  const trimmed = lyric.trim();
  if (trimmed.length <= 22 || !trimmed.includes(" ")) {
    return null;
  }
  const mid = Math.floor(trimmed.length / 2);
  let bestSpace = -1;
  let bestDist = Infinity;
  for (let i = 1; i < trimmed.length - 1; i++) {
    if (trimmed[i] === " ") {
      const dist = Math.abs(i - mid);
      if (dist < bestDist) {
        bestDist = dist;
        bestSpace = i;
      }
    }
  }
  if (bestSpace === -1) return null;
  const first = trimmed.slice(0, bestSpace).trim();
  const second = trimmed.slice(bestSpace + 1).trim();
  if (!first || !second) return null;
  return [first, second];
}

function renderPitchedNote(
  placement: MandolinPlacement,
  ticks: number,
  voice: number,
  staff: number,
  isChordMember: boolean,
  includeTabTechnical: boolean,
  lyricText: string | null = null,
  tieType: "start" | "stop" | null = null,
): string {
  const [step, alter, octave] = midiToPitchParts(placement.midi_pitch);
  const [noteType, dotted] = durationToTypeAndDot(ticks / DIVISIONS);
  const chordXml = isChordMember ? "<chord/>" : "";
  const alterXml = alter !== 0 ? `<alter>${alter}</alter>` : "";
  const tieXml = tieType ? `<tie type="${tieType}"/>` : "";
  const dotXml = dotted ? "<dot/>" : "";

  const notationInner: string[] = [];
  if (tieType) {
    notationInner.push(`<tied type="${tieType}"/>`);
  }
  if (includeTabTechnical) {
    let techExtra = "";
    if (placement.technique === "hammer_on") techExtra = `<hammer-on type="start">H</hammer-on>`;
    else if (placement.technique === "pull_off") techExtra = `<pull-off type="start">P</pull-off>`;
    else if (placement.technique === "bend") techExtra = `<bend><bend-alter>1</bend-alter></bend>`;
    notationInner.push(
      `<technical><string>${placement.course}</string><fret>${placement.fret}</fret>${techExtra}</technical>`,
    );
  }
  const notationsXml =
    notationInner.length > 0 ? `<notations>${notationInner.join("")}</notations>` : "";

  const cleanLyric = !isChordMember ? sanitizeLyricText(lyricText) : "";
  const lyricXml = cleanLyric
    ? `<lyric number="1"><text>${escapeXml(cleanLyric)}</text></lyric>`
    : "";

  return `      <note>${chordXml}<pitch><step>${step}</step>${alterXml}<octave>${octave}</octave></pitch><duration>${ticks}</duration>${tieXml}<voice>${voice}</voice><type>${noteType}</type>${dotXml}<staff>${staff}</staff>${notationsXml}${lyricXml}</note>`;
}

function emitStaffEvents(
  events: readonly TransposedEvent[],
  measureTicks: number,
  voice: number,
  staff: number,
  includeHarmony: boolean,
  includeTabTechnical: boolean,
  isPickupBar = false,
): [string[], number] {
  const lines: string[] = [];
  let cursorTicks = 0;
  const sorted = [...events].sort((a, b) => a.offset_beats - b.offset_beats);

  for (const ev of sorted) {
    const evStart = Math.round(ev.offset_beats * DIVISIONS);
    if (evStart > cursorTicks) {
      const gap = evStart - cursorTicks;
      lines.push(renderRest(gap, voice, staff));
      cursorTicks += gap;
    }

    const evTicks = beatsToTicks(ev.duration_beats);
    if (includeHarmony && ev.chord_symbol) {
      const h = renderHarmony(ev.chord_symbol);
      if (h) lines.push(h);
    }

    if (ev.placements.length === 0) {
      lines.push(renderRest(evTicks, voice, staff, includeHarmony ? (ev.lyric ?? null) : null));
    } else {
      const splitLyrics =
        ev.duration_beats >= 3 && ev.lyric ? splitLyricAtMidpoint(ev.lyric) : null;

      if (splitLyrics) {
        const firstTicks = Math.max(1, Math.round(evTicks / 2));
        const secondTicks = Math.max(1, evTicks - firstTicks);
        const [lyricFirst, lyricSecond] = splitLyrics;

        ev.placements.forEach((p, pIdx) => {
          lines.push(
            renderPitchedNote(
              p,
              firstTicks,
              voice,
              staff,
              pIdx > 0,
              includeTabTechnical,
              includeHarmony && pIdx === 0 ? lyricFirst : null,
              "start",
            ),
          );
        });
        ev.placements.forEach((p, pIdx) => {
          lines.push(
            renderPitchedNote(
              p,
              secondTicks,
              voice,
              staff,
              pIdx > 0,
              includeTabTechnical,
              includeHarmony && pIdx === 0 ? lyricSecond : null,
              "stop",
            ),
          );
        });
      } else {
        ev.placements.forEach((p, pIdx) => {
          lines.push(
            renderPitchedNote(
              p,
              evTicks,
              voice,
              staff,
              pIdx > 0,
              includeTabTechnical,
              includeHarmony && pIdx === 0 ? (ev.lyric ?? null) : null,
              null,
            ),
          );
        });
      }
    }
    cursorTicks += evTicks;
  }

  if (cursorTicks < measureTicks && !(isPickupBar && cursorTicks > 0)) {
    lines.push(renderRest(measureTicks - cursorTicks, voice, staff));
    cursorTicks = measureTicks;
  }

  return [lines, cursorTicks];
}

export function exportMusicxmlMandolin(score: TransposedScore): string {
  const out: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">`,
    `<score-partwise version="4.0">`,
    `  <work>`,
    `    <work-title>${escapeXml(score.title)}</work-title>`,
    `  </work>`,
    `  <identification>`,
  ];
  if (score.artist) {
    out.push(`    <creator type="composer">${escapeXml(score.artist)}</creator>`);
  }
  out.push(
    `    <encoding><software>Guitar-to-8-String-Mandolin Transposer</software></encoding>`,
    `  </identification>`,
    `  <part-list>`,
    `    <score-part id="P1">`,
    `      <part-name>Mandolin</part-name>`,
    `      <part-abbreviation>Mnd.</part-abbreviation>`,
    `      <score-instrument id="P1-I1"><instrument-name>Mandolin</instrument-name></score-instrument>`,
    `      <midi-instrument id="P1-I1"><midi-channel>1</midi-channel><midi-program>26</midi-program></midi-instrument>`,
    `    </score-part>`,
    `  </part-list>`,
    `  <part id="P1">`,
  );

  const effectiveTunings = effectiveOpenMidiPitches(score.target_tuning);
  let prevTs: [number, number] | null = null;

  score.measures.forEach((measure, idx) => {
    const beatsInBar = measure.time_signature[0] * (4.0 / measure.time_signature[1]);
    const measureTicks = beatsToTicks(beatsInBar);
    const barContentTicks = measure.events.reduce(
      (maxEnd, ev) => Math.max(maxEnd, Math.round((ev.offset_beats + ev.duration_beats) * DIVISIONS)),
      0,
    );
    const isPickupBar = idx === 0 && measure.events.length > 0 && barContentTicks > 0 && barContentTicks < measureTicks;

    out.push(
      isPickupBar
        ? `    <measure number="${measure.number}" implicit="yes">`
        : `    <measure number="${measure.number}">`,
    );
    if (idx === 0) {
      out.push(
        `      <attributes>`,
        `        <divisions>${DIVISIONS}</divisions>`,
        `        <key><fifths>0</fifths></key>`,
        `        <time><beats>${measure.time_signature[0]}</beats><beat-type>${measure.time_signature[1]}</beat-type></time>`,
        `        <staves>2</staves>`,
        `        <clef number="1"><sign>G</sign><line>2</line></clef>`,
        `        <clef number="2"><sign>TAB</sign><line>5</line></clef>`,
        `        <staff-details number="2">`,
        `          <staff-lines>${effectiveTunings.length}</staff-lines>`,
      );
      effectiveTunings.forEach((midi, lineIdx) => {
        const [step, alter, octave] = midiToPitchParts(midi);
        const alterXml = alter !== 0 ? `<tuning-alter>${alter}</tuning-alter>` : "";
        out.push(
          `          <staff-tuning line="${lineIdx + 1}"><tuning-step>${step}</tuning-step>${alterXml}<tuning-octave>${octave}</tuning-octave></staff-tuning>`,
        );
      });
      out.push(`        </staff-details>`, `      </attributes>`);
    } else if (
      !prevTs ||
      prevTs[0] !== measure.time_signature[0] ||
      prevTs[1] !== measure.time_signature[1]
    ) {
      out.push(
        `      <attributes><time><beats>${measure.time_signature[0]}</beats><beat-type>${measure.time_signature[1]}</beat-type></time></attributes>`,
      );
    }
    prevTs = measure.time_signature;

    if (measure.tempo_bpm && measure.tempo_bpm > 0) {
      const bpm = Math.round(measure.tempo_bpm);
      out.push(
        `      <direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>${bpm}</per-minute></metronome></direction-type><sound tempo="${bpm}"/></direction>`,
      );
    }

    const [staff1Lines, staff1Ticks] = emitStaffEvents(
      measure.events,
      measureTicks,
      1,
      1,
      true,
      false,
      isPickupBar,
    );
    out.push(...staff1Lines);
    out.push(`      <backup><duration>${staff1Ticks}</duration></backup>`);

    const [staff2Lines] = emitStaffEvents(
      measure.events,
      measureTicks,
      2,
      2,
      false,
      true,
      isPickupBar,
    );
    out.push(...staff2Lines);
    out.push(`    </measure>`);
  });

  out.push(`  </part>`, `</score-partwise>`, ``);
  return out.join("\n");
}
