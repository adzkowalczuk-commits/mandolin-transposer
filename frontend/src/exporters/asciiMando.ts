import type { TransposedMeasure, TransposedScore } from "../types/transposer";

const COURSE_LABELS: readonly [number, string][] = [
  [1, "E|"],
  [2, "A|"],
  [3, "D|"],
  [4, "G|"],
];

interface RenderedMeasure {
  chordLine: string;
  courseLines: Record<number, string>;
  hasChords: boolean;
  width: number;
}

function renderMeasure(measure: TransposedMeasure): RenderedMeasure {
  if (measure.events.length === 0) {
    const emptyBody = "----|";
    const courseLines: Record<number, string> = {};
    for (const [course] of COURSE_LABELS) courseLines[course] = emptyBody;
    return {
      chordLine: " ".repeat(emptyBody.length),
      courseLines,
      hasChords: false,
      width: emptyBody.length,
    };
  }

  const chordParts: string[] = [" "];
  const courseParts: Record<number, string[]> = { 1: ["-"], 2: ["-"], 3: ["-"], 4: ["-"] };
  let hasChords = false;

  for (const ev of measure.events) {
    const fretByCourse = new Map<number, string>();
    let maxFretLen = 1;
    for (const p of ev.placements) {
      const s = String(p.fret);
      fretByCourse.set(p.course, s);
      if (s.length > maxFretLen) maxFretLen = s.length;
    }

    let colWidth = Math.max(maxFretLen + 1, 2);
    const chordText = ev.chord_symbol?.trim() ?? "";
    if (chordText) {
      hasChords = true;
      colWidth = Math.max(colWidth, chordText.length + 1);
    }

    chordParts.push(chordText.padEnd(colWidth, " "));

    for (const [course] of COURSE_LABELS) {
      const token = fretByCourse.get(course);
      if (token !== undefined) {
        courseParts[course].push(token.padEnd(colWidth, "-"));
      } else {
        courseParts[course].push("-".repeat(colWidth));
      }
    }
  }

  chordParts.push(" ");
  for (const [course] of COURSE_LABELS) {
    courseParts[course].push("|");
  }

  const courseLines: Record<number, string> = {};
  for (const [course] of COURSE_LABELS) {
    courseLines[course] = courseParts[course].join("");
  }
  return {
    chordLine: chordParts.join(""),
    courseLines,
    hasChords,
    width: courseLines[1].length,
  };
}

function groupMeasuresIntoSystems(
  rendered: RenderedMeasure[],
  maxLineWidth: number,
): RenderedMeasure[][] {
  if (rendered.length === 0) return [];
  const prefixWidth = COURSE_LABELS[0][1].length;
  const systems: RenderedMeasure[][] = [];
  let current: RenderedMeasure[] = [];
  let currentWidth = prefixWidth;

  for (const rm of rendered) {
    if (current.length > 0 && currentWidth + rm.width > maxLineWidth) {
      systems.push(current);
      current = [rm];
      currentWidth = prefixWidth + rm.width;
    } else {
      current.push(rm);
      currentWidth += rm.width;
    }
  }
  if (current.length > 0) systems.push(current);
  return systems;
}

function collectFooterWarnings(score: TransposedScore): string[] {
  const messages: string[] = [];
  const seen = new Set<string>();
  const add = (msg: string) => {
    if (!seen.has(msg)) {
      seen.add(msg);
      messages.push(msg);
    }
  };

  for (const w of score.summary_warnings) add(w);

  let droppedEvents = 0;
  let totalDropped = 0;
  for (const measure of score.measures) {
    for (const ev of measure.events) {
      for (const w of ev.warnings) add(`Measure ${measure.number}: ${w}`);
      if (ev.dropped_midi_pitches.length > 0) {
        droppedEvents += 1;
        totalDropped += ev.dropped_midi_pitches.length;
      }
    }
  }

  if (totalDropped > 0) {
    add(
      `Reduced ${totalDropped} note(s) across ${droppedEvents} event(s) to fit 4 mandolin courses.`,
    );
  }
  return messages;
}

export function exportAsciiMandolin(score: TransposedScore): string {
  const titleLine = score.artist ? `${score.title} — ${score.artist}` : score.title;
  const headerBlock = `${titleLine}\nTuning: ${score.target_tuning.name} (G3-D4-A4-E5)`;

  const renderedMeasures = score.measures.map(renderMeasure);
  const systems = groupMeasuresIntoSystems(renderedMeasures, score.config.ascii_line_width);

  const blocks: string[] = [headerBlock];
  for (const system of systems) {
    const lines: string[] = [];
    if (system.some((rm) => rm.hasChords)) {
      const chordHeader = ("  " + system.map((rm) => rm.chordLine).join("")).trimEnd();
      lines.push(chordHeader);
    }
    for (const [course, label] of COURSE_LABELS) {
      lines.push(label + system.map((rm) => rm.courseLines[course]).join(""));
    }
    blocks.push(lines.join("\n"));
  }

  const warnings = collectFooterWarnings(score);
  if (warnings.length > 0) {
    blocks.push(["Warnings:", ...warnings.map((w) => `  - ${w}`)].join("\n"));
  }
  return blocks.join("\n\n") + "\n";
}
