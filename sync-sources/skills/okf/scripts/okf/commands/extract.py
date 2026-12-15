"""okf.py extract: retrieve concepts for a query as evidence, within a token budget."""

from __future__ import annotations

import argparse
import json
import sys

from okf.cli import resolve_or_report
from okf.evidence import render_json, render_prompt
from okf.search import search

NAME = "extract"
HELP = "retrieve concepts for a query as evidence within a token budget"
DESCRIPTION = (
    "Refresh the search index, rank concepts for the query and print them as evidence: the tier line, "
    "the evidence header, then each hit's metadata and its full body or best matching sections. "
    "The whole output stays within --budget estimated tokens (characters / 4). A concept-id#section-id "
    "query prints that one section. No match prints tier none and the root index for navigation. "
    "Source concepts are left out unless --include-sources. Vectors are used only when okf-embeddings.yaml "
    "exists and are skipped with a stated reason when they cannot be used; mnemos only when .okf/config.yml "
    "sets search.backend: mnemos. Exits 2 for an address that does not resolve."
)
MIN_BUDGET = 200


def budget_value(text: str) -> int:
    try:
        value = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"invalid int value: {text!r}") from None
    if value < MIN_BUDGET:
        raise argparse.ArgumentTypeError(f"must be at least {MIN_BUDGET}")
    return value


def positive_int(text: str) -> int:
    try:
        value = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"invalid int value: {text!r}") from None
    if value < 1:
        raise argparse.ArgumentTypeError("must be at least 1")
    return value


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("query", help="question, keywords, or a concept-id#section-id address")
    parser.add_argument("--json", action="store_true", help="print the result as JSON")
    parser.add_argument("--budget", type=budget_value, default=2000, metavar="N", help="estimated-token limit for the whole output (at least 200)")
    parser.add_argument("--limit", type=positive_int, default=10, metavar="N", help="most hits to rank")
    parser.add_argument("--include-sources", action="store_true", help="also return Source concepts")
    parser.add_argument("--profile", metavar="NAME", help="embedding profile (default: the manifest's default_profile)")


def run(args: argparse.Namespace) -> int:
    resolution = resolve_or_report(args)
    if resolution is None:
        return 2
    result = search(
        resolution.bundle,
        args.query,
        limit=args.limit,
        include_sources=args.include_sources,
        profile=args.profile,
    )
    for warning in result.backend.get("warnings", []):
        print(f"warning - {warning}", file=sys.stderr)
    if result.skipped_files:
        print(f"note - {result.skipped_files} file(s) do not parse and were skipped; run okf.py validate", file=sys.stderr)
    if args.json:
        print(json.dumps(render_json(result, args.budget), sort_keys=True))
    else:
        sys.stdout.write(render_prompt(result, args.budget))
    return 2 if result.tier == "address-unresolved" else 0
