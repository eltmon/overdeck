"""okf.py embed: write or refresh the bundle's embedding shards; --init writes the default manifest."""

from __future__ import annotations

import argparse
import os
from pathlib import Path
import sys

from okf.cli import resolve_or_report
from okf.embed import (
    BUILD_TIMEOUT,
    DEFAULT_MANIFEST,
    MANIFEST,
    EmbedError,
    ensure_ollama_localhost,
    load_bundle_manifest,
    profile_config,
    update_shard,
)

NAME = "embed"
HELP = "update embedding shards (optional; off by default)"
DESCRIPTION = (
    "Embeddings are off until okf-embeddings.yaml exists at the bundle root. --init writes the default "
    "manifest (local Ollama, nomic-embed-text) once. Without --init, every concept whose content changed is "
    "embedded with the profile's provider and written to embeddings/<profile>.okfe.jsonl. Files that do not "
    "parse are reported on stderr and skipped. A manifest or provider problem prints "
    "ERROR E_EMBED_FAILED okf-embeddings.yaml: <reason> and exits 2."
)
INIT_MESSAGE = (
    "ok - wrote okf-embeddings.yaml (profile local: ollama nomic-embed-text); "
    "pull the model with: ollama pull nomic-embed-text; then run okf.py embed"
)


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--profile", metavar="NAME", help="embedding profile (default: the manifest's default_profile)")
    parser.add_argument("--init", action="store_true", help="write the default okf-embeddings.yaml if it does not exist")


def _fail(reason: str) -> int:
    print(f"ERROR E_EMBED_FAILED {MANIFEST}: {' '.join(reason.split())}", file=sys.stderr)
    return 2


def _init(bundle: Path) -> int:
    path = bundle / MANIFEST
    if path.exists():
        print(f"ok - {MANIFEST} already exists; unchanged")
        return 0
    try:
        path.write_text(DEFAULT_MANIFEST, encoding="utf-8")
    except OSError as error:
        return _fail(f"cannot write {MANIFEST}: {error.strerror or error}")
    print(INIT_MESSAGE)
    return 0


def run(args: argparse.Namespace) -> int:
    resolution = resolve_or_report(args)
    if resolution is None:
        return 2
    bundle = resolution.bundle
    if args.init:
        return _init(bundle)
    try:
        manifest = load_bundle_manifest(bundle)
        if manifest is None:
            raise EmbedError(f"no {MANIFEST} at the bundle root; run okf.py embed --init")
        profile_name, profile = profile_config(manifest, args.profile)
        if profile["provider"] == "ollama":
            ensure_ollama_localhost(profile)
        rewritten, total, shard, errors = update_shard(bundle, manifest, profile_name, profile, BUILD_TIMEOUT)
    except EmbedError as error:
        return _fail(str(error))
    for walk_error in errors:
        print(walk_error.line(), file=sys.stderr)
    print(f"ok - profile={profile_name} rewritten={rewritten} total={total} shard={Path(os.path.relpath(shard, bundle)).as_posix()}")
    return 0
