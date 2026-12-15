"""okf.py source add: capture URLs, files or stdin verbatim into references/ (PRD OKF-5 WI-4, D19)."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from okf.cli import resolve_or_report
from okf.findings import command_error
from okf.sources import REFERENCES_DIR, CaptureResult, SourceArgsError, capture, plan_inputs

NAME = "source"
HELP = "capture sources into references/"
DESCRIPTION = (
    "`source add` stores each input verbatim as a Source concept references/<slug>.md, with a captured block "
    "that records the body's SHA-256 and the outcome (ok, silent, unreadable or skipped:<reason>); HTML, PDF and "
    "unsupported originals are also kept under references/assets/. Only http and https URLs are fetched, with a "
    "30 s timeout, and an original over 50 MiB is recorded as skipped:too-large. Re-adding a source with the same "
    "resource writes nothing when its text is unchanged, keeps an earlier ok capture when the new one fails, and "
    "otherwise rewrites the Source; every input adds one log.md line. Exit 0 when every input was captured ok, "
    "1 when any was recorded non-ok or kept, 2 on a bad argument or a write error (nothing is written for a bad "
    "argument). It never commits and never reindexes."
)


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("action", choices=["add"], help="the action; add captures the inputs.")
    parser.add_argument("inputs", nargs="+", metavar="INPUT", help="URL (http or https), file path, or - for stdin")
    parser.add_argument("--id", help="slug for the Source file (required for -; one input only)")
    parser.add_argument("--title", help="Source title (one input only)")
    parser.add_argument("--description", help="Source description (one input only)")
    parser.add_argument("--resource", help="resource string that identifies the source (one input only)")
    parser.add_argument("--json", action="store_true", help="print one JSON list of capture results")


def _line(result: CaptureResult) -> str:
    if result.status == "unchanged":
        return f"ok - {result.path} unchanged; logged Skipped"
    if result.status == "kept":
        return (
            f"kept - {result.path}: the new capture is {result.outcome} ({result.reason}); "
            "the earlier ok capture is unchanged"
        )
    if result.outcome != "ok":
        return f"recorded - {result.path} ({result.outcome}: {result.reason})"
    verb = "captured" if result.status == "created" else "updated"
    return f"ok - {verb} {result.path} (ok, {result.bytes} bytes)"


def _as_dict(result: CaptureResult) -> dict[str, object]:
    return {
        "input": result.input,
        "path": result.path,
        "status": result.status,
        "outcome": result.outcome,
        "reason": result.reason,
        "sha256": result.sha256,
        "bytes": result.bytes,
    }


def _error_path(bundle: Path, filename: object) -> str:
    if not filename:
        return REFERENCES_DIR
    path = Path(str(filename))
    try:
        return path.resolve().relative_to(bundle.resolve()).as_posix()
    except ValueError:
        return str(path)


def run(args: argparse.Namespace) -> int:
    resolution = resolve_or_report(args)
    if resolution is None:
        return 2
    bundle = resolution.bundle
    try:
        specs = plan_inputs(
            args.inputs, id=args.id, title=args.title, description=args.description, resource=args.resource, cwd=Path.cwd()
        )
    except SourceArgsError as error:
        print(command_error("E_SOURCE_FAILED", error.path, error.message), file=sys.stderr)
        return 2
    results: list[CaptureResult] = []
    for spec in specs:
        try:
            result = capture(bundle, spec, sys.stdin.buffer if spec.via == "stdin" else None)
        except SourceArgsError as error:
            print(command_error("E_SOURCE_FAILED", error.path, error.message), file=sys.stderr)
            return 2
        except OSError as error:
            message = f"cannot write the Source: {error.strerror or error}"
            print(command_error("E_SOURCE_FAILED", _error_path(bundle, error.filename), message), file=sys.stderr)
            return 2
        results.append(result)
        if not args.json:
            print(_line(result))
    if args.json:
        print(json.dumps([_as_dict(result) for result in results], sort_keys=True))
    clean = all(result.outcome == "ok" and result.status != "kept" for result in results)
    return 0 if clean else 1
