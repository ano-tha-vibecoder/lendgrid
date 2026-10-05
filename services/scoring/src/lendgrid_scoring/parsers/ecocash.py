"""
EcoCash wallet statement (JasperReports layout, as downloaded from the EcoCash app/web in 2026).

Columns: Tran ID | Tran Date (date + time) | Service Type | Receiver | Deposits (CR) | Withdrawal (DR) | Balance.
Fee and tax lines for a transaction follow it with the same date/time, no Tran ID, and "Fee Account" / "Tax Account"
as the receiver. The service type is the same for money sent and received ("Send Money to Registered"), so the
direction comes from the column, and descriptions are written from the wallet holder's point of view so the shared
categoriser (packages/scoring statement.ts) reads them correctly.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from ..document import Document, Line, Word
from ..models import Transaction
from ..values import money, parse_amount, parse_date, parse_time
from .base import ParsedRows, chain_same_time

_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_TIME = re.compile(r"^\d{2}:\d{2}:\d{2}(\.\d+)?$")
_TRAN_ID = re.compile(r"^[A-Z]{2}\d{6}\.\d{4}\.[A-Z0-9]+$")


@dataclass
class _Header:
    receiver_x0: float
    cr_x1: float
    dr_x1: float
    bal_x1: float
    deposits_x0: float


def _header(line: Line) -> _Header | None:
    words = [w.text.lower() for w in line.words]
    if not ("tran" in words and "receiver" in words and "deposits" in words and "withdrawal" in words and "balance" in words):
        return None
    by = {w.text.lower(): w for w in line.words}
    dr = next((w for w in line.words if w.text == "(DR)"), by["withdrawal"])
    cr = next((w for w in line.words if w.text == "(CR)"), by["deposits"])
    return _Header(by["receiver"].x0, cr.x1, dr.x1, by["balance"].x1, by["deposits"].x0)


def _near(w: Word, x1: float) -> bool:
    return abs(w.x1 - x1) <= 12


class EcoCashParser:
    name = "ecocash"
    version = "1.0.0"
    source = "ecocash"
    # Seen on statements downloaded in 2026; extend when EcoCash changes its reporting stack.
    expected_producers = re.compile(r"OpenPDF|JasperReports|iText", re.I)

    def detect(self, doc: Document) -> float:
        head = " ".join(line.text for line in doc.lines[:40])
        if "EcoCash" in head and any(_header(line) for line in doc.lines[:60]):
            return 0.95
        return 0.0

    def parse(self, doc: Document) -> ParsedRows:
        header: _Header | None = None
        txns: list[Transaction] = []
        fonts: list[str] = []
        skipped = 0
        for line in doc.lines:
            if (h := _header(line)) is not None:
                header = h
                continue
            if header is None:
                continue
            words = line.words
            i_date = next((i for i, w in enumerate(words) if _DATE.match(w.text)), None)
            if i_date is None:
                continue
            day = parse_date(words[i_date].text)
            rest = words[i_date + 1 :]
            time = parse_time(rest[0].text) if rest and _TIME.match(rest[0].text) else None
            if time:
                rest = rest[1:]
            ref = next((w.text for w in words[:i_date] if _TRAN_ID.match(w.text)), None)
            service = [w for w in rest if w.x1 < header.receiver_x0 - 2]
            receiver = [w for w in rest if header.receiver_x0 - 2 <= w.x0 and w.x1 < header.deposits_x0 - 10]
            numbers = [w for w in rest if w.x0 >= header.deposits_x0 - 40 and parse_amount(w.text) is not None]
            cr = next((w for w in numbers if _near(w, header.cr_x1)), None)
            dr = next((w for w in numbers if _near(w, header.dr_x1)), None)
            bal = next((w for w in numbers if _near(w, header.bal_x1)), None)
            if day is None or (cr is None) == (dr is None):
                skipped += 1
                continue
            amount = parse_amount(cr.text) if cr else -abs(parse_amount(dr.text))  # type: ignore[union-attr, operator]
            fonts.extend(w.font for w in (cr or dr, bal) if w is not None)
            txns.append(
                Transaction(
                    date=day.isoformat(),
                    time=time,
                    description=_describe(" ".join(w.text for w in service), " ".join(w.text for w in receiver), incoming=cr is not None),
                    amount=money(amount),  # type: ignore[arg-type]
                    balance=money(parse_amount(bal.text)) if bal else None,
                    page=line.page,
                    reference=ref,
                )
            )
        return ParsedRows(chain_same_time(txns), skipped, fonts)


def _describe(service: str, receiver: str, *, incoming: bool) -> str:
    party = "" if receiver.lower() == "null" else receiver
    if receiver in ("Fee Account", "Tax Account"):
        return f"{service} - {'fee' if receiver.startswith('Fee') else 'tax (IMTT)'}"
    if incoming and re.match(r"send money", service, re.I):
        return f"Received from {party} (Send Money)".replace("  ", " ")
    if not incoming and re.match(r"send money", service, re.I):
        return f"Send money to {party}".strip()
    return f"{service} {party}".strip()
