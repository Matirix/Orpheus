"""Snaps performed notes to the tick grid: chords share a start, repeats are merged."""

import math
from collections.abc import Sequence

from .grid import beat_position
from .types import BeatGrid, GridMode, PerfNote, Quantized, ScoreNote

CLUSTER_S = 0.035  # [tune] 0.025..0.05
GRID_TICKS = 6
MIN_NOTE_TICKS = 6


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
    """Place each cluster on the grid. Part A ignores `mode`: it never makes triplets."""
    beat_ticks = grid.meter.beat_ticks
    merged: dict[tuple[int, int], ScoreNote] = {}
    dropped = 0
    for cluster in cluster_notes(notes):
        onset = sum(n.onset for n in cluster) / len(cluster)
        start = _tick(beat_position(grid.times, onset), beat_ticks)
        for note in cluster:
            release = _tick(beat_position(grid.times, note.offset), beat_ticks)
            release = max(release, start + MIN_NOTE_TICKS)
            existing = merged.get((start, note.midi))
            if existing is None:
                merged[(start, note.midi)] = ScoreNote(source=note, start=start, release=release)
            else:
                existing.release = max(existing.release, release)
                dropped += 1
    ordered = sorted(merged.values(), key=lambda n: (n.start, n.source.midi, n.source.index))
    return Quantized(notes=ordered, triplet_beats=frozenset(), dropped_duplicates=dropped)


def _tick(beat: float, beat_ticks: int) -> int:
    return GRID_TICKS * math.floor(beat * beat_ticks / GRID_TICKS + 0.5)
