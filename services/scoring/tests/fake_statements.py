"""
Synthetic statement PDFs for tests. Everything here is invented; real sample statements stay out of the repository
(.data/statement-samples, see scripts/accuracy.py).
"""

from __future__ import annotations

import io
import random
from dataclasses import dataclass
from datetime import date, timedelta
from decimal import Decimal
from typing import Literal

from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas

Layout = Literal["amount", "debit_credit", "unsigned_drcr", "unsigned"]

PAYERS = ["Payment from 0772{:06d}", "Received from 0783{:06d}", "Merchant receipt POS {:04d}"]
PAYEES = ["Merchant payment Mbare wholesaler", "Airtime purchase", "Cash out agent {:03d}", "ZESA token purchase",
          "Send money to 0712{:06d} for school fees and transport for the children this term"]


@dataclass
class Row:
    date: date
    description: str
    amount: Decimal  # signed
    balance: Decimal


def make_rows(n: int = 60, seed: int = 7, start: date = date(2026, 3, 2), opening: Decimal = Decimal("120.00")) -> list[Row]:
    r = random.Random(seed)
    rows: list[Row] = []
    bal = opening
    d = start
    for _ in range(n):
        d += timedelta(days=r.choice([0, 1, 1, 2]))
        if r.random() < 0.55 or bal < 30:
            amt = Decimal(r.randint(300, 4500)) / 100
            desc = r.choice(PAYERS).format(r.randint(0, 999999))
        else:
            amt = -(Decimal(r.randint(100, min(int(bal * 100) - 1, 6000))) / 100)
            desc = r.choice(PAYEES).format(r.randint(0, 999999))
        bal += amt
        rows.append(Row(d, desc, amt, bal))
    return rows


def _fmt(d: Decimal) -> str:
    return f"{abs(d):,.2f}"


def build(
    rows: list[Row],
    layout: Layout = "amount",
    *,
    newest_first: bool = False,
    producer: str = "StatementServer 4.2",
    creator: str = "Core Banking",
    odd_font_rows: frozenset[int] = frozenset(),
    rows_per_page: int = 28,
    title: str = "Mobile Wallet Statement",
    currency_label: str = "USD",
    opening: Decimal | None = Decimal("120.00"),
    text_layer: bool = True,
) -> bytes:
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=A4, invariant=True)
    c.setProducer(producer)
    c.setCreator(creator)
    c.setTitle(title)
    ordered = list(enumerate(rows))
    if newest_first:
        ordered.reverse()
    w, h = A4

    cols: list[tuple[str, float, str]]  # label, x, align
    if layout == "amount":
        cols = [("Date", 40, "l"), ("Description", 110, "l"), (f"Amount ({currency_label})", 450, "r"), ("Balance", 545, "r")]
    elif layout == "debit_credit":
        cols = [("Txn Date", 40, "l"), ("Transaction Details", 110, "l"), ("Debit", 395, "r"), ("Credit", 470, "r"), ("Balance", 545, "r")]
    elif layout == "unsigned_drcr":
        cols = [("Date", 40, "l"), ("Narration", 110, "l"), ("Amount", 430, "r"), ("Dr/Cr", 450, "l"), ("Balance", 545, "r")]
    else:
        cols = [("Date", 40, "l"), ("Particulars", 110, "l"), ("Amount", 450, "r"), ("Balance", 545, "r")]

    def header(page: int) -> float:
        y = h - 50
        c.setFont("Helvetica-Bold", 12)
        c.drawString(40, y, f"{title} ({currency_label})")
        c.setFont("Helvetica", 8)
        c.drawString(40, y - 14, "Account holder: TEST PERSON   Wallet: 0771 000 000")
        y -= 40
        c.setFont("Helvetica-Bold", 8)
        for label, x, align in cols:
            (c.drawRightString if align == "r" else c.drawString)(x, y, label)
        y -= 14
        if page == 1 and opening is not None:
            c.setFont("Helvetica", 8)
            first = rows[-1 if newest_first else 0].date
            c.drawString(40, y, first.strftime("%d/%m/%Y"))
            c.drawString(110, y, "Opening balance")
            c.drawRightString(545, y, _fmt(opening))
            y -= 13
        return y

    def cell(x: float, y: float, text: str, align: str, font: str = "Helvetica") -> None:
        c.setFont(font, 8)
        (c.drawRightString if align == "r" else c.drawString)(x, y, text)

    page = 1
    y = header(page)
    for k, (i, row) in enumerate(ordered):
        if k and k % rows_per_page == 0:
            c.setFont("Helvetica", 7)
            c.drawString(40, 30, f"Page {page}")
            c.showPage()
            page += 1
            y = header(page)
        font = "Courier" if i in odd_font_rows else "Helvetica"
        cell(40, y, row.date.strftime("%d/%m/%Y"), "l")
        desc = row.description
        cut = desc.rfind(" ", 0, 52) if len(desc) > 52 else -1
        first, rest = (desc[:cut], desc[cut + 1:]) if cut > 0 else (desc, "")
        cell(110, y, first, "l")
        if layout == "amount":
            cell(450, y, ("-" if row.amount < 0 else "") + _fmt(row.amount), "r", font)
        elif layout == "debit_credit":
            cell(395 if row.amount < 0 else 470, y, _fmt(row.amount), "r", font)
        elif layout == "unsigned_drcr":
            cell(430, y, _fmt(row.amount), "r", font)
            cell(450, y, "DR" if row.amount < 0 else "CR", "l")
        else:
            cell(450, y, _fmt(row.amount), "r", font)
        cell(545, y, _fmt(row.balance), "r", "Helvetica")
        y -= 11
        if rest:
            cell(110, y, rest, "l")
            y -= 11
        y -= 2
    c.setFont("Helvetica", 7)
    c.drawString(40, 30, f"Page {page}")
    c.save()
    data = buf.getvalue()
    if not text_layer:
        return _image_only()
    return data


def _image_only() -> bytes:
    """A PDF with no text at all, like a phone photo saved as PDF."""
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=A4, invariant=True)
    c.rect(40, 400, 500, 300, fill=1)
    c.showPage()
    c.save()
    return buf.getvalue()


def resave(data: bytes, *, producer: str | None = None, mod_date: str | None = "D:20260901120000") -> bytes:
    """Appends an incremental update, as editors do when a file is changed and saved."""
    from pypdf import PdfWriter

    writer = PdfWriter(io.BytesIO(data), incremental=True)
    meta: dict[str, str] = {}
    if producer:
        meta["/Producer"] = producer
    if mod_date:
        meta["/ModDate"] = mod_date
        meta["/CreationDate"] = "D:20260801090000"
    writer.add_metadata(meta)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def build_ecocash(rows: list[Row], *, fee_out_of_order: bool = True, producer: str = "OpenPDF 1.3.30.jaspersoft.2",
                  duplicate_id: bool = False) -> bytes:
    """
    The EcoCash layout (landscape, JasperReports): Tran ID | Tran Date + time | Service Type | Receiver |
    Deposits (CR) | Withdrawal (DR) | Balance. Every outgoing transfer gets a fee and a tax line with the same
    timestamp and no Tran ID; with fee_out_of_order the tax line is printed before the fee, as EcoCash sometimes does.
    Returns the PDF; `ecocash_expected(rows)` gives the rows the parser should produce, in posting order.
    """
    from reportlab.lib.pagesizes import landscape

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=landscape(A4), invariant=True)
    c.setProducer(producer)
    c.setCreator("JasperReports Library version 6.20.5")
    w, h = landscape(A4)
    lines = _ecocash_lines(rows, fee_out_of_order)
    if duplicate_id:
        lines[3] = {**lines[3], "id": lines[1]["id"]}
    per_page = 24

    def header(page: int) -> float:
        y = h - 36
        if page == 1:
            c.setFont("Helvetica-Bold", 16)
            c.drawString(57, y, "EcoCash Statement")
            c.setFont("Helvetica", 8)
            c.drawString(60, y - 56, "EcoCash Zimbabwe Pvt Ltd")
            c.drawString(664, y - 126, "Currency:")
            c.drawRightString(770, y - 126, "USD")
            y -= 198
        c.setFont("Helvetica-Bold", 7)
        for x, label in [(108, "Tran ID"), (221, "Tran Date"), (322, "Service Type"), (395, "Receiver")]:
            c.drawString(x, y, label)
        for x1, label in [(610, "Deposits (CR)"), (691, "Withdrawal (DR)"), (770, "Balance")]:
            c.drawRightString(x1, y, label)
        return y - 20

    page, y = 1, header(1)
    for k, ln in enumerate(lines):
        if k and k % per_page == 0:
            c.setFont("Helvetica", 7)
            c.drawString(696, 40, f"{page} of ?")
            c.showPage()
            page += 1
            y = header(page)
        c.setFont("Helvetica", 7)
        if ln["id"]:
            c.drawString(65, y, ln["id"])
        c.drawString(182, y, ln["when"])
        c.drawString(298, y, ln["service"])
        c.drawString(395, y, ln["receiver"])
        amt = f"{abs(ln['amount']):.2f}".rstrip("0").rstrip(".")
        c.drawRightString(610 if ln["amount"] > 0 else 688, y, amt)
        c.drawRightString(767, y, f"{ln['balance']:.2f}")
        y -= 20
    c.save()
    return buf.getvalue()


def _ecocash_lines(rows: list[Row], fee_out_of_order: bool) -> list[dict]:
    out: list[dict] = []
    bal = rows[0].balance - rows[0].amount
    for i, r in enumerate(rows):
        when = f"{r.date.isoformat()} {10 + i % 10:02d}:{i % 60:02d}:05.0"
        tid = f"PP{r.date.strftime('%y%m%d')}.{1000 + i}.T{i:07d}"
        bal += r.amount
        service = "Send Money to Registered"
        party = f"0772{i:06d}"
        out.append({"id": tid, "when": when, "service": service, "receiver": party, "amount": r.amount, "balance": bal})
        if r.amount < 0 and bal > 1:
            fee, tax = Decimal("0.12"), Decimal("0.20")
            fee_line = {"id": "", "when": when, "service": service, "receiver": "Fee Account", "amount": -fee, "balance": bal - fee}
            tax_line = {"id": "", "when": when, "service": service, "receiver": "Tax Account", "amount": -tax, "balance": bal - fee - tax}
            out.extend([tax_line, fee_line] if fee_out_of_order else [fee_line, tax_line])
            bal -= fee + tax
    return out


def ecocash_expected(rows: list[Row]) -> list[tuple[str, str, str]]:
    """(date, amount, balance) in posting order, i.e. with fee before tax."""
    return [(ln["when"][:10], f"{ln['amount']:.2f}", f"{ln['balance']:.2f}") for ln in _ecocash_lines(rows, fee_out_of_order=False)]
