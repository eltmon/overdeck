"""okf.py upgrade-bundle: refresh the bundle's vendored okf scripts (OKF-4 D2, D4, D5)."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

import okf
from okf.cli import resolve_or_report
from okf.doctor import skill_dir
from okf.findings import command_error
from okf.upgrade import SCRIPTS_PATH, VERSION_PATH, parse_version, read_vendored_version, vendor_into

NAME = "upgrade-bundle"
HELP = "refresh the bundle's vendored okf scripts"
DESCRIPTION = (
    "Copy okf.py, the okf package and the v0.1 shims validate.py, reindex.py, okf_common.py and "
    "diff_lint.py into .okf/scripts, remove package files this okf no longer has, and write "
    ".okf/README and .okf/VERSION. Other files are left alone, and index files are not regenerated. "
    "It refuses a .okf/VERSION newer than this okf, and changes nothing when run from the bundle's own vendored copy."
)


def add_arguments(parser: argparse.ArgumentParser) -> None:
    return None


def _error_path(bundle: Path, filename: object) -> str:
    if not filename:
        return SCRIPTS_PATH
    path = Path(str(filename))
    try:
        return path.resolve().relative_to(bundle.resolve()).as_posix()
    except ValueError:
        return str(path)


def run(args: argparse.Namespace) -> int:
    resolution = resolve_or_report(args)
    if resolution is None:
        return 2
    bundle = resolution.bundle
    version = okf.__version__
    if skill_dir().resolve() == (bundle / SCRIPTS_PATH).resolve():
        print(
            f"ok - running from this bundle's vendored copy (okf {version}); "
            "run upgrade-bundle from the okf skill checkout to upgrade"
        )
        return 0
    vendored = read_vendored_version(bundle)
    vendored_key = parse_version(vendored) if vendored is not None else None
    current_key = parse_version(version)
    if vendored_key is not None and current_key is not None and vendored_key > current_key:
        message = (
            f"bundle scripts are okf {vendored}, newer than this okf {version}; "
            f"upgrade the okf skill first, or delete {VERSION_PATH} to force"
        )
        print(command_error("E_UPGRADE_FAILED", VERSION_PATH, message), file=sys.stderr)
        return 2
    try:
        result = vendor_into(bundle, skill_dir(), version)
    except OSError as error:
        reason = error.strerror or str(error)
        print(command_error("E_UPGRADE_FAILED", _error_path(bundle, error.filename), reason), file=sys.stderr)
        return 2
    if not result.changed:
        print(f"ok - .okf/scripts is already okf {version}; nothing changed")
        return 0
    for line in result.changed:
        print(line)
    print(f"ok - vendored okf {version} into .okf/scripts ({len(result.changed)} change(s))")
    print(f"next - run okf.py reindex --bundle {bundle}, then commit the result")
    return 0
