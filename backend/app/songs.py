"""The song library on disk: everything in work/ that can be played.

Songs are not tracked in the browser, so this module is what makes the list
survive a restart. A folder qualifies when it holds a payload — the MIDI a
conversion produced, or the song the client stored — and its sidecar says which
song that is.
"""

import contextlib
import re
import threading
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .config import MAX_SCORE_BYTES, WORK_DIR
from .store import (
    SIDECAR,
    folder,
    json_bytes,
    payload_in,
    read_json,
    write_bytes,
    write_json,
)

# How each payload is served.
MEDIA_TYPES = {
    "midi": "audio/midi",
    "song": "application/json",
    "musicxml": "application/vnd.recordare.musicxml+xml",
}

# Two saves under one title must resolve to the same folder, one after another.
library_lock = threading.Lock()
# A conversion in these states owns its folder, so an upload never takes it.
UNUSABLE_STATUSES = ("queued", "running", "error")

# An XML declaration and processing instructions, then one DOCTYPE without an
# internal subset, then the root element, which must be score-partwise. Each
# instruction stops at its first "?>", so no input can be split in many ways.
_INSTRUCTION = r"<\?(?:(?!\?>).)*\?>\s*"
_PROLOG = re.compile(
    rf"\A\s*(?:{_INSTRUCTION})*"
    rf"(?:<!DOCTYPE[^\[<>]*>\s*(?:{_INSTRUCTION})*)?"
    r"<score-partwise[\s/>]",
    re.DOTALL,
)
# The markup that can hide a declaration: a comment, a CDATA section or a
# processing instruction. An unterminated one runs to the end of the text.
_SPECIAL = re.compile(
    r"<!--.*?(?:-->|\Z)|<!\[CDATA\[.*?(?:\]\]>|\Z)|<\?.*?(?:\?>|\Z)",
    re.DOTALL,
)


def _title_of(path: Path, meta: dict[str, Any]) -> str:
    """What to call a folder: its sidecar's title, or the folder itself."""
    title = meta.get("title")
    if isinstance(title, str) and title.strip():
        return title
    return path.name


def list_songs() -> list[dict[str, Any]]:
    """Every folder in work/ that actually holds a song, oldest folder first."""
    if not WORK_DIR.is_dir():
        return []
    songs: list[dict[str, Any]] = []
    for path in sorted(WORK_DIR.iterdir()):
        if not path.is_dir():
            continue
        found = payload_in(path)
        if found is None:
            continue
        _, kind = found
        meta = read_json(path / SIDECAR) or {}
        songs.append(
            {
                "id": path.name,
                "title": _title_of(path, meta),
                "created": meta.get("created"),
                "kind": kind,
                "draft": kind == "musicxml" and meta.get("draft") is True,
            }
        )
    return songs


def find_song(song_id: str) -> tuple[Path, str] | None:
    """The payload for a song id, with the kind a reader needs to open it."""
    path = folder(song_id)
    if path is None:
        return None
    return payload_in(path)


def _folder_for_title(title: str) -> Path | None:
    """An upload's own folder named `title`, if any.

    A transcription (one with a MIDI) is never returned, and neither is a
    conversion that is still queued or running, or that failed.
    """
    if not WORK_DIR.is_dir():
        return None
    for path in sorted(WORK_DIR.iterdir()):
        if not path.is_dir() or (path / "out.mid").is_file():
            continue
        meta = read_json(path / SIDECAR) or {}
        if meta.get("status") in UNUSABLE_STATUSES:
            continue
        if _title_of(path, meta) == title:
            return path
    return None


def save_song(title: str, song: dict[str, Any]) -> str:
    """Store a parsed song under `title` and return the folder it lives in.

    The library is keyed by name, so the same title resolves to one upload
    folder rather than piling up copies. A transcription is never written to:
    an upload with its name gets a folder of its own.
    """
    return _save(title, "song.json", json_bytes(song), "score.musicxml", {})


def save_score(title: str, content: bytes) -> str:
    """Store an uploaded MusicXML score exactly as it was sent.

    Only a score the server generated is a draft, so this always records a
    finished one.
    """
    return _save(title, "score.musicxml", content, "song.json", {"draft": False})


def _save(title: str, name: str, content: bytes, other: str, extra: dict[str, Any]) -> str:
    """Write `name` first, then drop `other`, so a failed write keeps the old song."""
    title = title.strip() or "Untitled song"
    with library_lock:
        path, created = _owned_folder(title)
        try:
            write_bytes(path / name, content)
        except OSError:
            # Only a folder this request made, and only if it is still empty.
            if created:
                with contextlib.suppress(OSError):
                    path.rmdir()
            raise
        (path / other).unlink(missing_ok=True)
        _write_record(path, title, extra)
    return path.name


def _owned_folder(title: str) -> tuple[Path, bool]:
    """An upload folder named `title`, made if needed, and whether this call made it.

    Caller holds library_lock.
    """
    path = _folder_for_title(title)
    if path is not None:
        return path, False
    path = WORK_DIR / uuid.uuid4().hex[:12]
    path.mkdir(parents=True, exist_ok=True)
    return path, True


def _write_record(path: Path, title: str, extra: dict[str, Any]) -> None:
    meta = read_json(path / SIDECAR) or {}
    write_json(
        path / SIDECAR,
        {
            "id": path.name,
            "url": None,
            "title": title,
            "status": "done",
            "message": "Added to the library",
            "model": None,
            "created": meta.get("created") or datetime.now(UTC).isoformat(timespec="seconds"),
            **extra,
        },
    )


def validate_score(content: bytes) -> bool:
    """Whether these bytes look like a partwise MusicXML score.

    Nothing is parsed as XML and no DTD is opened or fetched. The browser checks
    that the XML is well formed.
    """
    if not 0 < len(content) <= MAX_SCORE_BYTES:
        return False
    try:
        text = _decode(content)
    except UnicodeDecodeError:
        return False
    if "\x00" in text:
        return False
    # Only copies are changed here; the stored bytes are untouched.
    # A declaration is refused outside CDATA, even inside a comment or a processing instruction.
    outside_cdata = _SPECIAL.sub(lambda m: _drop(m, "<![CDATA["), text)
    if re.search(r"<!ENTITY", outside_cdata, re.IGNORECASE):
        return False
    # The prolog may hold comments and processing instructions, but nothing else.
    prolog = _SPECIAL.sub(lambda m: _drop(m, "<!--"), text)
    return _PROLOG.match(prolog) is not None


def _drop(match: re.Match[str], prefix: str) -> str:
    """The matched markup, or nothing if it starts with `prefix`."""
    return "" if match.group().startswith(prefix) else match.group()


def _decode(content: bytes) -> str:
    """UTF-8 with or without a BOM, or UTF-16 with a BOM. Anything else raises."""
    if content.startswith(b"\xef\xbb\xbf"):
        return content.decode("utf-8-sig")
    if content.startswith((b"\xff\xfe", b"\xfe\xff")):
        return content.decode("utf-16")
    return content.decode("utf-8")


def validate_song(song: Any) -> bool:
    """Whether this is a song the player can actually be handed.

    v1 has no "version"; v2 is the current format. The browser checks the rest.
    """
    if not isinstance(song, dict):
        return False
    if not isinstance(song.get("parts"), list):
        return False
    if "version" not in song:
        return isinstance(song.get("bpm"), (int, float)) and isinstance(
            song.get("bar"), (int, float)
        )
    if song["version"] != 2:
        return False
    bpm = song.get("bpm")
    # A bool is an int in Python, but it is not a tempo.
    is_number = isinstance(bpm, (int, float)) and not isinstance(bpm, bool)
    return is_number and bpm > 0 and isinstance(song.get("meters"), list) and bool(song["meters"])
