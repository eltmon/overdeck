"""Diagram assets: manifest, observation file, embedding finder and lint codes (PRD OKF-13 WI-4, WI-5).

Mirrors Overdeck's `/wiki artifact` conventions (D11, D12, fact 17) read-only:
okf never writes a manifest, an observation file or a diagram asset.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import posixpath
import re
import urllib.parse

import yaml

from okf.findings import LINT, Finding
from okf.frontmatter import normalize_newlines
from okf.index import is_source
from okf.walk import BundleWalk

MANIFEST_NAME = "diagrams.yaml"
LIVE_FILE = "raw/artifacts/live.yaml"
STATUSES = ("current", "superseded")

MARKER = re.compile(r"^<!-- diagram: ([A-Za-z0-9._-]+) -->$")
CAPTION = re.compile(r"^\*Figure:.*Source: \[.+\]\(.+\), version (.+)\.\*$")
IMAGE = re.compile(r'!\[([^\]]*)\]\(([^\s)]+)(?:\s+"[^"]*")?\)')
FENCE = re.compile(r"^\s*```")
MERMAID_OPEN = re.compile(r"^\s*```\s*mermaid\s*$")
INLINE_CODE = re.compile(r"(`+)[^`]*?\1")  # matches are blanked with spaces before the image search

_ID_PATTERN = re.compile(r"^[A-Za-z0-9._-]+$")
_SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")


@dataclass(frozen=True)
class DiagramEntry:
    id: str
    file: str
    data: str | None
    status: str
    source_slug: str
    source_version: str  # str() of the YAML value (D13)
    alt: str


@dataclass(frozen=True)
class Embedding:
    page: str  # bundle-relative path of the page (.md)
    line: int  # 1-based line of the image or the marker, in the whole file
    form: str  # "image" or "fence"
    alt: str  # image alt text, stripped; "" for a fence
    target: str  # bundle-relative path of the image file; "" for a fence
    id: str | None  # marker id (fence only)
    caption_version: str | None  # None when there is no cited caption


def assets_dir(bundle_root: Path) -> str:
    return "wiki/assets" if (bundle_root / "wiki").is_dir() else "assets"


def gallery_page(bundle_root: Path) -> str:
    return "wiki/diagrams.md" if (bundle_root / "wiki").is_dir() else "diagrams.md"


def manifest_path(bundle_root: Path) -> str:
    return f"{assets_dir(bundle_root)}/{MANIFEST_NAME}"


def _load_yaml(path: Path) -> tuple[object | None, str | None]:
    try:
        return yaml.safe_load(path.read_text(encoding="utf-8")), None
    except (OSError, UnicodeDecodeError, yaml.YAMLError) as error:
        return None, f"does not parse: {' '.join(str(error).split())}"


def load_manifest(bundle_root: Path) -> tuple[list[DiagramEntry] | None, list[str]]:
    """Load <assets>/diagrams.yaml (glossary). None when absent or a top-level problem."""
    path = bundle_root / manifest_path(bundle_root)
    if not path.is_file():
        return None, []

    raw, parse_error = _load_yaml(path)
    if parse_error is not None:
        return None, [parse_error]
    if not isinstance(raw, dict):
        return None, ["must be a mapping"]

    version = raw.get("version")
    if isinstance(version, bool) or not isinstance(version, int) or version != 1:
        return None, ["version must be the integer 1"]

    diagrams_raw = raw.get("diagrams")
    if not isinstance(diagrams_raw, list):
        return None, ["diagrams must be a list"]

    problems: list[str] = []
    entries: list[DiagramEntry] = []
    seen_ids: set[str] = set()

    for index, item in enumerate(diagrams_raw):
        if not isinstance(item, dict):
            problems.append(f"diagrams[{index}] must be a mapping")
            continue

        entry_id = item.get("id")
        if not isinstance(entry_id, str) or not _ID_PATTERN.match(entry_id):
            problems.append(f"diagrams[{index}].id must be a string matching {_ID_PATTERN.pattern}")
            continue
        if entry_id in seen_ids:
            problems.append(f"diagrams[{index}].id {entry_id} is already used")
            continue

        entry_problems: list[str] = []
        file_value = item.get("file")
        if not isinstance(file_value, str) or not file_value:
            entry_problems.append(f"diagrams[{index}].file must be a non-empty string")
        data_value = item.get("data")
        if data_value is not None and not isinstance(data_value, str):
            entry_problems.append(f"diagrams[{index}].data must be a string")
        status_value = item.get("status")
        if status_value not in STATUSES:
            entry_problems.append(f"diagrams[{index}].status must be one of {STATUSES}")
        source_slug = item.get("source_slug")
        if not isinstance(source_slug, str) or not source_slug:
            entry_problems.append(f"diagrams[{index}].source_slug must be a non-empty string")
        source_version = item.get("source_version")
        if isinstance(source_version, bool) or not isinstance(source_version, (str, int)):
            entry_problems.append(f"diagrams[{index}].source_version must be a string or integer")
        alt_value = item.get("alt")
        if alt_value is not None and not isinstance(alt_value, str):
            entry_problems.append(f"diagrams[{index}].alt must be a string")

        if entry_problems:
            problems.extend(entry_problems)
            continue

        seen_ids.add(entry_id)
        entries.append(
            DiagramEntry(
                id=entry_id,
                file=file_value,
                data=data_value,
                status=status_value,
                source_slug=source_slug,
                source_version=str(source_version),
                alt=alt_value or "",
            )
        )

    return entries, problems


def load_live(bundle_root: Path) -> tuple[dict[str, str] | None, list[str]]:
    """Load raw/artifacts/live.yaml (glossary). None when absent or a top-level problem."""
    path = bundle_root / LIVE_FILE
    if not path.is_file():
        return None, []

    raw, parse_error = _load_yaml(path)
    if parse_error is not None:
        return None, [parse_error]
    if not isinstance(raw, dict):
        return None, ["must be a mapping"]

    artifacts = raw.get("artifacts")
    if not isinstance(artifacts, dict):
        return None, ["artifacts must be a mapping"]

    problems: list[str] = []
    versions: dict[str, str] = {}
    for slug, entry in artifacts.items():
        if not isinstance(entry, dict):
            problems.append(f"artifacts.{slug} must be a mapping")
            continue
        version = entry.get("version")
        if isinstance(version, bool) or not isinstance(version, (str, int)):
            problems.append(f"artifacts.{slug}.version must be a string or integer")
            continue
        versions[str(slug)] = str(version)

    return versions, problems


def resolve_href(page: str, href: str) -> str | None:
    """Port of Overdeck's resolveWikiHref (fact 16): a bundle-relative path, or None."""
    if href == "" or _SCHEME.match(href) or href.startswith("/") or href.startswith("#"):
        return None

    cut = re.split(r"[#?]", href, maxsplit=1)[0]
    decoded = urllib.parse.unquote(cut)
    if decoded == "" or decoded.endswith("/"):
        return None

    page_dir = posixpath.dirname(page)
    parts = page_dir.split("/") if page_dir else []
    for part in decoded.split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            if not parts:
                return None
            parts.pop()
            continue
        parts.append(part)
    return "/".join(parts)


def _blank_inline_code(line: str) -> str:
    return INLINE_CODE.sub(lambda match: " " * len(match.group(0)), line)


def page_embeddings(page: str, text: str, assets: str) -> list[Embedding]:
    """Port of Overdeck's pageEmbeddings (fact 17): image and fence embeddings, in line order."""
    lines = normalize_newlines(text).split("\n")
    count = len(lines)
    embeddings: list[Embedding] = []
    diagrams_prefix = f"{assets}/diagrams/"
    in_fence = False
    index = 0

    while index < count:
        line = lines[index]
        if in_fence:
            if FENCE.match(line):
                in_fence = False
            index += 1
            continue

        marker_match = MARKER.match(line)
        if marker_match is not None and index + 1 < count and MERMAID_OPEN.match(lines[index + 1]):
            close_index = next(
                (probe for probe in range(index + 2, count) if FENCE.match(lines[probe])),
                None,
            )
            if close_index is None:
                index += 1
                continue
            caption_line = lines[close_index + 1] if close_index + 1 < count else ""
            caption_match = CAPTION.match(caption_line)
            embeddings.append(
                Embedding(
                    page=page,
                    line=index + 1,
                    form="fence",
                    alt="",
                    target="",
                    id=marker_match.group(1),
                    caption_version=caption_match.group(1) if caption_match else None,
                )
            )
            index = close_index + 1
            continue

        if FENCE.match(line):
            in_fence = True
            index += 1
            continue

        searchable = _blank_inline_code(line)
        for image_match in IMAGE.finditer(searchable):
            target = resolve_href(page, image_match.group(2))
            if target is None or not target.startswith(diagrams_prefix):
                continue
            caption_line = lines[index + 1] if index + 1 < count else ""
            caption_match = CAPTION.match(caption_line)
            embeddings.append(
                Embedding(
                    page=page,
                    line=index + 1,
                    form="image",
                    alt=image_match.group(1).strip(),
                    target=target,
                    id=None,
                    caption_version=caption_match.group(1) if caption_match else None,
                )
            )
        index += 1

    return embeddings


def _relative(root: Path, path: Path) -> str:
    return path.relative_to(root).as_posix()


def diagram_findings(walk: BundleWalk) -> list[Finding]:
    """L_DIAGRAM_* findings (WI-5): manifest/live schema, missing files, unused, alt text, captions, staleness."""
    root = walk.root
    entries, manifest_problems = load_manifest(root)
    manifest_rel = manifest_path(root)

    if entries is None and not manifest_problems:
        return []  # D11: no manifest, nothing to check

    findings: list[Finding] = [
        Finding(LINT, "L_DIAGRAM_MANIFEST_INVALID", manifest_rel, problem) for problem in manifest_problems
    ]
    if entries is None:
        return findings  # top-level manifest problem; raw/artifacts/live.yaml is not read (D11)

    live, live_problems = load_live(root)
    findings += [Finding(LINT, "L_DIAGRAM_MANIFEST_INVALID", LIVE_FILE, problem) for problem in live_problems]

    assets = assets_dir(root)
    gallery = gallery_page(root)

    embeddings: list[Embedding] = []
    for concept in walk.concepts:
        if is_source(concept.frontmatter):
            continue
        relative = _relative(root, concept.path)
        if relative == gallery:
            continue
        try:
            text = concept.path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        embeddings.extend(page_embeddings(relative, text, assets))

    current = [entry for entry in entries if entry.status == "current"]
    entries_by_id = {entry.id: entry for entry in entries}
    image_targets_used = {embedding.target for embedding in embeddings if embedding.form == "image"}
    fence_ids_used = {embedding.id for embedding in embeddings if embedding.form == "fence" and embedding.id is not None}

    for entry in current:
        for field in ("file", "data"):
            name = getattr(entry, field)
            if name and not (root / assets / name).is_file():
                findings.append(
                    Finding(LINT, "L_DIAGRAM_FILE_MISSING", manifest_rel, f"diagram {entry.id}: file {name} does not exist")
                )

        target_path = f"{assets}/{entry.file}"
        if target_path not in image_targets_used and entry.id not in fence_ids_used:
            findings.append(
                Finding(
                    LINT,
                    "L_DIAGRAM_UNUSED",
                    manifest_rel,
                    f"diagram {entry.id} is not embedded on any page; embed it or set status: superseded",
                )
            )

    for embedding in embeddings:
        if embedding.form == "image" and embedding.alt == "":
            findings.append(
                Finding(LINT, "L_DIAGRAM_NO_ALT", embedding.page, f"line {embedding.line}: diagram image has no alt text")
            )
        elif embedding.form == "fence" and embedding.id is not None:
            manifest_entry = entries_by_id.get(embedding.id)
            if manifest_entry is not None and manifest_entry.alt.strip() == "":
                findings.append(
                    Finding(
                        LINT,
                        "L_DIAGRAM_NO_ALT",
                        embedding.page,
                        f"line {embedding.line}: diagram {embedding.id} has no alt text in {manifest_rel}",
                    )
                )

        if embedding.caption_version is None:
            where = "after the closing fence" if embedding.form == "fence" else "on the next line"
            findings.append(
                Finding(
                    LINT,
                    "L_DIAGRAM_NO_CAPTION",
                    embedding.page,
                    f"line {embedding.line}: diagram has no cited caption; add *Figure: <caption>. Source: "
                    f"[<title>](<url>), version <v>.* {where}",
                )
            )

    if live is not None:
        for entry in current:
            observed = live.get(entry.source_slug)
            if observed is not None and observed != entry.source_version:
                findings.append(
                    Finding(
                        LINT,
                        "L_DIAGRAM_STALE",
                        manifest_rel,
                        f"diagram {entry.id} shows {entry.source_slug} version {entry.source_version}; the live "
                        f"version is {observed}; refresh it",
                    )
                )

    return findings
