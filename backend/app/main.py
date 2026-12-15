import json
import logging
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .config import (
    APP_DIR,
    AUDIO_SUFFIXES,
    CA_PEM,
    DEV_ORIGIN_RE,
    MAX_JSON_BYTES,
    MAX_SCORE_BYTES,
    MAX_UPLOAD_BYTES,
    YOUTUBE_RE,
)
from .jobs import (
    TooManyJobs,
    cancel_upload,
    create_job,
    get_job,
    prepare_upload,
    start_upload,
)
from .rhythm.api import router as rhythm_router
from .security import OriginGuard, read_limited
from .songs import (
    MEDIA_TYPES,
    find_song,
    list_songs,
    save_score,
    save_song,
    validate_score,
    validate_song,
)

logger = logging.getLogger(__name__)
NO_SPACE = "The song could not be saved. Check the server's free space."

app = FastAPI()

# Starlette runs the last middleware added first, so CORS wraps the guard.
app.add_middleware(OriginGuard)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[],
    allow_origin_regex=DEV_ORIGIN_RE,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT"],
    allow_headers=["Content-Type"],
)
# The score engraver is 8 MB uncompressed. Level 9 costs much more time for little gain.
app.add_middleware(GZipMiddleware, minimum_size=1000, compresslevel=5)


class JobCreate(BaseModel):
    url: str = Field(..., description="YouTube URL")
    model: str = Field("piano", description="transcription model")
    start: float = Field(0, description="start seconds")
    end: float = Field(0, description="end seconds")


@app.post("/api/jobs")
def create_job_endpoint(job: JobCreate):
    import re

    if not re.match(YOUTUBE_RE, job.url.strip(), re.IGNORECASE):
        raise HTTPException(status_code=400, detail="Please paste a YouTube link.")
    if job.model not in ("piano", "transkun"):
        job.model = "piano"
    try:
        job_id = create_job(job.url.strip(), job.model, job.start, job.end)
    except TooManyJobs as e:
        raise HTTPException(status_code=429, detail=str(e)) from e
    return {"id": job_id}


@app.get("/api/jobs/{job_id}")
def job_status(job_id: str):
    job = get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")
    return {k: job[k] for k in ("status", "message", "title") if k in job}


@app.get("/api/jobs/{job_id}/midi")
def job_midi(job_id: str):
    job = get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")
    if job["status"] != "done":
        raise HTTPException(status_code=409, detail="Job not done")
    midi_path = job.get("midi")
    if not midi_path or not Path(midi_path).exists():
        raise HTTPException(status_code=404, detail="MIDI not found")
    return FileResponse(midi_path, media_type="audio/midi", filename="song.mid")


@app.get("/api/songs")
def list_songs_endpoint():
    """Everything in work/ that can be played, so the menu survives a restart."""
    return list_songs()


@app.get("/api/songs/{song_id}")
def get_song_endpoint(song_id: str):
    found = find_song(song_id)
    if found is None:
        raise HTTPException(status_code=404, detail="Song not found")
    path, kind = found
    # A score can be rebuilt under the same id, so a cached copy would go stale.
    return FileResponse(path, media_type=MEDIA_TYPES[kind], headers={"Cache-Control": "no-cache"})


@app.post("/api/songs")
async def save_song_endpoint(request: Request, title: str = Query(..., min_length=1)):
    """Store a song the client parsed, keyed by its name."""
    body = await read_limited(request, MAX_JSON_BYTES)
    try:
        song = json.loads(body.decode("utf-8"))
    except (ValueError, RecursionError):
        raise HTTPException(status_code=400, detail="That is not a song.")
    if not validate_song(song):
        raise HTTPException(status_code=400, detail="That is not a song.")
    try:
        return {"id": await run_in_threadpool(save_song, title, song)}
    except OSError:
        logger.exception("Could not save the song %r", title)
        raise HTTPException(status_code=507, detail=NO_SPACE)


@app.post("/api/scores")
async def save_score_endpoint(
    request: Request, title: str = Query(..., min_length=1, max_length=200)
):
    """Store an uploaded MusicXML score exactly as it was sent."""
    if not title.strip():
        raise HTTPException(status_code=400, detail="Give the score a title.")
    content = await read_limited(request, MAX_SCORE_BYTES)
    if not validate_score(content):
        raise HTTPException(status_code=400, detail="That is not a supported MusicXML file.")
    try:
        return {"id": await run_in_threadpool(save_score, title, content)}
    except OSError:
        logger.exception("Could not save the score %r", title)
        raise HTTPException(status_code=507, detail=NO_SPACE)


@app.get("/ca.pem")
def ca_certificate():
    """The local CA, so a phone on the same network can install it itself."""
    if not CA_PEM.exists():
        raise HTTPException(status_code=404, detail="No local CA on this server yet.")
    return Response(
        CA_PEM.read_bytes(),
        media_type="application/pkix-cert",
        headers={"Content-Disposition": 'attachment; filename="orpheus-ca.cer"'},
    )


@app.post("/api/transcribe")
async def upload_audio(
    request: Request,
    title: str = Query(..., min_length=1, max_length=200),
    filename: str = Query(..., min_length=1, max_length=200),
):
    """An uploaded .wav/.mp3, transcribed into a song the library can list."""
    name = Path(filename).name
    if Path(name).suffix.lower() not in AUDIO_SUFFIXES:
        raise HTTPException(status_code=400, detail="Only .wav and .mp3 files can be transcribed.")
    try:
        job_id, audio_path = prepare_upload(name)
    except TooManyJobs as e:
        raise HTTPException(status_code=429, detail=str(e)) from e
    try:
        size = 0
        try:
            with audio_path.open("wb") as fh:
                async for chunk in request.stream():
                    size += len(chunk)
                    if size > MAX_UPLOAD_BYTES:
                        raise HTTPException(status_code=413, detail="That file is too large.")
                    fh.write(chunk)
        except OSError:
            logger.exception("Could not write the upload for job %s", job_id)
            raise HTTPException(status_code=500, detail="The upload could not be saved.")
        if size == 0:
            raise HTTPException(status_code=400, detail="That file is empty.")
        start_upload(job_id, audio_path, title.strip() or audio_path.stem)
    except BaseException:
        # A disconnect can cancel this task, so this must run for any exit.
        cancel_upload(job_id)
        raise
    return {"id": job_id}


app.include_router(rhythm_router)

frontend_dist = APP_DIR / "frontend" / "dist"
if frontend_dist.exists():
    app.mount("/", StaticFiles(directory=frontend_dist, html=True), name="static")
else:

    @app.get("/")
    def root():
        return {"message": "Frontend not built. Build with: cd frontend && npm run build"}
