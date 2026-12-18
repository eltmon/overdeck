"""Bundle walking: the one place that lists an OKF bundle's markdown files.

Ignore rules (PRD D6, D7):
- any bundle-relative path component that starts with "." (the bundle root's
  own name never counts);
- any component named node_modules;
- an explicit `exclude` directory inside the bundle;
- globs from .okf/config.yml `ignore`, matched with fnmatch.fnmatchcase against
  the file's bundle-relative POSIX path and each ancestor directory's path
  (a trailing "/" is stripped; "*" also matches "/").

Directories are pruned during the walk and symlinked directories are not
followed. Per-file problems become WalkError entries; nothing is raised.
"""

from __future__ import annotations

from dataclasses import dataclass
from fnmatch import fnmatchcase
import os
from pathlib import Path
from typing import Sequence

import yaml

from okf.config import load_config
from okf.frontmatter import OkfError, read_text, split_frontmatter
from okf.model import RESERVED_FILENAMES, ConceptDocument


@dataclass(frozen=True)
class WalkError:
    code: str
    path: str
    message: str

    def line(self) -> str:
        return f"ERROR {self.code} {self.path}: {self.message}"


@dataclass(frozen=True)
class BundleWalk:
    root: Path
    concepts: tuple[ConceptDocument, ...]
    index_files: tuple[Path, ...]
    log_files: tuple[Path, ...]
    errors: tuple[WalkError, ...]


def is_ignored(relative: str, ignore_globs: Sequence[str]) -> bool:
    """Return True when a bundle-relative POSIX path is kept out of the walk."""
    parts = relative.split("/")
    if any(part.startswith(".") or part == "node_modules" for part in parts):
        return True
    for raw in ignore_globs:
        pattern = raw.rstrip("/")
        if not pattern:
            continue
        if fnmatchcase(relative, pattern):
            return True
        if any(fnmatchcase("/".join(parts[:end]), pattern) for end in range(1, len(parts))):
            return True
    return False


def _resolve_globs(root: Path, ignore_globs: Sequence[str] | None) -> Sequence[str]:
    return load_config(root).ignore if ignore_globs is None else ignore_globs


def _excluded_dir(root: Path, exclude: Path | None) -> Path | None:
    if exclude is None:
        return None
    candidate = exclude.resolve()
    if candidate != root and root in candidate.parents:
        return candidate
    return None


def _relative(root: Path, path: Path) -> str:
    return path.relative_to(root).as_posix()


def iter_markdown(
    bundle_root: Path,
    *,
    ignore_globs: Sequence[str] | None = None,
    exclude: Path | None = None,
) -> list[Path]:
    """Return every walked .md file (reserved files included), sorted by relative POSIX path."""
    root = bundle_root.resolve()
    globs = _resolve_globs(root, ignore_globs)
    excluded = _excluded_dir(root, exclude)
    found: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        current = Path(dirpath)
        dirnames[:] = [
            name
            for name in dirnames
            if (current / name) != excluded and not is_ignored(_relative(root, current / name), globs)
        ]
        for name in filenames:
            if not name.endswith(".md"):
                continue
            path = current / name
            if is_ignored(_relative(root, path), globs) or not path.is_file():
                continue
            found.append(path)
    return sorted(found, key=lambda path: _relative(root, path))


def iter_concept_paths(bundle_root: Path, *, ignore_globs: Sequence[str] | None = None) -> list[Path]:
    """Return walked concept files (index.md and log.md excluded)."""
    return [
        path
        for path in iter_markdown(bundle_root, ignore_globs=ignore_globs)
        if path.name not in RESERVED_FILENAMES
    ]


def _yaml_message(error: yaml.YAMLError) -> str:
    problem = getattr(error, "problem", None) or "invalid YAML"
    mark = getattr(error, "problem_mark", None)
    where = f" (frontmatter line {mark.line + 1})" if mark is not None else ""
    return f"frontmatter does not parse: {problem}{where}"


def _parse(root: Path, path: Path) -> ConceptDocument | WalkError:
    relative = _relative(root, path)
    try:
        frontmatter, body = split_frontmatter(read_text(path))
    except UnicodeDecodeError as error:
        return WalkError("E_ENCODING", relative, f"file is not valid UTF-8: {error.reason} at byte {error.start}")
    except OkfError as error:
        return WalkError("E_FRONTMATTER_PARSE", relative, str(error))
    except yaml.YAMLError as error:
        return WalkError("E_FRONTMATTER_PARSE", relative, _yaml_message(error))
    except OSError as error:
        return WalkError("E_READ", relative, error.strerror or str(error))
    concept_id = relative[: -len(".md")]
    return ConceptDocument(path=path, concept_id=concept_id, frontmatter=frontmatter, body=body)


def parse_file(bundle_root: Path, path: Path) -> ConceptDocument | WalkError:
    """Parse one concept file; return a WalkError instead of raising (public form of _parse)."""
    return _parse(bundle_root.resolve(), path)


def walk_bundle(
    bundle_root: Path,
    *,
    ignore_globs: Sequence[str] | None = None,
    exclude: Path | None = None,
) -> BundleWalk:
    """Walk and parse a bundle once, collecting per-file errors instead of raising."""
    root = bundle_root.resolve()
    concepts: list[ConceptDocument] = []
    index_files: list[Path] = []
    log_files: list[Path] = []
    errors: list[WalkError] = []
    for path in iter_markdown(root, ignore_globs=ignore_globs, exclude=exclude):
        if path.name == "index.md":
            index_files.append(path)
        elif path.name == "log.md":
            log_files.append(path)
        else:
            parsed = _parse(root, path)
            if isinstance(parsed, WalkError):
                errors.append(parsed)
            else:
                concepts.append(parsed)
    return BundleWalk(
        root=root,
        concepts=tuple(sorted(concepts, key=lambda concept: concept.concept_id)),
        index_files=tuple(index_files),
        log_files=tuple(log_files),
        errors=tuple(sorted(errors, key=lambda error: error.path)),
    )
