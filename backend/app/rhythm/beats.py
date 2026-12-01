"""Finds the beats in a recording: beat_this first, librosa when beat_this fails."""

import logging
import math
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from backend.app.rhythm.types import BeatTrack, RhythmError

logger = logging.getLogger(__name__)
SAMPLE_RATE = 22_050
MIN_BEATS = 4
_beat_model: Any = None


def track_beats(audio_path: Path, start: float = 0, end: float = 0) -> BeatTrack:
    import librosa

    dur = (end - start) if end and end > start else None
    audio, _ = librosa.load(str(audio_path), sr=SAMPLE_RATE, mono=True, offset=start, duration=dur)
    try:
        beats, downbeats = _run_beat_this(audio)
    except Exception:
        logger.warning("beat_this failed, using librosa for the beats", exc_info=True)
    else:
        if len(beats) >= MIN_BEATS:
            return BeatTrack(beats, downbeats, source="beat_this")
        logger.warning("beat_this found %d beats, using librosa instead", len(beats))

    _, raw = librosa.beat.beat_track(y=audio, sr=SAMPLE_RATE, units="time")
    beats = _clean_times(raw)
    if len(beats) < MIN_BEATS:
        raise RhythmError("Not enough beats were found to make a score.")
    return BeatTrack(beats, (), source="librosa")


def _run_beat_this(audio: Any) -> tuple[tuple[float, ...], tuple[float, ...]]:
    global _beat_model
    import torch
    from beat_this.inference import Audio2Beats

    if _beat_model is None:
        device = "cuda" if torch.cuda.is_available() else "cpu"
        _beat_model = Audio2Beats(checkpoint_path="final0", device=device, dbn=False)
    beats, downbeats = _beat_model(audio, SAMPLE_RATE)
    return _clean_times(beats), _clean_times(downbeats)


def _clean_times(values: Iterable[Any]) -> tuple[float, ...]:
    times = {float(value) for value in values}
    return tuple(sorted(t for t in times if math.isfinite(t) and t >= 0))
