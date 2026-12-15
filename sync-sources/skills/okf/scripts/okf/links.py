"""Markdown link extraction and resolution to concept IDs."""

from __future__ import annotations

from pathlib import Path, PurePosixPath
import re

from okf.frontmatter import normalize_newlines
from okf.model import RESERVED_FILENAMES

LINK_PATTERN = re.compile(r"(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)")


def _body_without_fenced_code(body: str) -> str:
    output: list[str] = []
    in_fence = False
    for line in normalize_newlines(body).split("\n"):
        if line.startswith("```") or line.startswith("~~~"):
            in_fence = not in_fence
            output.append("")
            continue
        output.append("" if in_fence else line)
    return "\n".join(output)


def markdown_links(body: str) -> list[str]:
    searchable = _body_without_fenced_code(body)
    return [match.group(1).split("#", 1)[0] for match in LINK_PATTERN.finditer(searchable)]


def _is_external_link(target: str) -> bool:
    lowered = target.lower()
    return (
        lowered.startswith("http://")
        or lowered.startswith("https://")
        or lowered.startswith("mailto:")
        or lowered.startswith("tel:")
        or target.startswith("#")
        or target == ""
    )


def resolve_concept_link(source_path: Path, target: str, bundle_root: Path) -> str | None:
    clean_target = target.split("#", 1)[0]
    if _is_external_link(clean_target):
        return None

    if clean_target.startswith("/"):
        candidate = PurePosixPath(clean_target[1:])
    else:
        source_relative = source_path.relative_to(bundle_root)
        candidate = PurePosixPath(source_relative.parent.as_posix()) / clean_target

    normalized_parts: list[str] = []
    for part in candidate.parts:
        if part in ("", "."):
            continue
        if part == "..":
            if normalized_parts:
                normalized_parts.pop()
            continue
        normalized_parts.append(part)

    normalized = PurePosixPath(*normalized_parts)
    if normalized.suffix != ".md":
        return None
    if normalized.name in RESERVED_FILENAMES:
        return None
    return normalized.with_suffix("").as_posix()


def resolved_concept_links(source_path: Path, body: str, bundle_root: Path) -> list[str]:
    return [
        concept_id
        for concept_id in (resolve_concept_link(source_path, link, bundle_root) for link in markdown_links(body))
        if concept_id is not None
    ]
