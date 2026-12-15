"""Bundle log.md writing (PRD §4.9, D10).

log.md is newest first: `## YYYY-MM-DD` headings, each followed by `* ` entries,
newest entry on top. Headings match exactly; `## 2026-07-07 extra` is not the
2026-07-07 heading. A new heading goes before the first older date heading, or
at the end when there is none.
"""

from __future__ import annotations

from datetime import date
from pathlib import Path
import re

LOG_TITLE = "# Directory Update Log"
DAY_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}$")
DATE_HEADING = re.compile(r"^## (\d{4}-\d{2}-\d{2})$")


def _single_line(value: str, name: str) -> str:
    stripped = value.strip()
    if not stripped:
        raise ValueError(f"{name} must not be empty")
    if "\n" in stripped or "\r" in stripped:
        raise ValueError(f"{name} must be a single line")
    return stripped


def format_op_entry(op: str, text: str) -> str:
    """Return `**Op**: text`; raise ValueError on an empty or multi-line op or text."""
    clean_op = _single_line(op, "op")
    clean_text = _single_line(text, "text")
    return f"**{clean_op[:1].upper()}{clean_op[1:]}**: {clean_text}"


def log_day(entry_date: str | None = None) -> str:
    """Return the validated YYYY-MM-DD day for an entry (today when None)."""
    if entry_date is None:
        return date.today().isoformat()
    if not DAY_PATTERN.match(entry_date):
        raise ValueError(f"date must be YYYY-MM-DD, got {entry_date!r}")
    try:
        date.fromisoformat(entry_date)
    except ValueError as error:
        raise ValueError(f"date {entry_date!r} is not a calendar date: {error}") from error
    return entry_date


def _insert(lines: list[str], day: str, line: str) -> list[str]:
    heading = f"## {day}"
    for index, existing in enumerate(lines):
        if existing == heading:
            return lines[: index + 1] + [line] + lines[index + 1 :]
    for index, existing in enumerate(lines):
        match = DATE_HEADING.match(existing)
        if match and match.group(1) < day:
            return lines[:index] + [heading, line, ""] + lines[index:]
    while lines and not lines[-1].strip():
        lines = lines[:-1]
    return lines + ([""] if lines else []) + [heading, line]


def append_log_entry(bundle_root: Path, entry: str, entry_date: str | None = None) -> Path:
    """Add `* <entry>` under `## <day>` in <bundle>/log.md and return the log path."""
    day = log_day(entry_date)
    line = f"* {entry}"
    log_path = bundle_root / "log.md"
    if not log_path.exists():
        log_path.write_text(f"{LOG_TITLE}\n\n## {day}\n{line}\n", encoding="utf-8")
        return log_path
    existing = log_path.read_text(encoding="utf-8").replace("\r\n", "\n")
    if existing.endswith("\n"):
        existing = existing[:-1]
    updated = _insert(existing.split("\n") if existing else [], day, line)
    log_path.write_text("\n".join(updated) + "\n", encoding="utf-8")
    return log_path
