import pytest

from backend.app.rhythm.hands import assign_hands
from backend.app.rhythm.types import PerfNote, ScoreNote


def _notes(items: list[tuple[int, int]]) -> list[ScoreNote]:
    """Notes as (start tick, midi), with indexes in the order given."""
    return [
        ScoreNote(source=PerfNote(i, 0.0, 0.1, midi, 80), start=start, release=start + 6)
        for i, (start, midi) in enumerate(items)
    ]


def _hands(notes: list[ScoreNote]) -> list[str]:
    return [note.hand for note in notes]


@pytest.mark.parametrize(
    ("items", "expected"),
    [
        # Chords establish both hands; then a melody moves below middle C.
        (
            [(0, 36), (0, 67)]
            + [(24 * (k + 1), m) for k, m in enumerate([62, 60, 59, 57, 56, 55])],
            ["left", "right"] + ["right"] * 6,
        ),
        # Left-hand chords spanning a tenth (14 semitones) stay in the left hand.
        (
            [(0, 36), (0, 67)]
            + [
                (24 * (k + 1), m)
                for k, pair in enumerate([(36, 50), (38, 52), (36, 50)])
                for m in pair
            ],
            ["left", "right"] + ["left"] * 6,
        ),
    ],
    ids=["melody-below-middle-c-stays-right", "left-pattern-stays-left"],
)
def test_hands_follow_movement_and_span(items, expected):
    notes = _notes(items)

    assign_hands(notes, {})

    assert _hands(notes)[: len(expected)] == expected


def test_overrides_are_exact():
    # A crossed hand: note n2 (midi 40) is moved right, n3 (midi 70) is moved left.
    notes = _notes([(0, 40), (0, 70), (24, 45), (24, 72)])
    overrides = {"n2": "right", "n3": "left", "n99": "left"}

    assign_hands(notes, overrides)

    assert _hands(notes)[2] == "right"
    assert _hands(notes)[3] == "left"
    assert [n.source.id for n in notes] == ["n0", "n1", "n2", "n3"]


def test_equal_costs_follow_middle_c():
    # Both 57 and 58 cost the same on either hand; the target is two low notes, so they go left.
    notes = _notes([(0, 57), (0, 58), (24, 45), (24, 70)])

    assign_hands(notes, {})

    assert _hands(notes) == ["left", "left", "left", "right"]
