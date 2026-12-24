# syntax=docker/dockerfile:1.7
# Statement and document reading service (services/scoring). Stateless: no database, no outbound calls.
# Build from the repo root: docker build -f infra/docker/scoring.Dockerfile -t lendgrid-scoring .
FROM python:3.12-slim AS build
COPY --from=ghcr.io/astral-sh/uv:0.12 /uv /bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
WORKDIR /app
COPY services/scoring/pyproject.toml services/scoring/uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv uv sync --frozen --no-dev --no-install-project
COPY services/scoring/src ./src
RUN --mount=type=cache,target=/root/.cache/uv uv sync --frozen --no-dev

FROM python:3.12-slim
# Tesseract reads photographed IDs and payslips (docs/11 §3). Images go in on stdin, so nothing is written to disk.
RUN apt-get update && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng && rm -rf /var/lib/apt/lists/*
RUN useradd --system --uid 10001 scoring
WORKDIR /app
COPY --from=build --chown=scoring /app /app
ENV PATH="/app/.venv/bin:$PATH" PYTHONUNBUFFERED=1
USER scoring
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/v1/health', timeout=2)" || exit 1
# Two workers: parsing is CPU-bound, and each request handles one statement (max 10 MB, 80 pages).
CMD ["uvicorn", "lendgrid_scoring.app:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "2", "--no-server-header"]
