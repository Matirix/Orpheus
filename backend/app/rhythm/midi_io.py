"""Reads a performance MIDI file into timed notes."""

from collections import defaultdict, deque
from pathlib import Path

import mido

from backend.app.rhythm.types import PerfNote, RhythmError

DRUM_CHANNEL = 9
LOWEST_NOTE = 21
HIGHEST_NOTE = 108
DEFAULT_TEMPO = 500_000  # microseconds per quarter note, 120 BPM
UNREADABLE = "The transcription could not be read."
NO_NOTES = "The transcription has no playable notes."


def read_notes(path: Path) -> list[PerfNote]:
    with path.open("rb") as stream:
        try:
            mid = mido.MidiFile(file=stream)
            events = list(mido.merge_tracks(mid.tracks))
        except Exception as e:  # mido raises many types for damaged files; all mean unreadable
            raise RhythmError(UNREADABLE) from e
    # SMPTE timing stores a negative division, which has no tempo to convert with.
    if mid.ticks_per_beat <= 0:
        raise RhythmError(UNREADABLE)

    timed = _timed_events(events, mid.ticks_per_beat)
    end = timed[-1][0] if timed else 0.0
    spans: list[tuple[float, int, float, int]] = []  # onset, midi, offset, velocity
    held: defaultdict[tuple[int, int], deque[tuple[float, int]]] = defaultdict(deque)
    for at, msg in timed:
        if msg.type not in ("note_on", "note_off") or msg.channel == DRUM_CHANNEL:
            continue
        if not LOWEST_NOTE <= msg.note <= HIGHEST_NOTE:
            continue
        key = (msg.channel, msg.note)
        if msg.type == "note_on" and msg.velocity > 0:
            held[key].append((at, msg.velocity))
        elif held[key]:
            onset, velocity = held[key].popleft()
            spans.append((onset, msg.note, at, velocity))
    for (_, midi), starts in held.items():
        spans.extend((onset, midi, end, velocity) for onset, velocity in starts)

    spans = sorted(span for span in spans if span[2] > span[0])
    if not spans:
        raise RhythmError(NO_NOTES)
    return [
        PerfNote(index=index, onset=onset, offset=offset, midi=midi, velocity=velocity)
        for index, (onset, midi, offset, velocity) in enumerate(spans)
    ]


def _timed_events(
    events: list[mido.Message], ticks_per_beat: int
) -> list[tuple[float, mido.Message]]:
    """Pair each event with its time in seconds, applying every tempo change in order."""
    timed: list[tuple[float, mido.Message]] = []
    seconds = 0.0
    tempo = DEFAULT_TEMPO
    for msg in events:
        seconds += msg.time * tempo / 1_000_000 / ticks_per_beat
        if msg.type == "set_tempo":
            tempo = msg.tempo
        timed.append((seconds, msg))
    return timed
