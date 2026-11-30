import json
import threading
from pathlib import Path

import pytest

from backend.app import main, songs, store

from .asgi import request

SCORE_TEXT = (
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN"'
    ' "http://www.musicxml.org/dtds/partwise.dtd">\n'
    "<!-- a comment may say <!ENTITY note> -->\n"
    '<score-partwise version="4.0" xmlns:xlink="http://www.w3.org/1999/xlink">'
    "<part-list/></score-partwise>\n"
)
SCORE = SCORE_TEXT.encode("utf-8")
SONG = {"bpm": 90, "bar": 4, "parts": [{"name": "Melody", "notes": []}]}


@pytest.fixture(autouse=True)
def work_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Every test writes into its own work/, never the real one."""
    monkeypatch.setattr(songs, "WORK_DIR", tmp_path)
    monkeypatch.setattr(store, "WORK_DIR", tmp_path)
    return tmp_path


def _folder_files(folder: Path) -> dict[str, bytes]:
    return {path.name: path.read_bytes() for path in sorted(folder.iterdir()) if path.is_file()}


def test_score_upload_preserves_bytes():
    for content in (SCORE, b"\xef\xbb\xbf" + SCORE, SCORE_TEXT.encode("utf-16")):
        status, _, body = request(main.app, "POST", "/api/scores?title=Clair", body=content)
        assert status == 200
        song_id = json.loads(body)["id"]

        status, headers, served = request(main.app, "GET", f"/api/songs/{song_id}")

        assert status == 200
        assert served == content
        assert headers["content-type"] == "application/vnd.recordare.musicxml+xml"
        assert headers["cache-control"] == "no-cache"


@pytest.mark.parametrize(
    ("content", "accepted"),
    [
        (SCORE, True),
        (b"\xef\xbb\xbf" + SCORE, True),
        (SCORE_TEXT.encode("utf-16"), True),
        (b'<?xml-stylesheet href="x.xsl"?><score-partwise version="4.0"/>', True),
        (b"<score-partwise/>", True),
        (b"<score-timewise/>", False),
        (b"<other/>", False),
        (b"<score-partwise-extra/>", False),
        (b"", False),
        (b"<score-partwise/>\x00", False),
        (b'<score-partwise version="4.0"><!ENTITY x "y"></score-partwise>', False),
        (b'<score-partwise version="4.0"><!entity x "y"></score-partwise>', False),
        (
            b'<?xml version="1.0" encoding="ISO-8859-1"?><score-partwise>\xe9</score-partwise>',
            False,
        ),
        (b"<\x00s\x00c\x00o\x00r\x00e\x00/\x00>\x00", False),
        (b'<!DOCTYPE score-partwise [ <!ENTITY x "y"> ]><score-partwise/>', False),
        (b'<!ENTITY x "y"><score-partwise/>', False),
        (b"<!DOCTYPE a><!DOCTYPE b><score-partwise/>", False),
        (b"<!DOCTYPE score-partwise [ <!ELEMENT x ANY> ]><score-partwise/>", False),
        (b"<score-partwise/>" + b" " * (5 * 1024 * 1024), False),
        (b'<!-- <!ENTITY a "b"> --><score-partwise/>', True),
        (b'<?xml version="1.0"?><!-- x --><!ENTITY a "b"><score-partwise/>', False),
        (b'<!DOCTYPE score-partwise <!-- --> [<!ENTITY a "b">]><score-partwise/>', False),
        (b"<!-- x --><!DOCTYPE score-partwise [ ]><score-partwise/>", False),
        (b'<score-partwise/><![CDATA[ ]]><!ENTITY a "b">', False),
        (b'<?pi <!ENTITY a "b"> ?><score-partwise/>', True),
        (
            b'<!-- <!ENTITY a "b"> --><!DOCTYPE score-partwise SYSTEM "x.dtd"><score-partwise/>',
            True,
        ),
        (b'<!DOCTYPE score-partwise SYSTEM "<!--" [ <!----> ]><score-partwise/>', False),
        (b'<!DOCTYPE score-partwise SYSTEM "<![CDATA[" [<!ENTITY a "b">]><score-partwise/>', False),
        (b'<!DOCTYPE score-partwise SYSTEM ">" [ ]><score-partwise/>', False),
        (b'<!DOCTYPE score-partwise SYSTEM "<![CDATA["><score-partwise/>', True),
        (b'<!DOCTYPE score-partwise SYSTEM "a[b>"><score-partwise/>', True),
        (
            (
                b'<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN"'
                b' "http://www.musicxml.org/dtds/partwise.dtd"><score-partwise/>'
            ),
            True,
        ),
        (b'<score-partwise><![CDATA[<!ENTITY a "b">]]></score-partwise>', True),
        (
            (
                b'<?xml version="1.0"?><!-- c --><!DOCTYPE score-partwise SYSTEM "x.dtd">'
                b"<?pi ok?><score-partwise/>"
            ),
            True,
        ),
    ],
)
def test_score_validation(content, accepted):
    assert songs.validate_score(content) is accepted


def test_score_wins_over_raw_midi(work_dir: Path):
    folder = work_dir / "both000000ab"
    folder.mkdir()
    (folder / "out.mid").write_bytes(b"MThd")
    (folder / "score.musicxml").write_bytes(SCORE)
    store.write_json(folder / store.SIDECAR, {"title": "Both"})

    found = songs.find_song("both000000ab")

    assert found is not None
    assert found[1] == "musicxml"
    assert songs.list_songs()[0]["kind"] == "musicxml"


@pytest.mark.parametrize("generated_score", [False, True])
@pytest.mark.parametrize("upload", ["score", "song"])
def test_uploads_never_change_transcriptions(work_dir: Path, generated_score: bool, upload: str):
    folder = work_dir / "abc123def456"
    folder.mkdir()
    (folder / "out.mid").write_bytes(b"MThd\x00\x00")
    if generated_score:
        (folder / "score.musicxml").write_bytes(SCORE)
    store.write_json(
        folder / store.SIDECAR,
        {"title": "Clair", "status": "done", "created": "2026-10-03T07:00:00+00:00"},
    )
    before = _folder_files(folder)

    if upload == "score":
        status, _, body = request(main.app, "POST", "/api/scores?title=Clair", body=SCORE)
    else:
        status, _, body = request(
            main.app, "POST", "/api/songs?title=Clair", body=b'{"bpm": 90, "bar": 4, "parts": []}'
        )

    assert status == 200
    saved = json.loads(body)["id"]
    assert saved != "abc123def456"
    assert _folder_files(folder) == before
    payload = "score.musicxml" if upload == "score" else "song.json"
    assert (work_dir / saved / payload).is_file()
    assert (work_dir / saved / store.SIDECAR).is_file()


def _save(kind: str, title: str) -> str:
    if kind == "score":
        return songs.save_score(title, SCORE)
    return songs.save_song(title, SONG)


@pytest.mark.parametrize("first", ["score", "song"])
def test_replacement_never_loses_the_old_song(work_dir: Path, monkeypatch, first: str):
    second = "song" if first == "score" else "score"
    song_id = _save(first, "Nimbus")
    old_files = _folder_files(work_dir / song_id)

    def disk_full(path: Path, content: bytes) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(songs, "write_bytes", disk_full)
    with pytest.raises(OSError):
        _save(second, "Nimbus")
    assert _folder_files(work_dir / song_id) == old_files
    assert songs.find_song(song_id) is not None

    monkeypatch.setattr(songs, "write_bytes", store.write_bytes)
    assert _save(second, "Nimbus") == song_id
    payloads = [p for p in (work_dir / song_id).iterdir() if p.name in store.PAYLOADS]
    assert len(payloads) == 1


def test_list_marks_only_draft_scores(work_dir: Path):
    songs.save_score("Uploaded", SCORE)
    generated = work_dir / "gen0000000ab"
    generated.mkdir()
    (generated / "score.musicxml").write_bytes(SCORE)
    store.write_json(generated / store.SIDECAR, {"title": "Generated", "draft": True})
    not_a_score = work_dir / "song0000000ab"
    not_a_score.mkdir()
    (not_a_score / "song.json").write_bytes(b"{}")
    store.write_json(not_a_score / store.SIDECAR, {"title": "Song", "draft": True})

    drafts = {row["title"]: row["draft"] for row in songs.list_songs()}

    assert drafts == {"Uploaded": False, "Generated": True, "Song": False}


def test_same_title_uploads_share_one_folder(work_dir: Path):
    barrier = threading.Barrier(8)
    ids: list[str] = []
    ids_lock = threading.Lock()

    def upload():
        barrier.wait()
        folder_id = songs.save_score("Same", SCORE)
        with ids_lock:
            ids.append(folder_id)

    threads = [threading.Thread(target=upload) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(10)

    assert len(set(ids)) == 1
    assert len([p for p in work_dir.iterdir() if p.is_dir()]) == 1


@pytest.mark.parametrize("endpoint", ["songs", "scores"])
def test_storage_failure_is_reported_and_cleaned_up(work_dir: Path, monkeypatch, endpoint: str):
    def disk_full(src, dst):
        raise OSError("disk full")

    monkeypatch.setattr(store.os, "replace", disk_full)
    if endpoint == "songs":
        path, body = "/api/songs?title=Clair", b'{"bpm": 90, "bar": 4, "parts": []}'
    else:
        path, body = "/api/scores?title=Clair", SCORE

    status, _, reply = request(main.app, "POST", path, body=body)

    assert status == 507
    assert json.loads(reply)["detail"] == (
        "The song could not be saved. Check the server's free space."
    )
    assert list(work_dir.iterdir()) == []


def test_score_endpoint_rejects_bad_requests(work_dir: Path):
    blank_title, _, blank_body = request(main.app, "POST", "/api/scores?title=%20", body=SCORE)
    not_xml, _, xml_body = request(main.app, "POST", "/api/scores?title=Clair", body=b"<html/>")

    assert blank_title == 400
    assert json.loads(blank_body)["detail"] == "Give the score a title."
    assert not_xml == 400
    assert json.loads(xml_body)["detail"] == "That is not a supported MusicXML file."
    assert list(work_dir.iterdir()) == []


def test_generated_score_is_a_protected_draft(work_dir: Path):
    folder = work_dir / "gen000000001"
    folder.mkdir()
    (folder / "out.mid").write_bytes(b"MThd\x00\x00")
    (folder / "score.musicxml").write_bytes(SCORE)
    (folder / "rhythm.json").write_bytes(b'{"version": 1}')
    store.write_json(
        folder / store.SIDECAR,
        {"title": "Clair", "status": "done", "draft": True, "created": "2026-10-03T07:00:00+00:00"},
    )
    before = _folder_files(folder)

    listed = {row["id"]: row for row in songs.list_songs()}
    assert listed["gen000000001"]["draft"] is True

    for path in ("/api/scores?title=Clair", "/api/songs?title=Clair"):
        body = SCORE if "scores" in path else b'{"bpm": 90, "bar": 4, "parts": []}'
        status, _, reply = request(main.app, "POST", path, body=body)
        assert status == 200
        assert json.loads(reply)["id"] != "gen000000001"
    assert _folder_files(folder) == before


@pytest.mark.parametrize("status", ["queued", "running", "error"])
@pytest.mark.parametrize("upload", ["score", "song"])
def test_upload_never_joins_an_unfinished_conversion(work_dir: Path, status: str, upload: str):
    busy = work_dir / "busy000000001"
    busy.mkdir()
    store.write_json(busy / store.SIDECAR, {"title": "Clair", "status": status})
    before = _folder_files(busy)

    first = _save(upload, "Clair")
    second = _save(upload, "Clair")

    assert first != "busy000000001"
    assert _folder_files(busy) == before
    assert second == first


@pytest.mark.parametrize("endpoint", ["songs", "scores"])
def test_saves_run_off_the_event_loop(work_dir: Path, monkeypatch, endpoint: str):
    threads: list[int] = []

    def record(*args):
        threads.append(threading.get_ident())
        return "saved"

    if endpoint == "songs":
        monkeypatch.setattr(main, "save_song", record)
        status, _, _ = request(
            main.app, "POST", "/api/songs?title=Clair", body=b'{"bpm": 90, "bar": 4, "parts": []}'
        )
    else:
        monkeypatch.setattr(main, "save_score", record)
        status, _, _ = request(main.app, "POST", "/api/scores?title=Clair", body=SCORE)

    assert status == 200
    assert threads and threads[0] != threading.get_ident()


@pytest.mark.parametrize("upload", ["score", "song"])
@pytest.mark.parametrize("conversion_id", ["000000000000", "zzzzzzzzzzzz"])
def test_upload_prefers_its_own_folder_over_a_transcription(
    work_dir: Path, upload: str, conversion_id: str
):
    first = _save(upload, "Clair")
    conversion = work_dir / conversion_id
    conversion.mkdir()
    (conversion / "out.mid").write_bytes(b"MThd")
    store.write_json(conversion / store.SIDECAR, {"title": "Clair", "status": "done"})
    before = _folder_files(conversion)
    payload = "score.musicxml" if upload == "score" else "song.json"
    (work_dir / first / payload).write_bytes(b"old")

    assert _save(upload, "Clair") == first
    assert (work_dir / first / payload).read_bytes() != b"old"
    assert _folder_files(conversion) == before


@pytest.mark.parametrize(
    ("path", "detail"),
    [
        ("/api/songs?title=Clair", "That is not a song."),
        ("/api/jobs", None),
    ],
)
def test_deeply_nested_json_is_a_bad_request(work_dir: Path, path: str, detail):
    status, _, reply = request(
        main.app,
        "POST",
        path,
        headers=[("Content-Type", "application/json")],
        body=b"[" * 200000,
    )

    assert status == 400
    assert "detail" in json.loads(reply)
    if detail is not None:
        assert json.loads(reply)["detail"] == detail
    assert list(work_dir.iterdir()) == []


@pytest.mark.parametrize("upload", ["score", "song"])
def test_upload_never_uses_a_running_conversion_with_a_midi(work_dir: Path, upload: str):
    busy = work_dir / "busy000000002"
    busy.mkdir()
    (busy / "out.mid").write_bytes(b"MThd")
    store.write_json(busy / store.SIDECAR, {"title": "Clair", "status": "running"})
    before = _folder_files(busy)

    saved = _save(upload, "Clair")

    assert saved != "busy000000002"
    assert _folder_files(busy) == before
