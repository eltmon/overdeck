"""Automatic context for agent hosts: a short, budgeted digest of a bundle (PRD OKF-3 §5.7, D14).

The digest holds the evidence header, how to search, the reviewed and stable
concepts (Sources, drafts and deprecated concepts left out) with their trust
tiers, and the newest log entries. The header and log are fitted first, then
concept lines in ID order. Walk errors are ignored: hook output must stay clean.
"""

from __future__ import annotations

from pathlib import Path
import re

from okf.config import load_config
from okf.evidence import EVIDENCE_HEADER
from okf.index import is_source
from okf.lint import estimated_tokens as est
from okf.model import concept_from_document
from okf.walk import walk_bundle

LOG_ENTRIES = 5
TITLE_LIMIT = 80
HIDDEN_STATUSES = ("draft", "deprecated")
MORE_LINE = "{n} more concept(s) not shown; run okf.py extract"
DATE_HEADING = re.compile(r"^## (\d{4}-\d{2}-\d{2})\s*$")
BULLET = re.compile(r"^[*-] (.*)$")
OKF_SCRIPT = Path(__file__).resolve().parents[1] / "okf.py"


def bundle_title(root: Path) -> str:
    try:
        lines = (root / "index.md").read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError):
        lines = []
    for line in lines:
        if line.startswith("# ") and line[2:].strip():
            return line[2:].strip()[:TITLE_LIMIT]
    return root.name


def log_entries(root: Path, limit: int = LOG_ENTRIES) -> list[str] | None:
    """The first `limit` bullets under `## YYYY-MM-DD` headings of the root log.md (newest first); None without a log."""
    try:
        lines = (root / "log.md").read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError):
        return None
    entries: list[str] = []
    date: str | None = None
    for line in lines:
        heading = DATE_HEADING.match(line)
        if heading:
            date = heading.group(1)
            continue
        if line.startswith("#"):
            date = None
            continue
        bullet = BULLET.match(line)
        if bullet and date is not None and bullet.group(1).strip():
            entries.append(f"- {date}: {bullet.group(1).strip()}")
            if len(entries) == limit:
                break
    return entries


def concept_lines(root: Path) -> tuple[list[str], int]:
    """(listed lines in ID order, hidden draft count)."""
    config = load_config(root)
    lines: list[str] = []
    drafts = 0
    for document in walk_bundle(root, ignore_globs=config.ignore).concepts:
        if is_source(document.frontmatter):
            continue
        concept = concept_from_document(document, root)
        status = concept.status.strip().casefold()
        if status in HIDDEN_STATUSES:
            drafts += status == "draft"
            continue
        label = " ".join((concept.description or concept.title or concept.concept_id).split())
        lines.append(f"- {concept.concept_id}: {label} [{concept.trust_tier}]")
    return lines, drafts


def _cost(lines: list[str]) -> int:
    return sum(est(f"{line}\n") for line in lines)


def render_context(bundle_root: Path, budget: int | None) -> str:
    root = bundle_root.resolve()
    header = [
        f"# OKF context: {bundle_title(root)}",
        EVIDENCE_HEADER,
        f'Search: python3 {OKF_SCRIPT} extract "<query>" --bundle {root}',
        "",
        "## Concepts",
    ]
    listed, drafts = concept_lines(root)
    drafts_line = [f"{drafts} draft concept(s) hidden; extract still searches them."] if drafts else []
    entries = log_entries(root)
    if entries is None:
        log_body = ["(no log.md)"]
    elif not entries:
        log_body = ["(no log entries)"]
    else:
        log_body = entries
    log_head = ["", "## Recent log"]

    if budget is None:
        shown = listed or ["(no concepts to list)"]
        return "\n".join([*header, *shown, *drafts_line, *log_head, *log_body]) + "\n"

    reserve = est(MORE_LINE.format(n=max(999, len(listed))) + "\n") if listed else est("(no concepts to list)\n")
    fixed = _cost(header) + _cost(drafts_line) + _cost(log_head) + reserve
    while entries and log_body and fixed + _cost(log_body) > budget:
        log_body = log_body[:-1]  # drop the oldest entry
    used = fixed + _cost(log_body)

    shown: list[str] = []
    for line in listed:
        cost = est(f"{line}\n")
        if used + cost > budget:
            break
        shown.append(line)
        used += cost
    if not listed:
        shown = ["(no concepts to list)"]
    elif len(shown) < len(listed):
        shown.append(MORE_LINE.format(n=len(listed) - len(shown)))
    return "\n".join([*header, *shown, *drafts_line, *log_head, *log_body]) + "\n"
