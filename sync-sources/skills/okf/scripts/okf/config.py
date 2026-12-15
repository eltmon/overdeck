"""Bundle config: the optional <bundle>/.okf/config.yml file.

load_config never raises. Problems are returned in BundleConfig.errors.
Keys other than `ignore` stay in `data` for later commands.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

CONFIG_PATH = ".okf/config.yml"


@dataclass(frozen=True)
class BundleConfig:
    path: Path | None
    data: dict[str, Any]
    ignore: tuple[str, ...]
    errors: tuple[str, ...]


def load_config(bundle_root: Path) -> BundleConfig:
    path = bundle_root / CONFIG_PATH
    if not path.is_file():
        return BundleConfig(path=None, data={}, ignore=(), errors=())
    try:
        parsed = yaml.safe_load(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, yaml.YAMLError) as error:
        problem = " ".join(str(error).split())
        return BundleConfig(path=path, data={}, ignore=(), errors=(f"{CONFIG_PATH} does not parse: {problem}",))
    if parsed is None:
        parsed = {}
    if not isinstance(parsed, dict):
        return BundleConfig(path=path, data={}, ignore=(), errors=(f"{CONFIG_PATH} must be a mapping",))

    ignore: tuple[str, ...] = ()
    errors: list[str] = []
    raw_ignore = parsed.get("ignore")
    if raw_ignore is not None:
        if isinstance(raw_ignore, list) and all(isinstance(item, str) for item in raw_ignore):
            ignore = tuple(raw_ignore)
        else:
            errors.append(f"{CONFIG_PATH} ignore must be a list of strings")
    return BundleConfig(path=path, data=parsed, ignore=ignore, errors=tuple(errors))
