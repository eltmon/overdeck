"""Regenerate the marker-delimited listing sections of a bundle's index.md files (PRD D9).

Only the root and directories that directly hold a valid concept get an
index.md. A child directory is listed only when a valid concept exists
beneath it; its description comes from its own index.md. Directories are
processed deepest first, and files that do not parse are returned as errors.
A new index.md for the root's own answers/ or references/ directory starts
from that directory's template heading (PRD OKF-7 WI-2) instead of a bare
"# Index" line.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import re

from okf.reading_path import ORDER_FILE, PATH_BEGIN, PATH_END, load_order, render_section, target_file
from okf.walk import BundleWalk, WalkError, walk_bundle

BEGIN = "<!-- OKF:INDEX:BEGIN -->"
END = "<!-- OKF:INDEX:END -->"
TITLE_LINE = re.compile(r"^#\s+(.+?)\s*$")
PROSE_SKIP_PREFIXES = ("#", "<!--", "* [", "- [")

NO_MARKERS_WARNING = (
    "{path} has no OKF:PATH markers; put <!-- OKF:PATH:BEGIN --> on the line before its first "
    "## part heading and <!-- OKF:PATH:END --> on the line after its last entry to let okf.py "
    "reindex write them"
)
NEW_READING_PATH_TEMPLATE = """---
type: Guide
title: Reading path
description: The order to read this bundle in.
---

# Reading path

Every page is listed once, in reading order. Edit .okf/reading-path.yml and run okf.py reindex to change it.

{section}"""


@dataclass(frozen=True)
class ReindexResult:
    changed: int
    errors: tuple[WalkError, ...]
    path_file: str | None = None  # bundle-relative reading path file written, when it changed
    warnings: tuple[str, ...] = ()  # reading-path warnings, without the "warning - " prefix


def relative_link(from_dir: Path, target: Path) -> str:
    return target.relative_to(from_dir).as_posix() if target.is_relative_to(from_dir) else target.as_posix()


def describe_directory(directory: Path) -> str:
    """Describe a child directory for its parent's listing (PRD §4.9).

    A level-1 heading in directory/index.md other than `Index` wins; then the
    first prose line; then `Subdirectory`.
    """
    try:
        text = (directory / "index.md").read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return "Subdirectory"
    lines = text.replace("\r\n", "\n").split("\n")
    if lines and lines[0] == "---":
        closing = next((index for index in range(1, len(lines)) if lines[index] == "---"), None)
        if closing is not None:
            lines = lines[closing + 1 :]
    title = next((match.group(1) for match in map(TITLE_LINE.match, lines) if match), None)
    if title is not None and title.lower() != "index":
        return title
    for line in lines:
        stripped = line.strip()
        if stripped and not stripped.startswith(PROSE_SKIP_PREFIXES):
            return stripped
    return "Subdirectory"


def listing_for_directory(bundle_root: Path, directory: Path, walk: BundleWalk | None = None) -> str:
    root = bundle_root.resolve()
    directory = directory.resolve()
    if walk is None:
        walk = walk_bundle(root)
    lines: list[str] = []
    child_dirs = sorted(
        {
            concept.path.parent.relative_to(directory).parts[0]
            for concept in walk.concepts
            if directory in concept.path.parents and concept.path.parent != directory
        }
    )
    for name in child_dirs:
        lines.append(f"* [{name}/]({name}/) - {describe_directory(directory / name)}")

    for concept in sorted((c for c in walk.concepts if c.path.parent == directory), key=lambda c: c.path.name):
        title = str(concept.frontmatter.get("title") or concept.concept_id.rsplit("/", 1)[-1])
        description = str(concept.frontmatter.get("description") or "")
        suffix = f" - {description}" if description else ""
        lines.append(f"* [{title}]({concept.path.name}){suffix}")

    return "\n".join(lines) + ("\n" if lines else "")


def replace_marked_section(existing: str, generated: str) -> str:
    if BEGIN in existing and END in existing:
        before, rest = existing.split(BEGIN, 1)
        _old, after = rest.split(END, 1)
        return f"{before}{BEGIN}\n{generated}{END}{after}"
    if existing and not existing.endswith("\n"):
        existing += "\n"
    return f"{existing}{BEGIN}\n{generated}{END}\n"


NEW_INDEX_HEADERS = {
    "answers": (
        "# Answers\n\n"
        "Answers filed back from questions: one `type: Answer` page each, citing the concepts it used.\n\n"
    ),
    "references": (
        "# References\n\n"
        "Captured sources: one verbatim `type: Source` page per article, paper, transcript or URL. "
        "Concepts cite them in `sources`. Never edit a captured source.\n\n"
    ),
}
DEFAULT_INDEX_HEADER = "# Index\n\n"


def new_index_header(bundle_root: Path, directory: Path) -> str:
    """The text a new index.md starts with: the template heading for root answers/ and references/ (PRD OKF-7 D8-D10)."""
    root = bundle_root.resolve()
    directory = directory.resolve()
    if directory.parent == root:
        return NEW_INDEX_HEADERS.get(directory.name, DEFAULT_INDEX_HEADER)
    return DEFAULT_INDEX_HEADER


def reindex_directory(bundle_root: Path, directory: Path, walk: BundleWalk | None = None) -> bool:
    index_path = directory / "index.md"
    existing = index_path.read_text(encoding="utf-8") if index_path.exists() else new_index_header(bundle_root, directory)
    generated = listing_for_directory(bundle_root, directory, walk)
    updated = replace_marked_section(existing, generated)
    if updated != existing:
        index_path.write_text(updated, encoding="utf-8")
        return True
    return False


def directories_to_index(bundle_root: Path, walk: BundleWalk | None = None) -> list[Path]:
    """Return the root plus every directory that directly holds a valid concept, deepest first."""
    root = bundle_root.resolve()
    if walk is None:
        walk = walk_bundle(root)
    directories = {root} | {concept.path.parent for concept in walk.concepts}
    return sorted(directories, key=lambda path: (-len(path.parts), path.as_posix()))


def write_reading_path(root: Path, walk: BundleWalk) -> tuple[str | None, list[str]]:
    """Write the reading path between the PATH markers when .okf/reading-path.yml exists (D4-D6)."""
    parts, problems = load_order(root)
    if parts is None:
        if not problems:
            return None, []
        return None, [f"reading path not written: {ORDER_FILE} {problem}" for problem in problems]

    toc_rel = target_file(root)
    concepts = {concept.concept_id: concept for concept in walk.concepts}
    section, warnings = render_section(toc_rel, parts, concepts)
    block = f"{PATH_BEGIN}\n{section}{PATH_END}"
    toc_path = root / toc_rel

    if not toc_path.exists():
        toc_path.parent.mkdir(parents=True, exist_ok=True)
        toc_path.write_text(NEW_READING_PATH_TEMPLATE.format(section=block) + "\n", encoding="utf-8")
        return toc_rel, warnings

    existing = toc_path.read_text(encoding="utf-8")
    if PATH_BEGIN in existing and PATH_END in existing:
        before, rest = existing.split(PATH_BEGIN, 1)
        _old, after = rest.split(PATH_END, 1)
        updated = f"{before}{block}{after}"
        if updated == existing:
            return None, warnings
        toc_path.write_text(updated, encoding="utf-8")
        return toc_rel, warnings

    return None, [*warnings, NO_MARKERS_WARNING.format(path=toc_rel)]


def reindex_bundle(bundle_root: Path) -> ReindexResult:
    """Regenerate every index.md listing in the bundle; files that do not parse become errors."""
    root = bundle_root.resolve()
    walk = walk_bundle(root)
    toc_existed = (root / target_file(root)).is_file()
    path_file, warnings = write_reading_path(root, walk)
    if path_file is not None and not toc_existed:
        walk = walk_bundle(root)
    changed = 0
    for directory in directories_to_index(root, walk):
        changed += 1 if reindex_directory(root, directory, walk) else 0
    return ReindexResult(changed=changed, errors=walk.errors, path_file=path_file, warnings=tuple(warnings))
