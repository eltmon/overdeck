#!/usr/bin/env python3
"""Deprecated shim for `okf.py validate` and `okf.py lint`. Kept for one release; removed in v0.3.

validate_bundle returns the OKF v0.2 conformance findings (ERROR tier) plus
the lint findings the old single-file validator reported (LEGACY_LINT_CODES,
under their new names). It never adds L_ORPHAN or L_OVERSIZED, so existing
`--strict` callers do not start failing. Exit codes are unchanged: 2 on any
error (or any lint finding with --strict), 1 on lint findings only, 0 clean.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

from okf.findings import ERROR, LINT, Finding, command_error, sort_findings
from okf.lint import lint_bundle, load_lint_settings
from okf.trust import NOW_VARIABLE, NowError
from okf.validate import validate_bundle as validate_conformance

__all__ = ["ERROR", "LINT", "LEGACY_LINT_CODES", "Finding", "exit_code", "main", "validate_bundle"]

LEGACY_LINT_CODES = frozenset(
    {
        "L_DESCRIPTION_MISSING",
        "L_LINK_TARGET_MISSING",
        "L_INDEX_STALE",
        "L_SECTION_ID_DUPLICATE",
        "L_SECTION_ID_INVALID",
        "L_INBOUND_INVALID",
        "L_INBOUND_UNRESOLVED",
    }
)
DEPRECATION_NOTE = "note - validate.py is deprecated; use okf.py validate and okf.py lint (removed in v0.3)"


def validate_bundle(bundle_root: Path) -> list[Finding]:
    """Conformance findings plus legacy lint findings, sorted by (path, code, message)."""
    settings, _errors = load_lint_settings(bundle_root)  # invalid config: default settings, config ignore globs
    lints = [finding for finding in lint_bundle(bundle_root, settings).findings if finding.code in LEGACY_LINT_CODES]
    return sort_findings(validate_conformance(bundle_root, ignore_globs=settings.ignore) + lints)


def exit_code(findings: list[Finding], strict: bool) -> int:
    has_errors = any(finding.tier == ERROR for finding in findings)
    has_lints = any(finding.tier == LINT for finding in findings)
    if has_errors or (strict and has_lints):
        return 2
    if has_lints:
        return 1
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate an OKF bundle")
    parser.add_argument("--bundle", default=".", help="bundle root")
    parser.add_argument("--strict", action="store_true", help="treat lint findings as failure")
    parser.add_argument("--json", action="store_true", help="emit JSON findings")
    args = parser.parse_args(argv)

    print(DEPRECATION_NOTE, file=sys.stderr)
    try:
        findings = validate_bundle(Path(args.bundle).resolve())
    except NowError as error:
        print(command_error("E_NOW_INVALID", NOW_VARIABLE, str(error)), file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps([finding.__dict__ for finding in findings], sort_keys=True))
    else:
        for finding in findings:
            print(finding.line())
        if not findings:
            print("ok - bundle is conformant")
    return exit_code(findings, args.strict)


if __name__ == "__main__":
    raise SystemExit(main())
