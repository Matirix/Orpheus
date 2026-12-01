import sys
import types
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.app.rhythm import beats
from backend.app.rhythm.types import RhythmError


@pytest.fixture
def fakes(monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    """Replace torch, librosa and beat_this so the tests never need the ML group."""
    state = SimpleNamespace(
        fail_construct=False,
        fail_call=False,
        beat_this_result=([2.0, 0.5, 1.0, 1.5, float("nan"), -1.0, 2.0], [2.0, 0.5]),
        librosa_beats=[0.5, 1.0, 1.5, 2.0],
        built=[],  # keyword arguments of each Audio2Beats construction
        loads=[],  # keyword arguments of each librosa.load call
        beat_track_calls=[],
    )

    class Audio2Beats:
        def __init__(self, **kwargs):
            if state.fail_construct:
                raise RuntimeError("no checkpoint")
            state.built.append(kwargs)

        def __call__(self, audio, sr):
            if state.fail_call:
                raise RuntimeError("inference failed")
            return state.beat_this_result

    def load(path, **kwargs):
        state.loads.append({"path": path, **kwargs})
        return [0.0] * 100, 22050

    def beat_track(**kwargs):
        state.beat_track_calls.append(kwargs)
        return 120.0, state.librosa_beats

    torch = types.ModuleType("torch")
    torch.cuda = SimpleNamespace(is_available=lambda: False)
    librosa = types.ModuleType("librosa")
    librosa.load = load
    librosa.beat = types.ModuleType("librosa.beat")
    librosa.beat.beat_track = beat_track
    beat_this = types.ModuleType("beat_this")
    inference = types.ModuleType("beat_this.inference")
    inference.Audio2Beats = Audio2Beats
    beat_this.inference = inference

    modules = {
        "torch": torch,
        "librosa": librosa,
        "librosa.beat": librosa.beat,
        "beat_this": beat_this,
        "beat_this.inference": inference,
    }
    for name, module in modules.items():
        monkeypatch.setitem(sys.modules, name, module)
    return state


@pytest.fixture(autouse=True)
def no_model(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(beats, "_beat_model", None)


def test_uses_beat_this_output_order(fakes: SimpleNamespace, tmp_path: Path):
    track = beats.track_beats(tmp_path / "song.wav")

    assert track.source == "beat_this"
    assert track.beats == (0.5, 1.0, 1.5, 2.0)
    assert track.downbeats == (0.5, 2.0)
    assert all(isinstance(t, float) for t in track.beats + track.downbeats)
    assert fakes.built == [{"checkpoint_path": "final0", "device": "cpu", "dbn": False}]
    assert fakes.beat_track_calls == []


def test_reuses_the_model(fakes: SimpleNamespace, tmp_path: Path):
    beats.track_beats(tmp_path / "song.wav")
    beats.track_beats(tmp_path / "song.wav")

    assert len(fakes.built) == 1


@pytest.mark.parametrize("failure", ["construct", "inference", "two_beats"])
def test_falls_back_to_librosa(fakes: SimpleNamespace, tmp_path: Path, failure: str):
    if failure == "construct":
        fakes.fail_construct = True
    elif failure == "inference":
        fakes.fail_call = True
    else:
        fakes.beat_this_result = ([0.5, 1.0], [])

    track = beats.track_beats(tmp_path / "song.wav")

    assert track.source == "librosa"
    assert track.beats == (0.5, 1.0, 1.5, 2.0)
    assert track.downbeats == ()
    assert fakes.beat_track_calls == [{"y": [0.0] * 100, "sr": 22050, "units": "time"}]
    if failure == "construct":
        assert beats._beat_model is None


def test_raises_when_librosa_finds_too_few_beats(fakes: SimpleNamespace, tmp_path: Path):
    fakes.beat_this_result = ([0.5, 1.0], [])
    fakes.librosa_beats = [0.5, 1.0, 1.0, -2.0]

    with pytest.raises(RhythmError, match="^Not enough beats were found to make a score.$"):
        beats.track_beats(tmp_path / "song.wav")


@pytest.mark.parametrize(
    ("start", "end", "offset", "duration"),
    [(2.0, 5.0, 2.0, 3.0), (0, 0, 0, None), (5.0, 2.0, 5.0, None)],
)
def test_uses_the_requested_audio_range(
    fakes: SimpleNamespace,
    tmp_path: Path,
    start: float,
    end: float,
    offset: float,
    duration: float | None,
):
    beats.track_beats(tmp_path / "song.wav", start, end)

    assert fakes.loads == [
        {
            "path": str(tmp_path / "song.wav"),
            "sr": 22050,
            "mono": True,
            "offset": offset,
            "duration": duration,
        }
    ]
