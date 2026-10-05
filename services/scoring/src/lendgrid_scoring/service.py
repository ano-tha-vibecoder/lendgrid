from __future__ import annotations

from typing import Literal

from . import SERVICE_VERSION
from .document import TooManyPages, load
from .models import ParseResult
from .parsers import PARSERS
from .parsers.generic import currency_of
from .tamper import check


def _empty(status: Literal["failed", "unsupported"], error: str, pages: int = 0) -> ParseResult:
    return ParseResult(parse_status=status, parser=None, parser_version=None, source=None, currency=None, period_start=None,
                       period_end=None, pages=pages, transactions=[], skipped_rows=0, tamper_flags=[], error=error, service_version=SERVICE_VERSION)


def parse_statement(data: bytes, source_hint: str | None = None) -> ParseResult:
    if not data.startswith(b"%PDF-"):
        return _empty("failed", "Not a PDF file.")
    try:
        doc = load(data)
    except TooManyPages as e:
        return _empty("failed", str(e))
    except Exception:  # noqa: BLE001 - damaged or encrypted PDFs; the library message may quote file contents, so it is not echoed
        return _empty("failed", "The PDF could not be read (damaged or password-protected).")

    scores = {p.name: p.detect(doc) for p in PARSERS}
    candidates = [p for p in PARSERS if scores[p.name] > 0]
    if not candidates:
        if not doc.text.strip():
            return _empty("unsupported", "The PDF has no text layer (a scan or photo). Ask for the original statement download.", doc.pages)
        return _empty("unsupported", "No transaction table was found in this statement format.", doc.pages)
    # The officer's hint wins among parsers that recognise the file; otherwise the most confident one.
    parser = max(candidates, key=lambda p: (p.source == source_hint, scores[p.name]))

    rows = parser.parse(doc)
    txns = rows.transactions
    return ParseResult(
        parse_status="parsed" if txns else "failed",
        parser=parser.name,
        parser_version=parser.version,
        source=parser.source,
        currency=currency_of(doc.text),
        period_start=min((t.date for t in txns), default=None),
        period_end=max((t.date for t in txns), default=None),
        pages=doc.pages,
        transactions=txns,
        skipped_rows=rows.skipped,
        tamper_flags=check(doc, rows.number_fonts, parser.expected_producers, [t.reference for t in txns if t.reference]),
        error=None if txns else "A transaction table was found but no rows could be read.",
        service_version=SERVICE_VERSION,
    )
