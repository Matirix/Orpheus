import xml.etree.ElementTree as ET

import pytest

from backend.app.rhythm.musicxml import write_musicxml
from backend.app.rhythm.notation import (
    DraftScore,
    Symbol,
    SymbolPitch,
    Timeline,
    VoiceLine,
    add_beams,
    notate,
)
from backend.app.rhythm.types import BeatGrid, Meter, PerfNote, Quantized, ScoreNote

CHILD_ORDER = [
    "chord",
    "pitch",
    "rest",
    "duration",
    "tie",
    "voice",
    "type",
    "dot",
    "accidental",
    "time-modification",
    "staff",
    "beam",
    "notations",
]


def _pitch(note_id: str, midi: int, *, stop: bool = False, start: bool = False) -> SymbolPitch:
    return SymbolPitch(note_id, note_id, midi, stop, start)


def _note(start, duration, kind, *pitches, triplet=False, dots=0) -> Symbol:
    return Symbol(start, duration, tuple(pitches), kind, dots, triplet)


def _rest(start, duration, kind, *, measure=False) -> Symbol:
    return Symbol(start, duration, (), kind, 0, False, measure_rest=measure)


def _draft(voices, bars=1, fifths=0, meter=None) -> DraftScore:
    return DraftScore(
        timeline=Timeline(meter or Meter(4, 4), origin=0, pickup=0),
        voices=voices,
        bars=bars,
        fifths=fifths,
        bpm=100,
        notes=[],
    )


def _parse(draft: DraftScore) -> ET.Element:
    return ET.fromstring(write_musicxml(draft))


def _check_positions(measure: ET.Element, length: int) -> None:
    """Walk a measure as a reader would: each voice runs to the bar line, then backs up."""
    position = 0
    for child in measure:
        if child.tag == "backup":
            duration = int(child.findtext("duration"))
            assert position == duration == length
            position -= duration
        elif child.tag == "forward" or (child.tag == "note" and child.find("chord") is None):
            position += int(child.findtext("duration"))
        assert position >= 0
    assert position == length


def test_every_measure_is_complete():
    right = VoiceLine(
        "right",
        1,
        [
            _note(0, 24, "quarter", _pitch("n0", 60)),
            _note(24, 24, "quarter", _pitch("n1", 62)),
            _note(48, 48, "half", _pitch("n2", 64)),
            _rest(96, 96, "whole", measure=True),
        ],
    )
    # Voice 2 starts after a gap, so it needs forwards, and it is absent from bar 2.
    second = VoiceLine("right", 2, [_note(48, 24, "quarter", _pitch("n3", 55))])
    left = VoiceLine("left", 1, [_rest(0, 96, "whole"), _rest(96, 96, "whole", measure=True)])
    root = _parse(_draft([right, second, left], bars=2))

    measures = root.findall("part/measure")
    assert len(measures) == 2
    for measure in measures:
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
    assert measures[0].find("backup") is not None
    assert measures[0].find("forward") is not None
    assert measures[1].find("forward") is None


def test_note_elements_are_valid_and_linked():
    triplet_quarter = _note(0, 16, "quarter", _pitch("n0", 60), triplet=True)
    triplet_quarter.tuplet_start = True
    triplet_eighth = _note(16, 8, "eighth", _pitch("n1", 62), triplet=True)
    triplet_eighth.tuplet_stop = True
    chord = _note(24, 24, "quarter", _pitch("n2", 64, start=True), _pitch("n3", 67, start=True))
    tied = _note(
        48,
        24,
        "quarter",
        _pitch("n2t1", 64, stop=True, start=True),
        _pitch("n3t1", 67, stop=True),
    )
    rest = _rest(72, 24, "quarter")
    line = VoiceLine("right", 1, [triplet_quarter, triplet_eighth, chord, tied, rest])
    root = _parse(_draft([line]))

    notes = root.findall("part/measure/note")
    ids = [n.get("id") for n in notes]
    assert ids == ["n0", "n1", "n2", "n3", "n2t1", "n3t1", "r1v1i0"]
    for note in notes:
        tags = [c.tag for c in note]
        ranks = [CHILD_ORDER.index("pitch" if t == "rest" else t) for t in tags]
        assert ranks == sorted(ranks), tags
    assert notes[3].find("chord") is not None and notes[3][0].tag == "chord"

    first = notes[0]
    assert first.find("time-modification/actual-notes").text == "3"
    assert first.find("time-modification/normal-notes").text == "2"
    tuplets = first.findall("notations/tuplet")
    assert [t.get("type") for t in tuplets] == ["start"]
    assert tuplets[0].get("bracket") == "yes"
    assert [t.get("type") for t in notes[1].findall("notations/tuplet")] == ["stop"]

    both = notes[4]
    assert [t.get("type") for t in both.findall("tie")] == ["stop", "start"]
    assert [t.get("type") for t in both.findall("notations/tied")] == ["stop", "start"]


def test_prints_accidentals_only_when_needed():
    c_sharp = 61
    bar_one = VoiceLine(
        "right",
        1,
        [
            _note(0, 24, "quarter", _pitch("a", c_sharp)),
            _note(24, 24, "quarter", _pitch("b", c_sharp)),
            _note(48, 24, "quarter", _pitch("c", c_sharp, stop=True)),
            _note(72, 24, "quarter", _pitch("d", 65)),
        ],
    )
    # A second voice on the same staff: the sharp from voice 1 still applies in this bar.
    bar_one_voice_two = VoiceLine("right", 2, [_note(0, 24, "quarter", _pitch("e", c_sharp))])
    root = _parse(_draft([bar_one, bar_one_voice_two], bars=1, fifths=1))

    printed = {n.get("id"): n.findtext("accidental") for n in root.findall("part/measure/note")}
    assert printed["a"] == "sharp"  # C# is not in G major, so the first one is printed
    assert printed["b"] is None
    assert printed["c"] is None  # a tied continuation never shows an accidental
    assert printed["d"] == "natural"  # F natural in G major
    assert printed["e"] is None


def test_rests_carry_tuplet_marks():
    # Triplet beat 0 starts with a rest; triplet beat 3 ends with one.
    rest_start = _rest(0, 8, "eighth")
    rest_start.triplet, rest_start.tuplet_start = True, True
    rest_middle = _rest(8, 8, "eighth")
    rest_middle.triplet = True
    rest_end = _rest(16, 8, "eighth")
    rest_end.triplet, rest_end.tuplet_stop = True, True
    note = _note(24, 24, "quarter", _pitch("n0", 60))
    last_quarter = _rest(48, 24, "quarter")
    note_start = _note(72, 8, "eighth", _pitch("n1", 62), triplet=True)
    note_start.tuplet_start = True
    rest_tail = _rest(80, 8, "eighth")
    rest_tail.triplet = True
    rest_tail_end = _rest(88, 8, "eighth")
    rest_tail_end.triplet, rest_tail_end.tuplet_stop = True, True
    line = VoiceLine(
        "right",
        1,
        [
            rest_start,
            rest_middle,
            rest_end,
            note,
            last_quarter,
            note_start,
            rest_tail,
            rest_tail_end,
        ],
    )
    root = _parse(_draft([line]))

    notes = root.findall("part/measure/note")
    marked = [n for n in notes if n.find("notations/tuplet") is not None]
    types = [t.get("type") for n in marked for t in n.findall("notations/tuplet")]
    assert types == ["start", "stop", "start", "stop"]
    for n in marked:
        assert n.find("notations") is n[-1]
    assert marked[0].get("id") == "r1v1i0" and marked[1].get("id") == "r1v1i2"


@pytest.mark.parametrize(("hand", "silent_staff"), [("right", "2"), ("left", "1")])
def test_a_silent_hand_gets_measure_rests(hand, silent_staff):
    grid = BeatGrid(
        times=tuple(i * 0.5 for i in range(80)),
        bar_offset=0,
        meter=Meter(4, 4),
        meter_confident=True,
        median_interval=0.5,
    )
    notes = [
        ScoreNote(PerfNote(i, 0.0, 0.1, midi, 80), start, start + 24, hand, 1)
        for i, (midi, start) in enumerate([(60, 0), (64, 24), (67, 48), (72, 72)])
    ]
    draft = notate(Quantized(notes, frozenset(), 0), grid)
    root = ET.fromstring(write_musicxml(draft))

    measures = root.findall("part/measure")
    assert len(measures) == draft.bars
    for measure in measures:
        silent = [n for n in measure.findall("note") if n.findtext("staff") == silent_staff]
        assert len(silent) == 1
        assert silent[0].find("rest").get("measure") == "yes"
        assert silent[0].findtext("duration") == "96"


def test_a_pickup_is_implicit_and_numbered_zero():
    timeline = Timeline(Meter(4, 4), origin=0, pickup=24)
    right = VoiceLine(
        "right", 1, [_note(0, 24, "quarter", _pitch("p", 60)), _rest(24, 96, "whole", measure=True)]
    )
    left = VoiceLine(
        "left", 1, [_rest(0, 24, "quarter", measure=True), _rest(24, 96, "whole", measure=True)]
    )
    draft = DraftScore(timeline=timeline, voices=[right, left], bars=2, fifths=0, bpm=100, notes=[])
    measures = _parse(draft).findall("part/measure")

    assert measures[0].get("number") == "0"
    assert measures[0].get("implicit") == "yes"
    assert measures[1].get("number") == "1"
    assert measures[1].get("implicit") is None
    _check_positions(measures[0], 24)
    _check_positions(measures[1], 96)


def test_beams_are_written_on_the_first_pitch_only():
    timeline = Timeline(Meter(4, 4), origin=0, pickup=0)
    chord = Symbol(0, 6, (_pitch("a", 60), _pitch("b", 64)), "16th", 0, False)
    single = Symbol(6, 6, (_pitch("c", 67),), "16th", 0, False)
    add_beams([chord, single], timeline)
    root = _parse(_draft([VoiceLine("right", 1, [chord, single])]))

    notes = {n.get("id"): n for n in root.findall("part/measure/note")}
    assert [(b.get("number"), b.text) for b in notes["a"].findall("beam")] == [
        ("1", "begin"),
        ("2", "begin"),
    ]
    assert notes["b"].find("beam") is None
    assert [(b.get("number"), b.text) for b in notes["c"].findall("beam")] == [
        ("1", "end"),
        ("2", "end"),
    ]


def test_accidentals_follow_time_and_ties_keep_the_saved_one():
    # Voice 2 has the first C# in the bar, so only that note prints a sharp.
    early_voice_two = VoiceLine("right", 2, [_note(0, 24, "quarter", _pitch("b", 61))])
    later_voice_one = VoiceLine("right", 1, [_note(24, 24, "quarter", _pitch("a", 61))])
    root = _parse(_draft([later_voice_one, early_voice_two]))
    printed = {n.get("id"): n.findtext("accidental") for n in root.findall("part/measure/note")}
    assert printed["b"] == "sharp"
    assert printed["a"] is None

    # A bar starts with a tied C#, which does not print. The new C# after it still does.
    tied = _note(0, 24, "quarter", _pitch("t", 61, stop=True))
    fresh = _note(24, 24, "quarter", _pitch("f", 61))
    root = _parse(_draft([VoiceLine("right", 1, [tied, fresh])]))
    printed = {n.get("id"): n.findtext("accidental") for n in root.findall("part/measure/note")}
    assert printed["t"] is None
    assert printed["f"] == "sharp"


def test_one_triplet_can_start_and_stop_a_beat():
    triplet = Symbol(
        0, 16, (_pitch("n0", 60),), "quarter", 0, True, tuplet_start=True, tuplet_stop=True
    )
    root = _parse(_draft([VoiceLine("right", 1, [triplet])]))
    tuplets = root.find("part/measure/note/notations")
    assert [t.get("type") for t in tuplets.findall("tuplet")] == ["start", "stop"]


def test_only_the_first_chord_pitch_has_tuplet_marks():
    chord = Symbol(
        0,
        16,
        (_pitch("a", 60), _pitch("b", 64)),
        "quarter",
        0,
        True,
        tuplet_start=True,
        tuplet_stop=True,
    )
    root = _parse(_draft([VoiceLine("right", 1, [chord])]))
    notes = {n.get("id"): n for n in root.findall("part/measure/note")}
    assert len(notes["a"].findall("notations/tuplet")) == 2
    assert notes["b"].find("notations") is None


def test_triplet_groups_are_complete():
    # Beat 2 is a triplet: a quarter-triplet note, then an eighth-triplet piece of a note
    # tied into beat 3. Beat 1 is a straight rest.
    notes = [
        ScoreNote(PerfNote(0, 0.0, 0.1, 60, 80), start=24, release=32),
        ScoreNote(PerfNote(1, 0.0, 0.1, 62, 80), start=40, release=60),
    ]
    grid = BeatGrid(
        times=tuple(i * 0.5 for i in range(16)),
        bar_offset=0,
        meter=Meter(4, 4),
        meter_confident=True,
        median_interval=0.5,
    )
    score = notate(Quantized(notes, frozenset({1}), 0), grid)
    measure = _parse(score).find("part/measure")

    _check_positions(measure, 96)
    triplets = [
        note
        for note in measure.findall("note")
        if note.findtext("voice") == "1"
        and note.findtext("staff") == "1"
        and note.find("time-modification") is not None
    ]
    assert [note.findtext("duration") for note in triplets] == ["16", "8"]
    assert [note.findtext("type") for note in triplets] == ["quarter", "eighth"]
    for note in triplets:
        assert note.findtext("time-modification/actual-notes") == "3"
        assert note.findtext("time-modification/normal-notes") == "2"
    first, last = triplets
    assert [t.get("type") for t in first.findall("notations/tuplet")] == ["start"]
    assert [t.get("type") for t in last.findall("notations/tuplet")] == ["stop"]
    assert [t.get("type") for t in last.findall("notations/tied")] == ["start"]
    tied_into = [
        note
        for note in measure.findall("note")
        if note.findtext("voice") == "1"
        and note.findtext("staff") == "1"
        and note.find("time-modification") is None
        and note.find("rest") is None
        and note.findtext("duration") == "12"
    ]
    assert len(tied_into) == 1
    assert [t.get("type") for t in tied_into[0].findall("notations/tied")] == ["stop"]
