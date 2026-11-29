"""Who may call this server from a browser, and how much they may send.

CORS only stops another website from reading a response. The request itself
still runs, so writes are refused here, before the app sees them.
"""

import re
from urllib.parse import urlsplit

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from .config import DEV_ORIGIN_RE

DEFAULT_PORTS = {"http": 80, "https": 443}
SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
FOREIGN_SITE = "This request came from another website."
TOO_LARGE = "That request is too large."


def is_allowed_origin(origin: str | None, scheme: str, host: str) -> bool:
    """Whether a browser's Origin is this server's own address, or a dev server."""
    if origin is None:
        return True
    if re.fullmatch(DEV_ORIGIN_RE, origin):
        return True
    try:
        seen = urlsplit(origin)
        asked = urlsplit(f"//{host}")
        seen_port = seen.port
        asked_port = asked.port
    except ValueError:
        return False
    if scheme not in DEFAULT_PORTS or seen.scheme != scheme or not asked.hostname:
        return False
    if seen.path or seen.query or seen.fragment or "@" in seen.netloc:
        return False
    if seen.hostname != asked.hostname:
        return False
    return (seen_port or DEFAULT_PORTS[scheme]) == (asked_port or DEFAULT_PORTS[scheme])


class OriginGuard:
    """Refuse a write from another website before its body is read.

    This is plain ASGI, not BaseHTTPMiddleware, so an upload can still stream.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["method"] in SAFE_METHODS:
            await self.app(scope, receive, send)
            return
        origins = [value for name, value in scope["headers"] if name == b"origin"]
        hosts = [value for name, value in scope["headers"] if name == b"host"]
        origin = origins[0].decode("latin-1") if len(origins) == 1 else None
        host = hosts[0].decode("latin-1") if hosts else ""
        if len(origins) <= 1 and is_allowed_origin(origin, scope["scheme"], host):
            await self.app(scope, receive, send)
            return
        response = JSONResponse({"detail": FOREIGN_SITE}, status_code=403)
        await response(scope, receive, send)


async def read_limited(request: Request, limit: int) -> bytes:
    """The whole body, refused as soon as it is over `limit` bytes."""
    declared = request.headers.get("content-length", "")
    if declared.isascii() and declared.isdigit() and int(declared) > limit:
        raise HTTPException(status_code=413, detail=TOO_LARGE)
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > limit:
            raise HTTPException(status_code=413, detail=TOO_LARGE)
        chunks.append(chunk)
    return b"".join(chunks)
