#!/usr/bin/env bash
# Start the backend (8000) and the frontend dev server (5173) together.
# One command to start, one Ctrl-C to stop both — including their children,
# which is why each side gets its own process group via setsid.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# A leftover server would push vite onto 5174 while the page still talks to
# localhost:8000, so fail loudly instead of starting half-overlap.
for port in 8000 5173; do
  if curl -s -o /dev/null --max-time 1 "http://127.0.0.1:${port}/"; then
    echo "dev.sh: port ${port} is already answering." >&2
    echo "Stop that server first, so both start on their usual ports." >&2
    exit 1
  fi
done

pids=()

stop() {
  trap - INT TERM EXIT
  for pid in "${pids[@]}"; do
    # The group covers uvicorn's reloader child and vite's subprocesses too.
    kill -TERM -- "-${pid}" 2>/dev/null || kill -TERM "${pid}" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap stop INT TERM EXIT

start() {
  local dir="$1"
  shift
  if command -v setsid >/dev/null 2>&1; then
    (cd "$dir" && exec setsid "$@") &
  else
    (cd "$dir" && exec "$@") &
  fi
  pids+=($!)
}

echo "backend  -> http://localhost:8000"
echo "frontend -> http://localhost:5173"
echo "(Ctrl-C stops both)"
echo

start "$ROOT/backend" uv run python -m uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
start "$ROOT/frontend" npm run dev

# Exit as soon as either side dies, so the EXIT trap takes the other one down
# instead of leaving half the stack running.
status=0
wait -n || status=$?
exit "$status"
