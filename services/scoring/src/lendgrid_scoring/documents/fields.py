"""
Pure parsers: page text in, fields out. Layouts are best guesses from public descriptions of the Zimbabwe national ID
and common payslip wording; they are not yet measured against real samples. Every field may be missing (None).
"""

from __future__ import annotations

import re
from dataclasses import dataclass

# 63-123456 A 78, 63 1234567 A 78, 631234567A78 (OCR may drop or add separators).
ID_RE = re.compile(r"\b(\d{2})\s*[-–. ]?\s*(\d{6,7})\s*[-–. ]?\s*([A-Z])\s*[-–. ]?\s*(\d{2})\b")
MONTHS = {m: i + 1 for i, m in enumerate(["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"])}
DATE_NUM = re.compile(r"\b(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})\b")
DATE_ISO = re.compile(r"\b(\d{4})-(\d{2})-(\d{2})\b")
DATE_WORD = re.compile(r"\b(\d{1,2})\s*[ -]?\s*([A-Z]{3})[A-Z]*\.?\s*[ -]?\s*(\d{4})\b")
AMOUNT = re.compile(r"(?:US\$|USD|ZWG|ZIG|\$)?\s*(-?\d{1,3}(?:[ ,]\d{3})*(?:\.\d{1,2})?|-?\d+(?:\.\d{1,2})?)")


@dataclass
class Fields:
    full_name: str | None = None
    national_id: str | None = None
    date_of_birth: str | None = None
    employer: str | None = None
    net_pay: str | None = None
    gross_pay: str | None = None
    pay_date: str | None = None
    currency: str | None = None


def _lines(text: str) -> list[str]:
    return [re.sub(r"\s+", " ", ln).strip() for ln in text.upper().splitlines() if ln.strip()]


def national_id(text: str) -> str | None:
    m = ID_RE.search(text.upper())
    return f"{m.group(1)}-{m.group(2)} {m.group(3)} {m.group(4)}" if m else None


def _valid(y: int, mo: int, d: int) -> str | None:
    if 1900 <= y <= 2100 and 1 <= mo <= 12 and 1 <= d <= 31:
        return f"{y:04d}-{mo:02d}-{d:02d}"
    return None


def parse_date(s: str) -> str | None:
    """Day-first dates as printed in Zimbabwe: 01/04/1990, 01-04-1990, 01 APR 1990, or ISO."""
    s = s.upper()
    if m := DATE_ISO.search(s):
        return _valid(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    if m := DATE_NUM.search(s):
        return _valid(int(m.group(3)), int(m.group(2)), int(m.group(1)))
    if (m := DATE_WORD.search(s)) and m.group(2) in MONTHS:
        return _valid(int(m.group(3)), MONTHS[m.group(2)], int(m.group(1)))
    return None


def _after(lines: list[str], labels: tuple[str, ...]) -> str | None:
    """Text after a label on the same line, or the next line when the label stands alone."""
    for i, ln in enumerate(lines):
        for label in labels:
            if ln.startswith(label) or f" {label}" in f" {ln}":
                rest = ln.split(label, 1)[1].lstrip(" :.-").strip()
                if rest:
                    return rest
                if i + 1 < len(lines):
                    return lines[i + 1]
    return None


def _name(s: str | None) -> str | None:
    if not s:
        return None
    cleaned = re.sub(r"[^A-Z' \-]", " ", s.upper())
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned or None


def _amount(s: str | None) -> str | None:
    if not s:
        return None
    for m in AMOUNT.finditer(s.upper()):
        raw = m.group(1).replace(",", "").replace(" ", "")
        if raw and any(ch.isdigit() for ch in raw):
            whole, _, frac = raw.partition(".")
            return f"{int(whole)}.{(frac + '00')[:2]}"
    return None


def _currency(text: str) -> str | None:
    t = text.upper()
    usd = bool(re.search(r"US\$|\bUSD\b", t))
    zwg = bool(re.search(r"\bZWG\b|\bZIG\b", t))
    return "USD" if usd and not zwg else "ZWG" if zwg and not usd else None


def read_id(text: str) -> Fields:
    lines = _lines(text)
    surname = _name(_after(lines, ("SURNAME",)))
    first = _name(_after(lines, ("FIRST NAMES", "FIRST NAME", "FORENAMES", "GIVEN NAMES")))
    full = " ".join(x for x in (first, surname) if x) or None
    dob_text = _after(lines, ("DATE OF BIRTH", "D.O.B", "DOB"))
    return Fields(full_name=full, national_id=national_id(text), date_of_birth=parse_date(dob_text) if dob_text else None)


EMPLOYER_LABELS = ("EMPLOYER", "COMPANY NAME", "COMPANY")
COMPANY_RE = re.compile(r"\b(\(?PVT\)?|PRIVATE|LTD|LIMITED|INC|HOLDINGS|GROUP)\b")


def read_payslip(text: str) -> Fields:
    lines = _lines(text)
    employer = _after(lines, EMPLOYER_LABELS)
    if not employer:
        employer = next((ln for ln in lines[:5] if COMPANY_RE.search(ln)), None)
    name = _name(_after(lines, ("EMPLOYEE NAME", "EMPLOYEE", "NAME")))
    pay_date_text = _after(lines, ("PAY DATE", "PAYMENT DATE", "PERIOD END", "DATE PAID"))
    return Fields(
        full_name=name,
        national_id=national_id(text),
        employer=employer.title() if employer else None,
        net_pay=_amount(_after(lines, ("NET PAY", "NET SALARY", "TAKE HOME", "NETT PAY", "NET AMOUNT"))),
        gross_pay=_amount(_after(lines, ("GROSS PAY", "GROSS EARNINGS", "TOTAL EARNINGS", "GROSS SALARY"))),
        pay_date=parse_date(pay_date_text) if pay_date_text else None,
        currency=_currency(text),
    )
