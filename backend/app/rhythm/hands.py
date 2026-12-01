"""Which hand plays each note: a search that keeps each hand's pitch range continuous.

Notes that start together are split into a lower (left) and upper (right) part.
The search is approximate: each split keeps only the cheapest path that reaches it.
"""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass

from .types import Hand, ScoreNote

LEFT_START = 48.0
RIGHT_START = 67.0
SPAN_LIMIT = 14
SPAN_COST = 2.0
MOVE_COST = 0.1
REACH_COST = 0.15
RIGHT_LOW = 55  # right-hand notes below this cost extra
LEFT_HIGH = 65  # left-hand notes above this cost extra
OVERRIDE_COST = 1000.0
MIDDLE_C = 60
TOLERANCE = 1e-9


@dataclass(frozen=True)
class _State:
    cost: float
    left: float  # the left hand's pitch centre on this path
    right: float
    back: int  # index of the previous state; -1 at the start


def assign_hands(notes: list[ScoreNote], overrides: Mapping[str, Hand]) -> None:
    groups: dict[int, list[ScoreNote]] = {}
    for note in notes:
        groups.setdefault(note.start, []).append(note)
    ordered = [sorted(groups[start], key=lambda n: n.source.midi) for start in sorted(groups)]
    for group, split in zip(ordered, _splits(ordered, overrides), strict=True):
        for index, note in enumerate(group):
            note.hand = "left" if index < split else "right"
    for note in notes:
        if note.source.id in overrides:
            note.hand = overrides[note.source.id]


def _splits(groups: Sequence[Sequence[ScoreNote]], overrides: Mapping[str, Hand]) -> list[int]:
    """The number of notes given to the left hand in each group."""
    layers: list[list[_State]] = []
    previous = [_State(0.0, LEFT_START, RIGHT_START, -1)]
    target = 0
    for group in groups:
        layer: list[_State] = []
        for split in range(len(group) + 1):
            best: _State | None = None
            # Equal costs: the split closest to the number of low notes, then the smaller split.
            for k in sorted(range(len(previous)), key=lambda s: (abs(s - target), s)):
                state = previous[k]
                step, left, right = _step(group, split, state, overrides)
                candidate = _State(state.cost + step, left, right, k)
                if best is None or candidate.cost < best.cost - TOLERANCE:
                    best = candidate
            assert best is not None
            layer.append(best)
        layers.append(layer)
        previous = layer
        target = sum(1 for note in group if note.source.midi < MIDDLE_C)

    last = min(range(len(previous)), key=lambda s: (round(previous[s].cost, 9), abs(s - target), s))
    splits = [0] * len(groups)
    for i in range(len(groups) - 1, -1, -1):
        splits[i] = last
        last = layers[i][last].back
    return splits


def _step(
    group: Sequence[ScoreNote],
    split: int,
    state: _State,
    overrides: Mapping[str, Hand],
) -> tuple[float, float, float]:
    """Cost of giving the first `split` notes to the left hand, and the new hand centres."""
    centres: dict[str, float] = {"left": state.left, "right": state.right}
    cost = 0.0
    for hand, part in (("left", group[:split]), ("right", group[split:])):
        if not part:
            continue
        midis = [note.source.midi for note in part]
        mean = sum(midis) / len(midis)
        cost += SPAN_COST * max(0, max(midis) - min(midis) - SPAN_LIMIT)
        cost += MOVE_COST * abs(mean - centres[hand])
        centres[hand] = mean
    for note in group[split:]:
        cost += REACH_COST * max(0, RIGHT_LOW - note.source.midi)
    for note in group[:split]:
        cost += REACH_COST * max(0, note.source.midi - LEFT_HIGH)
    for index, note in enumerate(group):
        hand: Hand = "left" if index < split else "right"
        if overrides.get(note.source.id, hand) != hand:
            cost += OVERRIDE_COST
    return cost, centres["left"], centres["right"]
