"""Snaps performed notes to the tick grid: chords share a start, repeats are merged.

Each beat is written either straight (quarters, eighths or sixteenths) or as a
triplet. The choice is made for all beats together, so a switch between the two
costs something and a single stray note does not change a whole passage.
"""

import itertools
import math
from collections.abc import Sequence
from dataclasses import dataclass

from .grid import beat_position
from .types import BeatGrid, GridMode, PerfNote, Quantized, ScoreNote

CLUSTER_S = 0.035  # [tune] 0.025..0.05
GRID_TICKS = 6
TRIPLET_STEP = 8
TOLERANCE = 1e-9
SWITCH_COST = 0.75  # [tune] within 25%
FIT_CAP = 16  # one far-off cluster cannot outweigh every other beat


@dataclass(frozen=True)
class _Option:
    name: str
    positions: tuple[float, ...]  # within the beat; 1 is the next beat's tick 0
    complexity: float


_QUARTER = _Option("quarter", (0, 1), 0)
_EIGHTH = _Option("eighth", (0, 1 / 2, 1), 0.5)
_SIXTEENTH = _Option("sixteenth", (0, 1 / 4, 1 / 2, 3 / 4, 1), 1.5)
_TRIPLET = _Option("triplet", (0, 1 / 3, 2 / 3, 1), 2)
_COMPOUND = (
    _Option("beat", (0, 1), 0),
    _Option("eighth", (0, 1 / 3, 2 / 3, 1), 0.5),
    _Option("sixteenth", tuple(k / 6 for k in range(7)), 1.5),
)


@dataclass(frozen=True)
class _Beat:
    index: int
    clusters: tuple[int, ...]  # cluster numbers, in time order
    fracs: tuple[float, ...]  # each cluster's position within this beat
    sigma: float  # tolerance in beats


@dataclass(frozen=True)
class _Placement:
    option: _Option
    indexes: tuple[int, ...]  # chosen position for each cluster in the beat
    cost: float


def cluster_notes(notes: Sequence[PerfNote]) -> list[list[PerfNote]]:
    """Group notes that are played together: close in time, and no repeated pitch."""
    clusters: list[list[PerfNote]] = []
    for note in sorted(notes, key=lambda n: (n.onset, n.midi, n.index)):
        if clusters:
            current = clusters[-1]
            if note.onset <= current[0].onset + CLUSTER_S and all(
                n.midi != note.midi for n in current
            ):
                current.append(note)
                continue
        clusters.append([note])
    return clusters


def quantize(notes: Sequence[PerfNote], grid: BeatGrid, mode: GridMode) -> Quantized:
    times = grid.times
    beat_ticks = grid.meter.beat_ticks
    clusters = cluster_notes(notes)
    beats = _group_by_beat(times, clusters)
    placements = _choose(beats, _options(grid.meter.compound, mode))

    triplet_beats = frozenset(
        beat.index
        for beat, placement in zip(beats, placements, strict=True)
        if placement.option.name == "triplet" and any(i in (1, 2) for i in placement.indexes)
    )
    starts: dict[int, int] = {}
    for beat, placement in zip(beats, placements, strict=True):
        for number, index in zip(beat.clusters, placement.indexes, strict=True):
            offset = round(placement.option.positions[index] * beat_ticks)
            starts[number] = beat.index * beat_ticks + offset

    merged: dict[tuple[int, int], ScoreNote] = {}
    dropped = 0
    for number, cluster in enumerate(clusters):
        start = starts[number]
        min_step = TRIPLET_STEP if start // beat_ticks in triplet_beats else GRID_TICKS
        for note in cluster:
            release = _release_tick(times, note.offset, beat_ticks, triplet_beats)
            release = max(release, start + min_step)
            existing = merged.get((start, note.midi))
            if existing is None:
                merged[(start, note.midi)] = ScoreNote(source=note, start=start, release=release)
            else:
                existing.release = max(existing.release, release)
                dropped += 1
    ordered = sorted(merged.values(), key=lambda n: (n.start, n.source.midi, n.source.index))
    return Quantized(notes=ordered, triplet_beats=triplet_beats, dropped_duplicates=dropped)


def _options(compound: bool, mode: GridMode) -> tuple[_Option, ...]:
    if compound:
        return _COMPOUND  # the grid setting does not apply to compound time
    if mode == "straight":
        return (_QUARTER, _EIGHTH, _SIXTEENTH)
    if mode == "triplet":
        return (_QUARTER, _Option("triplet", _TRIPLET.positions, 0))
    return (_QUARTER, _EIGHTH, _SIXTEENTH, _TRIPLET)


def _group_by_beat(times: Sequence[float], clusters: Sequence[Sequence[PerfNote]]) -> list[_Beat]:
    rows: dict[int, list[tuple[int, float]]] = {}
    for number, cluster in enumerate(clusters):
        onset = sum(n.onset for n in cluster) / len(cluster)
        position = beat_position(times, onset)
        beat = math.floor(position)
        rows.setdefault(beat, []).append((number, position - beat))
    return [
        _Beat(
            index=index,
            clusters=tuple(number for number, _ in items),
            fracs=tuple(frac for _, frac in items),
            sigma=_sigma(times, index),
        )
        for index, items in sorted(rows.items())
    ]


def _sigma(times: Sequence[float], beat: int) -> float:
    if 0 <= beat < len(times) - 1:
        seconds = times[beat + 1] - times[beat]
    elif beat < 0:
        seconds = times[1] - times[0]
    else:
        seconds = times[-1] - times[-2]
    return min(0.08, max(0.03, 0.025 / seconds))


def _place(beat: _Beat, option: _Option) -> _Placement:
    indexes: list[int] = []
    fit = 0.0
    for frac in beat.fracs:
        nearest = 0
        for k in range(1, len(option.positions)):
            # On a tie the later position wins, so the loop keeps going on <=.
            if abs(frac - option.positions[k]) <= abs(frac - option.positions[nearest]) + TOLERANCE:
                nearest = k
        distance = (frac - option.positions[nearest]) / beat.sigma
        fit += min(distance * distance, FIT_CAP)
        indexes.append(nearest)
    collision = 3 * sum(1 for a, b in itertools.pairwise(indexes) if a == b)
    cost = fit + option.complexity + collision
    return _Placement(option, tuple(indexes), cost)


def _kind(option: _Option) -> str:
    if option.name == "triplet":
        return "triplet"
    if option.name in ("eighth", "sixteenth"):
        return "straight"
    return "neutral"


def _switch(before: _Option, after: _Option) -> float:
    return SWITCH_COST if {_kind(before), _kind(after)} == {"straight", "triplet"} else 0.0


def _choose(beats: Sequence[_Beat], options: Sequence[_Option]) -> list[_Placement]:
    """Lowest total cost over neighbouring beats. Ties keep the earlier option in the table."""
    if not beats:
        return []
    rows = [[_place(beat, option) for option in options] for beat in beats]
    total = [placement.cost for placement in rows[0]]
    back: list[list[int]] = []
    for i in range(1, len(beats)):
        neighbours = beats[i].index == beats[i - 1].index + 1
        new_total: list[float] = []
        pointers: list[int] = []
        for placement in rows[i]:
            best_j = 0
            best = math.inf
            for j, prev in enumerate(rows[i - 1]):
                switch = _switch(prev.option, placement.option) if neighbours else 0.0
                cost = total[j] + switch
                if cost < best - TOLERANCE:
                    best, best_j = cost, j
            new_total.append(best + placement.cost)
            pointers.append(best_j)
        total = new_total
        back.append(pointers)

    chosen = [_first_minimum(total)]
    for pointers in reversed(back):
        chosen.append(pointers[chosen[-1]])
    chosen.reverse()
    return [rows[i][k] for i, k in enumerate(chosen)]


def _first_minimum(values: Sequence[float]) -> int:
    best = 0
    for k in range(1, len(values)):
        if values[k] < values[best] - TOLERANCE:
            best = k
    return best


def _release_tick(
    times: Sequence[float], seconds: float, beat_ticks: int, triplet_beats: frozenset[int]
) -> int:
    position = beat_position(times, seconds)
    beat = math.floor(position)
    step = TRIPLET_STEP if beat in triplet_beats else GRID_TICKS
    return beat * beat_ticks + step * math.floor((position - beat) * beat_ticks / step + 0.5)
