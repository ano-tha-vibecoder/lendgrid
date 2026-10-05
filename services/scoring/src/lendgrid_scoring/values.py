"""Amount and date parsing. Amounts are Decimal and leave the service as string decimals, never floats."""

from __future__ import annotations

import re
from datetime import date, datetime
from decimal import Decimal, InvalidOperation

_AMOUNT = re.compile(
    r"""^\s*
    (?P<neg1>[-−])?\s*
    (?P<open>\()?\s*
    (?:(?P<cur>US\$|USD|ZWG|ZiG|ZWL|\$)\s*)?
    (?P<neg2>[-−])?
    (?P<num>\d{1,3}(?:[,\s]\d{3})+|\d+)(?:\.(?P<frac>\d{1,2}))?
    \s*(?P<close>\))?
    \s*(?P<suffix>CR|DR|Cr|Dr|cr|dr|-)?\s*$""",
    re.VERBOSE,
)


def parse_amount(text: str | None) -> Decimal | None:
    """'1,234.50' → 1234.50; '(12.00)', '-12', '12.00 DR' and '12.00-' are negative; returns None if not an amount."""
    if text is None:
        return None
    m = _AMOUNT.match(text)
    if not m:
        return None
    if bool(m["open"]) != bool(m["close"]):
        return None
    digits = re.sub(r"[,\s]", "", m["num"])
    try:
        value = Decimal(f"{digits}.{(m['frac'] or '0').ljust(2, '0')}")
    except InvalidOperation:  # pragma: no cover - the regex only admits digits
        return None
    negative = bool(m["neg1"] or m["neg2"] or m["open"] or (m["suffix"] or "").upper() in ("DR", "-"))
    return -value if negative else value


def money(d: Decimal | None) -> str | None:
    return None if d is None else f"{d.quantize(Decimal('0.01')):f}"


_MONTHS = {m: i + 1 for i, m in enumerate(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"])}
_DATE_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"^(\d{4})-(\d{1,2})-(\d{1,2})"), "ymd"),
    (re.compile(r"^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})"), "dmy"),
    (re.compile(r"^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2})(?!\d)"), "dmy2"),
    (re.compile(r"^(\d{1,2})[\s-]([A-Za-z]{3})[A-Za-z]*[\s-](\d{2,4})"), "dMy"),
]
_TIME = re.compile(r"(\d{1,2}):(\d{2})(?::(\d{2}))?")


def parse_date(text: str | None) -> date | None:
    """Day-first dates (Zimbabwe), ISO dates and '05-Aug-2026' / '5 Aug 26'. Returns None for anything else."""
    if not text:
        return None
    s = text.strip()
    for rx, kind in _DATE_PATTERNS:
        m = rx.match(s)
        if not m:
            continue
        try:
            if kind == "ymd":
                return date(int(m[1]), int(m[2]), int(m[3]))
            if kind == "dmy":
                return date(int(m[3]), int(m[2]), int(m[1]))
            if kind == "dmy2":
                return date(2000 + int(m[3]), int(m[2]), int(m[1]))
            month = _MONTHS.get(m[2].lower())
            if month is None:
                return None
            year = int(m[3]) if len(m[3]) == 4 else 2000 + int(m[3])
            return date(year, month, int(m[1]))
        except ValueError:
            return None
    return None


def parse_time(text: str) -> str | None:
    m = _TIME.search(text)
    if not m:
        return None
    h, mi, se = int(m[1]), int(m[2]), int(m[3] or 0)
    return f"{h:02d}:{mi:02d}:{se:02d}" if h < 24 and mi < 60 and se < 60 else None


def parse_pdf_date(value: object) -> datetime | None:
    """PDF info dates look like D:20260805143000+02'00'. Time zone is ignored; only order matters to the checks."""
    if not isinstance(value, (str, bytes)):
        return None
    s = value.decode("latin-1") if isinstance(value, bytes) else value
    m = re.match(r"^D?:?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?", s)
    if not m:
        return None
    try:
        return datetime(int(m[1]), int(m[2] or 1), int(m[3] or 1), int(m[4] or 0), int(m[5] or 0), int(m[6] or 0))
    except ValueError:
        return None
