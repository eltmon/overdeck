"""Quoted footnotes and whitespace-normalised quote matching (PRD OKF-5 D11).

A footnote definition is a line `[^label]: text` outside fenced code; only the
definition line is read, never continuation lines. Its text is a quote when,
stripped, it starts with a straight or curly double quote and a later straight
or curly double quote closes it; the quote is the text between the opening
character and the last closing quote, so text after it (`(p. 3)`) is ignored.
A quote matches a Source body when its whitespace-normalised form is a
substring of the body's; case, punctuation and Unicode forms compare exactly.
"""

from __future__ import annotations

from dataclasses import dataclass
import re

from okf.links import _body_without_fenced_code

FOOTNOTE_DEFINITION = re.compile(r"^\[\^([^\]\s]+)\]:[ \t]*(.*)$")
OPENING_QUOTES = ('"', "“")
CLOSING_QUOTES = ('"', "”")


@dataclass(frozen=True)
class FootnoteQuote:
    label: str
    quote: str


def normalize_ws(text: str) -> str:
    """Collapse every whitespace run to one space and strip the ends."""
    return " ".join(text.split())


def _quoted(text: str) -> str | None:
    stripped = text.strip()
    if not stripped.startswith(OPENING_QUOTES):
        return None
    closing = max(stripped.rfind(mark) for mark in CLOSING_QUOTES)
    if closing <= 0:
        return None
    quote = stripped[1:closing].strip()
    return quote or None


def footnote_quotes(body: str) -> list[FootnoteQuote]:
    """Return the quoted footnote definitions of a body, in order, skipping fenced code."""
    found: list[FootnoteQuote] = []
    for line in _body_without_fenced_code(body).split("\n"):
        match = FOOTNOTE_DEFINITION.match(line)
        if not match:
            continue
        quote = _quoted(match.group(2))
        if quote is not None:
            found.append(FootnoteQuote(match.group(1), quote))
    return found


def quote_in(quote: str, source_body: str) -> bool:
    """Return True when the whitespace-normalised quote occurs in the normalised body."""
    return normalize_ws(quote) in normalize_ws(source_body)
