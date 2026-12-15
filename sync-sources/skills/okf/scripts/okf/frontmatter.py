"""Frontmatter parsing, serialization and content hashing for OKF concepts."""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

import yaml

FRONTMATTER_DELIMITER = "---"


class OkfError(ValueError):
    """Raised when an OKF document cannot be parsed."""


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def normalize_newlines(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def strip_trailing_space(text: str) -> str:
    return "\n".join(line.rstrip() for line in normalize_newlines(text).split("\n")).rstrip() + "\n"


def split_frontmatter(text: str) -> tuple[dict[str, Any], str]:
    normalized = normalize_newlines(text)
    lines = normalized.split("\n")
    if not lines or lines[0] != FRONTMATTER_DELIMITER:
        raise OkfError("concept is missing YAML frontmatter")

    closing_index = None
    for index, line in enumerate(lines[1:], start=1):
        if line == FRONTMATTER_DELIMITER:
            closing_index = index
            break

    if closing_index is None:
        raise OkfError("concept frontmatter is missing closing delimiter")

    raw_frontmatter = "\n".join(lines[1:closing_index])
    parsed = yaml.safe_load(raw_frontmatter) if raw_frontmatter.strip() else {}
    if not isinstance(parsed, dict):
        raise OkfError("concept frontmatter must be a mapping")

    body = "\n".join(lines[closing_index + 1 :])
    if body.startswith("\n"):
        body = body[1:]
    return parsed, body


def dump_frontmatter(frontmatter: dict[str, Any]) -> str:
    return yaml.safe_dump(frontmatter, sort_keys=False, allow_unicode=True).strip()


def serialize_concept(frontmatter: dict[str, Any], body: str) -> str:
    return f"{FRONTMATTER_DELIMITER}\n{dump_frontmatter(frontmatter)}\n{FRONTMATTER_DELIMITER}\n\n{normalize_newlines(body).lstrip()}"


def normalized_content(frontmatter: dict[str, Any], body: str) -> str:
    stable_frontmatter = {key: value for key, value in frontmatter.items() if key != "timestamp"}
    dumped = yaml.safe_dump(stable_frontmatter, sort_keys=True, allow_unicode=True).strip()
    return strip_trailing_space(f"{dumped}\n\n{body}")


def normalized_content_hash(frontmatter: dict[str, Any], body: str) -> str:
    digest = hashlib.sha256(normalized_content(frontmatter, body).encode("utf-8")).hexdigest()
    return f"sha256:{digest}"
