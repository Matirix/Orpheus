import pytest

from backend.app.rhythm import grid, quantize
from backend.app.rhythm.types import BeatTrack, Corrections, Meter, PerfNote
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


@pytest.mark.parametrize("bpm", [60, 90, 120])
def test_triplets_survive_jitter(bpm):
    # Three equal notes per beat for 24 beats, with +/-15 ms timing changes.
    count = 3 * 24
    score = [(1 + k / 3, 1 / 3, 60 + k % 7) for k in range(count)]
    notes = perform(score, bpm, jitter=0.015, seed=bpm)
    built = grid.build_grid(_grid_for(bpm, 80), notes, Corrections())

    quantized = quantize.quantize(notes, built, "auto")

    assert [n.start for n in quantized.notes] == [24 + 8 * k for k in range(count)]
    assert quantized.triplet_beats == frozenset(range(1, 25))


def test_auto_grid_chooses_each_beat():
    # Beats 1-2 are sixteenths, 3-4 are triplets, and beat 5 is a dotted eighth and sixteenth.
    straight = [(1 + k / 4, 1 / 4, 60) for k in range(8)]
    triplets = [(3 + k / 3, 1 / 3, 62) for k in range(6)]
    dotted = [(5.0, 0.75, 64), (5.75, 0.25, 65)]
    notes = perform(straight + triplets + dotted, 90, jitter=0.01, seed=7)
    built = grid.build_grid(_grid_for(90, 40), notes, Corrections())

    quantized = quantize.quantize(notes, built, "auto")

    starts = [n.start for n in quantized.notes]
    expected = [24 + 6 * k for k in range(8)] + [72 + 8 * k for k in range(6)] + [120, 138]
    assert starts == sorted(expected)
    assert quantized.triplet_beats == frozenset({3, 4})


@pytest.mark.parametrize(
    ("mode", "score", "expected", "triplet_beats"),
    [
        # Straight mode never makes triplets, even for sixteenths.
        (
            "straight",
            [(1 + k / 4, 1 / 4, 60) for k in range(8)],
            [24 + 6 * k for k in range(8)],
            set(),
        ),
        # Triplet mode writes triplets when they are played.
        (
            "triplet",
            [(1 + k / 3, 1 / 3, 60) for k in range(6)],
            [24 + 8 * k for k in range(6)],
            {1, 2},
        ),
        # A triplet-mode beat with only quarter notes stays straight.
        ("triplet", [(1 + k, 1, 60) for k in range(4)], [24, 48, 72, 96], set()),
    ],
)
def test_grid_modes(mode, score, expected, triplet_beats):
    notes = perform(score, 120, jitter=0.01, seed=3)
    built = grid.build_grid(_grid_for(120, 16), notes, Corrections())

    quantized = quantize.quantize(notes, built, mode)

    assert [n.start for n in quantized.notes] == expected
    assert set(quantized.triplet_beats) == triplet_beats


def test_compound_meter_ignores_the_grid_setting():
    # Six eighths in 6/8 on a dotted-quarter beat; the straight and triplet settings do not apply.
    score = [(1 + k / 3, 1 / 3, 60) for k in range(6)]
    notes = perform(score, 120, jitter=0.01, seed=5)
    meter = Meter(6, 8)
    built = grid.build_grid(_grid_for(120, 16), notes, Corrections(meter=meter))

    for mode in ("auto", "straight", "triplet"):
        quantized = quantize.quantize(notes, built, mode)
        assert [n.start for n in quantized.notes] == [36 + 12 * k for k in range(6)]
        assert quantized.triplet_beats == frozenset()
