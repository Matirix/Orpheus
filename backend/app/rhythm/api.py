"""The rhythm endpoints: read a song's beat analysis, save corrections, find the beats again."""

import json
import logging
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from fastapi.concurrency import run_in_threadpool

from .. import store
from ..jobs import JobConflict, TooManyJobs, is_analysing, song_lock, start_reanalyze
from ..security import read_limited
from .midi_io import read_notes
from .service import ANALYSIS, MIDI, build, load_analysis, rebuild
from .types import Corrections, RhythmError

router = APIRouter()
logger = logging.getLogger(__name__)
MAX_CORRECTIONS_BYTES = 1024 * 1024
NO_ANALYSIS = "This song has no beat analysis."
NOT_FOUND = "Song not found"
BUSY = "This song is being analysed. Try again when it finishes."
INVALID = "The corrections are not valid."
NO_SPACE = "The song could not be saved. Check the server's free space."


def _analysed_folder(song_id: str) -> Path:
    folder = store.folder(song_id)
    if folder is None or not (folder / MIDI).is_file() or not (folder / ANALYSIS).is_file():
        raise HTTPException(status_code=404, detail=NO_ANALYSIS)
    return folder


@router.get("/api/songs/{song_id}/rhythm")
def get_rhythm(song_id: str) -> dict[str, object]:
    folder = _analysed_folder(song_id)
    try:
        return _info(folder)
    except RhythmError as e:
        raise HTTPException(status_code=409, detail=str(e)) from e


def _info(folder: Path) -> dict[str, object]:
    loaded = load_analysis(folder)
    if loaded is None:
        raise HTTPException(status_code=404, detail=NO_ANALYSIS)
    track, corrections = loaded
    return build(read_notes(folder / MIDI), track, corrections).info


@router.put("/api/songs/{song_id}/rhythm")
async def save_rhythm(song_id: str, request: Request) -> dict[str, object]:
    folder = await run_in_threadpool(_analysed_folder, song_id)
    corrections = _parse_corrections(await read_limited(request, MAX_CORRECTIONS_BYTES))
    return await run_in_threadpool(_correct, folder, song_id, corrections)


def _parse_corrections(body: bytes) -> Corrections:
    try:
        value = json.loads(body.decode("utf-8"))
    except (ValueError, RecursionError) as e:
        raise HTTPException(status_code=400, detail=INVALID) from e
    try:
        return Corrections.from_json(value)
    except RhythmError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


def _correct(folder: Path, song_id: str, corrections: Corrections) -> dict[str, object]:
    with song_lock(song_id):
        if is_analysing(song_id):
            raise HTTPException(status_code=409, detail=BUSY)
        try:
            loaded = load_analysis(folder)
            if loaded is None:
                raise HTTPException(status_code=404, detail=NO_ANALYSIS)
            info = rebuild(folder, loaded[0], corrections)
        except RhythmError as e:
            raise HTTPException(status_code=409, detail=str(e)) from e
        except OSError as e:
            logger.exception("Could not save the corrections for song %s", song_id)
            raise HTTPException(status_code=507, detail=NO_SPACE) from e
        _mark_draft(folder)
        return info


def _mark_draft(folder: Path) -> None:
    """Record that the score was changed by hand. Other sidecar fields stay as they are."""
    sidecar = folder / store.SIDECAR
    record = store.read_json(sidecar)
    if record is not None:
        record["draft"] = True
        store.write_json(sidecar, record)


@router.post("/api/songs/{song_id}/reanalyze")
def reanalyze(song_id: str) -> dict[str, str]:
    try:
        return {"id": start_reanalyze(song_id)}
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=NOT_FOUND) from e
    except JobConflict as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    except TooManyJobs as e:
        raise HTTPException(status_code=429, detail=str(e)) from e
