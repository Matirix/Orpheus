import json
from pathlib import Path

import pytest

from backend.app import store
from backend.app.rhythm import service
from backend.app.rhythm.types import BeatTrack, Corrections, Meter, RhythmError
from backend.tests.rhythm_helpers import perform, write_midi

SCORE = [(1 + i * 0.5, 0.5, 60 + (i % 5) * 2) for i in range(16)]
TRACK = BeatTrack(
    tuple(i * 0.5 for i in range(40)),
    tuple(i * 2.0 for i in range(10)),
    "beat_this",
)


def test_builds_the_same_score_every_time(tmp_path: Path):
    notes = perform(SCORE, 120)
    first = service.build(notes, TRACK, Corrections())
    second = service.build(notes, TRACK, Corrections())

    assert first.xml == second.xml
    assert first.info == second.info
    for i, row in enumerate(first.info["notes"]):
        position = 1 + i * 0.5  # the note's beat from the start of the song
        assert row == {
            "id": f"n{i}",
            "midi": 60 + (i % 5) * 2,
            "bar": int(position // 4),
            "beat": position % 4,
            "hand": "right",
        }
    assert first.info["meter"] == {"numerator": 4, "denominator": 4}
    assert first.info["source"] == "beat_this"


def test_validates_saved_analysis(tmp_path: Path):
    assert service.load_analysis(tmp_path) is None
    service.save_analysis(tmp_path, TRACK, Corrections(downbeat_shift=2))
    track, corrections = service.load_analysis(tmp_path)
    assert track.beats == TRACK.beats and track.downbeats == TRACK.downbeats
    assert corrections.downbeat_shift == 2

    saved = json.loads((tmp_path / "rhythm.json").read_text())
    damaged = [
        "not json",
        json.dumps({**saved, "version": 2}),
        json.dumps({**saved, "source": "guess"}),
        json.dumps({**saved, "beats": [1.0, 0.5]}),
        json.dumps({**saved, "beats": [0.0, "NaN"]}),
        json.dumps({**saved, "beats": [0.0, 10**400]}),
        json.dumps({**saved, "downbeats": [True]}),
        json.dumps({**saved, "corrections": {"tempo_factor": 3}}),
    ]
    for text in damaged:
        (tmp_path / "rhythm.json").write_text(text)
        with pytest.raises(RhythmError, match="^The saved beat analysis is damaged.$"):
            service.load_analysis(tmp_path)


@pytest.mark.parametrize("had_analysis", [True, False])
def test_failed_rebuild_keeps_the_old_files(tmp_path: Path, monkeypatch, had_analysis: bool):
    midi = write_midi(tmp_path / "out.mid", SCORE)
    midi_bytes = midi.read_bytes()
    if had_analysis:
        (tmp_path / "rhythm.json").write_bytes(b"old analysis")
        (tmp_path / "score.musicxml").write_bytes(b"old score")

    real_write = store.write_bytes

    def fail_on_score(path: Path, content: bytes) -> None:
        if path.name == "score.musicxml":
            raise OSError("disk full")
        real_write(path, content)

    monkeypatch.setattr(store, "write_bytes", fail_on_score)
    with pytest.raises(OSError, match="disk full"):
        service.rebuild(tmp_path, TRACK, Corrections(tempo_factor=2))

    assert midi.read_bytes() == midi_bytes
    if had_analysis:
        assert (tmp_path / "rhythm.json").read_bytes() == b"old analysis"
        assert (tmp_path / "score.musicxml").read_bytes() == b"old score"
    else:
        assert not (tmp_path / "rhythm.json").exists()
        assert not (tmp_path / "score.musicxml").exists()


def test_rebuild_writes_the_analysis_and_score(tmp_path: Path):
    write_midi(tmp_path / "out.mid", SCORE)

    info = service.rebuild(tmp_path, TRACK, Corrections())

    assert info["bpm"] == 120
    assert (tmp_path / "score.musicxml").read_bytes().startswith(b"<?xml")
    assert service.load_analysis(tmp_path) is not None


_VALID_CORRECTIONS = {
    "tempo_factor": 1,
    "downbeat_shift": 0,
    "meter": None,
    "grid": "auto",
    "hands": {},
}


@pytest.mark.parametrize(
    "value",
    [
        {k: v for k, v in _VALID_CORRECTIONS.items() if k != "grid"},
        {**_VALID_CORRECTIONS, "extra": 1},
        {**_VALID_CORRECTIONS, "tempo_factor": True},
        {**_VALID_CORRECTIONS, "tempo_factor": 3},
        {**_VALID_CORRECTIONS, "tempo_factor": 10**400},
        {**_VALID_CORRECTIONS, "downbeat_shift": True},
        {**_VALID_CORRECTIONS, "downbeat_shift": -1},
        {**_VALID_CORRECTIONS, "downbeat_shift": 12},
        {**_VALID_CORRECTIONS, "meter": {"numerator": 7, "denominator": 8}},
        {**_VALID_CORRECTIONS, "hands": {"n01": "left"}},
        {**_VALID_CORRECTIONS, "hands": {"n1": "middle"}},
        {**_VALID_CORRECTIONS, "hands": {f"n{i}": "right" for i in range(20_001)}},
    ],
)
def test_corrections_are_strict(value):
    with pytest.raises(RhythmError):
        Corrections.from_json(value)


def test_valid_corrections_round_trip():
    value = {
        "tempo_factor": 0.5,
        "downbeat_shift": 11,
        "meter": {"numerator": 6, "denominator": 8},
        "grid": "triplet",
        "hands": {"n0": "left", "n12": "right"},
    }
    assert Corrections.from_json(value).to_json() == value


def test_note_ids_survive_rebuilds():
    notes = perform(SCORE, 120)
    base = service.build(notes, TRACK, Corrections())
    ids = sorted(row["id"] for row in base.info["notes"])
    changes = [
        Corrections(tempo_factor=2),
        Corrections(tempo_factor=0.5),
        Corrections(downbeat_shift=1),
        Corrections(meter=Meter(3, 4)),
        Corrections(grid="triplet"),
        Corrections(hands={"n3": "left"}),
    ]

    for corrections in changes:
        info = service.build(notes, TRACK, corrections).info
        assert sorted(row["id"] for row in info["notes"]) == ids
    hands = {
        row["id"]: row["hand"] for row in service.build(notes, TRACK, changes[-1]).info["notes"]
    }
    assert hands["n3"] == "left"
