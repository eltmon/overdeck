"""okf.py eval: run the golden questions in .okf/config.yml and gate on recall@k."""

from __future__ import annotations

import argparse
import json
import sys

from okf.cli import resolve_or_report
from okf.config import CONFIG_PATH, load_config
from okf.eval import load_eval_config, run_eval
from okf.findings import command_error
from okf.search import resolve_backend

NAME = "eval"
HELP = "measure retrieval recall@k on the golden questions in .okf/config.yml"
DESCRIPTION = (
    "Run each eval question in .okf/config.yml through the same search okf.py extract uses (Sources "
    "excluded) and report recall@k: the share of its expected concept IDs found in the top k hits. "
    "Exits 0 when the mean recall is at or above eval.threshold (default 1.0) and 1 below it. "
    "A missing or invalid eval block prints ERROR E_CONFIG_INVALID .okf/config.yml: <problem> and exits 2."
)


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--json", action="store_true", help="print the result as JSON")


def run(args: argparse.Namespace) -> int:
    resolution = resolve_or_report(args)
    if resolution is None:
        return 2
    config, errors = load_eval_config(resolution.bundle)
    if config is None:
        for error in errors:
            print(command_error("E_CONFIG_INVALID", CONFIG_PATH, error), file=sys.stderr)
        return 2
    for warning in resolve_backend(load_config(resolution.bundle), None)["warnings"]:
        print(f"warning - {warning}", file=sys.stderr)
    results, recall = run_eval(resolution.bundle, config)
    passed = recall >= config.threshold
    for result in results:
        for concept_id in result.missing_ids:
            print(f"note - expected id {concept_id} is not a concept in the bundle", file=sys.stderr)
    if args.json:
        payload = {
            "questions": [
                {"q": r.question.q, "k": r.question.k, "expect": list(r.question.expect), "top": list(r.top), "recall": r.recall}
                for r in results
            ],
            "recall": recall,
            "threshold": config.threshold,
            "passed": passed,
        }
        print(json.dumps(payload, sort_keys=True))
        return 0 if passed else 1
    for result in results:
        status = "ok" if result.recall >= 1.0 else "miss"
        line = f"{status:<4} recall@{result.question.k} {result.recall:.2f}  {result.question.q}"
        if status == "miss":
            got = ", ".join(result.top) or "nothing"
            line += f"  (expected {', '.join(result.question.expect)}; got {got})"
        print(line)
    verdict = "ok" if passed else "below threshold"
    print(f"recall {recall:.2f} over {len(results)} question(s); threshold {config.threshold:.2f} - {verdict}")
    return 0 if passed else 1
