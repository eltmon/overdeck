"""OKF v0.2 conformance checks for okf.py validate (OKF v0.2 §11).

Conformance means: every concept has parseable YAML frontmatter with a
non-empty `type`, and reserved files follow their structure rules. Broken
links, missing descriptions, missing indexes, unknown types and unknown keys
are not conformance problems; okf.py lint reports the house checks.

Every finding here is ERROR tier. The walker's per-file errors (E_FRONTMATTER_PARSE,
E_ENCODING, E_READ) pass through unchanged.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from pathlib import Path
import re
from typing import Any, Sequence

import yaml

from okf.findings import ERROR, Finding, sort_findings
from okf.frontmatter import OkfError, normalize_newlines, split_frontmatter
from okf.model import ConceptDocument
from okf.sections import FENCE_OPEN, closes_fence
from okf.walk import walk_bundle

CODES: dict[str, str] = {
    "E_FRONTMATTER_PARSE": "a concept has no parseable YAML frontmatter mapping",
    "E_ENCODING": "a markdown file is not valid UTF-8",
    "E_READ": "a markdown file cannot be read",
    "E_TYPE_MISSING": "a concept's frontmatter has no type",
    "E_TYPE_EMPTY": "a concept's type is empty",
    "E_INDEX_FRONTMATTER": "an index.md has frontmatter other than okf_version at the bundle root",
    "E_INDEX_STRUCTURE": "an index.md does not group its entries under headings",
    "E_LOG_STRUCTURE": "a log.md has frontmatter, a non-YYYY-MM-DD date heading, or dates out of newest-first order",
}

ATX_HEADING = re.compile(r"^ {0,3}#{1,6}(?:[ \t]+|$)")
INDEX_ENTRY = re.compile(r"^[*-] \[")
INDEX_ENTRY_LINK = re.compile(r'^[*-] \[[^\]\n]+\]\([^)\s]+(?:\s+"[^"]*")?\)')
LOG_H2 = re.compile(r"^ {0,3}##(?:[ \t]+(.*?))?[ \t]*$")
LOG_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")

NO_FRONTMATTER_MESSAGES = frozenset(
    {"concept is missing YAML frontmatter", "concept frontmatter is missing closing delimiter"}
)
LINE_LIMIT = 80


@dataclass(frozen=True)
class ReservedText:
    """A reserved file split into its optional frontmatter block and its body."""

    has_frontmatter: bool
    frontmatter: dict[str, Any] | None  # None when the block does not parse as a YAML mapping
    body: str


def _relative(root: Path, path: Path) -> str:
    return path.relative_to(root).as_posix()


def _is_empty_type(value: Any) -> bool:
    """D12: None, a blank string, or an empty list or mapping. Any other value is a type."""
    if value is None:
        return True
    if isinstance(value, str):
        return not value.strip()
    if isinstance(value, (list, dict)):
        return not value
    return False


def _check_type(concept: ConceptDocument, root: Path) -> list[Finding]:
    relative = _relative(root, concept.path)
    if "type" not in concept.frontmatter:
        return [Finding(ERROR, "E_TYPE_MISSING", relative, "missing required type frontmatter field")]
    if _is_empty_type(concept.frontmatter["type"]):
        return [Finding(ERROR, "E_TYPE_EMPTY", relative, "type frontmatter field is empty")]
    return []


def _read_reserved(path: Path, root: Path) -> str | Finding:
    """Return the file's text, or the E_ENCODING / E_READ finding the walker would give."""
    relative = _relative(root, path)
    try:
        return path.read_text(encoding="utf-8")
    except UnicodeDecodeError as error:
        return Finding(ERROR, "E_ENCODING", relative, f"file is not valid UTF-8: {error.reason} at byte {error.start}")
    except OSError as error:
        return Finding(ERROR, "E_READ", relative, error.strerror or str(error))


def _split_reserved(text: str) -> ReservedText:
    """Split a reserved file. A first line `---` with no closing `---` is not frontmatter."""
    normalized = normalize_newlines(text)
    try:
        frontmatter, body = split_frontmatter(normalized)
    except OkfError as error:
        if str(error) in NO_FRONTMATTER_MESSAGES:
            return ReservedText(has_frontmatter=False, frontmatter=None, body=normalized)
        frontmatter = None
    except yaml.YAMLError:
        frontmatter = None
    else:
        return ReservedText(has_frontmatter=True, frontmatter=frontmatter, body=body)
    lines = normalized.split("\n")
    closing = lines.index("---", 1)
    return ReservedText(has_frontmatter=True, frontmatter=None, body="\n".join(lines[closing + 1 :]))


def _content_lines(lines: Sequence[str]) -> list[str]:
    """Return the lines outside fenced code blocks and HTML comments."""
    kept: list[str] = []
    fence: str | None = None
    in_comment = False
    for line in lines:
        if in_comment:
            if "-->" in line:
                in_comment = False
            continue
        if fence is not None:
            if closes_fence(line, fence):
                fence = None
            continue
        fence_match = FENCE_OPEN.match(line)
        if fence_match:
            fence = fence_match.group(1)
            continue
        stripped = line.strip()
        if stripped.startswith("<!--"):
            if "-->" not in stripped[4:]:
                in_comment = True
            continue
        kept.append(line)
    return kept


def _cut(line: str) -> str:
    return line.strip()[:LINE_LIMIT]


def _check_index_frontmatter(reserved: ReservedText, relative: str, at_root: bool) -> list[Finding]:
    if not reserved.has_frontmatter:
        return []
    if not at_root:
        message = "index.md frontmatter is allowed only at the bundle root, and only for okf_version"
    elif reserved.frontmatter is None:
        message = "index.md frontmatter does not parse as a YAML mapping"
    elif set(reserved.frontmatter) != {"okf_version"}:
        found = ", ".join(sorted(str(key) for key in reserved.frontmatter))
        message = f"root index.md frontmatter may hold only okf_version; found: {found}"
    else:
        return []
    return [Finding(ERROR, "E_INDEX_FRONTMATTER", relative, message)]


def _check_index_structure(body: str, relative: str) -> list[Finding]:
    """D9: entries sit under an ATX heading and start with a complete [title](link)."""
    lines = _content_lines(body.split("\n"))
    if not any(ATX_HEADING.match(line) for line in lines):
        return [
            Finding(
                ERROR,
                "E_INDEX_STRUCTURE",
                relative,
                "index.md has no section heading; group entries under a # heading (OKF v0.2 §8)",
            )
        ]
    findings: list[Finding] = []
    seen_heading = False
    for line in lines:
        if ATX_HEADING.match(line):
            seen_heading = True
            continue
        if not INDEX_ENTRY.match(line):
            continue
        if not seen_heading:
            message = f"index entry comes before the first heading: {_cut(line)}"
        elif not INDEX_ENTRY_LINK.match(line):
            message = f"index entry does not start with a [title](link): {_cut(line)}"
        else:
            continue
        findings.append(Finding(ERROR, "E_INDEX_STRUCTURE", relative, message))
    return findings


def _check_index(path: Path, root: Path) -> list[Finding]:
    text = _read_reserved(path, root)
    if isinstance(text, Finding):
        return [text]
    relative = _relative(root, path)
    reserved = _split_reserved(text)
    return _check_index_frontmatter(reserved, relative, path.parent == root) + _check_index_structure(
        reserved.body, relative
    )


def _check_log(path: Path, root: Path) -> list[Finding]:
    """D10: no frontmatter; every ## heading is a real YYYY-MM-DD date; dates are newest first."""
    text = _read_reserved(path, root)
    if isinstance(text, Finding):
        return [text]
    relative = _relative(root, path)
    reserved = _split_reserved(text)
    messages: list[str] = []
    if reserved.has_frontmatter:
        messages.append("log.md must not have frontmatter")
    previous: date | None = None
    for line in _content_lines(reserved.body.split("\n")):
        match = LOG_H2.match(line)
        if not match:
            continue
        value = match.group(1) or ""
        heading = line.strip()
        if not LOG_DAY.match(value):
            messages.append(f'date heading "{heading}" is not YYYY-MM-DD (OKF v0.2 §9)')
            continue
        try:
            day = date.fromisoformat(value)
        except ValueError:
            messages.append(f'date heading "{heading}" is not a calendar date')
            continue
        if previous is not None and day > previous:
            messages.append(f"date heading {day.isoformat()} comes after {previous.isoformat()}; log.md must be newest first")
        previous = day
    return [Finding(ERROR, "E_LOG_STRUCTURE", relative, message) for message in messages]


def validate_bundle(bundle_root: Path, *, ignore_globs: Sequence[str] | None = None) -> list[Finding]:
    """Return the bundle's conformance findings, sorted by (path, code, message)."""
    walk = walk_bundle(bundle_root, ignore_globs=ignore_globs)
    findings = [Finding(ERROR, error.code, error.path, error.message) for error in walk.errors]
    for concept in walk.concepts:
        findings += _check_type(concept, walk.root)
    for path in walk.index_files:
        findings += _check_index(path, walk.root)
    for path in walk.log_files:
        findings += _check_log(path, walk.root)
    return sort_findings(findings)
