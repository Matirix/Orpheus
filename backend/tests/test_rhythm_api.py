import json
import threading
from pathlib import Path

import pytest

from backend.app import jobs, main, store
from backend.app.rhythm import api
from backend.app.rhythm import service
from backend.app.rhythm.midi_io import read_notes
from backend.app.rhythm.types import BeatTrack, Corrections
from backend.tests.asgi import request
from backend.tests.rhythm_helpers import write_midi

SONG = "abc123def456"
SCORE = [(1 + i * 0.5, 0.5, 60 + (i % 5) * 2) for i in range(16)]
TRACK = BeatTrack(
    tuple(i * 0.5 for i in range(40)),
    tuple(i * 2.0 for i in range(10)),
    "beat_this",
)
FIXES = {
    "tempo_factor": 2,
    "downbeat_shift": 1,
    "meter": {"numerator": 3, "denominator": 4},
    "grid": "triplet",
    "hands": {"n1": "left"},
}
JSON_HEADERS = [("Content-Type", "application/json")]


@pytest.fixture
def song(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A transcription with its raw MIDI, beat analysis and score, in its own work/."""
    monkeypatch.setattr(store, "WORK_DIR", tmp_path)
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    folder = tmp_path / SONG
    folder.mkdir()
    write_midi(folder / "out.mid", SCORE)
    service.rebuild(folder, TRACK, Corrections())
    store.write_json(
        folder / store.SIDECAR,
        {
            "id": SONG,
            "url": "https://www.youtube.com/watch?v=abcdefghijk",
            "title": "Song",
            "status": "done",
            "message": "Done",
            "model": "piano",
            "created": "2026-01-01T00:00:00+00:00",
            "start": 0,
            "end": 0,
            "midi": "out.mid",
            "draft": True,
        },
    )
    return folder


def _files(folder: Path) -> dict[str, bytes]:
    return {p.name: p.read_bytes() for p in folder.iterdir() if p.is_file()}


def _put(body: bytes):
    return request(main.app, "PUT", f"/api/songs/{SONG}/rhythm", headers=JSON_HEADERS, body=body)


def _get():
    return request(main.app, "GET", f"/api/songs/{SONG}/rhythm")


def test_get_is_read_only(song):
    before = _files(song)

    status, _, body = _get()

    assert status == 200
    assert json.loads(body)["corrections"] == Corrections().to_json()
    assert _files(song) == before


def test_put_saves_and_rebuilds(song):
    record = json.loads((song / store.SIDECAR).read_text(encoding="utf-8"))
    store.write_json(song / store.SIDECAR, {**record, "draft": False})
    raw_before = (song / "out.mid").read_bytes()

    status, _, body = _put(json.dumps(FIXES).encode())

    assert status == 200
    info = json.loads(body)
    assert info["corrections"] == FIXES
    assert info["meter"] == {"numerator": 3, "denominator": 4}
    assert [row["hand"] for row in info["notes"] if row["id"] == "n1"] == ["left"]
    saved = json.loads((song / store.SIDECAR).read_text(encoding="utf-8"))
    assert saved["draft"] is True
    assert saved["title"] == "Song" and saved["created"] == "2026-01-01T00:00:00+00:00"
    assert (song / "out.mid").read_bytes() == raw_before
    expected = service.build(read_notes(song / "out.mid"), TRACK, Corrections.from_json(FIXES))
    assert (song / "score.musicxml").read_bytes() == expected.xml


@pytest.mark.parametrize(
    ("method", "body", "damage", "status", "detail"),
    [
        ("PUT", b"{", None, 400, "The corrections are not valid."),
        (
            "PUT",
            json.dumps({**FIXES, "tempo_factor": 3}).encode(),
            None,
            400,
            "The tempo must be half, normal or double.",
        ),
        (
            "PUT",
            json.dumps({**FIXES, "downbeat_shift": 12}).encode(),
            None,
            400,
            "The bar line must be between 0 and 11.",
        ),
        ("PUT", b" " * (1024 * 1024 + 1), None, 413, None),
        ("PUT", b"[" * 200000, None, 400, "The corrections are not valid."),
        ("PUT", json.dumps(FIXES).encode(), "missing", 404, "This song has no beat analysis."),
        ("GET", None, "missing", 404, "This song has no beat analysis."),
        ("PUT", json.dumps(FIXES).encode(), "damaged", 409, "The saved beat analysis is damaged."),
        ("GET", None, "damaged", 409, "The saved beat analysis is damaged."),
    ],
    ids=[
        "bad-json",
        "bad-tempo",
        "bad-shift",
        "too-large",
        "no-analysis-put",
        "no-analysis-get",
        "damaged-put",
        "damaged-get",
        "deeply-nested",
    ],
)
def test_rejects_bad_rhythm_requests(song, method, body, damage, status, detail):
    if damage == "missing":
        (song / "rhythm.json").unlink()
    elif damage == "damaged":
        (song / "rhythm.json").write_text("{}", encoding="utf-8")
    before = _files(song)

    if method == "GET":
        got_status, _, got_body = _get()
    else:
        got_status, _, got_body = _put(body or b"")

    assert got_status == status
    if detail is not None:
        assert json.loads(got_body) == {"detail": detail}
    assert _files(song) == before


def test_corrections_are_serialised(song, monkeypatch):
    seen_locked: list[bool] = []
    rebuild = api.rebuild

    def checked_rebuild(*args, **kwargs):
        seen_locked.append(jobs.song_lock(SONG).locked())
        return rebuild(*args, **kwargs)

    monkeypatch.setattr(api, "rebuild", checked_rebuild)
    bodies = [
        json.dumps({**FIXES, "tempo_factor": 2}).encode(),
        json.dumps({**FIXES, "tempo_factor": 0.5, "downbeat_shift": 3}).encode(),
    ]
    results: list[tuple[int, dict[str, str], bytes] | None] = [None, None]

    def put(i: int) -> None:
        results[i] = _put(bodies[i])

    threads = [threading.Thread(target=put, args=(i,)) for i in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert [r[0] for r in results if r is not None] == [200, 200]
    assert seen_locked == [True, True]
    saved = Corrections.from_json(json.loads((song / "rhythm.json").read_text())["corrections"])
    expected = service.build(read_notes(song / "out.mid"), TRACK, saved)
    assert (song / "score.musicxml").read_bytes() == expected.xml


def test_write_errors_return_507(song, monkeypatch):
    before = _files(song)

    def disk_full(path, content):
        raise OSError("disk full")

    monkeypatch.setattr(store, "write_bytes", disk_full)

    status, _, body = _put(json.dumps(FIXES).encode())

    assert status == 507
    assert json.loads(body) == {
        "detail": "The song could not be saved. Check the server's free space."
    }
    assert _files(song) == before
