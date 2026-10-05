"""Response contract for POST /v1/statements/parse (docs/06-SCORING.md §9)."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel

# Document-level checks only. Balance continuity, duplicates and gaps are checked by the core API (packages/scoring statement.ts).
TamperCode = Literal["edited_metadata", "incremental_update", "pdf_producer_mismatch", "editing_software", "font_anomaly", "duplicate_reference"]


class Transaction(BaseModel):
    date: str  # YYYY-MM-DD as printed on the statement
    time: str | None = None
    description: str
    amount: str  # signed string decimal: money in > 0, money out < 0
    balance: str | None = None
    page: int
    reference: str | None = None  # the issuer's transaction ID, when printed


class TamperFlag(BaseModel):
    code: TamperCode
    severity: Literal["high", "medium"]
    detail: str  # plain language; never contains statement contents


class ParseResult(BaseModel):
    parse_status: Literal["parsed", "failed", "unsupported"]
    parser: str | None
    parser_version: str | None
    source: str | None  # e.g. 'ecocash', 'bank:cbz', 'generic'
    currency: str | None
    period_start: str | None
    period_end: str | None
    pages: int
    transactions: list[Transaction]
    skipped_rows: int
    tamper_flags: list[TamperFlag]
    error: str | None = None
    service_version: str
