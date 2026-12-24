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


class DocumentFields(BaseModel):
    full_name: str | None = None
    national_id: str | None = None  # as printed, e.g. 63-123456 A 78; the core API canonicalises and never stores it in plain text
    date_of_birth: str | None = None  # YYYY-MM-DD
    employer: str | None = None
    net_pay: str | None = None  # string decimal
    gross_pay: str | None = None
    pay_date: str | None = None
    currency: Literal["USD", "ZWG"] | None = None


class DocumentReadResult(BaseModel):
    """Response contract for POST /v1/documents/read (docs/11-INSTANT-DECISIONS-AND-DOCUMENTS.md §3)."""

    status: Literal["read", "unreadable", "unsupported"]
    engine: str  # 'pdf-text', 'tesseract' or 'none'
    fields: DocumentFields
    warnings: list[str]
