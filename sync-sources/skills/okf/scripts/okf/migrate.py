"""Convert a bundle's OKF v0.1 fields to OKF v0.2 by splicing text (PRD OKF-9 D6-D16).

plan_migration() computes every change in memory and writes nothing. Frontmatter is
spliced, never re-dumped, so a key the migration does not own keeps its exact bytes.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
import re
from typing import Any, Callable, Sequence

import yaml

from okf.code_mask import CODE, UNCLEAR, CodeMask
from okf.frontmatter import FRONTMATTER_DELIMITER, normalize_newlines
from okf.index import is_source
from okf.links import _is_external_link, resolve_concept_link
from okf.model import ANY_HEADING, CITATION_LINE, CITATIONS_HEADING, LEADING_LINK
from okf.trust import format_instant, parse_instant
from okf.verify import VerifyError, _key_blocks, _load
from okf.walk import walk_bundle

TARGET_VERSION = "0.2"
UNKNOWN_ACTOR = "unknown/unknown"
PATH_TOKEN = re.compile(r"(?<![\w./@+-])[\w.+-]+(?:/[\w.+-]+)*\.[A-Za-z0-9]+(?![\w/@])")
BARE_URL = re.compile(r"^<?(https?://[^\s>]+)>?")
MARKER_RUN = re.compile(r"(?<![\]!\\\[])(?:\[\d+(?:\s*,\s*\d+)*\])+(?![\[(])")
VERSION_LINE = f'okf_version: "{TARGET_VERSION}"'

# pin(path, at) -> "repo:<path>@<sha>", or None when the file cannot be pinned.
Pin = Callable[[str, str], "str | None"]


class PageProblem(Exception):
    """A v0.1 construct this migration cannot convert; the construct is left as it is."""


@dataclass(frozen=True)
class FileChange:
    path: str
    before: str
    after: str


@dataclass(frozen=True)
class Migration:
    changes: tuple[FileChange, ...]
    pages: int
    unpinned: tuple[str, ...]
    problems: tuple[str, ...]
    unparsed: int


def _quoted(value: str) -> str:
    return json.dumps(value, ensure_ascii=False)


def _citations(body: list[str], mask: CodeMask) -> tuple[int, int, dict[int, str]] | None:
    masked = mask.text
    if mask.broken and any(CITATIONS_HEADING.match(line) for line in body):
        raise PageProblem("has a code fence that does not close cleanly, so # Citations may be code")
    headings = [i for i, line in enumerate(masked) if CITATIONS_HEADING.match(line)]
    if not headings:
        return None
    if len(headings) > 1:
        raise PageProblem("has more than one # Citations section")
    start = headings[0]
    end = next((i for i in range(start + 1, len(masked)) if ANY_HEADING.match(masked[i])), len(masked))
    entries: dict[int, str] = {}
    last: int | None = None
    for index in range(start + 1, end):
        line = body[index]
        if not line.strip():
            continue
        match = CITATION_LINE.match(masked[index])
        if match:
            last = int(match.group(1))
            if last in entries:
                raise PageProblem(f"# Citations lists [{last}] twice")
            entries[last] = match.group(2)
        elif last is not None and line[:1] in (" ", "\t") and masked[index].strip():
            entries[last] += " " + line.strip()
        else:
            raise PageProblem(f"# Citations holds a line that is not a numbered entry: {line.strip()[:80]}")
    if not entries:
        raise PageProblem("# Citations has no numbered entries")
    return start, end, entries


def _entry_sources(number: int, text: str, at: str | None, pin: Pin, in_bundle: Callable[[str], bool]):
    """Return (sources entries, unpinned path or None) for one `[n] text` entry."""
    key = f"c{number}"
    link = LEADING_LINK.match(text)
    url = BARE_URL.match(text)
    if link:
        target, title = link.group(2), link.group(1) + text[link.end():]
        if _is_external_link(target) or in_bundle(target):
            return [(key, target, title)], None
        candidates, fallback = [target.split("#", 1)[0].lstrip("/")], target
    elif url:
        target = url.group(1).rstrip(".,;)")
        return [(key, target, text)], None
    else:
        title = text
        plain = text.replace("`", " ")
        tokens = list(PATH_TOKEN.finditer(plain))
        lead = len(plain) - len(plain.lstrip())
        candidates = list(dict.fromkeys(m.group(0) for m in tokens if "/" in m.group(0) or m.start() == lead))
        first = tokens[0] if tokens and tokens[0].start() == lead and "/" in tokens[0].group(0) else None
        fallback = first.group(0) if first else text
    pinned = [p for p in (pin(c, at) if at else None for c in candidates) if p]
    if pinned:
        extra = [(f"{key}-{i}", resource, "") for i, resource in enumerate(pinned[1:], start=2)]
        return [(key, pinned[0], title), *extra], None
    return [(key, fallback, title)], (fallback if candidates else None)


def _markers(index: int, line: str, mask: CodeMask, entries: dict[int, str], used: set[int]) -> str:
    def replace(match: re.Match[str]) -> str:
        numbers = [int(n) for n in re.findall(r"\d+", match.group(0))]
        if any(n not in entries for n in numbers) or (match.start() == 0 and match.string[match.end():][:1] == ":"):
            return match.group(0)
        kind = mask.at(index, match.start())
        if kind == UNCLEAR:
            raise PageProblem(f"has {match.group(0)} where it may be code: {line.strip()[:80]}")
        if kind == CODE:
            return match.group(0)
        used.update(numbers)
        return "".join(f"[^c{n}]" for n in numbers)

    return MARKER_RUN.sub(replace, line)


def migrate_page(text: str, *, by: str, status: str | None, pin: Pin, in_bundle: Callable[[str], bool]):
    """Return (new text, unpinned paths, problems); the text is unchanged when nothing converts."""
    lines = normalize_newlines(text).split("\n")
    closing = lines.index(FRONTMATTER_DELIMITER, 1)
    front, body = lines[1:closing], lines[closing + 1:]
    before = _load(front)
    problems: list[str] = []
    unpinned: list[str] = []
    expected = dict(before)
    insert: list[str] = []
    at: str | None = None
    drop_timestamp = False

    if "timestamp" in before:
        moment = parse_instant(before["timestamp"])
        generated = before.get("generated")
        if moment is None:
            problems.append(f"timestamp {before['timestamp']} is not an ISO 8601 instant")
        elif "generated" not in before:
            at, drop_timestamp = format_instant(moment), True
        elif isinstance(generated, dict) and generated.get("at") is not None:
            drop_timestamp = True
        else:
            problems.append("has both timestamp and a generated without at; merge them by hand")

    mask = CodeMask(body)
    used: set[int] = set()
    kept: list[str] = []
    try:
        found = _citations(body, mask)
        if found is not None and "sources" in before:
            raise PageProblem("has both sources and # Citations; merge them by hand")
        if found is not None and any(re.search(r"\[\^c\d+\]", line) for line in mask.text):
            raise PageProblem("already uses [^c<n>] footnotes next to # Citations")
        if found is not None:
            start, end, entries = found
            kept = [_markers(i, line, mask, entries, used) for i, line in enumerate(body) if not start <= i < end]
    except PageProblem as problem:
        problems.append(str(problem))
        found = None
    if found is not None:
        pin_at = at or (format_instant(m) if (m := parse_instant((before.get("generated") or {}).get("at") if isinstance(before.get("generated"), dict) else None)) else None)
        rows = []
        for number, entry in entries.items():
            sources, missing = _entry_sources(number, entry, pin_at, pin, in_bundle)
            rows += sources
            if missing:
                unpinned.append(missing)
        insert.append("sources:")
        expected["sources"] = []
        for key, resource, title in rows:
            title = " ".join(title.replace("`", "").split())
            item = {"id": key, "resource": resource}
            insert += [f"  - id: {key}", f"    resource: {_quoted(resource)}"]
            if title and title != resource:
                item["title"] = title
                insert.append(f"    title: {_quoted(title)}")
            expected["sources"].append(item)
        while kept and not kept[-1].strip():
            kept.pop()
        if used:
            kept += ["", *(f"[^c{n}]: {entries[n]}" for n in sorted(used))]
        body = [*kept, ""]

    if at is not None:
        insert += ["generated:", f"  by: {by}", f"  at: {at}"]
        expected["generated"] = {"by": by, "at": parse_instant(at)}
    if not insert and not drop_timestamp:
        return text, [], problems
    if status is not None and "status" not in before:
        insert.append(f"status: {status}")
        expected["status"] = status
    if drop_timestamp:
        blocks = _key_blocks(front)
        if "timestamp" not in blocks:
            raise PageProblem("timestamp is not a plain top-level key; convert this page by hand")
        start, end = blocks["timestamp"]
        expected.pop("timestamp")
    else:
        start = end = len(front)
    updated = [*front[:start], *insert, *front[end:]]
    if _load(updated) != expected:
        raise PageProblem("frontmatter changed unexpectedly; convert this page by hand")
    return "\n".join([lines[0], *updated, lines[closing], *body]), unpinned, problems


def _index_text(text: str | None) -> tuple[str | None, str | None]:
    if text is None:
        return None, "has no root index.md; run okf.py reindex, then run migrate again"
    lines = normalize_newlines(text).split("\n")
    if lines[0] != FRONTMATTER_DELIMITER or FRONTMATTER_DELIMITER not in lines[1:]:
        return "\n".join([FRONTMATTER_DELIMITER, VERSION_LINE, FRONTMATTER_DELIMITER, "", *lines]), None
    closing = lines.index(FRONTMATTER_DELIMITER, 1)
    front = lines[1:closing]
    by_hand = f"write {VERSION_LINE} in its frontmatter by hand"
    try:
        loaded = _load(front)
        if str(loaded.get("okf_version")) == TARGET_VERSION:
            return text, None
        blocks = _key_blocks(front)
        if "okf_version" in loaded and "okf_version" not in blocks:
            return text, by_hand
        start, end = blocks.get("okf_version", (len(front), len(front)))
        if _load([*front[:start], VERSION_LINE, *front[end:]]) != {**loaded, "okf_version": TARGET_VERSION}:
            return text, by_hand
    except VerifyError as error:
        return text, f"{error}; {by_hand}"
    return "\n".join([lines[0], *front[:start], VERSION_LINE, *front[end:], *lines[closing:]]), None


def plan_migration(bundle: Path, *, selectors: Sequence[str], by: str, status: str | None, pin: Pin) -> Migration:
    walk = walk_bundle(bundle)
    root = walk.root
    chosen = [s.strip("/").removesuffix(".md") for s in selectors]
    changes, unpinned, problems = [], [], []
    for document in walk.concepts:
        if is_source(document.frontmatter):
            continue
        if chosen and not any(document.concept_id == s or document.concept_id.startswith(f"{s}/") for s in chosen):
            continue
        relative = document.path.relative_to(root).as_posix()
        text = document.path.read_text(encoding="utf-8")

        def in_bundle(target: str) -> bool:
            concept = resolve_concept_link(document.path, target, root)
            return concept is not None and (root / f"{concept}.md").is_file()

        try:
            after, missing, found = migrate_page(text, by=by, status=status, pin=pin, in_bundle=in_bundle)
        except (PageProblem, VerifyError, yaml.YAMLError) as error:
            problems.append(f"{relative}: {error}")
            continue
        problems += [f"{relative}: {p}" for p in found]
        unpinned += [f"{relative}: {p}" for p in missing]
        if after != text:
            changes.append(FileChange(relative, text, after))
    pages = len(changes)
    if not chosen:
        index = root / "index.md"
        before = index.read_text(encoding="utf-8") if index.is_file() else None
        after, problem = _index_text(before)
        if problem:
            problems.append(f"index.md: {problem}")
        elif after != before:
            changes.append(FileChange("index.md", before, after))
    return Migration(tuple(changes), pages, tuple(unpinned), tuple(problems), len(walk.errors))
