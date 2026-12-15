"""okf.py sync --plan: list the concepts whose evidence changed (PRD OKF-6 D18, WI-6).

The command only plans. The /okf sync playbook (references/ops/sync.md)
rewrites each candidate from all of its sources and commits with okf.py commit.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys

from okf.cli import resolve_or_report
from okf.code_evidence import changed_evidence, resolve_code_repo, sync_candidates
from okf.config import CONFIG_PATH, load_config
from okf.doctor import SystemProbes
from okf.findings import command_error
from okf.lint import load_lint_settings
from okf.trust import NOW_VARIABLE, NowError, now_utc
from okf.walk import walk_bundle

NAME = "sync"
HELP = "list concepts whose evidence changed"
DESCRIPTION = (
    "With --plan, list the concepts to rewrite: each concept whose repo:<path>@<sha> evidence changed in the code "
    "repo since that commit (the L_EVIDENCE_CHANGED messages), and each concept that cites a Source re-captured "
    "after the concept was generated. Sources and deprecated concepts are never candidates. It never writes or "
    "commits; the /okf sync playbook (references/ops/sync.md) does the rewrite. Exit 0 with no candidates, 1 with "
    "candidates, 2 without --plan, on a config or OKF_NOW error, or when a concept cites repo: evidence and the "
    "code repo cannot be reached (the plan is then incomplete, but the Source-based candidates are still listed)."
)
NEXT = "next - rewrite each candidate from all of its sources; see references/ops/sync.md"


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--plan", action="store_true", help="list the sync candidates and change nothing")
    parser.add_argument("--json", action="store_true", help="print the candidates and the code repo state as JSON")


def run(args: argparse.Namespace) -> int:
    if not args.plan:
        message = "okf.py sync only plans; the /okf sync playbook (references/ops/sync.md) rewrites the concepts"
        print(command_error("E_SYNC_FAILED", ".", message), file=sys.stderr)
        return 2
    resolution = resolve_or_report(args)
    if resolution is None:
        return 2
    settings, errors = load_lint_settings(resolution.bundle)
    if errors:
        for error in errors:
            print(command_error("E_CONFIG_INVALID", CONFIG_PATH, error), file=sys.stderr)
        return 2
    try:
        now_utc(os.environ)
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
    walk = walk_bundle(resolution.bundle, ignore_globs=settings.ignore)
    evidence = changed_evidence(walk, code_repo, probes)
    candidates = sync_candidates(walk, evidence)
    if evidence.note:
        print(evidence.note, file=sys.stderr)

    if args.json:
        payload = {
            "candidates": [
                {"concept": c.concept_id, "path": c.path, "reasons": list(c.reasons)} for c in candidates
            ],
            "code_repo": {"reachable": code_repo.reachable, "detail": code_repo.detail},
        }
        print(json.dumps(payload, sort_keys=True))
    elif candidates:
        print(f"sync candidates: {len(candidates)}")
        for candidate in candidates:
            print(candidate.concept_id)
            for reason in candidate.reasons:
                print(f"  - {reason}")
        print(NEXT)
    else:
        print("ok - no sync candidates")

    if evidence.note:
        return 2
    return 1 if candidates else 0
