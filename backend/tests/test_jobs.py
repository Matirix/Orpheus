import json
import threading
import time
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from backend.app import jobs, store, youtube
from backend.app.rhythm.types import BeatTrack, RhythmError
from backend.tests.rhythm_helpers import write_midi

SCORE = [(1 + i * 0.5, 0.5, 60 + (i % 5) * 2) for i in range(16)]
TRACK = BeatTrack(
    tuple(i * 0.5 for i in range(40)),
    tuple(i * 2.0 for i in range(10)),
    "beat_this",
)
NO_SCORE = "Done. A score could not be made, but the song can still be played."


@pytest.fixture(autouse=True)
def isolated_jobs(monkeypatch):
    """Each test gets an empty registry; threads from a finished test must not
    write into the next one's assertions. The beat tracker never runs here."""
    jobs.jobs.clear()

    def no_beat_tracker(*args):
        raise RuntimeError("beat tracking is not available in this test")

    monkeypatch.setattr(jobs, "track_beats", no_beat_tracker)
    yield
    jobs.jobs.clear()


def _seed(job_id: str) -> None:
    jobs.jobs[job_id] = {
        "status": "queued",
        "message": "Queued",
        "title": None,
        "midi": None,
        "url": "https://www.youtube.com/watch?v=abc",
        "model": "piano",
        "created": "2026-10-03T00:00:00+00:00",
    }


def _sidecar(job_id: str, root: Path) -> dict:
    return json.loads((root / job_id / "job.json").read_text())


def _seed_upload(job_id: str) -> None:
    jobs.jobs[job_id] = {
        "status": "queued",
        "message": "Queued",
        "title": "practice",
        "midi": None,
        "model": "piano",
        "created": "2026-10-03T00:00:00+00:00",
    }


def test_validate_youtube_url():
    assert youtube.validate_youtube_url("https://www.youtube.com/watch?v=123")
    assert youtube.validate_youtube_url("https://youtu.be/123")
    assert youtube.validate_youtube_url("https://music.youtube.com/watch?v=123")
    assert not youtube.validate_youtube_url("https://example.com/video")
    assert youtube.validate_youtube_url(
        "http://youtube.com/playlist?list=123"
    )  # playlist params ignored but URL is valid YouTube URL


@patch("backend.app.youtube.yt_dlp.YoutubeDL")
def test_youtube_15_min_limit(mock_ydl):
    mock_instance = MagicMock()
    mock_instance.extract_info.return_value = {"duration": 16 * 60, "id": "abc", "title": "test"}
    mock_ydl.return_value.__enter__.return_value = mock_instance
    try:
        youtube.download_audio("https://www.youtube.com/watch?v=abc", Path("/tmp/test"))
        assert False, "Should have raised"
    except ValueError as e:
        assert "15 minutes" in str(e)


@patch("backend.app.jobs.threading.Thread")
def test_create_job_starts_out_queued(mock_thread, tmp_path, monkeypatch):
    # Keep test runs out of the real work/ folder: they must not leave a
    # half-finished job behind for a human to find later.
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)

    job_id = jobs.create_job("https://www.youtube.com/watch?v=test")

    job = jobs.get_job(job_id)
    assert job is not None
    assert job["status"] == "queued"
    # The worker is started but never runs here, so nothing moves the job
    # out of "queued" while the assertions are being read.
    mock_thread.return_value.start.assert_called_once()
    assert _sidecar(job_id, tmp_path)["status"] == "queued"


@patch("backend.app.jobs.threading.Thread")
def test_create_job_writes_the_initial_sidecar(mock_thread, tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)

    job_id = jobs.create_job("https://youtu.be/abc")

    payload = _sidecar(job_id, tmp_path)
    assert payload["id"] == job_id
    assert payload["url"] == "https://youtu.be/abc"
    assert payload["status"] == "queued"
    assert payload["created"]
    mock_thread.assert_called_once()


def test_sidecar_names_the_song_and_the_file(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    _seed("abc123")
    midi = tmp_path / "abc123" / "out.mid"
    midi.parent.mkdir(parents=True)
    midi.write_bytes(b"MThd")

    jobs._update("abc123", status="done", message="Done", title="Some Song", midi=str(midi))

    payload = _sidecar("abc123", tmp_path)
    assert payload["title"] == "Some Song"
    assert payload["status"] == "done"
    assert payload["midi"] == "out.mid"  # relative: it sits in this folder
    assert payload["url"] == "https://www.youtube.com/watch?v=abc"
    # written aside and renamed, so no reader ever catches half a file
    assert not (tmp_path / "abc123" / "job.json.tmp").exists()


def test_sidecar_does_not_claim_a_file_that_is_not_there(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    _seed("abc123")

    jobs._update("abc123", status="done", message="Done", midi=str(tmp_path / "abc123" / "out.mid"))

    payload = _sidecar("abc123", tmp_path)
    assert payload["status"] == "done"
    assert "midi" not in payload


def test_run_job_records_a_failure_and_keeps_the_record(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    _seed("run001")

    def fake_download(url, work):
        audio = work / "clip.mp3"
        audio.write_bytes(b"x")
        return audio, "Fake Song"

    monkeypatch.setattr(jobs, "download_audio", fake_download)
    monkeypatch.setattr(
        jobs, "transcribe", MagicMock(side_effect=RuntimeError("transcribe blew up"))
    )

    jobs.run_job("run001", "https://youtu.be/abc", "piano", 0, 0)

    payload = _sidecar("run001", tmp_path)
    assert payload["status"] == "error"
    assert payload["message"] == "transcribe blew up"
    assert payload["title"] == "Fake Song"
    # the audio is cleaned up; the record of what happened is not
    assert not (tmp_path / "run001" / "clip.mp3").exists()
    assert (tmp_path / "run001" / "job.json").exists()


def test_run_job_success_points_at_the_midi(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    _seed("run002")

    def fake_download(url, work):
        audio = work / "clip.mp3"
        audio.write_bytes(b"x")
        return audio, "Fake Song"

    def fake_transcribe(audio, midi, model, start, end):
        midi.write_bytes(b"MThd")

    monkeypatch.setattr(jobs, "download_audio", fake_download)
    monkeypatch.setattr(jobs, "transcribe", fake_transcribe)

    jobs.run_job("run002", "https://youtu.be/abc", "piano", 0, 0)

    payload = _sidecar("run002", tmp_path)
    assert payload["status"] == "done"
    assert payload["midi"] == "out.mid"
    assert not (tmp_path / "run002" / "clip.mp3").exists()


def test_an_unwritable_sidecar_never_fails_the_job(tmp_path, monkeypatch):
    # A file where the directory should be: mkdir raises NotADirectoryError.
    blocker = tmp_path / "not-a-dir"
    blocker.write_bytes(b"")
    monkeypatch.setattr(jobs, "WORK_DIR", blocker)
    _seed("blocked")

    jobs._update("blocked", status="done", message="Done")

    assert jobs.jobs["blocked"]["status"] == "done"


def test_prepare_upload_writes_into_its_own_folder(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)

    job_id, audio_path = jobs.prepare_upload("practice.mp3")

    assert audio_path == tmp_path / job_id / "practice.mp3"
    assert audio_path.parent.is_dir()


def test_prepare_upload_keeps_only_the_basename(tmp_path, monkeypatch):
    # The name came from a query string, so a client can put anything in it.
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)

    job_id, audio_path = jobs.prepare_upload("../../etc/passwd.wav")

    assert audio_path == tmp_path / job_id / "passwd.wav"


@patch("backend.app.jobs.threading.Thread")
def test_start_upload_registers_the_job_queued(mock_thread, tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    job_id, audio_path = jobs.prepare_upload("practice.wav")
    audio_path.write_bytes(b"RIFF")

    jobs.start_upload(job_id, audio_path, "practice")

    job = jobs.get_job(job_id)
    assert job is not None
    assert job["status"] == "queued"
    # The title is known before any work happens: it is the file's own name.
    assert job["title"] == "practice"
    mock_thread.return_value.start.assert_called_once()

    payload = _sidecar(job_id, tmp_path)
    assert payload["status"] == "queued"
    assert payload["title"] == "practice"
    assert payload["url"] is None  # an upload has no source URL to record


def test_run_upload_transcribes_and_records_the_midi(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    _seed_upload("up001")
    audio = tmp_path / "up001" / "practice.wav"
    audio.parent.mkdir(parents=True)
    audio.write_bytes(b"RIFF")

    def fake_transcribe(source, midi, model, start, end):
        midi.write_bytes(b"MThd")

    monkeypatch.setattr(jobs, "check_duration", lambda *args: None)
    monkeypatch.setattr(jobs, "transcribe", fake_transcribe)

    jobs.run_upload("up001", audio, "piano")

    payload = _sidecar("up001", tmp_path)
    assert payload["status"] == "done"
    assert payload["midi"] == "out.mid"
    assert payload["title"] == "practice"
    # the recording is cleaned up; the song it produced is not
    assert not audio.exists()
    assert (tmp_path / "up001" / "out.mid").exists()


def test_run_upload_refuses_audio_over_the_limit(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    _seed_upload("up002")
    audio = tmp_path / "up002" / "practice.wav"
    audio.parent.mkdir(parents=True)
    audio.write_bytes(b"RIFF")

    transcriber = MagicMock()

    def too_long(path, max_minutes):
        raise ValueError("That audio is 42 minutes long; the limit is 15 minutes.")

    monkeypatch.setattr(jobs, "check_duration", too_long)
    monkeypatch.setattr(jobs, "transcribe", transcriber)

    jobs.run_upload("up002", audio, "piano")

    payload = _sidecar("up002", tmp_path)
    assert payload["status"] == "error"
    assert payload["message"] == "That audio is 42 minutes long; the limit is 15 minutes."
    # refused before the model was loaded, not after
    transcriber.assert_not_called()
    assert not audio.exists()


def test_run_upload_records_a_failure_and_keeps_the_record(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    _seed_upload("up003")
    audio = tmp_path / "up003" / "practice.wav"
    audio.parent.mkdir(parents=True)
    audio.write_bytes(b"RIFF")

    monkeypatch.setattr(jobs, "check_duration", lambda *args: None)
    monkeypatch.setattr(
        jobs, "transcribe", MagicMock(side_effect=RuntimeError("transcribe blew up"))
    )

    jobs.run_upload("up003", audio, "piano")

    payload = _sidecar("up003", tmp_path)
    assert payload["status"] == "error"
    assert payload["message"] == "transcribe blew up"
    assert not audio.exists()
    assert (tmp_path / "up003" / "job.json").exists()


class _SlowRegistry(dict):
    """Widens the race: each reader sees the same snapshot before anyone adds a job."""

    def values(self):
        snapshot = list(super().values())
        time.sleep(0.005)
        return snapshot


def test_active_job_limit_is_atomic(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    monkeypatch.setattr(jobs, "jobs", _SlowRegistry())
    # Only the worker thread is replaced; the test's own threads are real.
    monkeypatch.setattr(jobs, "_start_worker", lambda *args: None)
    barrier = threading.Barrier(10)
    outcomes: list[str] = []
    outcomes_lock = threading.Lock()

    def attempt():
        barrier.wait()
        try:
            jobs.create_job("https://youtu.be/abc")
            outcome = "created"
        except jobs.TooManyJobs:
            outcome = "refused"
        with outcomes_lock:
            outcomes.append(outcome)

    threads = [threading.Thread(target=attempt) for _ in range(10)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(10)

    assert outcomes.count("created") == 3
    assert outcomes.count("refused") == 7
    assert len(jobs.jobs) == 3


def test_finished_jobs_free_their_slots(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    monkeypatch.setattr(jobs, "_start_worker", lambda *args: None)
    for n in range(3):
        _seed(f"busy{n}")
    with pytest.raises(jobs.TooManyJobs):
        jobs.create_job("https://youtu.be/abc")

    jobs._update("busy0", status="done", message="Done")
    jobs._update("busy1", status="error", message="boom")
    job_id = jobs.create_job("https://youtu.be/abc")

    assert jobs.get_job(job_id)["status"] == "queued"


def test_start_failures_release_the_slot(tmp_path, monkeypatch):
    # A folder that cannot be made: the reserved slot must go back.
    blocker = tmp_path / "not-a-dir"
    blocker.write_bytes(b"")
    monkeypatch.setattr(jobs, "WORK_DIR", blocker)
    with pytest.raises(OSError):
        jobs.prepare_upload("song.wav")
    assert jobs.jobs == {}

    # A thread that cannot start: the job fails, its audio goes, its record stays.
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    job_id, audio = jobs.prepare_upload("practice.wav")
    audio.write_bytes(b"RIFF")
    with (
        patch("backend.app.jobs.threading.Thread", side_effect=RuntimeError("no threads")),
        pytest.raises(RuntimeError),
    ):
        jobs.start_upload(job_id, audio, "practice")

    assert jobs.get_job(job_id)["status"] == "error"
    assert not audio.exists()
    payload = _sidecar(job_id, tmp_path)
    assert payload["status"] == "error"
    assert (tmp_path / job_id / "job.json").exists()

    # A YouTube job whose thread cannot start is marked failed the same way.
    with (
        patch("backend.app.jobs.threading.Thread", side_effect=RuntimeError("no threads")),
        pytest.raises(RuntimeError),
    ):
        jobs.create_job("https://youtu.be/abc")
    failed = [j for j in jobs.jobs.values() if j.get("url")]
    assert [j["status"] for j in failed] == ["error"]

    # A folder that cannot be made: the job fails and its slot is released.
    monkeypatch.setattr(jobs, "WORK_DIR", blocker)
    _seed("stuck01")
    jobs.run_job("stuck01", "https://youtu.be/abc", "piano", 0, 0)
    assert jobs.get_job("stuck01")["status"] == "error"


def test_cancel_never_deletes_a_started_job(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    monkeypatch.setattr(jobs, "_start_worker", lambda *args: None)
    job_id, audio = jobs.prepare_upload("practice.wav")
    audio.write_bytes(b"RIFF")
    jobs.start_upload(job_id, audio, "practice")

    jobs.cancel_upload(job_id)

    assert audio.exists()
    assert jobs.get_job(job_id)["status"] == "queued"

    unfinished, _ = jobs.prepare_upload("other.wav")
    jobs.cancel_upload(unfinished)
    jobs.cancel_upload(unfinished)  # a second call is harmless
    assert not (tmp_path / unfinished).exists()

    jobs._update(job_id, status="done", message="Done")
    jobs.cancel_upload(job_id)
    assert audio.exists()


def test_get_job_returns_a_copy(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    _seed("copy001")

    copied = jobs.get_job("copy001")
    assert copied is not None
    copied["status"] = "done"

    assert jobs.jobs["copy001"]["status"] == "queued"
    assert jobs.get_job("missing") is None


def test_sidecar_updates_stay_in_order(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    _seed("order01")
    real_write = jobs._write_sidecar
    first_write_started = threading.Event()
    release_first_write = threading.Event()
    writes: list[str] = []

    def slow_first_write(job_id, job):
        writes.append(job["status"])
        if len(writes) == 1:
            first_write_started.set()
            release_first_write.wait(5)
        real_write(job_id, job)

    monkeypatch.setattr(jobs, "_write_sidecar", slow_first_write)
    first = threading.Thread(target=jobs._update, args=("order01",), kwargs={"status": "running"})
    first.start()
    assert first_write_started.wait(5)

    second = threading.Thread(
        target=jobs._update, args=("order01",), kwargs={"status": "done", "message": "Done"}
    )
    second.start()
    release_first_write.set()
    first.join(5)
    second.join(5)

    assert _sidecar("order01", tmp_path)["status"] == "done"


def _fake_transcriber(monkeypatch, check_lock=False):
    def fake_transcribe(source, midi, model, start, end):
        if check_lock:
            assert jobs.transcribe_lock.locked()
        write_midi(midi, SCORE)

    monkeypatch.setattr(jobs, "transcribe", fake_transcribe)


@pytest.mark.parametrize("kind", ["youtube", "upload"])
def test_jobs_add_a_draft_score(tmp_path, monkeypatch, kind):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    _fake_transcriber(monkeypatch)
    seen = {}

    def fake_track(audio, start, end):
        seen.update(exists=audio.exists(), start=start, end=end)
        return TRACK

    monkeypatch.setattr(jobs, "track_beats", fake_track)
    if kind == "youtube":
        monkeypatch.setattr(jobs, "_start_worker", lambda *args: None)
        job_id = jobs.create_job("https://youtu.be/abc", "piano", 1.5, 9.0)
        work = tmp_path / job_id

        def fake_download(url, folder):
            audio = folder / "clip.mp3"
            audio.write_bytes(b"x")
            return audio, "Fake Song"

        monkeypatch.setattr(jobs, "download_audio", fake_download)
        jobs.run_job(job_id, "https://youtu.be/abc", "piano", 1.5, 9.0)
    else:
        _seed_upload("draft02")
        job_id = "draft02"
        work = tmp_path / job_id
        audio = work / "practice.wav"
        work.mkdir(parents=True)
        audio.write_bytes(b"RIFF")
        monkeypatch.setattr(jobs, "check_duration", lambda *args: None)
        jobs.run_upload(job_id, audio, "piano")

    expected_range = (1.5, 9.0) if kind == "youtube" else (0, 0)
    assert (seen["start"], seen["end"]) == expected_range
    assert seen["exists"]  # the audio was still there when the beats were found
    payload = _sidecar(job_id, tmp_path)
    assert payload["status"] == "done"
    assert payload["message"] == "Done"
    assert payload["draft"] is True
    assert payload["start"] == expected_range[0] and payload["end"] == expected_range[1]
    assert (work / "score.musicxml").is_file()
    assert (work / "rhythm.json").is_file()
    assert not (work / "clip.mp3").exists() and not (work / "practice.wav").exists()


@pytest.mark.parametrize("failure", ["beats", "score", "cleanup"])
def test_score_failure_keeps_the_transcription(tmp_path, monkeypatch, failure):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    _fake_transcriber(monkeypatch)
    _seed_upload("keep01")
    work = tmp_path / "keep01"
    audio = work / "practice.wav"
    work.mkdir(parents=True)
    audio.write_bytes(b"RIFF")
    monkeypatch.setattr(jobs, "check_duration", lambda *args: None)
    if failure == "cleanup":
        # Cleanup cannot delete a directory with unlink(), so the job must still finish.
        (work / "score.musicxml").mkdir()
        (work / "rhythm.json").write_bytes(b"{}")
    if failure in ("beats", "cleanup"):

        def no_beats(*args):
            raise RhythmError("Not enough beats were found to make a score.")

        monkeypatch.setattr(jobs, "track_beats", no_beats)
    else:
        monkeypatch.setattr(jobs, "track_beats", lambda *args: TRACK)
        real_write = store.write_bytes

        def fail_on_score(path, content):
            if path.name == "score.musicxml":
                raise OSError("disk full")
            real_write(path, content)

        monkeypatch.setattr(store, "write_bytes", fail_on_score)

    jobs.run_upload("keep01", audio, "piano")

    payload = _sidecar("keep01", tmp_path)
    assert payload["status"] == "done"
    assert payload["message"] == NO_SCORE
    assert payload["draft"] is False
    assert payload["midi"] == "out.mid"
    assert (work / "out.mid").read_bytes().startswith(b"MThd")
    if failure != "cleanup":
        assert not (work / "score.musicxml").exists()
    assert not (work / "rhythm.json").exists()


def test_analysis_stays_in_the_transcription_lock(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    _fake_transcriber(monkeypatch, check_lock=True)
    held = []

    def fake_track(audio, start, end):
        held.append(jobs.transcribe_lock.locked())
        return TRACK

    monkeypatch.setattr(jobs, "track_beats", fake_track)
    _seed_upload("lock01")
    work = tmp_path / "lock01"
    audio = work / "practice.wav"
    work.mkdir(parents=True)
    audio.write_bytes(b"RIFF")
    monkeypatch.setattr(jobs, "check_duration", lambda *args: None)

    jobs.run_upload("lock01", audio, "piano")

    assert held == [True]
    assert _sidecar("lock01", tmp_path)["draft"] is True


def test_drops_partial_downloads(tmp_path):
    for name in ("a.webm.part", "b.part", "c.webm.ytdl", "out.mid", "job.json"):
        (tmp_path / name).write_bytes(b"x")

    jobs._drop_audio(tmp_path)

    assert sorted(p.name for p in tmp_path.iterdir()) == ["job.json", "out.mid"]


def test_start_upload_needs_a_reservation(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "WORK_DIR", tmp_path)
    monkeypatch.setattr(jobs, "_start_worker", lambda *args: None)
    audio = tmp_path / "practice.wav"

    with pytest.raises(RuntimeError):
        jobs.start_upload("missing", audio, "practice")
    _seed("queued1")
    with pytest.raises(RuntimeError):
        jobs.start_upload("queued1", audio, "practice")
