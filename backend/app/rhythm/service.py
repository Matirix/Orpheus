"""Builds a draft score from a transcription, and keeps the beat analysis beside it."""

import contextlib
import itertools
import json
import math
from dataclasses import dataclass
from pathlib import Path

from .. import store
from .grid import build_grid
from .hands import assign_hands
from .midi_io import read_notes
from .musicxml import write_musicxml
from .notation import Timeline, notate
from .quantize import quantize
from .types import TICKS, VERSION, BeatTrack, Corrections, PerfNote, RhythmError, ScoreNote

ANALYSIS = "rhythm.json"
SCORE = "score.musicxml"
MIDI = "out.mid"
SOURCES = ("beat_this", "librosa")
NO_NOTES = "The transcription has no playable notes."


@dataclass(frozen=True)
class BuiltScore:
    xml: bytes
    info: dict[str, object]  # C8 RhythmInfo


def build(notes: list[PerfNote], track: BeatTrack, corrections: Corrections) -> BuiltScore:
    """The score and its details. Reads and writes no files."""
    if not notes:
        raise RhythmError(NO_NOTES)
    grid = build_grid(track, notes, corrections)
    quantized = quantize(notes, grid, corrections.grid)
    assign_hands(quantized.notes, corrections.hands)
    draft = notate(quantized, grid)
    meter = grid.meter
    rows = [_row(note, draft.timeline) for note in draft.notes]
    rows.sort(key=lambda r: (r["bar"], r["beat"], r["midi"], r["id"]))
    info: dict[str, object] = {
        "version": VERSION,
        "source": track.source,
        "bpm": draft.bpm,
        "meter": {"numerator": meter.numerator, "denominator": meter.denominator},
        "meter_confident": grid.meter_confident,
        "fifths": draft.fifths,
        "dropped_duplicates": quantized.dropped_duplicates,
        "corrections": corrections.to_json(),
        "notes": rows,
    }
    return BuiltScore(write_musicxml(draft), info)


def _row(note: ScoreNote, timeline: Timeline) -> dict[str, object]:
    bar = timeline.bar_at(note.start)
    beat = (note.start - timeline.bar_start(bar)) / TICKS
    return {
        "id": note.source.id,
        "midi": note.source.midi,
        "bar": bar,
        "beat": beat,
        "hand": note.hand,
    }


def save_analysis(folder: Path, track: BeatTrack, corrections: Corrections) -> None:
    store.write_bytes(
        folder / ANALYSIS,
        store.json_bytes(
            {
                "version": VERSION,
                "source": track.source,
                "beats": list(track.beats),
                "downbeats": list(track.downbeats),
                "corrections": corrections.to_json(),
            }
        ),
    )


def load_analysis(folder: Path) -> tuple[BeatTrack, Corrections] | None:
    """The saved analysis, or None if there is none. A damaged one raises RhythmError."""
    path = folder / ANALYSIS
    if not path.is_file():
        return None
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise _damaged() from e
    if not isinstance(value, dict) or value.get("version") != VERSION:
        raise _damaged()
    if value.get("source") not in SOURCES:
        raise _damaged()
    try:
        corrections = Corrections.from_json(value.get("corrections"))
    except RhythmError as e:
        raise _damaged() from e
    track = BeatTrack(
        beats=_times(value.get("beats")),
        downbeats=_times(value.get("downbeats")),
        source=value["source"],
    )
    return track, corrections


def _times(value: object) -> tuple[float, ...]:
    """Finite, non-negative times in order."""
    if not isinstance(value, list):
        raise _damaged()
    times: list[float] = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, int | float):
            raise _damaged()
        try:
            number = float(item)
        except OverflowError as e:
            raise _damaged() from e
        if not math.isfinite(number) or number < 0:
            raise _damaged()
        times.append(number)
    if any(b < a for a, b in itertools.pairwise(times)):
        raise _damaged()
    return tuple(times)


def _damaged() -> RhythmError:
    return RhythmError("The saved beat analysis is damaged.")


def rebuild(folder: Path, track: BeatTrack, corrections: Corrections) -> dict[str, object]:
    """Rebuild score.musicxml from out.mid. out.mid itself is never changed."""
    built = build(read_notes(folder / MIDI), track, corrections)
    old_analysis = (folder / ANALYSIS).read_bytes() if (folder / ANALYSIS).is_file() else None
    save_analysis(folder, track, corrections)
    try:
        store.write_bytes(folder / SCORE, built.xml)
    except OSError:
        with contextlib.suppress(OSError):
            if old_analysis is None:
                (folder / ANALYSIS).unlink(missing_ok=True)
            else:
                store.write_bytes(folder / ANALYSIS, old_analysis)
        raise
    return built.info
