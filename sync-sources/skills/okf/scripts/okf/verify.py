"""Write verified and status into a concept's frontmatter text without re-dumping it (PRD OKF-6 D2-D4).

Re-serialising frontmatter through PyYAML rewrites keys nobody touched (an
instant `...Z` becomes `... +00:00`, a flow list becomes a block list), so
`verified_text` splices text instead: it replaces or inserts the top-level
`verified` block, rewrites the `status` block when a person promotes a page,
keeps every other byte, and refuses the result unless it parses back to the
intended change.
"""

from __future__ import annotations

from datetime import date, datetime, timezone
import json
import re
from typing import Any

import yaml

from okf.frontmatter import FRONTMATTER_DELIMITER, normalize_newlines
from okf.model import to_instant

ACTOR = re.compile(
    r"^(?:human:|process:)[A-Za-z0-9][A-Za-z0-9._@+-]*$|^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._:+-]*$"
)
INSTANT_TEXT = re.compile(r"^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$")
PLAIN_TEXT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$")
YAML_WORDS = frozenset({"true", "false", "yes", "no", "on", "off", "null", "~"})
TOP_LEVEL_KEY = re.compile(r"^([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t]|$)")
CONTINUATION = (" ", "\t", "-")
UNEXPECTED = "frontmatter changed unexpectedly; edit verified by hand"


class VerifyError(Exception):
    """A concept's frontmatter cannot be read or written; `message` is the E_VERIFY_FAILED text."""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


def is_valid_actor(actor: str) -> bool:
    """True for `human:<id>`, `process:<id>` or `<producer>/<version>` (D3)."""
    return ACTOR.match(actor) is not None


def is_human(actor: str) -> bool:
    return actor.startswith("human:")


def _plain(text: str) -> bool:
    """True when `text` can be written unquoted: the D4 rule, plus it must parse back as itself.

    The round trip catches strings YAML would retype, such as `2020-01-01` (a date).
    """
    if not PLAIN_TEXT.match(text) or text.lower() in YAML_WORDS:
        return False
    try:
        float(text)
        return False
    except ValueError:
        pass
    try:
        return yaml.safe_load(f"k: {text}") == {"k": text}
    except yaml.YAMLError:
        return False


def _scalar(value: Any) -> str:
    """Render one entry value as YAML text that parses back to `value` (D4 step 3)."""
    if isinstance(value, (datetime, date)):
        text = to_instant(value) or ""
        return text if INSTANT_TEXT.match(text) else json.dumps(text)
    if isinstance(value, str):
        return value if _plain(value) else json.dumps(value)
    return json.dumps(value, default=str)


def _entries(value: Any) -> list[dict[str, Any]]:
    if value is None:
        return []
    if isinstance(value, dict):
        return [value]
    if isinstance(value, list) and all(isinstance(entry, dict) for entry in value):
        return list(value)
    raise VerifyError("verified is not a list of {by, at} entries; edit verified by hand")


def _block(entries: list[dict[str, Any]]) -> list[str]:
    lines = ["verified:"]
    for entry in entries:
        if not entry:
            lines.append("  - {}")
            continue
        for index, (key, value) in enumerate(entry.items()):
            lead = "  - " if index == 0 else "    "
            lines.append(f"{lead}{key}: {_scalar(value)}")
    return lines


def _key_blocks(lines: list[str]) -> dict[str, tuple[int, int]]:
    """Map each top-level key to its [start, end) line range in the frontmatter (D4 step 2)."""
    blocks: dict[str, tuple[int, int]] = {}
    index = 0
    while index < len(lines):
        match = TOP_LEVEL_KEY.match(lines[index])
        if match is None:
            index += 1
            continue
        end = index + 1
        probe = end
        while probe < len(lines):
            if lines[probe].startswith(CONTINUATION):
                probe += 1
                end = probe
            elif lines[probe] == "":
                probe += 1
            else:
                break
        blocks.setdefault(match.group(1), (index, end))
        index = end
    return blocks


def _load(lines: list[str]) -> dict[str, Any]:
    text = "\n".join(lines)
    try:
        parsed = yaml.safe_load(text) if text.strip() else {}
    except yaml.YAMLError as error:
        raise VerifyError(f"frontmatter does not parse: {' '.join(str(error).split())}") from error
    if not isinstance(parsed, dict):
        raise VerifyError("frontmatter must be a mapping")
    return parsed


def _without(mapping: dict[str, Any], *keys: str) -> dict[str, Any]:
    return {key: value for key, value in mapping.items() if key not in keys}


def verified_text(text: str, actor: str, at: datetime) -> tuple[str, str]:
    """Return (new file text, resulting status) for one concept file's text; raise VerifyError (D4).

    The new `verified` entry is `{by: actor, at: at}` in UTC with whole seconds. A `human:`
    actor sets an existing non-deprecated `status` to `stable`; any other actor leaves it.
    """
    lines = normalize_newlines(text).split("\n")
    if lines[0] != FRONTMATTER_DELIMITER:
        raise VerifyError("has no YAML frontmatter")
    closing = next((index for index in range(1, len(lines)) if lines[index] == FRONTMATTER_DELIMITER), None)
    if closing is None:
        raise VerifyError("frontmatter has no closing ---")
    frontmatter = lines[1:closing]
    before = _load(frontmatter)
    entries = _entries(before.get("verified"))
    stamp = at.astimezone(timezone.utc).replace(microsecond=0)
    new_entries = [*entries, {"by": actor, "at": stamp}]

    raw_status = before.get("status")
    promote = is_human(actor) and raw_status not in (None, "", "stable", "deprecated")
    status = "stable" if raw_status in (None, "") else str(raw_status)
    if promote:
        status = "stable"

    blocks = _key_blocks(frontmatter)
    edits: list[tuple[int, int, list[str]]] = []
    if "verified" in blocks:
        start, end = blocks["verified"]
        edits.append((start, end, _block(new_entries)))
    else:
        edits.append((len(frontmatter), len(frontmatter), _block(new_entries)))
    if promote and "status" in blocks:
        start, end = blocks["status"]
        edits.append((start, end, ["status: stable"]))
    updated = list(frontmatter)
    for start, end, replacement in sorted(edits, reverse=True):
        updated[start:end] = replacement

    after = _load(updated)
    verified_after = after.get("verified")
    expected_status = "stable" if promote else raw_status
    if (
        _without(after, "verified", "status") != _without(before, "verified", "status")
        or not isinstance(verified_after, list)
        or len(verified_after) != len(entries) + 1
        or verified_after[:-1] != entries
        or not isinstance(verified_after[-1], dict)
        or verified_after[-1].get("by") != actor
        or after.get("status") != expected_status
        or ("status" in after) != ("status" in before)
    ):
        raise VerifyError(UNEXPECTED)
    return "\n".join([lines[0], *updated, *lines[closing:]]), status
