import gzip

from starlette.responses import Response

from backend.app import main

from .asgi import request


def test_large_responses_are_compressed():
    body = b"engraver " * 1000
    main.app.router.routes.insert(
        0,
        main.app.router.route_class("/_big", lambda: Response(body, media_type="text/javascript")),
    )
    try:
        _, headers, sent = request(main.app, "GET", "/_big", headers=[("Accept-Encoding", "gzip")])
    finally:
        main.app.router.routes.pop(0)
    assert headers["content-encoding"] == "gzip"
    assert gzip.decompress(sent) == body
