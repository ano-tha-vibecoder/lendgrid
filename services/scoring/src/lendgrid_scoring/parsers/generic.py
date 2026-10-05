"""
Fallback parser for any statement laid out as a table: a header row naming the columns (date, description, amount or
debit/credit, balance), then one transaction per row, descriptions possibly wrapped onto following lines.
Issuer-specific parsers come first in the registry; this one keeps an unknown format from failing outright.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from decimal import Decimal

from ..document import Document, Line, Word
from ..models import Transaction
from ..values import money, parse_amount, parse_date, parse_time
from .base import ParsedRows

# Order matters: "Transaction Date" is a date, "Transaction Details" a description, "Amount" before "in"/"out".
_ROLES: list[tuple[str, re.Pattern[str]]] = [
    ("date", re.compile(r"\bdate\b")),
    ("time", re.compile(r"^time$")),
    ("balance", re.compile(r"\bbalance\b")),
    ("drcr", re.compile(r"^(dr/cr|cr/dr|type|d/c)$")),
    ("in", re.compile(r"\b(credit|credits|money in|paid in|deposits?|receipts?)\b|^in\b")),
    ("out", re.compile(r"\b(debit|debits|money out|paid out|withdrawals?|payments?)\b|^out\b")),
    ("amount", re.compile(r"\bamount\b")),
    ("desc", re.compile(r"\b(description|details|narration|narrative|particulars|reference|remarks|transaction)\b")),
]
_NUMERIC = {"amount", "in", "out", "balance"}
_NOT_A_TXN = re.compile(r"\b(opening|closing|brought forward|carried forward|b/f|c/f)\b|^total", re.I)
_FOOTER = re.compile(r"^(page \d+|total\b|closing balance|end of statement)", re.I)
_CURRENCY = re.compile(r"(?<![A-Za-z])(USD|US\$|ZWG|ZiG|ZWL)(?![A-Za-z])")


@dataclass
class Column:
    role: str
    x0: float
    x1: float


@dataclass
class Layout:
    columns: list[Column]

    def column_for(self, w: Word) -> Column:
        # Amounts are right-aligned under their header; descriptions are left-aligned and may run on under the
        # next header. So: a number goes to the numeric column whose right edge is nearest; text goes to the last
        # text column that starts at or before it.
        if parse_amount(w.text) is not None:
            numeric = [c for c in self.columns if c.role in _NUMERIC]
            if numeric:
                near = min(numeric, key=lambda c: abs(c.x1 - w.x1))
                if abs(near.x1 - w.x1) < 40:
                    return near
        text = [c for c in self.columns if c.role not in _NUMERIC and c.x0 <= w.x0 + 2]
        return text[-1] if text else self.columns[0]


@dataclass
class Pending:
    page: int
    top: float
    cells: dict[str, list[Word]] = field(default_factory=dict)

    def add(self, role: str, w: Word) -> None:
        self.cells.setdefault(role, []).append(w)

    def text(self, role: str) -> str:
        return " ".join(w.text for w in self.cells.get(role, []))


def _phrases(line: Line) -> list[list[Word]]:
    out: list[list[Word]] = []
    for w in line.words:
        if out and w.x0 - out[-1][-1].x1 < 6:
            out[-1].append(w)
        else:
            out.append([w])
    return out


def _layout(line: Line) -> Layout | None:
    cols: list[Column] = []
    for phrase in _phrases(line):
        label = " ".join(w.text for w in phrase).lower()
        label = re.sub(r"\(.*?\)", "", label).strip()
        role = next((r for r, rx in _ROLES if rx.search(label)), None)
        if role is None or any(c.role == role for c in cols):
            continue
        cols.append(Column(role, phrase[0].x0, phrase[-1].x1))
    roles = {c.role for c in cols}
    if "date" not in roles or not ("amount" in roles or {"in", "out"} <= roles):
        return None
    cols.sort(key=lambda c: c.x0)
    return Layout(cols)


def find_layout(doc: Document) -> Layout | None:
    for line in doc.lines:
        if (layout := _layout(line)) is not None:
            return layout
    return None


def currency_of(text: str) -> str | None:
    found = {{"US$": "USD", "ZiG": "ZWG"}.get(m, m) for m in _CURRENCY.findall(text)}
    return found.pop() if len(found) == 1 else None


class GenericTableParser:
    name = "generic_table"
    version = "1.0.0"
    source = "generic"
    expected_producers = None

    def detect(self, doc: Document) -> float:
        return 0.5 if find_layout(doc) else 0.0

    def parse(self, doc: Document) -> ParsedRows:
        layout: Layout | None = None
        rows: list[Pending] = []
        current: Pending | None = None
        line_gap = 14.0
        for line in doc.lines:
            if (header := _layout(line)) is not None:
                layout, current = header, None
                continue
            if layout is None:
                continue
            if _FOOTER.match(line.text):
                current = None
                continue
            cells: dict[str, list[Word]] = {}
            for w in line.words:
                cells.setdefault(layout.column_for(w).role, []).append(w)
            date_text = " ".join(w.text for w in cells.get("date", []))
            if parse_date(date_text) is not None:
                if current is not None:
                    line_gap = max(8.0, min(line_gap, line.top - current.top if line.page == current.page else line_gap))
                current = Pending(line.page, line.top)
                for role, ws in cells.items():
                    for w in ws:
                        current.add(role, w)
                rows.append(current)
            elif current is not None and line.page == current.page and line.top - current.top < 3.2 * line_gap:
                # A wrapped description (or a second line carrying the amount) belongs to the row above.
                for role, ws in cells.items():
                    for w in ws:
                        current.add(role, w)
                current.top = line.top
            else:
                current = None
        return self._finish(layout, rows)

    def _finish(self, layout: Layout | None, rows: list[Pending]) -> ParsedRows:
        roles = {c.role for c in layout.columns} if layout else set()
        out: list[tuple[Pending, Decimal, Decimal | None, str]] = []
        skipped = 0
        fonts: list[str] = []
        opening: Decimal | None = None
        for r in rows:
            desc = r.text("desc")
            balance = parse_amount(r.text("balance")) if "balance" in roles else None
            if _NOT_A_TXN.search(desc):
                if re.search(r"opening|brought forward|b/f", desc, re.I) and balance is not None and opening is None:
                    opening = balance
                continue
            if "amount" in roles:
                amount = parse_amount(r.text("amount"))
                drcr = r.text("drcr").upper()
                if amount is not None and drcr.startswith("D"):
                    amount = -abs(amount)
            else:
                cin, cout = parse_amount(r.text("in")), parse_amount(r.text("out"))
                amount = None if cin is None and cout is None else (cin or Decimal(0)) - abs(cout or Decimal(0))
            if amount is None:
                skipped += 1
                continue
            for role in _NUMERIC & roles:
                fonts.extend(w.font for w in r.cells.get(role, []) if parse_amount(w.text) is not None)
            out.append((r, amount, balance, desc))

        # Newest-first statements are turned round so balances can be checked in order.
        dates = [parse_date(r.text("date")) for r, *_ in out]
        if len(out) > 1 and dates[0] and dates[-1] and dates[0] > dates[-1]:
            out.reverse()
        out = self._infer_signs(out, opening)

        txns = [
            Transaction(
                date=parse_date(r.text("date")).isoformat(),  # type: ignore[union-attr]
                time=parse_time(r.text("date") + " " + r.text("time")),
                description=desc,
                amount=money(amount),  # type: ignore[arg-type]
                balance=money(balance),
                page=r.page,
            )
            for r, amount, balance, desc in out
        ]
        return ParsedRows(txns, skipped, fonts)

    @staticmethod
    def _infer_signs(rows: list[tuple[Pending, Decimal, Decimal | None, str]], opening: Decimal | None):
        """Some statements print every amount unsigned in one column. If so, the running balance tells in from out."""
        if not rows or any(a < 0 for _, a, _, _ in rows) or all(b is None for *_, b, _ in rows):
            return rows
        fixed = []
        prev = opening
        for r, amount, balance, desc in rows:
            if prev is not None and balance is not None and prev - amount == balance:
                amount = -amount
            fixed.append((r, amount, balance, desc))
            prev = balance if balance is not None else None
        return fixed
