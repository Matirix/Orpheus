import os
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent.parent.parent
WORK_DIR = APP_DIR / "work"
WORK_DIR.mkdir(exist_ok=True)

# scripts/host.sh may point this somewhere else (its own certificates), so the
# server always hands out the CA that signed the certificate it is serving.
CERT_DIR = Path(os.environ.get("CERT_DIR") or APP_DIR / "certs")
CA_PEM = CERT_DIR / "ca.pem"

MAX_MINUTES = 15
# Streaming, so a large file is bounded by the disk rather than by RAM.
MAX_UPLOAD_BYTES = 256 * 1024 * 1024
AUDIO_SUFFIXES = (".wav", ".mp3")
YOUTUBE_RE = r"^https?://((www|m|music)\.)?(youtube\.com|youtu\.be)/.*$"

# Vite and the browser tests use loopback ports 5100-5199.
DEV_ORIGIN_RE = r"^http://(localhost|127\.0\.0\.1):51\d{2}$"
MAX_ACTIVE_JOBS = 3
MAX_JSON_BYTES = 20 * 1024 * 1024
MAX_SCORE_BYTES = 5 * 1024 * 1024
