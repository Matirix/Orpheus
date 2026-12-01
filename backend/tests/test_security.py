import asyncio
import contextlib
import json
import subprocess
from pathlib import Path

import pytest
from fastapi import FastAPI, Request
from starlette.requests import ClientDisconnect

from backend.app import jobs, main, songs, store
from backend.app.security import OriginGuard, is_allowed_origin, read_limited

from .asgi import receive_count, request

ROOT = Path(__file__).resolve().parents[2]
SAME_SITE = ("https", "192.168.1.78:8443")


@pytest.fixture(autouse=True)
def work_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Every test writes into its own work/, and no job is left over."""
    for module in (jobs, songs, store):
        monkeypatch.setattr(module, "WORK_DIR", tmp_path)
    jobs.jobs.clear()
    yield tmp_path
    jobs.jobs.clear()


async def _ok_app(scope, receive, send):
    await send({"type": "http.response.start", "status": 200, "headers": []})
    await send({"type": "http.response.body", "body": b"ok"})


@pytest.mark.parametrize(
    ("origin", "scheme", "host"),
    [
        (None, "http", "testserver"),
        ("http://localhost:5173", "https", "192.168.1.78:8443"),
        ("http://127.0.0.1:5199", "http", "localhost:8000"),
        ("https://192.168.1.78:8443", *SAME_SITE),
        ("https://192.168.1.78", "https", "192.168.1.78:443"),
        ("http://example.test", "http", "example.test"),
        ("http://EXAMPLE.test:80", "http", "example.test"),
        ("http://[::1]:8000", "http", "[::1]:8000"),
        ("https://[2001:db8::1]", "https", "[2001:db8::1]"),
    ],
)
def test_allowed_origins(origin, scheme, host):
    assert is_allowed_origin(origin, scheme, host)


@pytest.mark.parametrize(
    ("origin", "scheme", "host"),
    [
        ("null", *SAME_SITE),
        ("", *SAME_SITE),
        ("https://192.168.1.78:8444", *SAME_SITE),
        ("http://192.168.1.78:8443", *SAME_SITE),
        ("https://192.168.1.78", *SAME_SITE),
        ("https://evil.test", *SAME_SITE),
        ("https://192.168.1.78:8443/path", *SAME_SITE),
        ("https://192.168.1.78:8443?x=1", *SAME_SITE),
        ("https://192.168.1.78:8443#x", *SAME_SITE),
        ("https://user@192.168.1.78:8443", *SAME_SITE),
        ("https://192.168.1.78:99999", *SAME_SITE),
        ("https://192.168.1.78:abc", *SAME_SITE),
        ("file:///etc/passwd", *SAME_SITE),
        ("http://localhost:5173.evil.test", "http", "localhost:8000"),
        ("https://localhost:5173.evil.test", "https", "localhost:5173"),
        ("http://localhost:5000", "http", "localhost:8000"),
    ],
)
def test_rejects_other_origins(origin, scheme, host):
    assert not is_allowed_origin(origin, scheme, host)


def test_foreign_upload_is_rejected_before_it_is_read(work_dir: Path, monkeypatch):
    reached = []
    monkeypatch.setattr(main, "prepare_upload", lambda name: reached.append(name))

    status, _, body = request(
        main.app,
        "POST",
        "/api/transcribe?title=Song&filename=song.wav",
        headers=[("Origin", "https://evil.test")],
        body=b"RIFF",
    )

    assert status == 403
    assert body == b'{"detail":"This request came from another website."}'
    assert reached == []
    assert list(work_dir.iterdir()) == []
    asks = receive_count(
        main.app,
        "POST",
        "/api/transcribe?title=Song&filename=song.wav",
        headers=[("Origin", "https://evil.test")],
        body=b"RIFF",
    )
    assert asks == 0


@pytest.mark.parametrize("method", ["POST", "PUT", "DELETE", "PATCH"])
def test_guard_covers_every_write_method(method):
    guarded = OriginGuard(_ok_app)

    status, _, _ = request(guarded, method, "/x", headers=[("Origin", "https://evil.test")])

    assert status == 403


def test_guard_lets_reads_through_from_any_origin():
    guarded = OriginGuard(_ok_app)

    status, _, body = request(guarded, "GET", "/x", headers=[("Origin", "https://evil.test")])

    assert (status, body) == (200, b"ok")


def test_rejects_duplicate_origin_headers():
    guarded = OriginGuard(_ok_app)

    status, _, _ = request(
        guarded,
        "PUT",
        "/x",
        headers=[("Origin", "http://localhost:5173"), ("Origin", "http://localhost:5173")],
    )

    assert status == 403


def test_cors_allows_only_development_origins():
    dev = request(
        main.app,
        "OPTIONS",
        "/api/songs/abc",
        headers=[
            ("Origin", "http://localhost:5173"),
            ("Access-Control-Request-Method", "PUT"),
            ("Access-Control-Request-Headers", "content-type"),
        ],
    )
    foreign = request(
        main.app,
        "OPTIONS",
        "/api/songs/abc",
        headers=[
            ("Origin", "https://evil.test"),
            ("Access-Control-Request-Method", "PUT"),
        ],
    )

    status, headers, _ = dev
    assert status == 200
    assert headers["access-control-allow-origin"] == "http://localhost:5173"
    assert "PUT" in headers["access-control-allow-methods"]
    assert "access-control-allow-credentials" not in headers
    assert "access-control-allow-origin" not in foreign[1]


@pytest.mark.parametrize(
    ("headers", "body", "accepted"),
    [
        ([], b"x" * 10, True),
        ([], b"x" * 11, False),
        ([("Content-Length", "10")], b"x" * 10, True),
        ([("Content-Length", "11")], b"x" * 11, False),
        ([("Content-Length", "3")], b"x" * 11, False),
        ([("Content-Length", "abc")], b"x" * 10, True),
        ([("Content-Length", "abc")], b"x" * 11, False),
        ([("Content-Length", "-1")], b"x" * 11, False),
    ],
)
def test_body_limit_counts_received_bytes(headers, body, accepted):
    limited = FastAPI()

    @limited.post("/")
    async def read(request: Request):
        return {"size": len(await read_limited(request, 10))}

    status, _, _ = request(limited, "POST", "/", headers=headers, body=body)

    assert (status == 200) is accepted


def test_song_endpoint_limits_and_validates_its_body(monkeypatch):
    song = b'{"bpm": 90, "bar": 4, "parts": [{"name": "Melody", "notes": []}]}'
    monkeypatch.setattr(main, "MAX_JSON_BYTES", len(song))

    accepted, _, _ = request(main.app, "POST", "/api/songs?title=Nimbus", body=song)
    too_large, _, _ = request(main.app, "POST", "/api/songs?title=Nimbus", body=song + b" " * 200)
    not_utf8, _, _ = request(main.app, "POST", "/api/songs?title=Nimbus", body=b"\xff\xfe{}")

    assert accepted == 200
    assert too_large == 413
    assert not_utf8 == 400


def test_job_endpoints_report_when_busy(work_dir: Path, monkeypatch):
    for n in range(3):
        jobs.jobs[f"busy{n}"] = {"status": "queued", "message": "Queued", "title": None}

    job_status, _, job_body = request(
        main.app,
        "POST",
        "/api/jobs",
        headers=[("Content-Type", "application/json")],
        body=b'{"url": "https://youtu.be/abc"}',
    )
    upload_status, _, upload_body = request(
        main.app, "POST", "/api/transcribe?title=Song&filename=song.wav", body=b"RIFF"
    )

    message = b'"Three conversions are already running or waiting. Try again when one finishes."'
    assert job_status == 429
    assert upload_status == 429
    assert message in job_body
    assert message in upload_body
    assert list(work_dir.iterdir()) == []
    assert (
        receive_count(
            main.app, "POST", "/api/transcribe?title=Song&filename=song.wav", body=b"RIFF"
        )
        == 0
    )


def _cancel_mid_upload(app) -> None:
    chunks = [{"type": "http.request", "body": b"RIF", "more_body": True}]

    async def receive():
        if chunks:
            return chunks.pop(0)
        raise asyncio.CancelledError()

    async def send(message):
        pass

    asyncio.run(app(_upload_scope(), receive, send))


def _disconnect_mid_upload(app) -> None:
    messages = [
        {"type": "http.request", "body": b"RIF", "more_body": True},
        {"type": "http.disconnect"},
    ]

    async def receive():
        return messages.pop(0)

    async def send(message):
        pass

    with contextlib.suppress(ClientDisconnect):
        asyncio.run(app(_upload_scope(), receive, send))


def _upload_scope() -> dict:
    return {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": "/api/transcribe",
        "raw_path": b"/api/transcribe",
        "root_path": "",
        "query_string": b"title=Song&filename=song.wav",
        "headers": [(b"host", b"testserver")],
        "client": ("127.0.0.1", 50000),
        "server": ("testserver", 80),
    }


@pytest.mark.parametrize("case", ["oversized", "empty", "disconnected", "cancelled"])
def test_failed_uploads_leave_nothing_behind(case, work_dir: Path, monkeypatch):
    if case == "oversized":
        monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 4)
        status, _, _ = request(
            main.app, "POST", "/api/transcribe?title=Song&filename=song.wav", body=b"RIFF!"
        )
        assert status == 413
    elif case == "empty":
        status, _, _ = request(
            main.app, "POST", "/api/transcribe?title=Song&filename=song.wav", body=b""
        )
        assert status == 400
    elif case == "cancelled":
        with pytest.raises(asyncio.CancelledError):
            _cancel_mid_upload(main.app)
    else:
        _disconnect_mid_upload(main.app)

    assert jobs.jobs == {}
    assert list(work_dir.iterdir()) == []


def test_certificate_directory_is_private():
    host_script = ROOT / "scripts" / "host.sh"
    text = host_script.read_text()

    subprocess.run(["bash", "-n", str(host_script)], check=True)
    made = text.index('mkdir -p "$CERT_DIR"')
    private = text.index('chmod 700 "$CERT_DIR"')
    first_key = text.index('-keyout "$CERT_DIR/ca-key.pem"')
    assert made < private < first_key


def test_upload_write_failure_is_reported(work_dir: Path, monkeypatch):
    real_prepare = jobs.prepare_upload

    def unwritable(name):
        job_id, _ = real_prepare(name)
        return job_id, work_dir / job_id / "missing" / name

    monkeypatch.setattr(main, "prepare_upload", unwritable)

    status, _, body = request(
        main.app, "POST", "/api/transcribe?title=Song&filename=song.wav", body=b"RIFF"
    )

    assert status == 500
    assert json.loads(body) == {"detail": "The upload could not be saved."}
    assert jobs.jobs == {}
    assert list(work_dir.iterdir()) == []
