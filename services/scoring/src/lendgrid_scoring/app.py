"""
Stateless statement service. The core API sends the PDF bytes (after checking consent and the virus scan); this
service never reads the main database or fetches URLs. Callers authenticate with a shared bearer token.
"""

from __future__ import annotations

import hmac
import logging
import os

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.concurrency import run_in_threadpool

from . import SERVICE_VERSION
from .models import ParseResult
from .service import parse_statement

MAX_BYTES = 10 * 1024 * 1024
log = logging.getLogger("lendgrid.scoring")

app = FastAPI(title="LendGrid scoring service", version=SERVICE_VERSION, docs_url=None, redoc_url=None, openapi_url=None)


def _authorise(authorization: str | None) -> None:
    token = os.environ.get("SCORING_TOKEN", "")
    if not token:
        raise HTTPException(503, "SCORING_TOKEN is not configured")
    given = (authorization or "").removeprefix("Bearer ")
    if not hmac.compare_digest(given.encode(), token.encode()):
        raise HTTPException(401, "Invalid token")


@app.get("/v1/health")
def health() -> dict[str, str]:
    return {"status": "ok", "version": SERVICE_VERSION}


@app.post("/v1/statements/parse", response_model=ParseResult)
async def parse(
    request: Request,
    authorization: str | None = Header(default=None),
    x_source_hint: str | None = Header(default=None),
) -> ParseResult:
    _authorise(authorization)
    if request.headers.get("content-type", "").split(";")[0].strip() != "application/pdf":
        raise HTTPException(415, "Send the statement as application/pdf")
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > MAX_BYTES:
            raise HTTPException(413, "Statement is larger than 10 MB")
    result = await run_in_threadpool(parse_statement, bytes(body), x_source_hint)
    # Counts only: statement contents never reach the logs.
    log.info("parsed status=%s parser=%s pages=%d rows=%d flags=%d",
             result.parse_status, result.parser, result.pages, len(result.transactions), len(result.tamper_flags))
    return result
