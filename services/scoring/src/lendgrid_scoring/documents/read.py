"""
Gets the text of an uploaded ID or payslip, then parses fields from it. PDFs with a text layer are read directly; scanned
PDFs and photos go through Tesseract, which receives the image on stdin and returns text on stdout, so no copy of the
image is ever written to disk. Values read are returned to the caller and never logged.
"""

from __future__ import annotations

import io
import shutil
import subprocess
from typing import Literal

import pdfplumber

from .fields import Fields, read_id, read_payslip

Kind = Literal["id_front", "payslip"]
MAX_PAGES = 3
OCR_TIMEOUT_S = 30


class OcrUnavailable(Exception):
    """Tesseract is not installed on this host."""


def ocr_image(data: bytes) -> str:
    exe = shutil.which("tesseract")
    if not exe:
        raise OcrUnavailable()
    # stdin/stdout only: no temporary files. --psm 4: a single column of text of variable sizes (cards, payslips).
    done = subprocess.run([exe, "stdin", "stdout", "-l", "eng", "--psm", "4"], input=data, capture_output=True, timeout=OCR_TIMEOUT_S, check=False)
    if done.returncode != 0:
        return ""
    return done.stdout.decode("utf-8", errors="replace")


def pdf_text(data: bytes) -> tuple[str, str]:
    """(text, engine). Falls back to OCR of each page image when the PDF has no text layer (a scan)."""
    with pdfplumber.open(io.BytesIO(data)) as pdf:
        pages = pdf.pages[:MAX_PAGES]
        text = "\n".join((p.extract_text() or "") for p in pages)
        if text.strip():
            return text, "pdf-text"
        parts = []
        for p in pages:
            buf = io.BytesIO()
            p.to_image(resolution=300).original.save(buf, format="PNG")
            parts.append(ocr_image(buf.getvalue()))
        return "\n".join(parts), "tesseract"


def read_document(data: bytes, mime: str, kind: Kind) -> dict:
    warnings: list[str] = []
    try:
        if mime == "application/pdf":
            text, engine = pdf_text(data)
        elif mime in ("image/jpeg", "image/png", "image/webp"):
            text, engine = ocr_image(data), "tesseract"
        else:
            return _result("unsupported", "none", Fields(), ["This file type cannot be read."])
    except OcrUnavailable:
        return _result("unsupported", "none", Fields(), ["The text recognition engine is not installed on the reading service."])
    except Exception:  # noqa: BLE001 - a broken file must not take the service down; nothing about it is logged
        return _result("unreadable", "none", Fields(), ["The file could not be opened."])
    if len(text.strip()) < 10:
        return _result("unreadable", engine, Fields(), ["No text could be read. A clearer, straight-on photo may help."])
    fields = read_id(text) if kind == "id_front" else read_payslip(text)
    if engine == "tesseract":
        warnings.append("Read from an image: check each value against the document.")
    return _result("read", engine, fields, warnings)


def _result(status: str, engine: str, f: Fields, warnings: list[str]) -> dict:
    return {
        "status": status,
        "engine": engine,
        "fields": {
            "full_name": f.full_name, "national_id": f.national_id, "date_of_birth": f.date_of_birth, "employer": f.employer,
            "net_pay": f.net_pay, "gross_pay": f.gross_pay, "pay_date": f.pay_date, "currency": f.currency,
        },
        "warnings": warnings[:10],
    }
