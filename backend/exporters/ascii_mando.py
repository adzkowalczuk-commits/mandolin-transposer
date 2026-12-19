"""Phase 2D: Column-aligned 4-line ASCII mandolin tablature exporter.

Renders a ``TransposedScore`` into strictly aligned monospace ``E| / A| / D| / G|``
tablature with optional aligned chord symbols, measure-boundary line wrapping,
and a compact warnings footer.
"""

from __future__ import annotations

from dataclasses import dataclass

from backend.models.score_ir import TransposedMeasure, TransposedScore

# Top-to-bottom TAB display order: Course 1 (E5) on top -> Course 4 (G3) on bottom.
_COURSE_LABELS: tuple[tuple[int, str], ...] = (
    (1, "E|"),
    (2, "A|"),
    (3, "D|"),
    (4, "G|"),
)


@dataclass(frozen=True, slots=True)
class _RenderedMeasure:
    """Column-aligned text segments for a single measure (excluding opening prefix)."""

    chord_line: str
    course_lines: dict[int, str]
    has_chords: bool
    width: int


def _render_measure(measure: TransposedMeasure) -> _RenderedMeasure:
    """Render a single ``TransposedMeasure`` into aligned course segments ending with ``|``."""
    if not measure.events:
        empty_body = "----|"
        return _RenderedMeasure(
            chord_line=" " * len(empty_body),
            course_lines={course: empty_body for course, _ in _COURSE_LABELS},
            has_chords=False,
            width=len(empty_body),
        )

    chord_parts: list[str] = [" "]  # Aligns with leading '-' inside measure
    course_parts: dict[int, list[str]] = {course: ["-"] for course, _ in _COURSE_LABELS}
    has_chords = False

    for event in measure.events:
        fret_by_course: dict[int, str] = {
            p.course: str(p.fret) for p in event.placements
        }
        max_fret_len = max((len(s) for s in fret_by_course.values()), default=1)
        col_width = max(max_fret_len + 1, 2)

        chord_text = ""
        if event.chord_symbol:
            chord_text = event.chord_symbol.strip()
            if chord_text:
                has_chords = True
                col_width = max(col_width, len(chord_text) + 1)

        chord_parts.append(chord_text.ljust(col_width))

        for course, _ in _COURSE_LABELS:
            if course in fret_by_course:
                token = fret_by_course[course]
                course_parts[course].append(token.ljust(col_width, "-"))
            else:
                course_parts[course].append("-" * col_width)

    # Trailing barline
    chord_parts.append(" ")
    for course, _ in _COURSE_LABELS:
        course_parts[course].append("|")

    course_lines = {course: "".join(parts) for course, parts in course_parts.items()}
    chord_line = "".join(chord_parts)
    width = len(course_lines[1])
    return _RenderedMeasure(
        chord_line=chord_line,
        course_lines=course_lines,
        has_chords=has_chords,
        width=width,
    )


def _group_measures_into_systems(
    rendered_measures: list[_RenderedMeasure],
    max_line_width: int,
) -> list[list[_RenderedMeasure]]:
    """Wrap full measures onto staff systems without splitting a measure mid-bar."""
    if not rendered_measures:
        return []

    prefix_width = len(_COURSE_LABELS[0][1])  # "E|" -> 2
    systems: list[list[_RenderedMeasure]] = []
    current_system: list[_RenderedMeasure] = []
    current_width = prefix_width

    for rm in rendered_measures:
        if current_system and (current_width + rm.width > max_line_width):
            systems.append(current_system)
            current_system = [rm]
            current_width = prefix_width + rm.width
        else:
            current_system.append(rm)
            current_width += rm.width

    if current_system:
        systems.append(current_system)
    return systems


def _collect_footer_warnings(score: TransposedScore) -> list[str]:
    """Collect deduplicated warnings and dropped-note summaries for the footer."""
    messages: list[str] = []
    seen: set[str] = set()

    def _add(msg: str) -> None:
        if msg not in seen:
            seen.add(msg)
            messages.append(msg)

    for w in score.summary_warnings:
        _add(w)

    dropped_event_count = 0
    total_dropped_notes = 0
    for measure in score.measures:
        for ev in measure.events:
            for w in ev.warnings:
                _add(f"Measure {measure.number}: {w}")
            if ev.dropped_midi_pitches:
                dropped_event_count += 1
                total_dropped_notes += len(ev.dropped_midi_pitches)

    if total_dropped_notes > 0:
        _add(
            f"Reduced {total_dropped_notes} note(s) across {dropped_event_count} "
            "event(s) to fit 4 mandolin courses."
        )

    return messages


def export_ascii_mandolin(score: TransposedScore) -> str:
    """Render a ``TransposedScore`` into formatted 4-line ASCII mandolin tablature.

    Args:
        score: Output model produced by the transposition pipeline.

    Returns:
        Monospace string with aligned ``E|``, ``A|``, ``D|``, ``G|`` staves,
        optional chord headers, measure-boundary wrapping, and warnings footer.
    """
    header_lines: list[str] = []
    title_line = f"{score.title} — {score.artist}" if score.artist else score.title
    header_lines.append(title_line)
    header_lines.append(f"Tuning: {score.target_tuning.name} (G3-D4-A4-E5)")

    rendered_measures = [_render_measure(m) for m in score.measures]
    systems = _group_measures_into_systems(rendered_measures, score.config.ascii_line_width)

    blocks: list[str] = ["\n".join(header_lines)]

    for system in systems:
        system_lines: list[str] = []
        if any(rm.has_chords for rm in system):
            chord_header = "  " + "".join(rm.chord_line for rm in system)
            system_lines.append(chord_header.rstrip())

        for course, label in _COURSE_LABELS:
            line = label + "".join(rm.course_lines[course] for rm in system)
            system_lines.append(line)

        blocks.append("\n".join(system_lines))

    footer_warnings = _collect_footer_warnings(score)
    if footer_warnings:
        warning_lines = ["Warnings:"] + [f"  - {w}" for w in footer_warnings]
        blocks.append("\n".join(warning_lines))

    return "\n\n".join(blocks) + "\n"
