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
from .documents.read import read_document
from .models import DocumentReadResult, ParseResult
from .service import parse_statement

MAX_BYTES = 10 * 1024 * 1024
DOCUMENT_MIMES = {"image/jpeg", "image/png", "image/webp", "application/pdf"}
DOCUMENT_KINDS = {"id_front", "payslip"}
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


@app.post("/v1/documents/read", response_model=DocumentReadResult)
async def read(
    request: Request,
    authorization: str | None = Header(default=None),
    x_document_kind: str | None = Header(default=None),
) -> DocumentReadResult:
    """Reads an ID or payslip in memory (docs/11 §3). The file is never written to disk and no value read is logged."""
    _authorise(authorization)
    mime = request.headers.get("content-type", "").split(";")[0].strip()
    if mime not in DOCUMENT_MIMES:
        raise HTTPException(415, "Send a JPEG, PNG, WebP or PDF")
    if x_document_kind not in DOCUMENT_KINDS:
        raise HTTPException(422, "X-Document-Kind must be id_front or payslip")
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > MAX_BYTES:
            raise HTTPException(413, "Document is larger than 10 MB")
    result = DocumentReadResult.model_validate(await run_in_threadpool(read_document, bytes(body), mime, x_document_kind))
    # Status and counts only: names, ID numbers and pay never reach the logs.
    found = sum(1 for v in result.fields.model_dump().values() if v is not None)
    log.info("read kind=%s status=%s engine=%s fields=%d", x_document_kind, result.status, result.engine, found)
    return result
