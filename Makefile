.PHONY: dev test lint build host

host:
	@bash scripts/host.sh

dev:
	@bash scripts/dev.sh

test:
	@echo "=== Frontend tests ==="
	@cd frontend && npx vitest run
	@echo "=== Backend tests ==="
	@cd /home/malefor/Projects/piano-detect && uv run python -m pytest backend/tests -v

lint:
	@echo "=== Frontend ==="
	@cd frontend && npx eslint . --ext ts,tsx
	@echo "=== Backend ==="
	@cd /home/malefor/Projects/piano-detect && uvx ruff check backend
	@cd /home/malefor/Projects/piano-detect && uvx ruff format --check backend

build:
	@cd frontend && npm run build
