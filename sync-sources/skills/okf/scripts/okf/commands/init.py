"""okf.py init: create or connect a knowledge bundle for the code repository (OKF-4 D9-D16)."""

from __future__ import annotations

import argparse
from datetime import date
from pathlib import Path
import sys

from okf.findings import command_error
from okf.init import InitError, find_code_repo, init_bundle

NAME = "init"
TAKES_BUNDLE = False
HELP = "create or connect a knowledge bundle"
DESCRIPTION = (
    "Run from the code repository. Scaffold the bundle from the okf template into ../<repo>-knowledge, "
    "a --dir path outside the repository, or a --local subdirectory, vendor the okf scripts and "
    ".okf/VERSION, add a dated Init entry to log.md, and fill CODEOWNERS from git config when it names "
    "a GitHub user. A peer bundle gets git init. Write .okf.yml at the code repository root and exactly one "
    "discovery line in AGENTS.md or CLAUDE.md. Existing files are never overwritten, nothing is committed, "
    "and a second run changes nothing. --remote creates a private GitHub repo with an authenticated gh."
)


def add_arguments(parser: argparse.ArgumentParser) -> None:
    target = parser.add_mutually_exclusive_group()
    target.add_argument("--dir", metavar="PATH", help="external bundle directory (default: ../<repo>-knowledge)")
    target.add_argument("--local", metavar="SUB", help="bundle in this subdirectory of the code repository")
    parser.add_argument(
        "--remote",
        action="store_true",
        help="create a private GitHub repo for a peer bundle with gh repo create",
    )


def run(args: argparse.Namespace) -> int:
    cwd = Path.cwd()
    code_repo = find_code_repo(cwd)
    if code_repo is None:
        message = "not inside a git repository; run okf.py init from the code repository"
        print(command_error("E_INIT_FAILED", str(cwd), message), file=sys.stderr)
        return 2
    try:
        result = init_bundle(
            code_repo,
            cwd,
            dir_arg=args.dir,
            local_arg=args.local,
            remote=args.remote,
            today=date.today().isoformat(),
        )
    except InitError as error:
        print(command_error("E_INIT_FAILED", error.path, error.message), file=sys.stderr)
        return 2
    for action in result.actions:
        print(action)
    for note in result.notes:
        print(note)
    if result.actions:
        print(f"ok - initialized OKF bundle at {result.bundle}")
    else:
        print(f"ok - {result.bundle} is already initialized; nothing changed")
    return 0
