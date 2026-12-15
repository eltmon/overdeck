"""okf.py log: append a dated entry to the bundle's log.md."""

from __future__ import annotations

import argparse
import sys

from okf.cli import resolve_or_report
from okf.log import append_log_entry, format_op_entry, log_day

NAME = "log"
HELP = "append an entry to log.md"
DESCRIPTION = (
    "Append `* **Op**: text` under `## YYYY-MM-DD` in the bundle root log.md. "
    "The file stays newest first; log.md is created when missing."
)


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("op", help="operation name, for example ingest or update")
    parser.add_argument("text", help="one-line entry text")
    parser.add_argument("--date", help="YYYY-MM-DD day for the entry (default: today)")


def run(args: argparse.Namespace) -> int:
    try:
        entry = format_op_entry(args.op, args.text)
        day = log_day(args.date)
    except ValueError as error:
        print(f"ERROR E_LOG_ARGS: {error}", file=sys.stderr)
        return 2
    resolution = resolve_or_report(args)
    if resolution is None:
        return 2
    append_log_entry(resolution.bundle, entry, day)
    print(f"ok - logged under ## {day}: * {entry}")
    return 0
