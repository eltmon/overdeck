"""okf.py verify: record that a person or process checked concepts (PRD OKF-6 D2, WI-8).

All or nothing: every concept is resolved, parsed and rewritten in memory
before the first file is written. One log.md line records the run. The
command never commits; the person who verified commits with okf.py commit.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path, PurePosixPath
import sys

from okf.cli import resolve_or_report
from okf.findings import command_error
from okf.frontmatter import split_frontmatter
from okf.index import is_source
from okf.log import append_log_entry, format_op_entry
from okf.model import RESERVED_FILENAMES, ConceptDocument
from okf.trust import NOW_VARIABLE, NowError, now_utc
from okf.verify import VerifyError, is_valid_actor, verified_text
from okf.walk import parse_file

NAME = "verify"
HELP = "record that a person or process checked concepts"
DESCRIPTION = (
    "Append {by: ACTOR, at: now} to the verified list of each named concept and add one log.md line. A human: "
    "actor also sets an existing status to stable, except on a deprecated concept; an absent status stays absent, "
    "and any other actor leaves status unchanged. Only the verified and status keys change; every other "
    "frontmatter byte and the body are kept. Only a person runs it with a human: actor; agents never run it "
    "unprompted. Concept IDs may carry a leading / and a trailing .md. Nothing is written when any concept is "
    "unknown, reserved, a Source, outside the bundle or unparseable. It never commits; commit with okf.py commit "
    "verify. OKF_NOW (an ISO 8601 instant) replaces the clock. Exit 0 on success, 2 on any error."
)
ACTOR_HELP = "human:<id>, process:<id> or <producer>/<version>"


class _Refused(Exception):
    def __init__(self, path: str, message: str) -> None:
        super().__init__(message)
        self.path = path
        self.message = message


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("concepts", nargs="+", metavar="CONCEPT", help="concept IDs, such as llm/lifecycle")
    parser.add_argument("--by", required=True, metavar="ACTOR", help=f"who checked the concepts: {ACTOR_HELP}")
    parser.add_argument("--json", action="store_true", help="print one JSON list of verified concepts")


def _concept_id(argument: str) -> str:
    text = argument.strip()
    if text.startswith("/"):
        text = text[1:]
    if text.endswith(".md"):
        text = text[: -len(".md")]
    return text


def _resolve(bundle: Path, argument: str) -> tuple[str, ConceptDocument]:
    concept_id = _concept_id(argument)
    parts = PurePosixPath(concept_id).parts
    if not concept_id or PurePosixPath(concept_id).is_absolute() or ".." in parts:
        raise _Refused(argument, f"{argument} is outside the bundle")
    root = bundle.resolve()
    path = (root / f"{concept_id}.md").resolve()
    try:
        path.relative_to(root)
    except ValueError:
        raise _Refused(argument, f"{argument} is outside the bundle") from None
    if f"{parts[-1]}.md" in RESERVED_FILENAMES:
        raise _Refused(concept_id, f"{concept_id} is a reserved file")
    if not path.is_file():
        raise _Refused(concept_id, f"{concept_id} is not a concept in this bundle")
    parsed = parse_file(root, path)
    if not isinstance(parsed, ConceptDocument):
        raise _Refused(concept_id, f"{concept_id} does not parse: {parsed.message}")
    if is_source(parsed.frontmatter):
        raise _Refused(concept_id, f"{concept_id} is a Source; a Source is checked by its captured.sha256, not verified")
    return concept_id, parsed


def _title(document: ConceptDocument) -> str:
    title = document.frontmatter.get("title")
    text = title if isinstance(title, str) and title.strip() else document.concept_id
    return " ".join(text.split()).replace("[", "(").replace("]", ")")


def run(args: argparse.Namespace) -> int:
    resolution = resolve_or_report(args)
    if resolution is None:
        return 2
    actor = args.by.strip()
    if not is_valid_actor(actor):
        print(command_error("E_VERIFY_FAILED", "--by", f"{actor} is not an actor ({ACTOR_HELP})"), file=sys.stderr)
        return 2
    try:
        now = now_utc(os.environ)
    except NowError as error:
        print(command_error("E_NOW_INVALID", NOW_VARIABLE, str(error)), file=sys.stderr)
        return 2

    planned: dict[str, tuple[ConceptDocument, str, str]] = {}
    try:
        for argument in args.concepts:
            concept_id, document = _resolve(resolution.bundle, argument)
            if concept_id in planned:
                continue
            try:
                text = document.path.read_text(encoding="utf-8")
                new_text, status = verified_text(text, actor, now)
            except (OSError, UnicodeDecodeError) as error:
                raise _Refused(concept_id, f"{concept_id} cannot be read: {error}") from error
            except VerifyError as error:
                raise _Refused(concept_id, error.message) from error
            planned[concept_id] = (document, new_text, status)
    except _Refused as refused:
        print(command_error("E_VERIFY_FAILED", refused.path, refused.message), file=sys.stderr)
        return 2

    for document, new_text, _status in planned.values():
        document.path.write_text(new_text, encoding="utf-8", newline="\n")
    links = ", ".join(f"[{_title(document)}](/{concept_id}.md)" for concept_id, (document, _, _) in planned.items())
    append_log_entry(resolution.bundle, format_op_entry("verify", f"{links} by {actor}"), now.date().isoformat())

    if args.json:
        rows = []
        for concept_id, (document, new_text, status) in planned.items():
            count = len(split_frontmatter(new_text)[0]["verified"])
            rows.append({"concept": concept_id, "path": f"{concept_id}.md", "status": status, "verified_count": count})
        print(json.dumps(rows, sort_keys=True))
        return 0
    for concept_id, (_document, _text, status) in planned.items():
        kept = ", kept" if status == "deprecated" else ""
        print(f"ok - verified {concept_id} by {actor} (status: {status}{kept})")
    print('next - commit with okf.py commit verify "<summary>"')
    return 0
