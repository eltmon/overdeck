#!/usr/bin/env python3
"""Deprecated shim over okf.index (the search index). Kept for one release; removed in v0.3.

okf.py extract refreshes the index itself before every query, so this script is
no longer needed. It prints no deprecation note: its stderr starts with the
walk-error lines, which callers already read. --rebuild is accepted; every call
rebuilds from scratch.
"""

from __future__ import annotations

import argparse
from pathlib import Path
import sys

from okf.index import INDEX_DIR, INDEX_NAME, concept_description, concept_title, index_path, open_index
from okf.walk import WalkError

__all__ = [
    "INDEX_DIR",
    "INDEX_NAME",
    "concept_description",
    "concept_title",
    "index_path",
    "main",
    "rebuild_index",
    "rebuild_index_with_errors",
]


def rebuild_index(bundle_root: Path) -> Path | None:
    path, _errors = rebuild_index_with_errors(bundle_root)
    return path


def rebuild_index_with_errors(bundle_root: Path) -> tuple[Path | None, tuple[WalkError, ...]]:
    """Rebuild the index; files that do not parse are skipped and returned. Path is None when the bundle is not writable."""
    conn, refresh = open_index(bundle_root, force_rebuild=True)
    conn.close()
    return refresh.path, refresh.errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build the OKF derived search index")
    parser.add_argument("--bundle", default=".", help="bundle root")
    parser.add_argument("--rebuild", action="store_true", help="accepted for explicit rebuild calls")
    args = parser.parse_args(argv)

    path, errors = rebuild_index_with_errors(Path(args.bundle).resolve())
    for error in errors:
        print(error.line(), file=sys.stderr)
    print(f"ok - built {path}" if path is not None else "ok - built in memory; the bundle is not writable")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
