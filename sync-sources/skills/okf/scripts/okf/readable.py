"""Turn a captured original (HTML, PDF or text bytes) into verbatim canonical text.

No bundle access and no network: `read_original` takes bytes plus what is known
about them and returns a `Readable` (PRD OKF-5 D10, D12).

- Canonical text: newlines normalised, form feeds become newlines, stripped,
  one trailing newline; "" when nothing remains. It round-trips through
  `serialize_concept` and `split_frontmatter` unchanged (D6).
- Recognition order: a media type named in the D10 table wins outright; else
  the file suffix; else byte sniffing (`<html`/`<!doctype html`, then `%PDF`);
  else bytes that decode as UTF-8 and hold no control bytes are text.
- HTML is reduced by a stdlib readability-lite parser (D12); PDFs go through
  `pdftotext` when it is on PATH.
"""

from __future__ import annotations

import codecs
from dataclasses import dataclass
import hashlib
from html.parser import HTMLParser
import os
import re
import shutil
import subprocess
import tempfile

from okf.frontmatter import normalize_newlines

FORM_FEED = "\f"
PDF_TIMEOUT_S = 60
REASON_LIMIT = 160
SNIFF_BYTES = 1024
CHARSET_SNIFF_BYTES = 4096
NO_TEXT_REASON = "no text extracted"
PDFTOTEXT_MISSING = "pdftotext not found; install poppler-utils to capture PDFs"

HTML_TYPES = frozenset({"text/html", "application/xhtml+xml"})
PDF_TYPES = frozenset({"application/pdf"})
TEXT_TYPES = frozenset({"text/plain", "text/markdown", "text/x-markdown"})
HTML_SUFFIXES = frozenset({".html", ".htm"})
PDF_SUFFIXES = frozenset({".pdf"})
TEXT_SUFFIXES = frozenset({".md", ".markdown", ".txt", ".text"})
ASSET_EXTENSIONS = {"html": ".html", "pdf": ".pdf", "other": ".bin"}

# Control bytes that never occur in text; tab, LF, VT, FF, CR and ESC are allowed.
BINARY_BYTES = re.compile(rb"[\x00-\x08\x0e-\x1a\x1c-\x1f]")
META_CHARSET = re.compile(r"""<meta[^>]*?charset\s*=\s*["']?\s*([A-Za-z0-9_.:-]+)""", re.IGNORECASE)

DROPPED_TAGS = frozenset(
    {
        "script", "style", "noscript", "template", "svg", "canvas", "head", "nav", "header",
        "footer", "aside", "form", "iframe", "button", "select",
    }
)
BLOCK_TAGS = frozenset(
    {
        "p", "div", "section", "article", "main", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5",
        "h6", "pre", "blockquote", "tr", "table", "dl", "dt", "dd", "figcaption", "hr",
    }
)
VOID_TAGS = frozenset(
    {"br", "hr", "img", "meta", "link", "input", "wbr", "source", "area", "base", "col", "embed", "param", "track"}
)
HEADING_TAGS = {f"h{level}": level for level in range(1, 7)}
PREFIX_END_TAGS = frozenset({"li", "ul", "ol", *HEADING_TAGS})


@dataclass(frozen=True)
class Readable:
    kind: str  # "html" | "pdf" | "text" | "other"
    text: str  # canonical text ("" when none)
    outcome: str  # "ok" | "silent" | "unreadable"
    reason: str | None
    title: str | None  # HTML <title> or first "# " heading of text
    description: str | None  # HTML meta description
    asset_ext: str | None  # ".html" | ".pdf" | ".bin" | None


def canonical_text(text: str) -> str:
    """Return the body text a capture writes: normalised, stripped, one trailing newline or ""."""
    stripped = normalize_newlines(text).replace(FORM_FEED, "\n").strip()
    return f"{stripped}\n" if stripped else ""


def body_digest(body: str) -> str:
    """Return the SHA-256 hex digest of a Source body's UTF-8 bytes."""
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


def _media_type(media_type: str | None) -> str | None:
    if not media_type:
        return None
    value = media_type.split(";", 1)[0].strip().lower()
    return value or None


def _suffix(suffix: str | None) -> str | None:
    if not suffix:
        return None
    value = suffix.strip().lower()
    if not value:
        return None
    return value if value.startswith(".") else f".{value}"


def _is_text_bytes(data: bytes) -> bool:
    if BINARY_BYTES.search(data):
        return False
    try:
        data.decode("utf-8-sig")
    except UnicodeDecodeError:
        return False
    return True


def classify(data: bytes, media_type: str | None, suffix: str | None) -> str:
    """Return "html", "pdf", "text" or "other" in D10 order: media type, suffix, sniffing."""
    kind_by_type = _media_type(media_type)
    if kind_by_type in HTML_TYPES:
        return "html"
    if kind_by_type in PDF_TYPES:
        return "pdf"
    if kind_by_type in TEXT_TYPES:
        return "text"
    extension = _suffix(suffix)
    if extension in HTML_SUFFIXES:
        return "html"
    if extension in PDF_SUFFIXES:
        return "pdf"
    if extension in TEXT_SUFFIXES:
        return "text"
    head = data[:SNIFF_BYTES].lower()
    if b"<html" in head or b"<!doctype html" in head:
        return "html"
    if data.startswith(b"%PDF"):
        return "pdf"
    return "text" if _is_text_bytes(data) else "other"


def _codec(name: str | None) -> str | None:
    if not name:
        return None
    try:
        return codecs.lookup(name.strip()).name
    except LookupError:
        return None


def decode(data: bytes, charset: str | None, *, html: bool) -> str:
    """Decode with the charset parameter, else an HTML meta charset, else UTF-8 (BOM dropped)."""
    codec = _codec(charset)
    if codec is None and html:
        match = META_CHARSET.search(data[:CHARSET_SNIFF_BYTES].decode("latin-1"))
        codec = _codec(match.group(1)) if match else None
    if codec is None or codec == "utf-8":
        codec = "utf-8-sig"
    return data.decode(codec, errors="replace")


class _ReadabilityParser(HTMLParser):
    """Collect paragraphs, the <title> and the meta description in one pass (D12)."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.dropped: list[str] = []
        self.in_title = False
        self.title_capture = False
        self.title_parts: list[str] = []
        self.title_done = False
        self.meta_description: str | None = None
        self.og_description: str | None = None
        self.pre_depth = 0
        self.prefix = ""
        self.parts: list[tuple[str | None, bool]] = []  # (text, inside <pre>); None text marks a <br>
        self.paragraphs: list[tuple[str, bool, bool]] = []  # (text, in first article, in first main)
        self.article_seen = False
        self.article_depth = 0
        self.main_seen = False
        self.main_depth = 0

    def _flush(self) -> None:
        pieces: list[str] = []
        loose: list[str] = []

        def close_loose() -> None:
            if loose:
                pieces.append(re.sub(r"\s+", " ", "".join(loose)))
                loose.clear()

        for text, in_pre in self.parts:
            if text is None:
                close_loose()
                pieces.append("\n")
            elif in_pre:
                close_loose()
                pieces.append(text)
            else:
                loose.append(text)
        close_loose()
        self.parts = []
        content = re.sub(r" *\n *", "\n", "".join(pieces)) if self.pre_depth == 0 else "".join(pieces)
        content = content.strip()
        if content:
            self.paragraphs.append((f"{self.prefix}{content}", self.article_depth > 0, self.main_depth > 0))
            self.prefix = ""  # an empty flush keeps the prefix, so <li><p>x</p></li> is still "- x"

    def _capturing_title(self) -> bool:
        return not self.title_done and all(tag == "head" for tag in self.dropped)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "body" and "head" in self.dropped:
            self._pop_dropped("head")
        if tag == "title":
            self.in_title = True
            self.title_capture = self._capturing_title()
            return
        if tag == "meta":
            self._read_meta(attrs)
            return
        if tag in DROPPED_TAGS:
            self.dropped.append(tag)
            return
        if self.dropped:
            return
        if tag == "br":
            self.parts.append((None, self.pre_depth > 0))
            return
        if tag in BLOCK_TAGS:
            self._flush()
            if tag == "article":
                if self.article_depth > 0:
                    self.article_depth += 1
                elif not self.article_seen:
                    self.article_seen = True
                    self.article_depth = 1
            elif tag == "main":
                if self.main_depth > 0:
                    self.main_depth += 1
                elif not self.main_seen:
                    self.main_seen = True
                    self.main_depth = 1
            elif tag == "pre":
                self.pre_depth += 1
            if tag in HEADING_TAGS:
                self.prefix = "#" * HEADING_TAGS[tag] + " "
            elif tag == "li":
                self.prefix = "- "

    def handle_endtag(self, tag: str) -> None:
        if tag == "title":
            if self.title_capture:
                self.title_done = True
            self.in_title = False
            self.title_capture = False
            return
        if tag in VOID_TAGS and tag not in BLOCK_TAGS:
            return
        if tag in DROPPED_TAGS:
            self._pop_dropped(tag)
            return
        if self.dropped:
            return
        if tag in BLOCK_TAGS:
            self._flush()
            if tag in PREFIX_END_TAGS:
                self.prefix = ""
            if tag == "article" and self.article_depth > 0:
                self.article_depth -= 1
            elif tag == "main" and self.main_depth > 0:
                self.main_depth -= 1
            elif tag == "pre" and self.pre_depth > 0:
                self.pre_depth -= 1

    def handle_data(self, data: str) -> None:
        if self.in_title:
            if self.title_capture:
                self.title_parts.append(data)
            return
        if self.dropped:
            return
        self.parts.append((data, self.pre_depth > 0))

    def close(self) -> None:
        super().close()
        self._flush()

    def _pop_dropped(self, tag: str) -> None:
        if tag in self.dropped:
            index = len(self.dropped) - 1 - self.dropped[::-1].index(tag)
            del self.dropped[index:]

    def _read_meta(self, attrs: list[tuple[str, str | None]]) -> None:
        values = {name.lower(): (value or "") for name, value in attrs}
        content = " ".join(values.get("content", "").split())
        if not content:
            return
        if values.get("name", "").strip().lower() == "description" and self.meta_description is None:
            self.meta_description = content
        elif values.get("property", "").strip().lower() == "og:description" and self.og_description is None:
            self.og_description = content

    def result(self) -> tuple[str, str | None, str | None]:
        for index in (1, 2):
            chosen = [text for text, *flags in self.paragraphs if flags[index - 1]]
            if chosen:
                break
        else:
            chosen = [text for text, _, _ in self.paragraphs]
        title = " ".join("".join(self.title_parts).split()) or None
        description = self.meta_description or self.og_description
        return canonical_text("\n\n".join(chosen)), title, description


def html_to_text(html: str) -> tuple[str, str | None, str | None]:
    """Return (canonical text, title, description) for an HTML document (D12)."""
    parser = _ReadabilityParser()
    parser.feed(html)
    parser.close()
    return parser.result()


def _reason(text: str) -> str:
    line = " ".join(text.split())
    return line[:REASON_LIMIT]


def pdf_to_text(data: bytes) -> tuple[str | None, str | None]:
    """Return (text, None) from `pdftotext`, or (None, failure reason)."""
    executable = shutil.which("pdftotext")
    if executable is None:
        return None, PDFTOTEXT_MISSING
    with tempfile.TemporaryDirectory() as directory:
        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False, dir=directory) as handle:
            handle.write(data)
            path = handle.name
        try:
            completed = subprocess.run(
                [executable, "-enc", "UTF-8", "-q", path, "-"],
                capture_output=True,
                timeout=PDF_TIMEOUT_S,
                check=False,
            )
        except subprocess.TimeoutExpired:
            return None, f"pdftotext timed out after {PDF_TIMEOUT_S}s"
        except OSError as error:
            return None, _reason(f"pdftotext could not run: {error}")
        finally:
            if os.path.exists(path):
                os.unlink(path)
    if completed.returncode != 0:
        stderr_lines = completed.stderr.decode("utf-8", errors="replace").strip().splitlines()
        detail = f": {stderr_lines[0]}" if stderr_lines else ""
        return None, _reason(f"pdftotext exited {completed.returncode}{detail}")
    return completed.stdout.decode("utf-8", errors="replace"), None


def _first_heading(text: str) -> str | None:
    for line in text.split("\n"):
        if line.startswith("# ") and line[2:].strip():
            return " ".join(line[2:].split())
    return None


def read_original(data: bytes, media_type: str | None, suffix: str | None, charset: str | None) -> Readable:
    """Classify an original and extract its canonical text and outcome (D10)."""
    kind = classify(data, media_type, suffix)
    title: str | None = None
    description: str | None = None
    if kind == "other":
        named = _media_type(media_type) or "unknown"
        return Readable(kind, "", "unreadable", f"unsupported media type {named}", None, None, ASSET_EXTENSIONS[kind])
    if kind == "pdf":
        raw, failure = pdf_to_text(data)
        if raw is None:
            return Readable(kind, "", "unreadable", failure, None, None, ASSET_EXTENSIONS[kind])
        text = canonical_text(raw)
    elif kind == "html":
        text, title, description = html_to_text(decode(data, charset, html=True))
    else:
        text = canonical_text(decode(data, charset, html=False))
        title = _first_heading(text)
    asset_ext = ASSET_EXTENSIONS.get(kind)
    if not text:
        return Readable(kind, "", "silent", NO_TEXT_REASON, title, description, asset_ext)
    return Readable(kind, text, "ok", None, title, description, asset_ext)
