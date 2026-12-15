"""Bundle resolution for okf.py (PRD §4.5).

Order: a non-empty --bundle flag; else a non-empty $OKF_BUNDLE; else the first
.okf.yml found in the current directory and its ancestors, up to and including
the first directory that contains .git (only the current directory when no
ancestor has .git); else the current directory. Relative flag and env values
resolve against the current directory. A pointer's `bundle:` resolves against
the pointer's own directory. An unusable pointer is recorded as an error and
resolution falls through to the current directory.
"""

from __future__ import annotations

from dataclasses import dataclass
import os
from pathlib import Path
from typing import Mapping

import yaml

ENV_VAR = "OKF_BUNDLE"
POINTER = ".okf.yml"


@dataclass(frozen=True)
class Resolution:
    bundle: Path
    source: str
    pointer: Path | None
    exists: bool
    errors: tuple[str, ...]


def _resolution(bundle: Path, source: str, pointer: Path | None = None, errors: tuple[str, ...] = ()) -> Resolution:
    resolved = bundle.resolve()
    return Resolution(bundle=resolved, source=source, pointer=pointer, exists=resolved.is_dir(), errors=errors)


def _pointer_candidates(cwd: Path) -> list[Path]:
    chain = [cwd, *cwd.parents]
    for index, directory in enumerate(chain):
        if (directory / ".git").exists():
            return [path / POINTER for path in chain[: index + 1]]
    return [cwd / POINTER]


def _read_pointer(pointer: Path) -> tuple[Path | None, str | None]:
    try:
        data = yaml.safe_load(pointer.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, yaml.YAMLError) as error:
        return None, f"{POINTER} at {pointer}: does not parse: {' '.join(str(error).split())}"
    if not isinstance(data, dict):
        return None, f"{POINTER} at {pointer}: must be a mapping"
    bundle = data.get("bundle")
    if not isinstance(bundle, str) or not bundle:
        return None, f"{POINTER} at {pointer}: bundle must be a non-empty string"
    return pointer.parent / bundle, None


def resolve_bundle(
    flag: str | None,
    *,
    cwd: Path | None = None,
    environ: Mapping[str, str] | None = None,
) -> Resolution:
    base = (cwd if cwd is not None else Path.cwd()).resolve()
    env = os.environ if environ is None else environ
    if flag:
        return _resolution(base / flag, "flag")
    env_value = env.get(ENV_VAR)
    if env_value:
        return _resolution(base / env_value, "env")
    errors: list[str] = []
    for pointer in _pointer_candidates(base):
        if not pointer.is_file():
            continue
        target, error = _read_pointer(pointer)
        if target is not None:
            return _resolution(target, "okf.yml", pointer=pointer)
        errors.append(error or "")
        break
    return _resolution(base, "cwd", errors=tuple(errors))
