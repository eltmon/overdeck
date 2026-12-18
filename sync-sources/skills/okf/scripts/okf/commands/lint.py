"""okf.py lint: run the deterministic L_* house checks.

Exit codes (PRD OKF-2 D8): without --gate, 0 when nothing is reported and 1
when anything is; with --gate, 2 when a reported finding has a gated code and
0 otherwise; 2 on a command error (missing bundle, invalid lint config,
invalid OKF_NOW, unreadable --base tree). With --base, only findings whose key is not in the
bundle at the merge base are reported; both trees use the head's settings.
"""

from __future__ import annotations

import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import sys

from okf.cli import resolve_or_report
from okf.code_evidence import CodeRepo, resolve_code_repo
from okf.config import CONFIG_PATH, load_config
from okf.doctor import SystemProbes
from okf.findings import Finding, command_error, finding_dicts
from okf.gitbase import BaseRefError, materialize_base
from okf.lint import LintSettings, lint_bundle, load_lint_settings
from okf.trust import NOW_VARIABLE, NowError, now_utc

NAME = "lint"
HELP = "run deterministic house checks"
DESCRIPTION = (
    "Run the deterministic L_* checks (descriptions, link targets, orphans, stale indexes, oversized "
    "concepts, section IDs, inbound references, captured Sources, footnote quotes, unsourced concepts, "
    "the reading path, diagrams, staleness, draft age, contested claims, coverage topics, changed code evidence). "
    "OKF_NOW (an ISO 8601 instant) replaces the clock; OKF_CODE_REPO names the code checkout. Findings are advisory; --gate exits 2 only for codes in "
    ".okf/config.yml lint.gate (default: the section ID and inbound codes). --base reports only findings "
    "that are new since the merge base with a git ref."
)


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--json", action="store_true", help="print findings as a JSON list; each has a gated flag")
    parser.add_argument("--gate", action="store_true", help="exit 2 only when a reported finding has a gated code")
    parser.add_argument(
        "--base",
        metavar="REF",
        help="report only findings that are not in the bundle at the merge base of REF and HEAD",
    )


def _base_keys(bundle: Path, ref: str, settings: LintSettings, now: datetime, code_repo: CodeRepo) -> set[str]:
    """Return the finding keys of the bundle at the base; raise BaseRefError when it cannot be read."""
    with materialize_base(bundle, ref) as (base_dir, note):
        if note:
            print(note, file=sys.stderr)
        if base_dir is None or not base_dir.is_dir():
            return set()
        return {finding.key() for finding in lint_bundle(base_dir, settings, now=now, code_repo=code_repo).findings}


def run(args: argparse.Namespace) -> int:
    resolution = resolve_or_report(args)
    if resolution is None:
        return 2
    settings, errors = load_lint_settings(resolution.bundle)
    if errors:
        for error in errors:
            print(command_error("E_CONFIG_INVALID", CONFIG_PATH, error), file=sys.stderr)
        return 2
    try:
        now = now_utc(os.environ)
    except NowError as error:
        print(command_error("E_NOW_INVALID", NOW_VARIABLE, str(error)), file=sys.stderr)
        return 2
    code_repo = resolve_code_repo(
        resolution.bundle,
        load_config(resolution.bundle),
        environ=os.environ,
        pointer=resolution.pointer,
        cwd=Path.cwd(),
        probes=SystemProbes(),
    )
    result = lint_bundle(resolution.bundle, settings, now=now, code_repo=code_repo)
    if result.skipped:
        print(f"note - {result.skipped} file(s) do not parse and were skipped; run okf.py validate", file=sys.stderr)
    for note in result.notes:
        print(note, file=sys.stderr)
    findings: list[Finding] = result.findings
    if args.base is not None:
        try:
            base_keys = _base_keys(resolution.bundle, args.base, settings, now, code_repo)
        except BaseRefError as error:
            print(command_error("E_BASE_REF", error.path, error.message), file=sys.stderr)
            return 2
        findings = [finding for finding in findings if finding.key() not in base_keys]
    gated = [finding for finding in findings if finding.code in settings.gate]

    if args.json:
        print(json.dumps(finding_dicts(findings, extra=lambda f: {"gated": f.code in settings.gate}), sort_keys=True))
    else:
        for finding in findings:
            print(finding.line())
        if not findings and args.base is not None:
            print(f"ok - no new lint findings since {args.base}")
        elif not findings:
            print("ok - no lint findings")
        elif args.gate and gated:
            codes = ", ".join(sorted({finding.code for finding in gated}))
            print(f"gate - {len(gated)} finding(s) have gated codes: {codes}")
        elif args.gate:
            print(f"ok - {len(findings)} advisory finding(s); none has a gated code")

    if args.gate:
        return 2 if gated else 0
    return 1 if findings else 0
