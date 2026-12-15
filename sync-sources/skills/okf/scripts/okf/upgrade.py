"""Vendoring okf into a bundle's .okf/scripts and comparing versions (OKF-4 D1, D2, D4, D7, D8).

The vendored set is defined once, by vendored_files(); init and upgrade-bundle both write it.
vendor_into() writes only managed files: the vendored set, .okf/README and .okf/VERSION.
It removes package files that are no longer vendored, and never touches __pycache__,
*.pyc or any other file in .okf/scripts/.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import os
import re
import shutil

import okf

VENDORED_SHIMS = ("validate.py", "reindex.py", "okf_common.py", "diff_lint.py")
VERSION_PATH = ".okf/VERSION"
README_PATH = ".okf/README"
SCRIPTS_PATH = ".okf/scripts"
VENDORED_README = """Vendored okf scripts: okf.py, the okf package, and the deprecated v0.1 script
names validate.py, reindex.py, okf_common.py and diff_lint.py as shims (removed in v0.3).
They let this bundle check itself with only Python 3.10+ and PyYAML.
.okf/VERSION names the okf version they came from. Do not edit these files.
Refresh them from an okf skill checkout:

    python3 <okf skill>/scripts/okf.py upgrade-bundle --bundle <this bundle>

Source: https://github.com/eltmon/okf
"""

_VERSION = re.compile(r"^(\d+)\.(\d+)(?:\.(\d+))?(?:(a|b|rc)(\d+))?(?:\.dev(\d+))?$")
_PRE_RANK = {"a": 0, "b": 1, "rc": 2}
_UPGRADE_HINT = "run okf.py upgrade-bundle from the okf skill"


def parse_version(text: str) -> tuple[int, ...] | None:
    """Return a sort key for MAJOR.MINOR[.PATCH][(a|b|rc)N][.devN], or None when text is not one.

    A .devN release with no pre-release sorts before every a/b/rc of the same version.
    """
    match = _VERSION.match(text.strip())
    if match is None:
        return None
    major, minor, patch, pre, pre_num, dev_num = match.groups()
    if pre is not None:
        pre_rank = _PRE_RANK[pre]
    elif dev_num is not None:
        pre_rank = -1
    else:
        pre_rank = 3
    return (
        int(major),
        int(minor),
        int(patch or 0),
        pre_rank,
        int(pre_num or 0),
        0 if dev_num is not None else 1,
        int(dev_num or 0),
    )


def read_vendored_version(bundle: Path) -> str | None:
    """The first line of .okf/VERSION, stripped; None when it is missing, empty or unreadable."""
    try:
        lines = (bundle / VERSION_PATH).read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError):
        return None
    first = lines[0].strip() if lines else ""
    return first or None


def _is_cache(rel: Path) -> bool:
    return "__pycache__" in rel.parts or rel.suffix == ".pyc"


def vendored_files(scripts_dir: Path) -> dict[str, Path]:
    """Map each vendored path (POSIX, relative to .okf/scripts) to its source file, sorted by path.

    The set is okf.py, the v0.1 shims and every file of the okf package except __pycache__ and *.pyc.
    """
    files: dict[str, Path] = {"okf.py": scripts_dir / "okf.py"}
    for name in VENDORED_SHIMS:
        files[name] = scripts_dir / name
    package = scripts_dir / "okf"
    for root, dirs, names in os.walk(package):
        dirs[:] = [d for d in dirs if d != "__pycache__"]
        for name in names:
            source = Path(root) / name
            rel = source.relative_to(scripts_dir)
            if not _is_cache(rel):
                files[rel.as_posix()] = source
    return dict(sorted(files.items()))


def version_warning(bundle: Path, current: str = okf.__version__) -> str | None:
    """The validate warning for an old or unknown .okf/VERSION, without its "warning - " prefix (D8)."""
    if not (bundle / SCRIPTS_PATH).is_dir():
        return None
    if not (bundle / VERSION_PATH).is_file():
        return f".okf/scripts has no .okf/VERSION; {_UPGRADE_HINT}"
    vendored = read_vendored_version(bundle) or ""
    vendored_key = parse_version(vendored)
    if vendored_key is None:
        return f'.okf/VERSION "{vendored}" is not a version; {_UPGRADE_HINT}'
    current_key = parse_version(current)
    if current_key is not None and vendored_key < current_key:
        return f".okf/VERSION is {vendored}, older than okf {current}; {_UPGRADE_HINT}"
    return None


@dataclass(frozen=True)
class VendorResult:
    """Bundle-relative POSIX paths, each prefixed "created ", "updated " or "removed "."""

    changed: tuple[str, ...]


def _write_bytes_if_changed(path: Path, data: bytes, rel: str, changed: list[str]) -> None:
    if path.is_file() and path.read_bytes() == data:
        return
    action = "updated" if path.exists() else "created"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    changed.append(f"{action} {rel}")


def _remove_stale(scripts: Path, vendored: set[str], changed: list[str]) -> None:
    package = scripts / "okf"
    if not package.is_dir():
        return
    for root, dirs, names in os.walk(package, topdown=False):
        current = Path(root)
        if "__pycache__" in current.relative_to(scripts).parts:
            continue
        for name in sorted(names):
            rel = (current / name).relative_to(scripts)
            if _is_cache(rel) or rel.as_posix() in vendored:
                continue
            (current / name).unlink()
            changed.append(f"removed {SCRIPTS_PATH}/{rel.as_posix()}")
        if current != package and not any(current.iterdir()):
            current.rmdir()


def vendor_into(bundle: Path, scripts_dir: Path, version: str = okf.__version__) -> VendorResult:
    """Write the vendored set, .okf/README and .okf/VERSION into bundle; report what changed (D4)."""
    scripts = bundle / SCRIPTS_PATH
    files = vendored_files(scripts_dir)
    changed: list[str] = []
    for rel, source in files.items():
        destination = scripts / rel
        if destination.is_file() and destination.read_bytes() == source.read_bytes():
            continue
        action = "updated" if destination.exists() else "created"
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, destination)
        changed.append(f"{action} {SCRIPTS_PATH}/{rel}")
    _remove_stale(scripts, set(files), changed)
    _write_bytes_if_changed(bundle / README_PATH, VENDORED_README.encode("utf-8"), README_PATH, changed)
    _write_bytes_if_changed(bundle / VERSION_PATH, f"{version}\n".encode("utf-8"), VERSION_PATH, changed)
    return VendorResult(changed=tuple(changed))
