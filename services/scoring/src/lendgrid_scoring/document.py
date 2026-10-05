"""Reads a PDF into pages of text lines made of positioned words, with font names (for the font check)."""

from __future__ import annotations

import io
from dataclasses import dataclass, field

import pdfplumber

MAX_PAGES = 80


@dataclass
class Word:
    text: str
    x0: float
    x1: float
    top: float
    font: str

    @property
    def xc(self) -> float:
        return (self.x0 + self.x1) / 2


@dataclass
class Line:
    page: int
    top: float
    words: list[Word]

    @property
    def text(self) -> str:
        return " ".join(w.text for w in self.words)


@dataclass
class Document:
    pages: int
    lines: list[Line]
    metadata: dict[str, object] = field(default_factory=dict)
    raw: bytes = b""

    @property
    def text(self) -> str:
        return "\n".join(line.text for line in self.lines)


class TooManyPages(ValueError):
    pass


def _group_lines(page_no: int, words: list[dict]) -> list[Line]:
    lines: list[Line] = []
    for w in sorted(words, key=lambda w: (round(w["top"]), w["x0"])):
        word = Word(w["text"], w["x0"], w["x1"], w["top"], str(w.get("fontname", "")))
        # Words within 3pt vertically are on the same line (baselines wobble with font changes).
        if lines and abs(lines[-1].top - word.top) <= 3:
            lines[-1].words.append(word)
        else:
            lines.append(Line(page_no, word.top, [word]))
    for line in lines:
        line.words.sort(key=lambda w: w.x0)
    return lines


def load(data: bytes) -> Document:
    with pdfplumber.open(io.BytesIO(data)) as pdf:
        if len(pdf.pages) > MAX_PAGES:
            raise TooManyPages(f"The statement has {len(pdf.pages)} pages; the limit is {MAX_PAGES}.")
        lines: list[Line] = []
        for i, page in enumerate(pdf.pages, start=1):
            words = page.extract_words(keep_blank_chars=False, use_text_flow=False, x_tolerance=1.5, extra_attrs=["fontname"])
            lines.extend(_group_lines(i, words))
        return Document(pages=len(pdf.pages), lines=lines, metadata=dict(pdf.metadata or {}), raw=data)
