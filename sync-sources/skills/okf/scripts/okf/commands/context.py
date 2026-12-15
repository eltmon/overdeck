"""okf.py context: a short, budgeted digest of the bundle for an agent host's session start."""

from __future__ import annotations

import argparse
import sys

from okf.cli import resolve_or_report
from okf.commands.extract import budget_value
from okf.context import render_context

NAME = "context"
HELP = "print a budgeted bundle digest for automatic agent context"
DESCRIPTION = (
    "Print the evidence header, how to search with okf.py extract, the concepts that are not Sources, "
    "drafts or deprecated (one line each with its trust tier, in ID order) and the 5 newest log.md entries. "
    "The whole output stays within --budget estimated tokens when the budget covers the header. "
    "Files that do not parse are left out silently."
)


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--budget", type=budget_value, default=1500, metavar="N", help="estimated-token limit for the whole output (at least 200)")


def run(args: argparse.Namespace) -> int:
    resolution = resolve_or_report(args)
    if resolution is None:
        return 2
    sys.stdout.write(render_context(resolution.bundle, args.budget))
    return 0
