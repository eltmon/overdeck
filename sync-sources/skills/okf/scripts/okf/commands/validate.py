"""okf.py validate: check OKF v0.2 conformance (exit 0 conformant, 2 not)."""

from __future__ import annotations

import argparse
import json
import sys

from okf.cli import resolve_or_report
from okf.config import load_config
from okf.findings import finding_dicts
from okf.upgrade import version_warning
from okf.validate import validate_bundle

NAME = "validate"
HELP = "check OKF v0.2 conformance"
DESCRIPTION = (
    "Check the bundle against OKF v0.2 §11: parseable frontmatter with a non-empty type in every "
    "concept, and index.md and log.md structure. Broken links and other house checks are okf.py lint. "
    "Exits 0 when the bundle conforms and 2 when it does not. "
    "It warns on stderr when .okf/VERSION is missing, unparseable or older than this okf."
)


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--json", action="store_true", help="print findings as a JSON list")


def run(args: argparse.Namespace) -> int:
    resolution = resolve_or_report(args)
    if resolution is None:
        return 2
    config = load_config(resolution.bundle)
    for error in config.errors:
        print(f"warning - {error}", file=sys.stderr)
    warning = version_warning(resolution.bundle)
    if warning is not None:
        print(f"warning - {warning}", file=sys.stderr)
    findings = validate_bundle(resolution.bundle, ignore_globs=config.ignore)
    if args.json:
        print(json.dumps(finding_dicts(findings), sort_keys=True))
    else:
        for finding in findings:
            print(finding.line())
        if not findings:
            print("ok - bundle is conformant")
    return 2 if findings else 0
