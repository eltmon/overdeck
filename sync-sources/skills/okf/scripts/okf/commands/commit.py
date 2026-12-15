"""okf.py commit <op> <summary>: commit a write op by the bundle's write_mode (PRD OKF-6 D5, WI-10)."""

from __future__ import annotations

import argparse
import os
import sys

from okf.cli import resolve_or_report
from okf.commit import CommitError, commit_op, write_mode
from okf.config import CONFIG_PATH, load_config
from okf.doctor import SystemProbes
from okf.findings import command_error
from okf.init import SubprocessRunner
from okf.trust import NOW_VARIABLE, NowError, now_utc

NAME = "commit"
HELP = "commit a write op by the bundle's write_mode"
DESCRIPTION = (
    "Make one commit of the bundle directory only, with subject 'okf <op>: <summary>' and an 'Okf-Op: <op>' "
    "trailer. Every write playbook ends with it, and no other okf command commits. .okf/config.yml write_mode "
    "picks where the commit goes: direct (the default) commits on the current branch and never pushes, but "
    "refuses first when GitHub reports that branch as the protected default branch; branch commits on a new "
    "branch okf/<op>-<date> and switches back; pr does the same, pushes the branch and opens a pull request with "
    "gh. It refuses outside a git work tree, on a detached HEAD, and while okf.py validate reports errors. "
    "Nothing to commit prints 'ok - nothing to commit'. Exit 0 on success, 2 on any error."
)


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("op", help="the write op: ingest, author, study, sync, retro, query, convert, migrate or verify")
    parser.add_argument("summary", help="one line, at most 200 characters, for the commit subject")


def run(args: argparse.Namespace) -> int:
    resolution = resolve_or_report(args)
    if resolution is None:
        return 2
    config = load_config(resolution.bundle)
    for error in config.errors:
        print(command_error("E_CONFIG_INVALID", CONFIG_PATH, error.removeprefix(f"{CONFIG_PATH} ")), file=sys.stderr)
    if config.errors:
        return 2
    _mode, mode_error = write_mode(config)
    if mode_error is not None:
        print(command_error("E_CONFIG_INVALID", CONFIG_PATH, mode_error), file=sys.stderr)
        return 2
    try:
        now = now_utc(os.environ)
    except NowError as error:
        print(command_error("E_NOW_INVALID", NOW_VARIABLE, str(error)), file=sys.stderr)
        return 2
    try:
        result = commit_op(
            resolution.bundle, args.op, args.summary, runner=SubprocessRunner(), probes=SystemProbes(), now=now
        )
    except CommitError as error:
        print(command_error("E_COMMIT_FAILED", error.path, error.message), file=sys.stderr)
        return 2
    for line in result.lines:
        print(line)
    return 0
