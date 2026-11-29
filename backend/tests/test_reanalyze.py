import json
from pathlib import Path

import pytest

from backend.app import jobs, main, store
from backend.app.rhythm import service
from backend.app.rhythm.midi_io import read_notes
from backend.app.rhythm.types import BeatTrack, Corrections, RhythmError
from backend.tests.asgi import request
from backend.tests.rhythm_helpers import write_midi

SONG = "abc123def456"
SCORE = [(1 + i * 0.5, 0.5, 60 + (i % 5) * 2) for i in range(16)]
TRACK = BeatTrack(
    tuple(i * 0.5 for i in range(40)),
    tuple(i * 2.0 for i in range(10)),
    "beat_this",
)
URL = "https://www.youtube.com/watch?v=abcdefghijk"
NO_LINK = "This song's original link is not available."
BUSY_JOB = "This song is already being analysed."
TOO_MANY = "Three conversions are already running or waiting. Try again when one finishes."


def run_inline(job_id, target, args, work):
    """Run the job now, in this thread, so the test can check its result."""
    target(*args)


def hold(job_id, target, args, work):
    """Queue the job and never run it, so the test can see it while it is active."""


@pytest.fixture(autouse=True)
def song(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setattr(store, "WORK_DIR", tmp_path)
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    jobs.jobs.clear()
    folder = tmp_path / SONG
    folder.mkdir()
    write_midi(folder / "out.mid", SCORE)
    service.rebuild(folder, TRACK, Corrections())
    _write_sidecar(folder, {"url": URL, "start": 0, "end": 0, "draft": True})
    yield folder
    jobs.jobs.clear()


def _write_sidecar(folder: Path, changes: dict) -> None:
    record = {
        "id": SONG,
        "url": URL,
        "title": "Song",
        "status": "done",
        "message": "Done",
        "model": "piano",
        "created": "2026-01-01T00:00:00+00:00",
        "start": 0,
        "end": 0,
        "midi": "out.mid",
        "draft": True,
    }
    record.update(changes)
    store.write_json(folder / store.SIDECAR, record)


def _snapshot(folder: Path) -> dict[str, bytes]:
    return {
        p.relative_to(folder).as_posix(): p.read_bytes() for p in folder.rglob("*") if p.is_file()
    }


def _fake_audio(monkeypatch, on_download=None, beats=None):
    calls: dict[str, object] = {}

    def fake_download(url: str, out_dir: Path):
        calls["url"] = url
        if on_download is not None:
            on_download()
        audio = out_dir / "clip.mp3"
        audio.write_bytes(b"x")
        return audio, "Another Title"

    def fake_track(audio: Path, start: float, end: float) -> BeatTrack:
        calls["range"] = (start, end)
        if beats is not None:
            raise beats
        return TRACK

    monkeypatch.setattr(jobs, "download_audio", fake_download)
    monkeypatch.setattr(jobs, "track_beats", fake_track)
    monkeypatch.setattr(jobs, "_start_worker", run_inline)
    return calls


def test_reanalysis_preserves_the_song(song, monkeypatch):
    _write_sidecar(
        song,
        {"start": 1.5, "end": 20.0, "draft": False, "message": jobs.NO_SCORE, "midi": None},
    )
    latest = Corrections(tempo_factor=2, downbeat_shift=1)
    calls = _fake_audio(
        monkeypatch,
        on_download=lambda: _save_under_lock(song, latest),
    )
    events: list[tuple[str, bool]] = []
    _record_locks(monkeypatch, events)
    raw = (song / "out.mid").read_bytes()

    assert jobs.start_reanalyze(SONG) == SONG

    assert calls["range"] == (1.5, 20.0)
    assert jobs.get_job(SONG)["status"] == "done"
    assert events == [("beats", True), ("score", True), ("record", True)]
    record = json.loads((song / store.SIDECAR).read_text(encoding="utf-8"))
    assert record["title"] == "Song"
    assert record["created"] == "2026-01-01T00:00:00+00:00"
    assert (record["url"], record["start"], record["end"]) == (URL, 1.5, 20.0)
    assert record["draft"] is True and record["status"] == "done"
    assert record["message"] == "Done" and record["midi"] == "out.mid"
    saved = json.loads((song / "rhythm.json").read_text(encoding="utf-8"))
    assert saved["corrections"] == latest.to_json()
    assert (song / "out.mid").read_bytes() == raw
    expected = service.build(read_notes(song / "out.mid"), TRACK, latest)
    assert (song / "score.musicxml").read_bytes() == expected.xml
    assert not list(song.glob(".analysis-*"))


def _record_locks(monkeypatch, events: list[tuple[str, bool]]) -> None:
    """Note each step of the reanalysis and whether the lock it needs is held."""

    def wrap(label, function, lock_of):
        def inner(*args, **kwargs):
            events.append((label, lock_of().locked()))
            return function(*args, **kwargs)

        return inner

    monkeypatch.setattr(
        jobs, "track_beats", wrap("beats", jobs.track_beats, lambda: jobs.transcribe_lock)
    )
    monkeypatch.setattr(jobs, "rebuild", wrap("score", jobs.rebuild, lambda: jobs.song_lock(SONG)))
    monkeypatch.setattr(
        jobs, "_write_sidecar", wrap("record", jobs._write_sidecar, lambda: jobs.song_lock(SONG))
    )


def _save_under_lock(song: Path, corrections: Corrections) -> None:
    with jobs.song_lock(SONG):
        service.save_analysis(song, TRACK, corrections)


@pytest.mark.parametrize("failure", ["download", "beats"])
def test_failed_reanalysis_changes_nothing(song, monkeypatch, failure):
    leftover = song / ".analysis-00000000" / "keep"
    leftover.parent.mkdir()
    leftover.write_bytes(b"not ours")

    def fail_download(url: str, out_dir: Path):
        raise RuntimeError("The download failed.")

    if failure == "download":
        _fake_audio(monkeypatch)
        monkeypatch.setattr(jobs, "download_audio", fail_download)
    else:
        _fake_audio(
            monkeypatch, beats=RhythmError("The detected beats do not cover this recording.")
        )
    before = _snapshot(song)

    jobs.start_reanalyze(SONG)

    job = jobs.get_job(SONG)
    assert job is not None and job["status"] == "error"
    assert job["message"] in {
        "The download failed.",
        "The detected beats do not cover this recording.",
    }
    assert _snapshot(song) == before
    assert [p.name for p in song.glob(".analysis-*")] == [".analysis-00000000"]


@pytest.mark.parametrize(
    ("case", "status", "detail"),
    [
        ("no-link", 409, NO_LINK),
        ("other-site", 409, NO_LINK),
        ("no-midi", 409, NO_LINK),
        ("already-running", 409, BUSY_JOB),
        ("three-jobs", 429, TOO_MANY),
        ("missing-song", 404, "Song not found"),
        ("put-while-running", 409, "This song is being analysed. Try again when it finishes."),
    ],
)
def test_reanalysis_conflicts(song, monkeypatch, case, status, detail):
    monkeypatch.setattr(jobs, "_start_worker", hold)
    if case == "no-link":
        _write_sidecar(song, {"url": None})
    elif case == "other-site":
        _write_sidecar(song, {"url": "https://example.com/video"})
    elif case == "no-midi":
        (song / "out.mid").unlink()
    elif case == "already-running":
        jobs.start_reanalyze(SONG)
    elif case == "three-jobs":
        for i in range(3):
            jobs.jobs[f"busy{i}"] = {"status": "running", "message": "Running"}
    elif case == "put-while-running":
        jobs.start_reanalyze(SONG)

    if case == "put-while-running":
        got = request(
            main.app,
            "PUT",
            f"/api/songs/{SONG}/rhythm",
            headers=[("Content-Type", "application/json")],
            body=json.dumps(Corrections().to_json()).encode(),
        )
    else:
        path = "nosuchsong" if case == "missing-song" else SONG
        got = request(main.app, "POST", f"/api/songs/{path}/reanalyze")

    assert got[0] == status
    assert json.loads(got[2]) == {"detail": detail}


def test_failed_start_keeps_the_song_folder(song, monkeypatch):
    (song / "keep.mp3").write_bytes(b"audio")
    before = _snapshot(song)

    def no_threads(*args, **kwargs):
        raise RuntimeError("no threads left")

    monkeypatch.setattr(jobs.threading, "Thread", no_threads)

    with pytest.raises(RuntimeError):
        jobs.start_reanalyze(SONG)

    assert _snapshot(song) == before
    assert jobs.get_job(SONG)["status"] == "error"


def test_reanalysis_replaces_a_damaged_analysis(song, monkeypatch):
    (song / "rhythm.json").write_text("{}", encoding="utf-8")
    _fake_audio(monkeypatch)

    assert jobs.start_reanalyze(SONG) == SONG

    assert jobs.get_job(SONG)["status"] == "done"
    assert service.load_analysis(song) == (TRACK, Corrections())
