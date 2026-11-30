"""Known scores, played back with timing jitter, then run through the rhythm service.

The scores are original exercises. Times are quarter notes from bar 1, beat 1; a pickup
starts before that at a negative time. The beats given to the service are the true beats,
so these tests check rhythm conversion, not the beat tracker.
"""

import math
import random
import xml.etree.ElementTree as ET
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path

import mido
import pytest

from backend.app.rhythm.grid import beat_position, clean_beats
from backend.app.rhythm.service import rebuild
from backend.app.rhythm.types import BeatTrack, Corrections, Meter, PerfNote

LEAD_S = 0.5  # silence before the first beat
JITTER_S = 0.012  # onsets move by up to 12 ms
HOLD = 0.9  # a note is held for 90% of its written length, as in perform()
DIVISIONS = 24  # MusicXML divisions per quarter note, as the writer uses
TICKS_PER_SECOND = 960  # 480 ticks per beat at the default 120 BPM
TOLERANCE = 1e-6
STEP_SEMITONES = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
SEMIQUAVER_PITCHES = (60, 62, 64, 65, 67, 69, 71, 72, 71, 69, 67, 65, 64, 62)


@dataclass(frozen=True)
class Note:
    start: float  # quarter notes from bar 1, beat 1
    length: float  # quarter notes
    midi: int
    hand: str | None = None  # labelled hand, or None when the score has no hand labels


@dataclass(frozen=True)
class Score:
    meter: tuple[int, int]
    bars: int  # full bars
    notes: tuple[Note, ...]
    pickup: float = 0.0  # quarter notes in an incomplete bar before bar 1
    bpm: tuple[float, float] = (100.0, 100.0)  # tempo at the start and end, ramped by score time
    sustain: float = 0.0  # quarter notes each note is held past its written end (pedal)
    meter_correction: bool = False  # give the service the meter, as a user correction

    @property
    def bar(self) -> float:
        return self.meter[0] * 4 / self.meter[1]

    @property
    def beat(self) -> float:
        compound = self.meter[1] == 8
        return 4 / self.meter[1] * (3 if compound else 1)


def _notes(*items: tuple) -> tuple[Note, ...]:
    return tuple(Note(*item) for item in items)


SCORES: dict[str, Score] = {
    "simple_44": Score(
        (4, 4),
        4,
        _notes(
            (0, 2, 60),
            (2, 1, 62),
            (3, 1, 64),
            (4, 1, 65),
            (5, 0.5, 67),
            (5.5, 0.5, 69),
            (6, 1, 72),
            (7, 1, 71),
            (8, 2, 62),
            (10, 0.5, 64),
            (10.5, 0.5, 65),
            (11, 0.5, 67),
            (11.5, 0.5, 69),
            (12, 2, 72),
            (14, 1, 67),
            (15, 1, 60),
        ),
    ),
    "semiquavers": Score(
        (4, 4),
        2,
        _notes(*((i * 0.25, 0.25, SEMIQUAVER_PITCHES[i % 14]) for i in range(32))),
    ),
    "dotted": Score(
        (4, 4),
        3,
        _notes(
            (0, 0.75, 60),
            (0.75, 0.25, 62),
            (1, 0.75, 64),
            (1.75, 0.25, 65),
            (2, 1.5, 67),
            (3.5, 0.5, 69),
            (4, 1.5, 67),
            (5.5, 0.5, 65),
            (6, 1.5, 64),
            (7.5, 0.5, 62),
            (8, 0.75, 60),
            (8.75, 0.25, 62),
            (9, 0.75, 64),
            (9.75, 0.25, 65),
            (10, 1.5, 67),
            (11.5, 0.5, 69),
        ),
    ),
    "waltz": Score(
        (3, 4),
        4,
        _notes(
            (0, 3, 60),
            (3, 1, 62),
            (4, 1, 64),
            (5, 1, 65),
            (6, 2, 67),
            (8, 1, 69),
            (9, 1, 72),
            (10, 1, 71),
            (11, 1, 69),
        ),
    ),
    "compound": Score(
        (6, 8),
        4,
        _notes(
            (0, 0.5, 60),
            (0.5, 0.5, 62),
            (1, 0.5, 64),
            (1.5, 0.5, 65),
            (2, 0.5, 67),
            (2.5, 0.5, 69),
            (3, 1.5, 67),
            (4.5, 1.5, 65),
            (6, 1, 64),
            (7, 0.5, 62),
            (7.5, 0.5, 60),
            (8, 1, 62),
            (9, 0.5, 64),
            (9.5, 0.5, 65),
            (10, 0.5, 67),
            (10.5, 0.5, 65),
            (11, 0.5, 64),
            (11.5, 0.5, 62),
        ),
        meter_correction=True,
    ),
    "pickup": Score(
        (4, 4),
        3,
        _notes(
            (-1, 1, 67),
            (0, 1, 72),
            (1, 1, 74),
            (2, 2, 76),
            (4, 0.5, 72),
            (4.5, 0.5, 71),
            (5, 1, 69),
            (6, 2, 67),
            (8, 1, 67),
            (9, 1, 69),
            (10, 1, 71),
            (11, 1, 72),
        ),
        pickup=1,
    ),
    "triplets": Score(
        (4, 4),
        3,
        _notes(
            (0, 1 / 3, 60),
            (1 / 3, 1 / 3, 62),
            (2 / 3, 1 / 3, 64),
            (1, 1, 65),
            (2, 1 / 3, 67),
            (7 / 3, 1 / 3, 69),
            (8 / 3, 1 / 3, 71),
            (3, 1, 72),
            (4, 1, 60),
            (5, 1 / 3, 62),
            (16 / 3, 1 / 3, 64),
            (17 / 3, 1 / 3, 65),
            (6, 1, 67),
            (7, 1, 69),
            (8, 2, 64),
            (10, 1 / 3, 62),
            (31 / 3, 1 / 3, 60),
            (32 / 3, 1 / 3, 62),
            (11, 1, 64),
        ),
    ),
    "ties": Score(
        (4, 4),
        4,
        _notes(
            (0, 1, 60),
            (1, 1, 62),
            (2, 1, 64),
            (3, 2, 65),  # tied across the first bar line
            (5, 1, 67),
            (6, 2, 69),
            (8, 2, 62),
            (10, 3, 64),  # tied across the third bar line
            (13, 3, 65),
        ),
    ),
    "rests": Score(
        (4, 4),
        4,
        _notes(
            (0, 1, 60),
            (2, 2, 62),
            (4, 0.5, 64),
            (4.5, 0.5, 65),
            (5, 1, 67),
            (9, 1, 69),
            (10, 0.5, 71),
            (10.5, 0.5, 72),
            (11, 1, 71),
            (12, 3, 60),
        ),
    ),
    "rubato": Score(
        (4, 4),
        4,
        _notes(
            (0, 1, 60),
            (1, 1, 62),
            (2, 2, 64),
            (4, 1, 65),
            (5, 1, 67),
            (6, 1, 69),
            (7, 1, 67),
            (8, 2, 64),
            (10, 1, 62),
            (11, 1, 60),
            (12, 1, 57),
            (13, 1, 59),
            (14, 2, 60),
        ),
        bpm=(80.0, 110.0),
    ),
    "pedal": Score(
        (4, 4),
        4,
        _notes(
            (0, 1, 60),
            (1, 1, 64),
            (2, 1, 67),
            (3, 1, 72),
            (4, 1, 60),
            (6, 2, 62),
            (8, 2, 64),
            (10, 1, 65),
            (12, 1, 60),
            (13, 1, 62),
            (14, 1, 64),
            (15, 1, 65),
        ),
        sustain=1.0,
    ),
    "two_hands": Score(
        (4, 4),
        4,
        _notes(
            (0, 2, 36, "left"),
            (0, 1, 67, "right"),
            (1, 1, 69, "right"),
            (2, 2, 71, "right"),
            (2, 2, 43, "left"),
            (4, 1, 41, "left"),
            (4, 2, 72, "right"),
            (5, 1, 48, "left"),
            (6, 1, 74, "right"),
            (6, 2, 36, "left"),
            (7, 1, 71, "right"),
            (8, 2, 40, "left"),
            (8, 2, 52, "left"),
            (8, 1, 67, "right"),
            (9, 1, 64, "right"),
            (10, 2, 62, "right"),
            (10, 2, 43, "left"),
            (12, 4, 36, "left"),
            (12, 1, 60, "right"),
            (13, 1, 64, "right"),
            (14, 1, 67, "right"),
            (15, 1, 72, "right"),
        ),
    ),
}
# A pedal release past the last bar line adds a bar and lengthens the last note (see report).
SUSTAINED_TAIL_BUG = pytest.mark.xfail(
    strict=True,
    raises=AssertionError,
    reason="a sustained final note past the last bar adds a measure; "
    "specs/17-replay-tests.md section 5",
)
CASES = [
    pytest.param(name, seed, marks=[SUSTAINED_TAIL_BUG] if name == "pedal" else [])
    for name in SCORES
    for seed in (1, 2, 3)
]


def _seconds(score: Score, position: float) -> float:
    """Seconds from the start of the recording to a score position, following the tempo ramp."""
    total = score.pickup + score.bars * score.bar
    elapsed = position + score.pickup
    start, end = score.bpm
    if start == end:
        return LEAD_S + 60 * elapsed / start
    rate = (end - start) / total  # change in BPM per quarter note
    return LEAD_S + 60 / rate * math.log((start + rate * elapsed) / start)


def _track(score: Score) -> BeatTrack:
    """True beats and downbeats. One spare bar at the end lets the grid cover the last release."""
    end = score.pickup + (score.bars + 1) * score.bar
    beats = tuple(
        _seconds(score, j * score.beat - score.pickup) for j in range(round(end / score.beat))
    )
    downbeats = tuple(_seconds(score, k * score.bar) for k in range(score.bars + 1))
    return BeatTrack(beats, downbeats, source="beat_this")


def _performance(score: Score, seed: int) -> list[PerfNote]:
    """Play the score: onsets move by up to 12 ms, and notes are held as perform() holds them."""
    rng = random.Random(seed)
    notes = sorted(score.notes, key=lambda n: (n.start, n.midi))
    onsets = [_seconds(score, n.start) + rng.uniform(-JITTER_S, JITTER_S) for n in notes]
    played = []
    for i, note in enumerate(notes):
        written = _seconds(score, note.start + note.length) - _seconds(score, note.start)
        if score.sustain:
            held = _seconds(score, note.start + note.length + score.sustain)
            held -= _seconds(score, note.start)
        else:
            held = HOLD * written
        offset = onsets[i] + held
        later = [onsets[j] for j in range(i + 1, len(notes)) if notes[j].midi == note.midi]
        if later:  # a repeated pitch must end before it starts again, or the MIDI pairs wrongly
            offset = min(offset, later[0] - 0.005)
        played.append((onsets[i], offset, note.midi))
    played.sort()
    return [
        PerfNote(index=index, onset=onset, offset=offset, midi=midi, velocity=80)
        for index, (onset, offset, midi) in enumerate(played)
    ]


def _write_midi(path: Path, notes: list[PerfNote]) -> None:
    events = []
    for note in notes:
        on = round(note.onset * TICKS_PER_SECOND)
        off = round(note.offset * TICKS_PER_SECOND)
        events.append((on, 1, mido.Message("note_on", note=note.midi, velocity=note.velocity)))
        events.append((off, 0, mido.Message("note_off", note=note.midi)))
    track = mido.MidiTrack()
    last = 0
    for tick, _, message in sorted(events, key=lambda e: (e[0], e[1])):
        track.append(message.copy(time=tick - last))
        last = tick
    midi_file = mido.MidiFile(ticks_per_beat=480)
    midi_file.tracks.append(track)
    midi_file.save(path)


@dataclass
class _Written:
    start: int  # ticks from bar 1, beat 1; negative in a pickup
    length: int  # ticks, after tied pieces are joined
    midi: int
    staff: int


@dataclass(frozen=True)
class Grade:
    notes: int
    matched: int  # written pitches that match the score, counted per pitch
    extras: int
    starts: float  # fraction of score notes with the right start
    lengths: float  # fraction of score notes with the right length
    hands: float | None  # fraction of labelled notes on the right hand, or None
    problems: tuple[str, ...]


def _measure(measure: ET.Element) -> tuple[list[int], list[tuple]]:
    """Each voice's length in the measure, and its notes as (start, staff, voice, midi, ...)."""
    cursor = 0
    last_start = 0
    ends: list[int] = []
    pieces: list[tuple] = []
    for child in measure:
        if child.tag == "backup":
            ends.append(cursor)
            cursor -= int(child.findtext("duration", "0"))
        elif child.tag == "forward":
            cursor += int(child.findtext("duration", "0"))
        elif child.tag == "note":
            duration = int(child.findtext("duration", "0"))
            chord = child.find("chord") is not None
            if not chord:
                last_start = cursor
                cursor += duration
            if child.find("rest") is not None:
                continue
            pitch = child.find("pitch")
            if pitch is None:
                raise AssertionError("a note has no pitch")
            midi = (
                (int(pitch.findtext("octave", "4")) + 1) * 12
                + STEP_SEMITONES[pitch.findtext("step", "C")]
                + int(pitch.findtext("alter", "0"))
            )
            ties = {tie.get("type") for tie in child.findall("tie")}
            start = last_start
            pieces.append(
                (
                    start,
                    int(child.findtext("staff", "1")),
                    int(child.findtext("voice", "1")),
                    midi,
                    duration,
                    "start" in ties,
                    "stop" in ties,
                )
            )
    ends.append(cursor)
    return ends, pieces


def _read(xml: bytes, score: Score) -> tuple[list[_Written], list[str]]:
    """Notes in bar-1 ticks, with tied pieces joined, and every problem with the layout."""
    part = ET.fromstring(xml).find("part")
    if part is None:
        return [], ["no part"]
    measures = part.findall("measure")
    problems: list[str] = []
    expected_count = score.bars + (1 if score.pickup else 0)
    if len(measures) != expected_count:
        problems.append(f"{len(measures)} measures, expected {expected_count}")
    time = measures[0].find("attributes/time") if measures else None
    meter = None
    if time is not None:
        meter = (int(time.findtext("beats", "0")), int(time.findtext("beat-type", "0")))
    if meter != score.meter:
        problems.append("time signature is not the expected meter")

    bar_ticks = round(score.bar * DIVISIONS)
    pickup = 0
    cumulative = 0
    raw: list[tuple[int, tuple]] = []  # (ticks before the measure, piece)
    for index, measure in enumerate(measures):
        implicit = index == 0 and measure.get("implicit") == "yes"
        ends, pieces = _measure(measure)
        length = ends[0]
        if implicit:
            pickup = length
        if index == 0 and implicit != (score.pickup > 0):
            problems.append("pickup does not match the score")
        if any(end != length for end in ends):
            problems.append(f"measure {index + 1} is not complete")
        wanted = round(score.pickup * DIVISIONS) if implicit else bar_ticks
        if length != wanted:
            problems.append(f"measure {index + 1} has {length} ticks, expected {wanted}")
        raw.extend((cumulative, piece) for piece in pieces)
        cumulative += length

    written: list[_Written] = []
    open_ties: dict[tuple[int, int, int], _Written] = {}
    for before, (start, staff, voice, midi, duration, tie_start, tie_stop) in raw:
        key = (staff, voice, midi)
        absolute = before + start - pickup
        if tie_stop and key in open_ties:
            note = open_ties[key]
            note.length += duration
            if not tie_start:
                del open_ties[key]
            continue
        note = _Written(absolute, duration, midi, staff)
        written.append(note)
        if tie_start:
            open_ties[key] = note
    return written, problems


def _grade(score: Score, xml: bytes) -> Grade:
    written, problems = _read(xml, score)
    wanted: dict[int, list[Note]] = defaultdict(list)
    for note in sorted(score.notes, key=lambda n: n.start):
        wanted[note.midi].append(note)
    played: dict[int, list[_Written]] = defaultdict(list)
    for note in sorted(written, key=lambda w: w.start):
        played[note.midi].append(note)

    matched = extras = starts = lengths = hands = 0
    for midi in wanted.keys() | played.keys():
        expected, actual = wanted.get(midi, []), played.get(midi, [])
        matched += min(len(expected), len(actual))
        extras += max(0, len(actual) - len(expected))
        for want, have in zip(expected, actual, strict=False):
            starts += abs(have.start - want.start * DIVISIONS) < TOLERANCE
            lengths += abs(have.length - want.length * DIVISIONS) < TOLERANCE
            if want.hand is not None:
                hands += (have.staff == 1) == (want.hand == "right")
    labelled = sum(note.hand is not None for note in score.notes)
    total = len(score.notes)
    return Grade(
        notes=total,
        matched=matched,
        extras=extras,
        starts=starts / total,
        lengths=lengths / total,
        hands=hands / labelled if labelled else None,
        problems=tuple(problems),
    )


@pytest.mark.parametrize(("name", "seed"), CASES)
def test_known_scores(tmp_path: Path, name: str, seed: int):
    score = SCORES[name]
    midi_path = tmp_path / "out.mid"
    _write_midi(midi_path, _performance(score, seed))
    midi_before = midi_path.read_bytes()
    corrections = Corrections()
    if score.meter_correction:
        corrections = Corrections(meter=Meter(*score.meter))

    rebuild(tmp_path, _track(score), corrections)

    assert midi_path.read_bytes() == midi_before
    grade = _grade(score, (tmp_path / "score.musicxml").read_bytes())
    assert grade.matched == grade.notes, f"{grade.matched} of {grade.notes} pitches"
    assert grade.extras == 0, f"{grade.extras} extra notes"
    starts_wanted = 1.0 if name == "simple_44" else 0.95
    assert grade.starts >= starts_wanted, f"starts {grade.starts:.1%}"
    lengths_wanted = 0.6 if name == "pedal" else 0.85
    assert grade.lengths >= lengths_wanted, f"lengths {grade.lengths:.1%}"
    if grade.hands is not None:
        assert grade.hands >= 0.9, f"hands {grade.hands:.1%}"
    assert grade.problems == (), grade.problems


def test_beat_errors_do_not_shift_the_song():
    score = SCORES["rubato"]
    true_beats = list(_track(score).beats)
    beats = [beat for i, beat in enumerate(true_beats) if i != 6]  # one missed beat
    beats.append(_seconds(score, 9.3))  # one false beat, 0.3 beats after beat 9
    cleaned = clean_beats(sorted(beats))

    assert len(cleaned) == len(true_beats)
    notes = sorted(score.notes, key=lambda n: n.start)
    expected = [(note.start + score.pickup) / score.beat for note in notes]
    onsets = [note.onset for note in _performance(score, 1)]
    for want, onset in zip(expected, onsets, strict=True):
        assert abs(beat_position(cleaned, onset) - want) <= 0.1
