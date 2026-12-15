"""OKF concept documents and concept IDs."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path
import re
from typing import Any

from okf.frontmatter import OkfError, read_text, split_frontmatter

RESERVED_FILENAMES = {"index.md", "log.md"}


@dataclass(frozen=True)
class ConceptDocument:
    path: Path
    concept_id: str
    frontmatter: dict[str, Any]
    body: str


def concept_id_for_path(path: Path, bundle_root: Path | None = None) -> str:
    relative = path if bundle_root is None else path.relative_to(bundle_root)
    if relative.name in RESERVED_FILENAMES:
        raise OkfError(f"{relative.as_posix()} is a reserved OKF filename")
    if relative.suffix != ".md":
        raise OkfError(f"{relative.as_posix()} is not a markdown concept")
    return relative.with_suffix("").as_posix()


def parse_concept(path: Path, bundle_root: Path | None = None) -> ConceptDocument:
    frontmatter, body = split_frontmatter(read_text(path))
    return ConceptDocument(
        path=path,
        concept_id=concept_id_for_path(path, bundle_root),
        frontmatter=frontmatter,
        body=body,
    )


# --- OKF v0.2 concept view (PRD §4.7) ---------------------------------------


@dataclass(frozen=True)
class Stamp:
    by: str | None
    at: str | None


@dataclass(frozen=True)
class SourceRef:
    resource: str
    id: str | None = None
    title: str | None = None
    author: str | None = None
    legacy: bool = False


@dataclass(frozen=True)
class Concept:
    concept_id: str
    path: str
    type: str | None
    title: str | None
    description: str | None
    tags: tuple[str, ...]
    resource: str | None
    sources: tuple[SourceRef, ...]
    generated: Stamp | None
    verified: tuple[Stamp, ...]
    status: str
    stale_after: str | None
    contested: tuple[dict[str, Any], ...]
    trust_tier: str
    frontmatter: dict[str, Any]
    body: str


CITATIONS_HEADING = re.compile(r"^#{1,6}\s+Citations\s*$", re.IGNORECASE)
ANY_HEADING = re.compile(r"^#{1,6}\s")
CITATION_LINE = re.compile(r"^\s*(?:[-*]\s+)?\[(\d+)\]\s+(.+?)\s*$")
LEADING_LINK = re.compile(r"^\[([^\]]+)\]\(([^)\s]+)\)")


def to_instant(value: Any) -> str | None:
    """Render a YAML instant as a string; a zero-offset datetime ends in Z (PRD D12)."""
    if value is None:
        return None
    if isinstance(value, datetime):
        offset = value.utcoffset()
        if offset is not None and offset == timedelta(0):
            micro = f".{value.microsecond:06d}" if value.microsecond else ""
            return value.strftime("%Y-%m-%dT%H:%M:%S") + micro + "Z"
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, str):
        return value
    return str(value)


def _optional_str(value: Any) -> str | None:
    return None if value is None else str(value)


def _stamp(entry: dict[str, Any]) -> Stamp:
    return Stamp(by=_optional_str(entry.get("by")), at=to_instant(entry.get("at")))


def _verified_entries(value: Any) -> list[dict[str, Any]]:
    if isinstance(value, dict):
        return [value]
    if isinstance(value, list):
        return [entry for entry in value if isinstance(entry, dict)]
    return []


def trust_tier(frontmatter: dict) -> str:
    entries = _verified_entries(frontmatter.get("verified"))
    if any(isinstance(entry.get("by"), str) and entry["by"].startswith("human:") for entry in entries):
        return "human-reviewed"
    if entries:
        return "machine-confirmed"
    return "unverified"


def _generated(frontmatter: dict[str, Any]) -> Stamp | None:
    value = frontmatter.get("generated")
    timestamp = frontmatter.get("timestamp")
    if isinstance(value, dict):
        at = value.get("at")
        return Stamp(by=_optional_str(value.get("by")), at=to_instant(at if at is not None else timestamp))
    if isinstance(value, str) and value:
        return Stamp(by=value, at=to_instant(timestamp))
    if timestamp is not None:
        return Stamp(by=None, at=to_instant(timestamp))
    return None


def _sources(value: Any) -> tuple[SourceRef, ...]:
    entries = [value] if isinstance(value, dict) else value if isinstance(value, list) else []
    refs: list[SourceRef] = []
    for entry in entries:
        if isinstance(entry, dict):
            resource = entry.get("resource")
            if resource is None or str(resource) == "":
                continue
            refs.append(
                SourceRef(
                    resource=str(resource),
                    id=_optional_str(entry.get("id")),
                    title=_optional_str(entry.get("title")),
                    author=_optional_str(entry.get("author")),
                )
            )
        elif isinstance(entry, str) and entry:
            refs.append(SourceRef(resource=entry))
    return tuple(refs)


def legacy_citations(body: str) -> tuple[SourceRef, ...]:
    """Read an OKF v0.1 body `# Citations` list as sources (PRD D13)."""
    from okf.links import _body_without_fenced_code  # okf.links imports this module

    lines = _body_without_fenced_code(body).split("\n")
    start = next((index for index, line in enumerate(lines) if CITATIONS_HEADING.match(line)), None)
    if start is None:
        return ()
    refs: list[SourceRef] = []
    for line in lines[start + 1 :]:
        if ANY_HEADING.match(line):
            break
        match = CITATION_LINE.match(line)
        if not match:
            continue
        number, rest = match.groups()
        link = LEADING_LINK.match(rest)
        if link:
            refs.append(SourceRef(resource=link.group(2), id=f"c{number}", title=link.group(1), legacy=True))
        else:
            refs.append(SourceRef(resource=rest, id=f"c{number}", legacy=True))
    return tuple(refs)


def _tags(value: Any) -> tuple[str, ...]:
    if value is None:
        return ()
    if isinstance(value, list):
        return tuple(str(item) for item in value)
    return (str(value),)


def _contested(value: Any) -> tuple[dict[str, Any], ...]:
    if isinstance(value, dict):
        return (value,)
    if isinstance(value, list):
        return tuple(entry for entry in value if isinstance(entry, dict))
    return ()


def _status(value: Any) -> str:
    return "stable" if value is None or str(value) == "" else str(value)


def _relative_path(document: ConceptDocument, bundle_root: Path) -> str:
    for root in (bundle_root, bundle_root.resolve()):
        try:
            return document.path.relative_to(root).as_posix()
        except ValueError:
            continue
    return f"{document.concept_id}.md"


def concept_from_document(document: ConceptDocument, bundle_root: Path) -> Concept:
    frontmatter = document.frontmatter
    sources = _sources(frontmatter["sources"]) if "sources" in frontmatter else legacy_citations(document.body)
    return Concept(
        concept_id=document.concept_id,
        path=_relative_path(document, bundle_root),
        type=_optional_str(frontmatter.get("type")),
        title=_optional_str(frontmatter.get("title")),
        description=_optional_str(frontmatter.get("description")),
        tags=_tags(frontmatter.get("tags")),
        resource=_optional_str(frontmatter.get("resource")),
        sources=sources,
        generated=_generated(frontmatter),
        verified=tuple(_stamp(entry) for entry in _verified_entries(frontmatter.get("verified"))),
        status=_status(frontmatter.get("status")),
        stale_after=to_instant(frontmatter.get("stale_after")),
        contested=_contested(frontmatter.get("contested")),
        trust_tier=trust_tier(frontmatter),
        frontmatter=frontmatter,
        body=document.body,
    )
