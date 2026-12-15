#!/usr/bin/env python3
"""Deprecated shim for `okf.py embed` (okf.embed). Kept for one release; removed in v0.3.

main() keeps the old flags (--bundle, --profile), the `ok - …` line and the
`ERROR: <reason>` line with exit 2. Files that do not parse are reported on
stderr as walk errors and skipped; they do not change the exit code.
"""

from __future__ import annotations

import argparse
from pathlib import Path
import sys

from okf.embed import (
    MANIFEST,
    EmbedError,
    ensure_ollama_localhost,
    load_manifest,
    profile_config,
    provider_embed,
    update_shard,
)

__all__ = ["EmbedError", "ensure_ollama_localhost", "load_manifest", "main", "profile_config", "provider_embed", "update_shard"]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Update OKF embedding shards")
    parser.add_argument("--bundle", default=".", help="bundle root")
    parser.add_argument("--profile", help="embedding profile name")
    args = parser.parse_args(argv)
    print("note - embed.py is deprecated; use okf.py embed (removed in v0.3)", file=sys.stderr)

    try:
        bundle_root = Path(args.bundle).resolve()
        manifest = load_manifest(bundle_root / MANIFEST)
        profile_name, profile = profile_config(manifest, args.profile)
        if profile["provider"] == "ollama":
            ensure_ollama_localhost(profile)
        rewritten, total, output, errors = update_shard(bundle_root, manifest, profile_name, profile)
    except EmbedError as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 2

    for walk_error in errors:
        print(walk_error.line(), file=sys.stderr)
    print(f"ok - profile={profile_name} rewritten={rewritten} total={total} shard={output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
