import pytest

from backend.app.rhythm import grid, quantize
from backend.app.rhythm.types import BeatTrack, Corrections, PerfNote
from backend.tests.rhythm_helpers import perform


def _grid_for(bpm: float, beats: int):
    seconds_per_beat = 60 / bpm
    times = tuple(i * seconds_per_beat for i in range(beats))
    downbeats = tuple(i * 4 * seconds_per_beat for i in range(beats // 4))
    track = BeatTrack(times, downbeats, "beat_this")
    return track


def _note(index, onset, midi=60) -> PerfNote:
    return PerfNote(index, onset, onset + 0.1, midi, 80)


@pytest.mark.parametrize(
    ("bpm", "step"),
    [(60, 0.5), (90, 0.5), (120, 0.5), (60, 0.25), (90, 0.25)],
)
def test_straight_rhythms_survive_jitter(bpm, step):
    # Notes start on beat 1, so no beats are added before the first onset.
    count = int(40 / step)
    score = [(1 + k * step, step, 60 + k % 7) for k in range(count)]
    notes = perform(score, bpm, jitter=0.015, seed=bpm)
    built = grid.build_grid(_grid_for(bpm, 80), notes, Corrections())

    quantized = quantize.quantize(notes, built, "auto")

    expected = sorted(round((1 + k * step) * 24) for k in range(count))
    assert [n.start for n in quantized.notes] == expected


def test_clusters_chords_without_chaining():
    # Three notes within 35 ms are a chord; a chain of 30 ms steps is split in two.
    chord = [_note(0, 0.000, 60), _note(1, 0.010, 64), _note(2, 0.020, 67)]
    chain = [_note(3, 1.0, 60), _note(4, 1.03, 62), _note(5, 1.06, 64), _note(6, 1.09, 65)]
    clusters = quantize.cluster_notes(chord + chain)
    assert [len(c) for c in clusters] == [3, 2, 2]

    built = grid.build_grid(_grid_for(120, 16), chord + chain, Corrections())
    result = quantize.quantize(chord + chain, built, "auto")
    starts_of_chord = {n.start for n in result.notes if n.source.index in (0, 1, 2)}
    assert len(starts_of_chord) == 1


def test_duplicate_notes_on_one_tick_are_counted():
    # The same pitch twice in quick succession lands on one tick: one note, one drop.
    # The dropped copy lasts until 2.0 s (beat 4, tick 96), so the kept note must too.
    notes = [_note(0, 1.0, 60), PerfNote(1, 1.02, 2.0, 60, 80)]
    built = grid.build_grid(_grid_for(120, 16), notes, Corrections())

    result = quantize.quantize(notes, built, "auto")

    assert len(result.notes) == 1
    assert result.dropped_duplicates == 1
    assert result.notes[0].release == 96
