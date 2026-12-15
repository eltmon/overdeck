"""okf.py review: list what awaits a person (PRD OKF-6 D19, WI-11)."""

from __future__ import annotations

import argparse
import os
from pathlib import Path
import sys

from okf.cli import resolve_or_report
from okf.code_evidence import resolve_code_repo
from okf.config import CONFIG_PATH, load_config
from okf.doctor import SystemProbes
from okf.findings import command_error
from okf.lint import load_lint_settings
from okf.review import collect_review, render_json, render_text
from okf.trust import NOW_VARIABLE, NowError, now_utc

NAME = "review"
HELP = "list what awaits a person: drafts, contested, stale, failed sources, changed evidence"
DESCRIPTION = (
    "List, each sorted by concept ID: every draft with who generated it, when and its trust tier; concepts with "
    "contested claims (any status); stale concepts (past stale_after, or past trust.stale_after_days after their "
    "latest generated or verified time); Sources whose capture did not succeed; and concepts whose "
    "repo:<path>@<sha> evidence changed in the code repo. It writes nothing. A person reviews each page and only "
    "a person runs okf.py verify with a human: actor. OKF_NOW (an ISO 8601 instant) replaces the clock; "
    "OKF_CODE_REPO names the code checkout. Exit 0 when every group is empty, 1 otherwise, 2 on a config or "
    "OKF_NOW error."
)


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--json", action="store_true", help="print the five groups as one JSON object")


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
    probes = SystemProbes()
    code_repo = resolve_code_repo(
        resolution.bundle,
        load_config(resolution.bundle),
        environ=os.environ,
        pointer=resolution.pointer,
        cwd=Path.cwd(),
        probes=probes,
    )
    review = collect_review(resolution.bundle, settings, now=now, code_repo=code_repo, probes=probes)
    if args.json:
        print(render_json(review))
    else:
        sys.stdout.write(render_text(review))
    return 0 if review.is_empty() else 1
