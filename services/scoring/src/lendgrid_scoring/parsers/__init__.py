from __future__ import annotations

from .base import Parser, ParsedRows
from .ecocash import EcoCashParser
from .generic import GenericTableParser

# Most specific first; the generic table parser is the fallback.
PARSERS: list[Parser] = [EcoCashParser(), GenericTableParser()]

__all__ = ["PARSERS", "Parser", "ParsedRows"]
