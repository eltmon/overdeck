"""okf.py migrate: convert a bundle's OKF v0.1 pages to v0.2 (PRD OKF-9 D6-D16)."""

from __future__ import annotations

import argparse
import difflib
import os
from pathlib import Path
import sys

from okf.cli import resolve_or_report
from okf.code_evidence import REPO_CITATION, resolve_code_repo
from okf.config import load_config
from okf.doctor import SystemProbes
from okf.findings import command_error
from okf.log import append_log_entry, format_op_entry
from okf.migrate import TARGET_VERSION, UNKNOWN_ACTOR, Pin, plan_migration
from okf.trust import NOW_VARIABLE, NowError, now_utc
from okf.verify import is_valid_actor
from okf.walk import walk_bundle

NAME = "migrate"
HELP = "convert OKF v0.1 pages to v0.2"
DESCRIPTION = (
    "Convert each page's timestamp to generated {by, at} in UTC, and its numbered # Citations list to sources, "
    "with [n] markers in the text as footnotes; then write okf_version 0.2 in the root index.md and one log.md "
    "line. A cited code path becomes repo:<path>@<sha> when the code repository (.okf/config.yml code_repo or "
    "OKF_CODE_REPO) holds that file at the last commit before the page's timestamp; otherwise it stays a plain "
    "path and a note names it. Other frontmatter keys keep their exact bytes. With CONCEPT arguments only those "
    "pages change, and index.md is left alone. A construct that cannot be converted is left as it is and reported. "
    "Running it again changes nothing. It never commits. Exit 0 when nothing is left to convert by hand, 1 when "
    "a page needs a hand edit, 2 on any error."
)


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("concepts", nargs="*", metavar="CONCEPT", help="concept IDs or directories to convert (default: every page)")
    parser.add_argument("--to", choices=[TARGET_VERSION], default=TARGET_VERSION, help="the OKF version to convert to")
    parser.add_argument("--by", metavar="ACTOR", default=UNKNOWN_ACTOR, help="generated.by for pages that record no author: human:<id>, process:<id> or <producer>/<version>")
    parser.add_argument("--status", choices=["draft", "stable"], help="status for converted pages that have none (default: leave it out, which means stable)")
    parser.add_argument("--dry-run", action="store_true", help="print the diff and write nothing")


def code_pin(repo: Path | None, probes: SystemProbes) -> Pin:
    commits: dict[str, str | None] = {}

    def pin(path: str, at: str) -> str | None:
        if repo is None:
            return None
        if at not in commits:
            result = probes.run(["git", "-C", str(repo), "rev-list", "-1", f"--before={at}", "HEAD"])
            sha = result[1].strip() if result is not None and result[0] == 0 else ""
            commits[at] = sha[:12] or None
        sha = commits[at]
        if sha is None:
            return None
        found = probes.run(["git", "-C", str(repo), "cat-file", "-e", f"{sha}:{path}"])
        citation = f"repo:{path}@{sha}"
        # okf.py lint cannot read a path that holds an @, so pinning one would hide it from the evidence check.
        return citation if found is not None and found[0] == 0 and REPO_CITATION.match(citation) else None

    return pin


def run(args: argparse.Namespace) -> int:
    resolution = resolve_or_report(args)
    if resolution is None:
        return 2
    bundle = resolution.bundle
    if not is_valid_actor(args.by):
        message = f"{args.by} is not an actor (human:<id>, process:<id> or <producer>/<version>)"
        print(command_error("E_MIGRATE_FAILED", "--by", message), file=sys.stderr)
        return 2
    try:
        now = now_utc(os.environ)
    except NowError as error:
        print(command_error("E_NOW_INVALID", NOW_VARIABLE, str(error)), file=sys.stderr)
        return 2
    ids = [document.concept_id for document in walk_bundle(bundle).concepts]
    for selector in args.concepts:
        wanted = selector.strip("/").removesuffix(".md")
        if not any(concept_id == wanted or concept_id.startswith(f"{wanted}/") for concept_id in ids):
            message = f"{selector} is not a concept or a directory of concepts in this bundle"
            print(command_error("E_MIGRATE_FAILED", selector, message), file=sys.stderr)
            return 2

    probes = SystemProbes()
    code_repo = resolve_code_repo(
        bundle, load_config(bundle), environ=os.environ, pointer=resolution.pointer, cwd=Path.cwd(), probes=probes
    )
    plan = plan_migration(
        bundle, selectors=args.concepts, by=args.by, status=args.status, pin=code_pin(code_repo.path, probes)
    )
    entry = format_op_entry("migration", f"OKF v0.1 → v{TARGET_VERSION}, {plan.pages} page(s)")
    if args.dry_run:
        for change in plan.changes:
            before, after = change.before.splitlines(keepends=True), change.after.splitlines(keepends=True)
            sys.stdout.writelines(difflib.unified_diff(before, after, f"a/{change.path}", f"b/{change.path}"))
    else:
        for change in plan.changes:
            try:
                (bundle / change.path).write_text(change.after, encoding="utf-8", newline="\n")
            except OSError as error:
                message = f"{error.strerror or error}; restore the bundle from git before you retry"
                print(command_error("E_MIGRATE_FAILED", change.path, message), file=sys.stderr)
                return 2
            print(f"migrated {change.path}")
        if plan.changes:
            append_log_entry(bundle, entry, now.date().isoformat())

    if plan.unpinned:
        reason = "not in the commit before the page's timestamp, or an @ in the path" if code_repo.reachable else code_repo.detail
        print(f"note - {len(plan.unpinned)} code citation(s) stay plain paths ({reason}):", file=sys.stderr)
        for line in plan.unpinned:
            print(f"  {line}", file=sys.stderr)
    if plan.unparsed:
        print(f"note - {plan.unparsed} file(s) do not parse and were skipped; run okf.py validate", file=sys.stderr)
    for problem in plan.problems:
        print(f"needs a hand edit - {problem}", file=sys.stderr)
    if not plan.changes:
        print("ok - nothing to migrate")
    elif args.dry_run:
        print(f"ok - dry run: {plan.pages} page(s) would change; log.md would gain: * {entry}")
    else:
        print(f"ok - migrated {plan.pages} page(s) to OKF v{TARGET_VERSION}")
        print('next - run okf.py reindex, validate and lint, then okf.py commit migrate "<summary>"')
    return 1 if plan.problems else 0
