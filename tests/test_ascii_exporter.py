"""Unit tests for Phase 2D 4-line ASCII mandolin TAB exporter."""

from __future__ import annotations

from backend.exporters.ascii_mando import export_ascii_mandolin
from backend.models.score_ir import (
    MandolinPlacement,
    TransposeConfig,
    TransposedEvent,
    TransposedMeasure,
    TransposedScore,
    TuningSpec,
)


def _extract_staff_systems(ascii_tab: str) -> list[list[str]]:
    """Extract groups of 4 consecutive E|/A|/D|/G| lines from rendered ASCII output."""
    lines = ascii_tab.splitlines()
    systems: list[list[str]] = []
    idx = 0
    while idx < len(lines):
        if lines[idx].startswith("E|"):
            systems.append(lines[idx : idx + 4])
            idx += 4
        else:
            idx += 1
    return systems


def _make_sample_measure(
    number: int,
    frets_per_event: list[tuple[tuple[int, int], ...]],
    chord_symbols: list[str | None] | None = None,
) -> TransposedMeasure:
    tuning = TuningSpec.mandolin_standard()
    events: list[TransposedEvent] = []
    for idx, pairs in enumerate(frets_per_event):
        placements = tuple(
            MandolinPlacement(
                course=course,
                fret=fret,
                midi_pitch=tuning.fret_to_midi(course, fret),
                octave_shift_applied=0,
            )
            for course, fret in pairs
        )
        symbol = chord_symbols[idx] if chord_symbols else None
        events.append(
            TransposedEvent(
                offset_beats=float(idx),
                duration_beats=1.0,
                placements=placements,
                original_midi_pitches=tuple(p.midi_pitch for p in placements),
                chord_symbol=symbol,
            )
        )
    return TransposedMeasure(number=number, time_signature=(4, 4), events=tuple(events))


class TestAsciiMandolinExporter:
    """Verification of strict alignment, double-digit frets, wrapping, and footers."""

    def test_all_four_lines_have_identical_length_and_barline_alignment(self) -> None:
        m1 = _make_sample_measure(
            1,
            [
                ((4, 0), (3, 0), (2, 2), (1, 3)),  # G chord
                ((4, 2),),
                ((4, 4),),
                ((3, 0),),
            ],
            chord_symbols=["G", None, None, None],
        )
        m2 = _make_sample_measure(
            2,
            [
                ((4, 0), (3, 2), (2, 3), (1, 0)),  # C chord
                ((3, 2),),
                ((2, 0),),
                ((1, 0),),
            ],
            chord_symbols=["C", None, None, None],
        )
        score = TransposedScore(
            title="Alignment Test",
            target_tuning=TuningSpec.mandolin_standard(),
            config=TransposeConfig(ascii_line_width=80),
            measures=(m1, m2),
        )
        rendered = export_ascii_mandolin(score)
        systems = _extract_staff_systems(rendered)

        assert len(systems) == 1
        e_line, a_line, d_line, g_line = systems[0]
        assert e_line.startswith("E|")
        assert a_line.startswith("A|")
        assert d_line.startswith("D|")
        assert g_line.startswith("G|")
        assert len(e_line) == len(a_line) == len(d_line) == len(g_line)

        # Barlines must appear at identical column indices across all 4 courses.
        bar_positions = [
            [i for i, ch in enumerate(line) if ch == "|"]
            for line in systems[0]
        ]
        assert bar_positions[0] == bar_positions[1] == bar_positions[2] == bar_positions[3]
        assert len(bar_positions[0]) == 3  # Opening bar + 2 measure-closing bars

    def test_double_digit_frets_preserve_exact_vertical_alignment(self) -> None:
        m1 = _make_sample_measure(
            1,
            [
                ((1, 10),),
                ((1, 12), (2, 10)),
                ((1, 15),),
                ((4, 0),),
            ],
        )
        score = TransposedScore(
            title="High Frets",
            target_tuning=TuningSpec.mandolin_standard(),
            config=TransposeConfig(ascii_line_width=80),
            measures=(m1,),
        )
        rendered = export_ascii_mandolin(score)
        systems = _extract_staff_systems(rendered)

        assert len(systems) == 1
        lengths = {len(line) for line in systems[0]}
        assert len(lengths) == 1
        assert "10-" in systems[0][0]
        assert "12-" in systems[0][0]
        assert "15-" in systems[0][0]
        # Barline indices match on all 4 lines
        bar_positions = [[i for i, ch in enumerate(line) if ch == "|"] for line in systems[0]]
        assert bar_positions[0] == bar_positions[1] == bar_positions[2] == bar_positions[3]

    def test_line_wrapping_breaks_cleanly_on_measure_boundaries(self) -> None:
        measures = tuple(
            _make_sample_measure(
                num,
                [((4, 0),), ((4, 2),), ((4, 4),), ((4, 5),)],
            )
            for num in range(1, 7)
        )
        # Each measure is 1 + 4*2 + 1 = 10 chars wide.
        # With ascii_line_width = 25, prefix (2) + 2 measures (20) = 22 <= 25,
        # while 3 measures = 32 > 25 -> should wrap into 3 systems of 2 measures each.
        score = TransposedScore(
            title="Wrap Test",
            target_tuning=TuningSpec.mandolin_standard(),
            config=TransposeConfig(ascii_line_width=25),
            measures=measures,
        )
        rendered = export_ascii_mandolin(score)
        systems = _extract_staff_systems(rendered)

        assert len(systems) == 3
        for system in systems:
            assert len({len(line) for line in system}) == 1
            assert len(system[0]) <= 25
            # Opening '|' + 2 measure-ending '|' = 3 barlines per system
            assert system[0].count("|") == 3

    def test_warnings_footer_included_when_warnings_or_drops_exist(self) -> None:
        tuning = TuningSpec.mandolin_standard()
        ev = TransposedEvent(
            offset_beats=0.0,
            duration_beats=1.0,
            placements=(
                MandolinPlacement(
                    course=4,
                    fret=0,
                    midi_pitch=tuning.fret_to_midi(4, 0),
                    octave_shift_applied=12,
                ),
            ),
            original_midi_pitches=(43, 47, 50, 55, 59),
            dropped_midi_pitches=(55,),
            warnings=("Clamped high outlier note by -12 semitones after phrase shift",),
        )
        score = TransposedScore(
            title="Warnings Test",
            target_tuning=tuning,
            config=TransposeConfig(),
            measures=(TransposedMeasure(number=1, time_signature=(4, 4), events=(ev,)),),
            summary_warnings=("Summary notice",),
        )
        rendered = export_ascii_mandolin(score)
        assert "Warnings:" in rendered
        assert "Summary notice" in rendered
        assert "Clamped high outlier note" in rendered
        assert "Reduced 1 note(s)" in rendered
