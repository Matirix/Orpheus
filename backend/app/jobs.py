import contextlib
import logging
import shutil
import threading
import uuid
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .config import MAX_ACTIVE_JOBS, MAX_MINUTES, WORK_DIR
from .rhythm.beats import track_beats
from .rhythm.service import ANALYSIS, SCORE, rebuild
from .rhythm.types import Corrections
from .store import SIDECAR, write_json
from .transcribe import check_duration, transcribe
from .youtube import download_audio

jobs: dict[str, dict[str, Any]] = {}
transcribe_lock = threading.Lock()
# Guards `jobs`. Never take sidecar_lock while holding it.
jobs_lock = threading.RLock()
# Keeps two writes of one job's sidecar in the order their changes were made.
sidecar_lock = threading.Lock()
ACTIVE_STATUSES = frozenset({"uploading", "queued", "running"})
NO_SCORE = "Done. A score could not be made, but the song can still be played."
logger = logging.getLogger(__name__)


class TooManyJobs(Exception):
    """Every conversion slot is already in use."""


def create_job(url: str, model: str = "piano", start: float = 0, end: float = 0) -> str:
    job_id = uuid.uuid4().hex[:12]
    _add_job(
        job_id,
        {
            "status": "queued",
            "message": "Queued",
            "title": None,
            "midi": None,
            "url": url,
            "model": model,
            "start": start,
            "end": end,
            "created": datetime.now(UTC).isoformat(timespec="seconds"),
        },
    )
    _update(job_id)
    _start_worker(job_id, run_job, (job_id, url, model, start, end), WORK_DIR / job_id)
    return job_id


def get_job(job_id: str) -> dict[str, Any] | None:
    """A copy, so changing it never changes the registry."""
    with jobs_lock:
        job = jobs.get(job_id)
        return None if job is None else dict(job)


def prepare_upload(filename: str) -> tuple[str, Path]:
    """Reserve a slot and make the folder an uploaded recording goes into.

    The caller streams the bytes before start_upload() queues the job, so a
    worker never sees a half-written file. Raises TooManyJobs when all slots
    are taken.
    """
    job_id = uuid.uuid4().hex[:12]
    _add_job(
        job_id,
        {
            "status": "uploading",
            "message": "Uploading...",
            "title": Path(filename).stem,
            "midi": None,
            "model": "piano",
            "created": datetime.now(UTC).isoformat(timespec="seconds"),
        },
    )
    work = WORK_DIR / job_id
    try:
        work.mkdir(parents=True)
    except OSError:
        cancel_upload(job_id)
        raise
    return job_id, work / Path(filename).name


def start_upload(job_id: str, audio_path: Path, title: str, model: str = "piano") -> None:
    """Queue a reserved upload for transcription.

    The title is known from the start — the name the user gave the song — so
    the sidecar names it before any work happens.
    """
    with jobs_lock:
        job = jobs.get(job_id)
        if job is None or job["status"] != "uploading":
            raise RuntimeError(f"Upload {job_id} is not waiting to start.")
        job.update(status="queued", message="Queued", title=title, model=model)
    _update(job_id)
    _start_worker(job_id, run_upload, (job_id, audio_path, model), audio_path.parent)


def cancel_upload(job_id: str) -> None:
    """Forget an upload that never started, and delete what it wrote.

    Only an unfinished upload is touched, so a second call does nothing.
    """
    with jobs_lock:
        job = jobs.get(job_id)
        if job is None or job["status"] != "uploading":
            return
        del jobs[job_id]
    shutil.rmtree(WORK_DIR / job_id, ignore_errors=True)


def _add_job(job_id: str, job: dict[str, Any]) -> None:
    """Take a conversion slot and register the job in one step."""
    with jobs_lock:
        active = sum(1 for j in jobs.values() if j.get("status") in ACTIVE_STATUSES)
        if active >= MAX_ACTIVE_JOBS:
            raise TooManyJobs(
                "Three conversions are already running or waiting. Try again when one finishes."
            )
        jobs[job_id] = job


def _start_worker(
    job_id: str, target: Callable[..., None], args: tuple[Any, ...], work: Path
) -> None:
    """Start a job's thread. If that fails, the job fails and frees its slot."""
    try:
        threading.Thread(target=target, args=args, daemon=True).start()
    except Exception:
        _update(job_id, status="error", message="The conversion could not be started.")
        _drop_audio(work)
        raise


def _update(job_id: str, **fields: Any) -> None:
    """Apply a status change and mirror it into the job's folder.

    Everything a job knows lives in this dict, which dies with the process —
    so each change is also written to work/<id>/job.json, the only record that
    outlives the server.
    """
    with sidecar_lock:
        with jobs_lock:
            job = jobs.get(job_id)
            if job is None:
                return
            job.update(fields)
            snapshot = dict(job)
        _write_sidecar(job_id, snapshot)


def _write_sidecar(job_id: str, job: dict[str, Any]) -> None:
    payload = {
        "id": job_id,
        "url": job.get("url"),
        "title": job.get("title"),
        "status": job.get("status"),
        "message": job.get("message"),
        "model": job.get("model"),
        "created": job.get("created"),
        "start": job.get("start", 0),
        "end": job.get("end", 0),
    }
    if "draft" in job:
        payload["draft"] = job["draft"]
    # Only claim a file that is really there.
    midi = Path(job["midi"]) if job.get("midi") else None
    if job.get("status") == "done" and midi is not None and midi.exists():
        payload["midi"] = midi.name
    write_json(WORK_DIR / job_id / SIDECAR, payload)


def run_job(job_id: str, url: str, model: str, start: float, end: float):
    if get_job(job_id) is None:
        return
    work = WORK_DIR / job_id
    try:
        work.mkdir(parents=True, exist_ok=True)
        _update(job_id, status="running", message="Downloading audio...")
        audio, title = download_audio(url, work)
        _update(job_id, title=title, message="Waiting for the transcriber...")
        midi = _transcribe_to(job_id, work, audio, model, start, end)
        _finish(job_id, midi)
    except Exception as e:  # noqa: BLE001
        _update(job_id, status="error", message=str(e))
    finally:
        _drop_audio(work)


def run_upload(job_id: str, audio_path: Path, model: str):
    """Transcribe a recording the client has already put in work/<id>/."""
    if get_job(job_id) is None:
        return
    work = audio_path.parent
    try:
        _update(job_id, status="running", message="Checking the audio...")
        check_duration(audio_path, MAX_MINUTES)
        midi = _transcribe_to(job_id, work, audio_path, model)
        _finish(job_id, midi)
    except Exception as e:  # noqa: BLE001
        _update(job_id, status="error", message=str(e))
    finally:
        _drop_audio(work)


def _transcribe_to(
    job_id: str, work: Path, audio: Path, model: str, start: float = 0, end: float = 0
) -> Path:
    """Run the model on one file, one job at a time; say where the MIDI landed."""
    midi = work / "out.mid"
    # One lock for both steps: the beat tracker shares the transcriber's memory and audio.
    with transcribe_lock:
        _update(job_id, message="Transcribing (a few minutes on CPU, faster on a GPU)...")
        transcribe(audio, midi, model, start, end)
        _score_to(job_id, work, audio, start, end)
    return midi


def _score_to(job_id: str, work: Path, audio: Path, start: float, end: float) -> None:
    """Find the beats and write a draft score. Failure keeps the transcription, so no draft."""
    _update(job_id, message="Finding the beat...")
    try:
        rebuild(work, track_beats(audio, start, end), Corrections())
    except Exception:
        logger.exception("Could not make a score for job %s", job_id)
        for name in (SCORE, ANALYSIS):
            with contextlib.suppress(OSError):
                (work / name).unlink(missing_ok=True)
        _update(job_id, draft=False)
    else:
        _update(job_id, draft=True)


def _finish(job_id: str, midi: Path) -> None:
    job = get_job(job_id) or {}
    message = "Done" if job.get("draft") else NO_SCORE
    _update(job_id, status="done", message=message, midi=str(midi))


def _drop_audio(work: Path) -> None:
    """Keep the sidecar and the MIDI; the audio they were made from goes."""
    for f in work.glob("*"):
        if f.suffix.lower() in (".mp3", ".wav", ".webm", ".m4a", ".opus", ".part", ".ytdl"):
            try:
                f.unlink(missing_ok=True)
            except OSError:
                pass
