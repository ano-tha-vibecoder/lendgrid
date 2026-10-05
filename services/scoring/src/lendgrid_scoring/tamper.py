"""
Document-level tamper checks (docs/06-SCORING.md §6). Each flag says what was seen in plain language and never quotes
statement contents. Balance continuity is checked in the core API, which sees the extracted rows.
"""

from __future__ import annotations

import re
from collections import Counter
from datetime import timedelta

from .document import Document
from .models import TamperFlag
from .values import parse_pdf_date

# Software people use to edit or rebuild PDFs. Issuers' statement systems do not produce files with these.
EDITORS = re.compile(
    r"ilovepdf|smallpdf|sejda|pdfescape|pdffiller|dochub|pdf-?xchange editor|phantompdf|foxit pdf editor|nitro|"
    r"canva|microsoft.{0,3}word|libreoffice|openoffice|wps office|google docs|photoshop|inkscape|"
    r"pdf ?candy|soda ?pdf|pdf2go|online2pdf|pdfelement|wondershare",
    re.I,
)


def _meta(doc: Document, key: str) -> str:
    v = doc.metadata.get(key)
    if isinstance(v, bytes):
        return v.decode("latin-1", "replace")
    return str(v) if v is not None else ""


def check(doc: Document, number_fonts: list[str], expected_producers: re.Pattern[str] | None, references: list[str] | None = None) -> list[TamperFlag]:
    flags: list[TamperFlag] = []
    producer, creator = _meta(doc, "Producer"), _meta(doc, "Creator")

    editor = any(EDITORS.search(t) for t in (producer, creator))
    if editor:
        flags.append(TamperFlag(code="editing_software", severity="high",
                                detail="The file was saved by PDF-editing or word-processing software, not by the issuer's statement system."))

    if expected_producers is not None and producer and not expected_producers.search(producer):
        flags.append(TamperFlag(code="pdf_producer_mismatch", severity="medium",
                                detail="The file was not produced by the software this issuer uses for statements."))

    created, modified = parse_pdf_date(doc.metadata.get("CreationDate")), parse_pdf_date(doc.metadata.get("ModDate"))
    later = created is not None and modified is not None and modified - created > timedelta(minutes=10)
    if later:
        flags.append(TamperFlag(code="edited_metadata", severity="medium",
                                detail=f"The file was modified {_span(modified - created)} after it was created."))  # type: ignore[operator]

    # Each save appends a new end-of-file marker. Linearised ("fast web view") files legitimately have two.
    eofs = doc.raw.count(b"%%EOF")
    allowed = 2 if b"/Linearized" in doc.raw[:2048] else 1
    if eofs > allowed:
        flags.append(TamperFlag(code="incremental_update", severity="high" if editor or later else "medium",
                                detail=f"The file was saved {eofs - allowed} more time(s) after it was first written."))

    # Statement systems print every amount in the same font; an edited figure is often typed in another.
    counts = Counter(f for f in number_fonts if f)
    total = sum(counts.values())
    if total >= 10 and len(counts) > 1:
        main, main_n = counts.most_common(1)[0]
        if main_n / total >= 0.9:
            flags.append(TamperFlag(code="font_anomaly", severity="high",
                                    detail=f"{total - main_n} amount(s) are printed in a different font from the other {main_n}."))
    # Issuers never reuse a transaction ID; a repeated one means rows were copied.
    repeated = sum(n - 1 for n in Counter(r for r in references or [] if r).values() if n > 1)
    if repeated:
        flags.append(TamperFlag(code="duplicate_reference", severity="high", detail=f"{repeated} transaction ID(s) appear more than once."))
    return flags


def _span(d: timedelta) -> str:
    if d.days >= 1:
        return f"{d.days} day(s)"
    hours = d.seconds // 3600
    return f"{hours} hour(s)" if hours else f"{d.seconds // 60} minute(s)"
