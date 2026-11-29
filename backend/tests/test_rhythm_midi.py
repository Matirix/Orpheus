from pathlib import Path

import mido
import pytest

from backend.app.rhythm import midi_io
from backend.app.rhythm.types import RhythmError

TPB = 480  # ticks per quarter note


def _write(
    path: Path, tracks: list[list[tuple[int, mido.Message]]], ticks_per_beat: int = TPB
) -> Path:
    """Save tracks given as (absolute tick, message) pairs."""
    mid = mido.MidiFile(ticks_per_beat=ticks_per_beat)
    for events in tracks:
        track = mido.MidiTrack()
        last = 0
        for tick, msg in sorted(events, key=lambda event: event[0]):
            track.append(msg.copy(time=tick - last))
            last = tick
        mid.tracks.append(track)
    mid.save(path)
    return path


def _spans(notes: list[midi_io.PerfNote]) -> list[tuple[float, float, int, int]]:
    return [(round(n.onset, 6), round(n.offset, 6), n.midi, n.velocity) for n in notes]


def test_reads_absolute_note_times(tmp_path: Path):
    tempo_track = [
        (0, mido.MetaMessage("set_tempo", tempo=1_000_000)),  # 60 BPM to start
        (480, mido.MetaMessage("set_tempo", tempo=500_000)),  # 120 BPM from tick 480
        (1440, mido.MetaMessage("set_tempo", tempo=250_000)),  # 240 BPM from tick 1440
    ]
    notes_track = [
        (0, mido.Message("note_on", note=60, velocity=80)),
        (480, mido.Message("note_off", note=60)),
        (960, mido.Message("note_on", note=62, velocity=80)),
        (1440, mido.Message("note_off", note=62)),
        (2400, mido.Message("note_on", note=64, velocity=80)),
        (2880, mido.Message("note_off", note=64)),
    ]
    path = _write(tmp_path / "tempo.mid", [tempo_track, notes_track])

    notes = midi_io.read_notes(path)

    assert _spans(notes) == [
        (0.0, 1.0, 60, 80),  # 480 ticks at 60 BPM
        (1.5, 2.0, 62, 80),  # 480 ticks at 120 BPM, after 1.0 s
        (2.5, 2.75, 64, 80),  # 480 ticks at 240 BPM, after 2.0 s
    ]


def test_note_ids_are_stable(tmp_path: Path):
    notes_track = [
        (0, mido.Message("note_on", note=60, velocity=80)),
        (0, mido.Message("note_on", note=64, velocity=80)),  # two notes at the same time
        (0, mido.Message("note_on", note=67, velocity=80)),
        (0, mido.Message("note_on", note=36, velocity=80, channel=9)),  # drums: skipped
        (240, mido.Message("note_on", note=60, velocity=70)),  # same pitch while held
        (480, mido.Message("note_off", note=60)),  # closes the oldest C4
        (480, mido.Message("note_off", note=64)),
        (480, mido.Message("note_off", note=67)),
        (480, mido.Message("note_off", note=36, channel=9)),
        (480, mido.Message("note_on", note=66, velocity=80)),  # ends where it starts: skipped
        (480, mido.Message("note_off", note=66)),
        (720, mido.Message("note_off", note=60)),  # closes the second C4
        (960, mido.Message("note_on", note=62, velocity=80)),  # never released
        (1200, mido.Message("note_on", note=65, velocity=90)),
        (1320, mido.Message("note_on", note=65, velocity=0)),  # velocity 0 is a note-off
        (1440, mido.Message("note_on", note=64, velocity=0)),  # nothing held: ignored
        (1440, mido.MetaMessage("end_of_track")),  # the open D4 ends at this final event
    ]
    path = _write(tmp_path / "ids.mid", [notes_track])

    notes = midi_io.read_notes(path)

    assert _spans(notes) == [
        (0.0, 0.5, 60, 80),
        (0.0, 0.5, 64, 80),
        (0.0, 0.5, 67, 80),
        (0.25, 0.75, 60, 70),
        (1.0, 1.5, 62, 80),
        (1.25, 1.375, 65, 90),
    ]
    assert [n.index for n in notes] == list(range(len(notes)))
    assert [n.id for n in notes] == [f"n{i}" for i in range(len(notes))]
    assert midi_io.read_notes(path) == notes


class _DamagedFile(Exception):
    """Stands in for an error mido raises that is not one of the ones we expect."""


def _failing(error: Exception):
    def broken(*args, **kwargs):
        raise error

    return broken


def test_rejects_unusable_midi(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    garbage = tmp_path / "garbage.mid"
    garbage.write_bytes(b"this is not a MIDI file at all")
    with pytest.raises(RhythmError, match="^The transcription could not be read.$") as caught:
        midi_io.read_notes(garbage)
    assert caught.value.__cause__ is not None

    # mido raises other types for some damaged files; each one must still be unreadable.
    for error in (IndexError("list index out of range"), _DamagedFile("bad")):
        with monkeypatch.context() as patch:
            patch.setattr(midi_io.mido, "MidiFile", _failing(error))
            with pytest.raises(RhythmError, match="^The transcription could not be read.$") as seen:
                midi_io.read_notes(garbage)
        assert seen.value.__cause__ is error

    empty = _write(tmp_path / "empty.mid", [[(0, mido.MetaMessage("end_of_track"))]])
    with pytest.raises(RhythmError, match="^The transcription has no playable notes.$"):
        midi_io.read_notes(empty)

    # mido writes whatever ticks_per_beat it is given, so a negative value makes SMPTE timing.
    notes = [
        (0, mido.Message("note_on", note=60, velocity=80)),
        (100, mido.Message("note_off", note=60)),
    ]
    smpte = _write(tmp_path / "smpte.mid", [notes], ticks_per_beat=-6360)
    with pytest.raises(RhythmError, match="^The transcription could not be read.$"):
        midi_io.read_notes(smpte)
