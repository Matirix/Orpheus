import itertools

import pytest

from backend.app.rhythm import grid
from backend.app.rhythm.types import BeatTrack, Corrections, Meter, PerfNote, RhythmError


def _track(beats, downbeats=(), source="beat_this") -> BeatTrack:
    return BeatTrack(tuple(beats), tuple(downbeats), source)


def _note(index, onset, offset=None) -> PerfNote:
    return PerfNote(index, onset, onset + 0.1 if offset is None else offset, 60, 80)


def test_cleans_beat_errors_without_flattening_tempo():
    # A missed beat at 2.0 s and a false beat at 3.2 s; the tempo is steady at 0.5 s.
    beats = [0.0, 0.5, 1.0, 1.5, 2.5, 3.0, 3.2, 3.5, 4.0, 4.5]
    cleaned = grid.clean_beats(beats)
    assert 2.0 in [round(b, 6) for b in cleaned]
    assert all(abs(b - 3.2) > 1e-6 for b in cleaned)
    assert all(abs(b - 0.5 * round(b / 0.5)) < 1e-6 for b in cleaned)

    # A gradual slow-down is kept: the intervals still shrink from start to end.
    ramp = [0.0]
    for i in range(12):
        ramp.append(ramp[-1] + 0.5 + i * 0.02)
    intervals = [b - a for a, b in itertools.pairwise(ramp)]
    kept = grid.clean_beats(ramp)
    kept_intervals = [b - a for a, b in itertools.pairwise(kept)]
    assert len(kept) == len(ramp)
    assert kept_intervals[-1] > kept_intervals[0] + 0.1
    assert kept_intervals == pytest.approx(intervals)


@pytest.mark.parametrize(
    ("distance", "expected"),
    [
        (2, (2, 4)),
        (3, (3, 4)),
        (4, (4, 4)),
        (5, (5, 4)),
        (6, (3, 4)),
        (8, (4, 4)),
    ],
)
def test_tempo_meter_and_bar_corrections(distance, expected):
    beats = [i * 0.5 for i in range(80)]
    downbeats = [i * distance * 0.5 for i in range(1, 8)]
    meter, confident = grid.infer_meter(beats, downbeats)
    assert (meter.numerator, meter.denominator) == expected
    assert confident

    _, weak_confident = grid.infer_meter(beats, downbeats[:2])
    assert not weak_confident

    odd, odd_confident = grid.infer_meter(beats, [i * 0.5 * 7 for i in range(1, 5)])
    assert (odd.numerator, odd.denominator) == (4, 4) and not odd_confident

    # Half and double tempo change the beat count, and the shift moves the bar line.
    notes = [_note(0, 0.0), _note(1, 14.0)]
    half = grid.build_grid(_track(beats, downbeats), notes, Corrections(tempo_factor=0.5))
    double = grid.build_grid(_track(beats, downbeats), notes, Corrections(tempo_factor=2))
    assert half.median_interval == pytest.approx(1.0)
    assert double.median_interval == pytest.approx(0.25)
    shifted = grid.build_grid(
        _track(beats, downbeats), notes, Corrections(downbeat_shift=1, meter=Meter(3, 4))
    )
    assert shifted.meter == Meter(3, 4) and shifted.meter_confident
    assert shifted.bar_offset == (grid.find_bar_offset(beats, downbeats, 3) + 1) % 3


def test_extends_the_grid_without_moving_bars():
    beats = [i * 0.5 for i in range(4, 40)]  # the first beats of the take are missing
    downbeats = [i * 2.0 for i in range(3, 10)]
    notes = [_note(0, 0.0), _note(1, 9.0, 12.0)]
    built = grid.build_grid(_track(beats, downbeats), notes, Corrections())

    assert built.times[0] <= 0.0
    assert built.times[-1] > 12.0 + built.median_interval
    # Every downbeat still starts a bar after the grid is extended.
    for downbeat in downbeats:
        index = min(range(len(built.times)), key=lambda i: abs(built.times[i] - downbeat))
        assert (index - built.bar_offset) % built.meter.beats_per_bar == 0

    far = [_note(0, 0.0), _note(1, 4000.0)]
    with pytest.raises(RhythmError, match="do not cover this recording"):
        grid.build_grid(_track(beats, downbeats), far, Corrections())


def test_maps_notes_through_changing_tempo():
    # The tempo rises from 80 to 120 BPM: the interval shrinks from 0.75 s to 0.5 s.
    times = [0.0]
    for i in range(31):
        times.append(times[-1] + 0.75 - 0.25 * i / 30)
    beat_track = _track(times, [times[i] for i in range(0, len(times), 4)])
    notes = [PerfNote(i, times[i] + 0.002, times[i] + 0.1, 60, 80) for i in range(1, 30)]

    built = grid.build_grid(beat_track, notes, Corrections())

    for i in range(1, 30):
        mapped = grid.beat_position(built.times, times[i] + 0.002)
        assert mapped == pytest.approx(i, abs=0.01)


def test_downbeats_drive_half_tempo_bar_offset_and_confidence():
    beats = [i * 0.5 for i in range(16)]
    # Downbeats on the odd beats: halving the tempo must keep those beats.
    downbeats = [0.5, 2.5, 4.5]
    assert grid.scale_tempo(beats, downbeats, 0.5) == beats[1::2]
    assert grid.find_bar_offset(beats, downbeats, 4) == 1

    # Only 2 of the 4 distances match the common one, so the meter is not confident.
    scattered = [0.0, 2.0, 4.0, 5.5, 6.5]
    meter, confident = grid.infer_meter(beats, scattered)
    assert (meter.numerator, meter.denominator) == (4, 4)
    assert not confident


def test_prepended_beats_keep_the_bar_position():
    # The track starts at 2.5 s, so five beats are added before the first note at 0 s.
    beats = [i * 0.5 for i in range(5, 40)]
    downbeats = [4.0, 6.0, 8.0, 10.0, 12.0]
    notes = [PerfNote(0, 0.0, 0.1, 60, 80), PerfNote(1, 12.0, 12.1, 60, 80)]

    built = grid.build_grid(_track(beats, downbeats), notes, Corrections())

    assert built.times[0] == pytest.approx(0.0)
    for downbeat in downbeats:
        index = round(downbeat / 0.5)
        assert (index - built.bar_offset) % built.meter.beats_per_bar == 0
