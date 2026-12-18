"""okf.py publish: render the bundle's public concepts as a static site, or check it."""

from __future__ import annotations

import argparse

from okf.publish.cli import PROFILE_HELP, run as run_publish
from okf.resolve import resolve_bundle

NAME = "publish"
HELP = "publish public concepts as a static site"
DESCRIPTION = (
    "Render the bundle's public concepts as a static HTML site with --out, or scan public text "
    "for redaction-rule matches with --check. Concepts are private unless x_visibility or "
    "schema.md x_visibility_default makes them public."
)


def add_arguments(parser: argparse.ArgumentParser) -> None:
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--out", help="output directory for the static site")
    mode.add_argument("--check", action="store_true", help="scan public text for redaction matches; write nothing")
    parser.add_argument("--profile", help=PROFILE_HELP)


def run(args: argparse.Namespace) -> int:
    resolution = resolve_bundle(args.bundle)
    shown = args.bundle if args.bundle else str(resolution.bundle)
    return run_publish(resolution.bundle, shown, args.out, args.check, args.profile)
