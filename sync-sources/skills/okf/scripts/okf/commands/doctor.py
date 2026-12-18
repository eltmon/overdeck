"""okf.py doctor: report the bundle and the tools okf can use."""

from __future__ import annotations

import argparse
import json

from okf.doctor import SystemProbes, build_report, render_text
from okf.resolve import resolve_bundle

NAME = "doctor"
HELP = "report bundle facts and available tools"
DESCRIPTION = (
    "Report the resolved bundle, its OKF and vendored versions, its config, files that do not "
    "parse, and the tools okf can use (git, gh, pan, ok, mnemos, the embedding provider). "
    "Exits 0 when the bundle exists and 2 when it does not; the report prints either way."
)


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--json", action="store_true", help="print the report as JSON")


def run(args: argparse.Namespace) -> int:
    resolution = resolve_bundle(args.bundle)
    report = build_report(resolution, SystemProbes())
    if args.json:
        print(json.dumps(report, indent=2, sort_keys=True))
    else:
        print(render_text(report), end="")
    return 0 if resolution.exists else 2
