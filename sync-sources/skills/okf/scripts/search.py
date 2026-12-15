#!/usr/bin/env python3
"""Deprecated shim for `okf.py extract` (okf.search + okf.evidence). Kept for one release; removed in v0.3.

Keeps the old flags: query, --bundle (default .), --profile, --format prompt|json,
--budget (default: unlimited), --limit (default 10), --backend auto|builtin|mnemos.
`auto` follows .okf/config.yml search.backend (builtin unless it says mnemos);
mnemos on PATH alone is no longer used. Exit 2 for address-unresolved, else 0.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
from typing import Any

from okf.evidence import render_json, render_prompt
from okf.search import search as search_bundle

__all__ = ["main", "search"]


def search(bundle_root: Path, query: str, profile: str | None, limit: int, budget: int | None, backend: str) -> dict[str, Any]:
    """The JSON payload `okf.py extract --json` prints (budget None: unlimited)."""
    result = search_bundle(bundle_root, query, limit=limit, profile=profile, backend=None if backend == "auto" else backend)
    return render_json(result, budget)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Search an OKF bundle")
    parser.add_argument("query")
    parser.add_argument("--bundle", default=".", help="bundle root")
    parser.add_argument("--profile", help="embedding profile")
    parser.add_argument("--format", choices=("prompt", "json"), default="prompt")
    parser.add_argument("--budget", type=int)
    parser.add_argument("--limit", type=int, default=10)
    parser.add_argument("--backend", choices=("auto", "builtin", "mnemos"), default="auto")
    args = parser.parse_args(argv)
    print("note - search.py is deprecated; use okf.py extract (removed in v0.3)", file=sys.stderr)

    result = search_bundle(
        Path(args.bundle).resolve(),
        args.query,
        limit=args.limit,
        profile=args.profile,
        backend=None if args.backend == "auto" else args.backend,
    )
    for warning in result.backend.get("warnings", []):
        print(f"warning - {warning}", file=sys.stderr)
    if args.format == "json":
        print(json.dumps(render_json(result, args.budget), sort_keys=True))
    else:
        sys.stdout.write(render_prompt(result, args.budget))
    return 2 if result.tier == "address-unresolved" else 0


if __name__ == "__main__":
    raise SystemExit(main())
