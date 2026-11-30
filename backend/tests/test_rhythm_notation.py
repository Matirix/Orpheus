import itertools
import xml.etree.ElementTree as ET

import pytest

from backend.app.rhythm import notation
from backend.app.rhythm.musicxml import write_musicxml
from backend.app.rhythm.notation import Symbol, SymbolPitch, Timeline
from backend.app.rhythm.types import (
    ALLOWED_METERS,
    BeatGrid,
    Meter,
    PerfNote,
    Quantized,
    ScoreNote,
)
from backend.tests.test_rhythm_musicxml import _check_positions

NORMAL_LENGTHS = {96, 72, 48, 36, 24, 18, 12, 6}


def _grid(meter: Meter | None = None, bar_offset: int = 0, beats: int = 80) -> BeatGrid:
    return BeatGrid(
        times=tuple(i * 0.5 for i in range(beats)),
        bar_offset=bar_offset,
        meter=meter or Meter(4, 4),
        meter_confident=True,
        median_interval=0.5,
    )


def _note(index: int, start: int, release: int, midi: int = 60, hand: str = "right") -> ScoreNote:
    return ScoreNote(PerfNote(index, 0.0, 0.1, midi, 80), start, release, hand, 1)


def _symbol(start: int, duration: int, kind: str, *, midi: int = 60, rest: bool = False) -> Symbol:
    pitches = () if rest else (SymbolPitch(f"n{start}", f"n{start}", midi, False, False),)
    return Symbol(start, duration, pitches, kind, 0, False)


def _coverage_ok(start: int, end: int, pieces) -> None:
    position = start
    for piece_start, length, _ in pieces:
        assert piece_start == position and length > 0
        position += length
    assert position == end


def test_builds_pickups_and_opening_rests():
    # A note at beat 3 of a 4/4 bar: a 24-tick pickup, the score starts at beat 3.
    timeline = notation.build_timeline([_note(0, 72, 96)], _grid())
    assert (timeline.origin, timeline.pickup) == (72, 24)
    assert timeline.bar_length(0) == 24 and timeline.bar_start(1) == 24

    # A note on the half beat: no pickup, the opening beat is rests.
    timeline = notation.build_timeline([_note(0, 12, 24)], _grid())
    assert (timeline.origin, timeline.pickup) == (0, 0)

    # The bar line falls before the first beat, so the first bar starts at -72.
    timeline = notation.build_timeline([_note(0, 0, 24)], _grid(bar_offset=1))
    assert timeline.origin == 0 and timeline.pickup == 24
    assert timeline.bar_at(0) == 0 and timeline.bar_start(1) == 24
    assert timeline.offset_in_bar(0) == 72


@pytest.mark.parametrize("numerator,denominator", sorted(ALLOWED_METERS))
def test_every_span_has_valid_note_values(numerator, denominator):
    meter = Meter(numerator, denominator)
    timeline = Timeline(meter, origin=0, pickup=0)
    positions = range(0, 2 * meter.bar_ticks + 1, 6)
    beat = meter.beat_ticks
    for rest, start, end in itertools.product((False, True), positions, positions):
        if end <= start:
            continue
        pieces = notation.split_span(start, end, timeline, frozenset(), rest=rest)
        _coverage_ok(start, end, pieces)
        for piece_start, length, _ in pieces:
            assert length in NORMAL_LENGTHS
            assert timeline.bar_at(piece_start) == timeline.bar_at(piece_start + length - 1)
            if piece_start % beat != 0:
                assert piece_start // beat == (piece_start + length - 1) // beat
            offset = timeline.offset_in_bar(piece_start)
            if meter.compound and length == 72:
                assert offset % 72 == 0
            if not meter.compound and rest:
                assert length not in (72, 36, 18)
            if meter.numerator == 4 and meter.denominator == 4:
                assert not (offset < 48 < offset + length and offset != 0)


@pytest.mark.parametrize("rest", [False, True])
def test_triplet_spans_split_on_eighths(rest):
    timeline = Timeline(Meter(4, 4), origin=0, pickup=0)
    triplets = frozenset({1})
    positions = sorted({x for x in range(0, 97, 6) if not 24 < x < 48} | {24, 32, 40})
    # A span of 6 ticks inside a triplet beat cannot be split into legal values.
    with pytest.raises(AssertionError):
        notation.split_span(24, 30, timeline, triplets, rest=rest)
    for start, end in itertools.combinations(positions, 2):
        pieces = notation.split_span(start, end, timeline, triplets, rest=rest)
        _coverage_ok(start, end, pieces)
        for piece_start, length, triplet in pieces:
            if triplet:
                assert length in (8, 16)
                assert piece_start // 24 == 1
                assert (piece_start + length - 1) // 24 == 1
            else:
                assert length in NORMAL_LENGTHS


def test_writes_common_note_values():
    assert notation.note_type(96, False) == ("whole", 0)
    assert notation.note_type(72, False) == ("half", 1)
    assert notation.note_type(48, False) == ("half", 0)
    assert notation.note_type(36, False) == ("quarter", 1)
    assert notation.note_type(24, False) == ("quarter", 0)
    assert notation.note_type(18, False) == ("eighth", 1)
    assert notation.note_type(12, False) == ("eighth", 0)
    assert notation.note_type(6, False) == ("16th", 0)
    assert notation.note_type(16, True) == ("quarter", 0)
    assert notation.note_type(8, True) == ("eighth", 0)

    # A note from 0 to 192 crosses the barline at 96: two whole notes tied together.
    score = notation.notate(Quantized([_note(0, 0, 150)], frozenset(), 0), _grid())
    first, second = next(v for v in score.voices if v.hand == "right").symbols
    assert [s.type for s in (first, second)] == ["whole", "whole"]
    assert [p.symbol_id for p in first.pitches] == ["n0"]
    assert [p.symbol_id for p in second.pitches] == ["n0t1"]
    assert first.pitches[0].tie_start and second.pitches[0].tie_stop


def test_uses_next_onsets_and_clear_releases():
    # The first note's release is 2 ticks before the next onset: no rest after it.
    # The second is released clearly before its bar ends, so a rest follows it. A 36-tick
    # note from beat 2 would cross the middle of the 4/4 bar, so it is tied: 24 + 12.
    notes = [_note(0, 0, 22), _note(1, 24, 60)]
    score = notation.notate(Quantized(notes, frozenset(), 0), _grid())
    symbols = next(v for v in score.voices if v.hand == "right").symbols

    assert [(s.start, s.duration, bool(s.pitches)) for s in symbols] == [
        (0, 24, True),
        (24, 24, True),
        (48, 12, True),
        (60, 12, False),
        (72, 24, False),
    ]


def test_groups_beams_by_beat():
    timeline = Timeline(Meter(4, 4), origin=0, pickup=0)
    eighths = [_symbol(0, 12, "eighth"), _symbol(12, 12, "eighth"), _symbol(24, 12, "eighth")]
    eighths += [_symbol(36, 12, "eighth"), _symbol(48, 24, "quarter")]
    notation.add_beams(eighths, timeline)
    assert [s.beams for s in eighths] == [
        ("begin",),
        ("end",),
        ("begin",),
        ("end",),
        (),
    ]

    sixteenths = [_symbol(0, 6, "16th"), _symbol(6, 6, "16th"), _symbol(12, 12, "eighth")]
    notation.add_beams(sixteenths, timeline)
    assert [s.beams for s in sixteenths] == [
        ("begin", "begin"),
        ("continue", "end"),
        ("end",),
    ]

    # A lone 16th in a beam group takes a hook: forward when first, backward otherwise.
    lone_last = [_symbol(0, 12, "eighth"), _symbol(12, 6, "16th")]
    notation.add_beams(lone_last, timeline)
    assert lone_last[1].beams == ("end", "backward hook")
    lone_first = [_symbol(0, 6, "16th"), _symbol(6, 12, "eighth")]
    notation.add_beams(lone_first, timeline)
    assert lone_first[0].beams == ("begin", "forward hook")

    six_eight = Timeline(Meter(6, 8), origin=0, pickup=0)
    quavers = [_symbol(start, 12, "eighth") for start in range(0, 72, 12)]
    notation.add_beams(quavers, six_eight)
    assert [s.beams for s in quavers] == [
        ("begin",),
        ("continue",),
        ("end",),
        ("begin",),
        ("continue",),
        ("end",),
    ]


@pytest.mark.parametrize(
    ("midis", "fifths"),
    [
        ([60, 62, 64, 65, 67, 69, 71, 72], 0),  # C major
        ([67, 69, 71, 72, 74, 76, 78, 79], 1),  # G major
        ([65, 67, 69, 70, 72, 74, 76, 77], -1),  # F major
        ([62, 64, 66, 67, 69, 71, 73, 74], 2),  # D major
        ([70, 72, 74, 75, 77, 79, 81, 82], -2),  # B-flat major
        ([57, 59, 60, 62, 64, 65, 67, 69], 0),  # A minor
    ],
)
def test_keys_and_spelling(midis, fifths):
    assert notation.estimate_fifths([(m, 1.0) for m in midis] * 2) == fifths


def test_spelling_includes_flats_sharps_and_octaves():
    assert notation.spell_pitch(66, 1) == ("F", 1, 4)  # F#4 in G major
    assert notation.spell_pitch(70, -2) == ("B", -1, 4)  # Bb4 in B-flat major
    assert notation.spell_pitch(59, -7) == ("C", -1, 4)  # Cb4
    assert notation.spell_pitch(60, 7) == ("B", 1, 3)  # B#3


def test_release_into_a_triplet_beat_stays_on_the_grid():
    # A straight-beat note at 18 whose release lands on 24, the start of triplet beat 1.
    timeline = Timeline(Meter(4, 4), origin=0, pickup=0)
    group = [_note(0, 18, 24)]
    assert notation._written_end(group, 18, 72, timeline, frozenset({1})) == 24


def test_gaps_repeats_and_held_notes_are_written_as_played():
    def right_symbols(notes):
        score = notation.notate(Quantized(notes, frozenset(), 0), _grid())
        return next(v for v in score.voices if v.hand == "right").symbols

    # A note starting at tick 12 has a rest from 0 to 12 before it.
    lead = right_symbols([_note(0, 12, 24)])
    assert (lead[0].start, lead[0].duration, lead[0].pitches) == (0, 12, ())

    # The same pitch twice in a row is two notes, with no tie between them.
    repeats = [s for s in right_symbols([_note(0, 0, 24), _note(1, 24, 48)]) if s.pitches]
    assert [(s.start, s.duration) for s in repeats] == [(0, 24), (24, 24)]
    assert all(not p.tie_start and not p.tie_stop for s in repeats for p in s.pitches)

    # A note held past the next onset in its voice ends at that onset.
    held = right_symbols([_note(0, 0, 60, midi=62), _note(1, 24, 48, midi=64)])
    assert (held[0].start, held[0].duration) == (0, 24)
    assert not held[0].pitches[0].tie_start


@pytest.mark.parametrize(
    ("notes", "held"),
    [
        # A bass note held through three later notes, all a fifth or more higher.
        (
            [
                _note(0, 0, 96, 36, "left"),
                _note(1, 24, 30, 48, "left"),
                _note(2, 48, 54, 52, "left"),
                _note(3, 72, 78, 50, "left"),
            ],
            {"n0"},
        ),
        # Released before the next bass note comes back: not a hold.
        (
            [
                _note(0, 0, 40, 36, "left"),
                _note(1, 24, 30, 48, "left"),
                _note(2, 48, 54, 52, "left"),
                _note(3, 72, 78, 50, "left"),
            ],
            set(),
        ),
        # The note under it is only 4 semitones higher.
        (
            [
                _note(0, 0, 96, 36, "left"),
                _note(1, 24, 30, 40, "left"),
                _note(2, 48, 54, 52, "left"),
                _note(3, 72, 78, 50, "left"),
            ],
            set(),
        ),
        # The same note in the right hand stays in voice 1.
        (
            [
                _note(0, 0, 96, 36, "right"),
                _note(1, 24, 30, 48, "right"),
                _note(2, 48, 54, 52, "right"),
                _note(3, 72, 78, 50, "right"),
            ],
            set(),
        ),
    ],
    ids=["held", "short", "too-close", "right-hand"],
)
def test_adds_only_clear_bass_holds(notes, held):
    score = notation.notate(Quantized(notes, frozenset(), 0), _grid())

    held_ids = {
        p.note_id
        for line in score.voices
        if line.voice == 2
        for s in line.symbols
        for p in s.pitches
    }
    assert held_ids == held
    for line in score.voices:
        if line.voice == 1:
            cursor = 0
            for symbol in line.symbols:
                assert symbol.start == cursor
                cursor += symbol.duration
            assert cursor == score.bars * 96


def test_held_bass_leaves_a_rest_in_the_main_voice():
    # n3 moves to voice 2 because it is held; the main voice must rest where n3 was,
    # rather than tie the note before it (n2) into bar 2.
    notes = [
        _note(0, 0, 96, 36, "left"),
        _note(1, 24, 48, 48, "left"),
        _note(2, 48, 72, 52, "left"),
        _note(3, 72, 102, 55, "left"),
        _note(4, 96, 192, 36, "left"),
        _note(5, 120, 144, 48, "left"),
        _note(6, 144, 168, 52, "left"),
        _note(7, 168, 192, 55, "left"),
    ]
    score = notation.notate(Quantized(notes, frozenset(), 0), _grid())
    left = {line.voice: line.symbols for line in score.voices if line.hand == "left"}

    n3 = [s for s in left[1] if s.start == 72]
    assert len(n3) == 1
    assert (n3[0].duration, n3[0].pitches[0].tie_start) == (24, False)
    rest = next(s for s in left[1] if s.start == 96)
    assert (rest.duration, rest.pitches) == (24, ())
    assert [(s.start, s.duration, s.pitches[0].symbol_id) for s in left[2]] == [
        (0, 96, "n0"),
        (96, 96, "n4"),
    ]


HOLD_CASES = [
    # Released less than one beat after the next group.
    ([(0, 0, 30, 36), (1, 12, 18, 48), (2, 24, 27, 52)], []),
    # Only one later group.
    ([(0, 0, 96, 36), (1, 48, 96, 48)], []),
    # The later groups are in the next bar.
    ([(0, 0, 24, 60), (1, 72, 168, 36), (2, 96, 120, 48), (3, 120, 144, 52)], []),
    # The next candidate leaves too few groups for n0.
    (
        [(0, 0, 96, 36), (1, 24, 30, 48), (2, 48, 96, 43), (3, 72, 78, 52), (4, 84, 90, 52)],
        [(48, 48, "n2")],
    ),
    # Each held note ends at the next held note.
    (
        [
            (0, 0, 96, 36),
            (1, 12, 18, 48),
            (2, 24, 30, 48),
            (3, 48, 96, 43),
            (4, 60, 66, 52),
            (5, 72, 78, 52),
        ],
        [(0, 48, "n0"), (48, 48, "n3")],
    ),
    # A held note ends at its release.
    ([(0, 0, 78, 36), (1, 24, 30, 48), (2, 48, 54, 52)], [(0, 72, "n0"), (72, 6, "n0t1")]),
    # A held note ends at the barline.
    ([(0, 0, 150, 36), (1, 24, 30, 48), (2, 48, 54, 52)], [(0, 96, "n0")]),
]


@pytest.mark.parametrize(("raw", "expected"), HOLD_CASES)
def test_bass_hold_rules(raw, expected):
    notes = [_note(index, start, release, midi, "left") for index, start, release, midi in raw]
    score = notation.notate(Quantized(notes, frozenset(), 0), _grid())

    voice2 = [line for line in score.voices if line.hand == "left" and line.voice == 2]
    symbols = voice2[0].symbols if voice2 else []
    assert [(s.start, s.duration, s.pitches[0].symbol_id) for s in symbols] == expected

    first_ids = [
        pitch.symbol_id
        for line in score.voices
        for symbol in line.symbols
        for pitch in symbol.pitches
        if "t" not in pitch.symbol_id
    ]
    assert sorted(first_ids) == sorted(f"n{index}" for index in range(len(notes)))

    root = ET.fromstring(write_musicxml(score))
    for measure in root.findall("part/measure"):
        totals: dict[str, int] = {}
        for child in measure:
            if child.tag not in ("note", "forward"):
                continue
            if child.tag == "note" and child.find("chord") is not None:
                continue
            voice = child.findtext("voice")
            totals[voice] = totals.get(voice, 0) + int(child.findtext("duration"))
        assert all(total == 96 for total in totals.values()), totals
        _check_positions(measure, 96)
