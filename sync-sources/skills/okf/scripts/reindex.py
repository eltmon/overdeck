#!/usr/bin/env python3
"""Deprecated shim for `okf.py reindex` and `okf.py log`. Kept for one release; removed in v0.3."""

from __future__ import annotations

import argparse
from pathlib import Path
import sys

from okf.log import append_log_entry
from okf.reindex import BEGIN, END, listing_for_directory, reindex_bundle

__all__ = ["BEGIN", "END", "listing_for_directory", "main"]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Regenerate OKF index sections and append log entries")
    parser.add_argument("--bundle", default=".", help="bundle root")
    parser.add_argument("--log-entry", help="append a log entry to bundle root log.md")
    parser.add_argument("--date", help="YYYY-MM-DD date for --log-entry")
    args = parser.parse_args(argv)

    bundle_root = Path(args.bundle).resolve()
    result = reindex_bundle(bundle_root)
    for error in result.errors:
        print(error.line(), file=sys.stderr)
    if args.log_entry:
        append_log_entry(bundle_root, args.log_entry, args.date)
    print(f"ok - reindexed {result.changed} index file(s)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
