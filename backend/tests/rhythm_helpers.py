"""Performances built from a score, for the rhythm tests."""

import random
from pathlib import Path

import mido

from backend.app.rhythm.types import PerfNote


def perform(
    score_notes: list[tuple[float, float, int]],
    bpm: float,
    *,
    jitter: float = 0.0,
    seed: int = 0,
) -> list[PerfNote]:
    """Play `(start_beat, beats, midi)` notes at `bpm`, each onset shifted by up to `jitter` s.

    Notes are held for 90% of their length. Indexes follow the sorted order that
    the MIDI reader uses, so ids match a real transcription.
    """
    rng = random.Random(seed)
    seconds_per_beat = 60 / bpm
    raw = []
    for start, beats, midi in score_notes:
        onset = start * seconds_per_beat + rng.uniform(-jitter, jitter)
        offset = onset + beats * seconds_per_beat * 0.9
        raw.append((onset, midi, offset))
    raw.sort()
    return [
        PerfNote(index=index, onset=onset, offset=offset, midi=midi, velocity=80)
        for index, (onset, midi, offset) in enumerate(raw)
    ]


def write_midi(path: Path, score: list[tuple[float, float, int]], bpm: float = 120) -> Path:
    """Save `score` as a MIDI transcription at `bpm`, the way the transcriber writes one."""
    events = []
    for note in perform(score, bpm):
        events.append(
            (round(note.onset * 960), mido.Message("note_on", note=note.midi, velocity=80))
        )
        events.append((round(note.offset * 960), mido.Message("note_off", note=note.midi)))
    track = mido.MidiTrack()
    last = 0
    for tick, message in sorted(events, key=lambda event: event[0]):
        track.append(message.copy(time=tick - last))
        last = tick
    mid = mido.MidiFile(ticks_per_beat=480)
    mid.tracks.append(track)
    mid.save(path)
    return path
