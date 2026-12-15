"""Section IDs, citeable section addresses and inbound references (OKF-14).

Moved verbatim from the okf_common.py additions of OKF-14 (#15) when OKF-1
turned okf_common.py into a shim over this package.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import re

import yaml

from okf.frontmatter import OkfError, normalize_newlines, read_text
from okf.model import RESERVED_FILENAMES, ConceptDocument, parse_concept


# Moved verbatim from publish_markdown.py lines 15, 17, 18, 38-39 and 99-101.
FENCE_OPEN = re.compile(r"^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)")
HEADING = re.compile(r"^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$")
HEADING_CLOSE = re.compile(r"(?:^|[ \t]+)#+$")
SECTION_ATTRIBUTE = re.compile(r"(?:^|[ \t]+)\{#([^\s{}]*)\}$")
SECTION_ID = re.compile(r"^(?!fn-|fnref-)[a-z][a-z0-9-]*$")


def slugify(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")


def closes_fence(line: str, fence: str) -> bool:
    stripped = line.strip()
    return len(stripped) >= len(fence) and set(stripped) == {fence[0]} and len(line) - len(line.lstrip(" ")) <= 3


def is_valid_section_id(value: str) -> bool:
    return SECTION_ID.match(value) is not None


def parse_heading_text(raw: str) -> tuple[str, str | None, str | None]:
    """Return (display text, section ID or None, invalid attribute content or None) for heading text."""
    text = HEADING_CLOSE.sub("", raw).strip()
    match = SECTION_ATTRIBUTE.search(text)
    if match is None:
        return text, None, None
    candidate = match.group(1)
    if not is_valid_section_id(candidate):
        return text, None, candidate
    return HEADING_CLOSE.sub("", text[: match.start()]).strip(), candidate, None


@dataclass(frozen=True)
class Section:
    level: int  # 1-6
    text: str  # display text, attribute block removed
    section_id: str | None  # valid explicit ID, else None
    invalid_id: str | None  # attribute content that failed the grammar, else None
    line: int  # 1-based body line of the heading
    end_line: int  # 1-based last body line of the section, inclusive


def body_sections(body: str) -> list[Section]:
    """Return every top-level ATX heading of ``body`` as a Section, in order."""
    lines = normalize_newlines(body).split("\n")
    headings: list[tuple[int, int, str, str | None, str | None]] = []
    fence: str | None = None
    for number, line in enumerate(lines, start=1):
        if fence is not None:
            if closes_fence(line, fence):
                fence = None
            continue
        fence_match = FENCE_OPEN.match(line)
        if fence_match:
            fence = fence_match.group(1)
            continue
        heading_match = HEADING.match(line)
        if heading_match:
            text, section_id, invalid_id = parse_heading_text(heading_match.group(2) or "")
            headings.append((len(heading_match.group(1)), number, text, section_id, invalid_id))

    sections: list[Section] = []
    for index, (level, number, text, section_id, invalid_id) in enumerate(headings):
        end = len(lines)
        for next_level, next_number, *_ in headings[index + 1 :]:
            if next_level <= level:
                end = next_number - 1
                break
        while end > number and not lines[end - 1].strip():
            end -= 1
        sections.append(Section(level, text, section_id, invalid_id, number, end))
    return sections


def section_text(body: str, section: Section) -> str:
    lines = normalize_newlines(body).split("\n")
    return "\n".join(lines[section.line - 1 : section.end_line]) + "\n"


ADDRESS_SEGMENT = re.compile(r"^[^\s#/\\]+$")


def parse_address(address: str) -> tuple[str, str | None] | None:
    """Split ``concept-id`` or ``concept-id#section-id``; return None when malformed."""
    concept_id, hash_sign, section_id = address.partition("#")
    segments = concept_id.split("/")
    if not concept_id or concept_id.endswith(".md"):
        return None
    if any(not ADDRESS_SEGMENT.match(s) or s in (".", "..") or s.startswith(".") for s in segments):
        return None
    if hash_sign and not is_valid_section_id(section_id):
        return None
    return concept_id, (section_id if hash_sign else None)


@dataclass(frozen=True)
class AddressResolution:
    status: str  # "ok" | "malformed" | "concept-missing" | "section-missing"
    concept_id: str  # "" when malformed
    section_id: str | None
    reason: str  # "" when ok
    concept: ConceptDocument | None  # set when the concept parsed
    section: Section | None  # set when ok and a section was asked for


def resolve_address(bundle_root: Path, address: str) -> AddressResolution:
    """Resolve ``address`` against the bundle at ``bundle_root``."""
    parsed = parse_address(address)
    if parsed is None:
        return AddressResolution(
            "malformed",
            "",
            None,
            "the address is malformed; use concept-id or concept-id#section-id",
            None,
            None,
        )
    concept_id, section_id = parsed
    path = bundle_root / f"{concept_id}.md"
    if f"{concept_id.rsplit('/', 1)[-1]}.md" in RESERVED_FILENAMES or not path.is_file():
        return AddressResolution(
            "concept-missing", concept_id, section_id, f"concept {concept_id} does not exist", None, None
        )
    try:
        concept = parse_concept(path, bundle_root)
    except (OkfError, yaml.YAMLError, UnicodeDecodeError):
        return AddressResolution(
            "concept-missing", concept_id, section_id, f"concept {concept_id} does not parse", None, None
        )
    if section_id is None:
        return AddressResolution("ok", concept_id, None, "", concept, None)
    sections = body_sections(concept.body)
    for section in sections:
        if section.section_id == section_id:
            return AddressResolution("ok", concept_id, section_id, "", concept, section)
    reason = f"concept {concept_id} has no section ID {section_id}"
    for section in sections:
        if section.section_id is None and slugify(section.text) == section_id:
            reason += f'; heading "{section.text}" could take {{#{section_id}}}'
            break
    return AddressResolution("section-missing", concept_id, section_id, reason, concept, None)


INBOUND_FILE = "references/inbound.yaml"
INBOUND_VERSION = "0.1"
INBOUND_KEYS = {"okf_inbound_version", "documents"}
INBOUND_DOCUMENT_KEYS = {"title", "url", "visibility", "cites"}


@dataclass(frozen=True)
class InboundDocument:
    title: str
    url: str  # "" when absent
    visibility: str  # "public" | "private"
    cites: tuple[str, ...]


def load_inbound(bundle_root: Path) -> tuple[tuple[InboundDocument, ...], list[str]]:
    """Return (documents, errors). An absent file gives ((), []). Any error gives ((), errors)."""
    path = bundle_root / INBOUND_FILE
    if not path.is_file():
        return (), []
    try:
        data = yaml.safe_load(read_text(path))
    except (yaml.YAMLError, UnicodeDecodeError):
        return (), ["does not parse as YAML"]
    if not isinstance(data, dict):
        return (), ["top level must be a mapping"]

    errors = [f"unknown key {key}" for key in sorted(str(key) for key in data if key not in INBOUND_KEYS)]
    if data.get("okf_inbound_version") != INBOUND_VERSION:
        errors.append(f'okf_inbound_version must be the string "{INBOUND_VERSION}"')
    entries = data.get("documents")
    if not isinstance(entries, list):
        errors.append("documents must be a list")
        entries = []

    documents: list[InboundDocument] = []
    for index, entry in enumerate(entries):
        where = f"documents[{index}]"
        if not isinstance(entry, dict):
            errors.append(f"{where} must be a mapping")
            continue
        errors.extend(
            f"{where} has unknown key {key}"
            for key in sorted(str(key) for key in entry if key not in INBOUND_DOCUMENT_KEYS)
        )
        title = entry.get("title")
        if not isinstance(title, str) or not title:
            errors.append(f"{where}.title must be a non-empty string")
        url = entry.get("url", "")
        if not isinstance(url, str):
            errors.append(f"{where}.url must be a string")
        visibility = entry.get("visibility", "private")
        if visibility not in ("public", "private"):
            errors.append(f"{where}.visibility must be public or private")
        cites = entry.get("cites")
        if not isinstance(cites, list) or not cites or not all(isinstance(cite, str) for cite in cites):
            errors.append(f"{where}.cites must be a non-empty list of strings")
        if not errors:
            documents.append(InboundDocument(title, url, visibility, tuple(cites)))
    if errors:
        return (), errors
    return tuple(documents), []
