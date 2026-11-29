"""Beats in, a grid of bars out: fix beat errors, scale the tempo and find the bars."""

import itertools
import math
import statistics
from bisect import bisect_right
from collections.abc import Sequence

from .types import BeatGrid, BeatTrack, Corrections, Meter, PerfNote, RhythmError

DOWNBEAT_TOLERANCE_S = 0.07
MAX_ADDED_BEATS = 2000
NOT_ENOUGH_BEATS = "Not enough beats were found to make a score."
# Distance between matched downbeats, in beats, to the meter it suggests.
METER_BY_DISTANCE = {
    2: (2, 4),
    3: (3, 4),
    4: (4, 4),
    5: (5, 4),
    6: (3, 4),
    8: (4, 4),
}


def clean_beats(beats: Sequence[float]) -> list[float]:
    """Drop beats the tracker invented and fill the gaps it missed."""
    ordered = sorted({b for b in beats if math.isfinite(b)})
    if len(ordered) < 4:
        raise RhythmError(NOT_ENOUGH_BEATS)
    m = statistics.median(b - a for a, b in itertools.pairwise(ordered))

    kept = [ordered[0]]
    kept_gaps: list[float] = []
    for beat in ordered[1:]:
        local = statistics.median(kept_gaps[-8:]) if len(kept_gaps) >= 3 else m
        gap = beat - kept[-1]
        if gap < 0.6 * local:
            continue
        kept_gaps.append(gap)
        kept.append(beat)

    gaps = [b - a for a, b in itertools.pairwise(kept)]
    filled = [kept[0]]
    for i, gap in enumerate(gaps):
        neighbours = gaps[max(0, i - 4) : i] + gaps[i + 1 : i + 5]
        local = statistics.median(neighbours) if neighbours else m
        ratio = gap / local
        count = math.floor(ratio + 0.5) if ratio >= 1.75 else 1
        if 2 <= count <= 16:
            step = gap / count
            filled.extend(kept[i] + step * k for k in range(1, count))
        filled.append(kept[i + 1])
    if len(filled) < 4:
        raise RhythmError(NOT_ENOUGH_BEATS)
    return filled


def scale_tempo(beats: Sequence[float], downbeats: Sequence[float], factor: float) -> list[float]:
    """Double the beats, or keep every other beat on the side that lines up with bars."""
    if factor == 2:
        doubled: list[float] = []
        for a, b in itertools.pairwise(beats):
            doubled.extend((a, (a + b) / 2))
        doubled.append(beats[-1])
        return doubled
    if factor == 0.5:

        def near_downbeats(kept: Sequence[float]) -> int:
            return sum(
                1 for beat in kept if any(abs(beat - d) <= DOWNBEAT_TOLERANCE_S for d in downbeats)
            )

        even, odd = list(beats[0::2]), list(beats[1::2])
        kept = odd if near_downbeats(odd) > near_downbeats(even) else even
        if len(kept) < 4:
            raise RhythmError(NOT_ENOUGH_BEATS)
        return kept
    return list(beats)


def _matched_indexes(beats: Sequence[float], downbeats: Sequence[float]) -> list[int]:
    """The beat index nearest to each downbeat, each beat used once, in order."""
    matched: list[int] = []
    for downbeat in sorted(downbeats):
        index = bisect_right(beats, downbeat)
        candidates = [i for i in (index - 1, index) if 0 <= i < len(beats)]
        if not candidates:
            continue
        nearest = min(candidates, key=lambda i: abs(beats[i] - downbeat))
        if abs(beats[nearest] - downbeat) > DOWNBEAT_TOLERANCE_S:
            continue
        if not matched or nearest > matched[-1]:
            matched.append(nearest)
    return matched


def infer_meter(beats: Sequence[float], downbeats: Sequence[float]) -> tuple[Meter, bool]:
    """The meter the downbeat spacing suggests, and whether it is trustworthy."""
    matched = _matched_indexes(beats, downbeats)
    distances = [b - a for a, b in itertools.pairwise(matched)]
    if not distances:
        return Meter(4, 4), False
    counts = {}
    for distance in distances:
        counts[distance] = counts.get(distance, 0) + 1
    common = max(counts, key=lambda d: (counts[d], -d))
    numerator, denominator = METER_BY_DISTANCE.get(common, (4, 4))
    known = common in METER_BY_DISTANCE
    confident = known and len(matched) >= 4 and counts[common] >= 0.6 * len(distances)
    return Meter(numerator, denominator), confident


def find_bar_offset(beats: Sequence[float], downbeats: Sequence[float], beats_per_bar: int) -> int:
    """Which beat index starts a bar, counted from the first beat."""
    positions = [index % beats_per_bar for index in _matched_indexes(beats, downbeats)]
    if not positions:
        return 0
    counts: dict[int, int] = {}
    for position in positions:
        counts[position] = counts.get(position, 0) + 1
    return max(counts, key=lambda p: (counts[p], -p))


def build_grid(track: BeatTrack, notes: Sequence[PerfNote], corrections: Corrections) -> BeatGrid:
    """Clean the beats, apply the tempo and meter fixes, and extend the grid to cover the notes."""
    beats = scale_tempo(clean_beats(track.beats), track.downbeats, corrections.tempo_factor)
    if corrections.meter is not None:
        meter, confident = corrections.meter, True
    else:
        meter, confident = infer_meter(beats, track.downbeats)
    per_bar = meter.beats_per_bar
    offset = find_bar_offset(beats, track.downbeats, per_bar)
    offset = (offset + corrections.downbeat_shift) % per_bar

    intervals = [b - a for a, b in itertools.pairwise(beats)]
    median_interval = statistics.median(intervals)
    times = list(beats)

    first_onset = min(note.onset for note in notes)
    last_release = max(max(note.onset, note.offset) for note in notes)
    added = 0

    head = statistics.median(intervals[:4])
    while times[0] > first_onset:
        times.insert(0, times[0] - head)
        offset = (offset + 1) % per_bar
        added += 1
        if added > MAX_ADDED_BEATS:
            raise RhythmError("The detected beats do not cover this recording.")

    tail = statistics.median(intervals[-4:])
    while times[-1] <= last_release + tail:
        times.append(times[-1] + tail)
        added += 1
        if added > MAX_ADDED_BEATS:
            raise RhythmError("The detected beats do not cover this recording.")

    return BeatGrid(
        times=tuple(times),
        bar_offset=offset,
        meter=meter,
        meter_confident=confident,
        median_interval=median_interval,
    )


def beat_position(times: Sequence[float], seconds: float) -> float:
    """The beat number at `seconds`, interpolated; outside the grid it keeps the same slope."""
    if len(times) < 2:
        raise RhythmError(NOT_ENOUGH_BEATS)
    index = min(max(bisect_right(times, seconds) - 1, 0), len(times) - 2)
    before, after = times[index], times[index + 1]
    return index + (seconds - before) / (after - before)
