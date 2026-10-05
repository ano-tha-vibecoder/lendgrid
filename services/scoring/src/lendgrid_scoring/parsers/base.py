from __future__ import annotations

import re
from dataclasses import dataclass, field
from decimal import Decimal
from itertools import groupby, permutations
from typing import Protocol

from ..document import Document
from ..models import Transaction


@dataclass
class ParsedRows:
    transactions: list[Transaction]
    skipped: int = 0
    # Font name of every amount/balance cell, in order: input to the font-anomaly check.
    number_fonts: list[str] = field(default_factory=list)


class Parser(Protocol):
    name: str
    version: str
    source: str
    # PDF producers the issuer's real statements use; None = unknown, so no producer check.
    expected_producers: re.Pattern[str] | None

    def detect(self, doc: Document) -> float:
        """0..1 confidence that this parser understands the document."""
        ...

    def parse(self, doc: Document) -> ParsedRows: ...


def chain_same_time(txns: list[Transaction]) -> list[Transaction]:
    """
    Issuers sometimes print a transaction and its fee/tax lines (same date and time) in a different order from the
    one they were posted in. Within such a group, put the rows in the order their running balances follow, when
    exactly that is possible. Amounts and balances are never changed, only the order of simultaneous rows.
    """
    out: list[Transaction] = []
    for _, grp in groupby(txns, key=lambda t: (t.date, t.time) if t.time else (t.date, id(t))):
        group = list(grp)
        prev = Decimal(out[-1].balance) if out and out[-1].balance is not None else None
        if 1 < len(group) <= 5 and all(t.balance is not None for t in group) and not _chains(prev, group):
            group = next((list(p) for p in permutations(group) if _chains(prev, list(p))), group)
        out.extend(group)
    return out


def _chains(prev: Decimal | None, group: list[Transaction]) -> bool:
    """Each balance is the one before plus the amount. With no balance before the group (first rows), only within it."""
    for t in group:
        if prev is not None and prev + Decimal(t.amount) != Decimal(t.balance):  # type: ignore[arg-type]
            return False
        prev = Decimal(t.balance)  # type: ignore[arg-type]
    return True
