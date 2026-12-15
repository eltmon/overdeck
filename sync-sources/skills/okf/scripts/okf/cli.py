"""okf.py argument parsing and dispatch."""

from __future__ import annotations

import argparse
import sys

from okf import __version__, commands
from okf.resolve import Resolution, resolve_bundle

BUNDLE_HELP = "bundle root (default: $OKF_BUNDLE, then .okf.yml, then the current directory)"


def build_parsers() -> tuple[argparse.ArgumentParser, dict[str, argparse.ArgumentParser]]:
    parser = argparse.ArgumentParser(prog="okf.py", description="Maintain an Open Knowledge Format bundle.")
    parser.add_argument("--version", action="version", version=f"okf {__version__}")
    subparsers = parser.add_subparsers(dest="command", metavar="<command>")
    subparsers.required = True
    by_name: dict[str, argparse.ArgumentParser] = {}
    for module in commands.iter_commands():
        sub = subparsers.add_parser(module.NAME, help=module.HELP, description=module.DESCRIPTION)
        if getattr(module, "TAKES_BUNDLE", True):
            sub.add_argument("--bundle", help=BUNDLE_HELP)
        module.add_arguments(sub)
        sub.set_defaults(handler=module.run)
        by_name[module.NAME] = sub
    return parser, by_name


def resolve_or_report(args: argparse.Namespace) -> Resolution | None:
    """Resolve args.bundle; print `ERROR E_BUNDLE_MISSING <path>: bundle directory not found` to stderr and return None when it does not exist."""
    resolution = resolve_bundle(args.bundle)
    if not resolution.exists:
        print(f"ERROR E_BUNDLE_MISSING {resolution.bundle}: bundle directory not found", file=sys.stderr)
        return None
    return resolution


def main(argv: list[str] | None = None) -> int:
    parser, _ = build_parsers()
    args = parser.parse_args(argv)
    return args.handler(args)
