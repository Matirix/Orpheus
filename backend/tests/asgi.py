"""Drive an ASGI app in-process, without a server or httpx."""

import asyncio
from typing import Any


def request(
    app: Any,
    method: str,
    path: str,
    *,
    headers: list[tuple[str, str]] | None = None,
    body: bytes | list[bytes] = b"",
    scheme: str = "http",
) -> tuple[int, dict[str, str], bytes]:
    """Send one request; return the status, the headers and the whole body.

    Each item of `body` is sent as its own chunk. After the last chunk, the
    app's next receive() reports a disconnect.
    """
    status, response_headers, response_body, _ = _exchange(app, method, path, headers, body, scheme)
    return status, response_headers, response_body


def receive_count(
    app: Any,
    method: str,
    path: str,
    *,
    headers: list[tuple[str, str]] | None = None,
    body: bytes | list[bytes] = b"",
) -> int:
    """How many times the app asked for the request body. A refused request asks for none."""
    return _exchange(app, method, path, headers, body, "http")[3]


def _exchange(
    app: Any,
    method: str,
    path: str,
    headers: list[tuple[str, str]] | None,
    body: bytes | list[bytes],
    scheme: str,
) -> tuple[int, dict[str, str], bytes, int]:
    route, _, query = path.partition("?")
    chunks = [body] if isinstance(body, bytes) else list(body)
    sent_headers = list(headers or [])
    if not any(name.lower() == "host" for name, _ in sent_headers):
        sent_headers.insert(0, ("Host", "testserver"))
    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": method,
        "scheme": scheme,
        "path": route,
        "raw_path": route.encode(),
        "root_path": "",
        "query_string": query.encode(),
        "headers": [
            (name.lower().encode("latin-1"), value.encode("latin-1"))
            for name, value in sent_headers
        ],
        "client": ("127.0.0.1", 50000),
        "server": ("testserver", 443 if scheme == "https" else 80),
    }
    pending: list[dict[str, Any]] = [
        {"type": "http.request", "body": chunk, "more_body": index < len(chunks) - 1}
        for index, chunk in enumerate(chunks)
    ] or [{"type": "http.request", "body": b"", "more_body": False}]

    asks = 0

    async def receive() -> dict[str, Any]:
        nonlocal asks
        asks += 1
        if pending:
            return pending.pop(0)
        return {"type": "http.disconnect"}

    messages: list[dict[str, Any]] = []

    async def send(message: dict[str, Any]) -> None:
        messages.append(message)

    asyncio.run(app(scope, receive, send))

    status = 0
    response_headers: dict[str, str] = {}
    response_body = b""
    for message in messages:
        if message["type"] == "http.response.start":
            status = message["status"]
            for name, value in message.get("headers", []):
                response_headers[name.decode("latin-1").lower()] = value.decode("latin-1")
        elif message["type"] == "http.response.body":
            response_body += message.get("body", b"")
    return status, response_headers, response_body, asks
