"""Retrieval eval: golden questions from .okf/config.yml and recall@k (PRD OKF-3 §5.8, D11).

A question passes when every expected concept ID is in the top k hits of
okf.search.search (Sources excluded). Overall recall is the mean of the
per-question recall. eval is a gate, so an unusable config is an error, never
a silent default. Import as `from okf.eval import run_eval`, never
`from okf import eval` (that shadows the builtin).
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

from okf.config import load_config
from okf.index import open_index
from okf.search import search

DEFAULT_K = 5
DEFAULT_THRESHOLD = 1.0


@dataclass(frozen=True)
class Question:
    q: str
    expect: tuple[str, ...]
    k: int


@dataclass(frozen=True)
class EvalConfig:
    questions: tuple[Question, ...]
    threshold: float


@dataclass(frozen=True)
class QuestionResult:
    question: Question
    top: tuple[str, ...]
    recall: float
    missing_ids: tuple[str, ...]  # expected IDs that are not concepts in the bundle


def _positive_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def _question(raw: Any, number: int, default_k: int, errors: list[str]) -> Question | None:
    where = f"eval question {number}"
    if not isinstance(raw, dict):
        errors.append(f"{where} must be a mapping")
        return None
    q = raw.get("q")
    expect = raw.get("expect")
    k = raw.get("k", default_k)
    problems = []
    if not isinstance(q, str) or not q.strip():
        problems.append(f"{where} q must be a non-empty string")
    if not isinstance(expect, list) or not expect or not all(isinstance(item, str) and item for item in expect):
        problems.append(f"{where} expect must be a non-empty list of concept IDs")
    if not _positive_int(k):
        problems.append(f"{where} k must be a positive integer")
    errors.extend(problems)
    if problems:
        return None
    return Question(q=q, expect=tuple(dict.fromkeys(expect)), k=k)


def load_eval_config(bundle_root: Path) -> tuple[EvalConfig | None, list[str]]:
    """Return (config, []) or (None, error messages)."""
    config = load_config(bundle_root)
    errors = list(config.errors)
    if errors:
        return None, errors
    raw = config.data.get("eval")
    if raw is None:
        return None, ["eval has no questions"]
    default_k, threshold, questions_raw = DEFAULT_K, DEFAULT_THRESHOLD, raw
    if isinstance(raw, dict):
        default_k = raw.get("k", DEFAULT_K)
        threshold = raw.get("threshold", DEFAULT_THRESHOLD)
        questions_raw = raw.get("questions")
        if not _positive_int(default_k):
            errors.append("eval.k must be a positive integer")
            default_k = DEFAULT_K
        if isinstance(threshold, bool) or not isinstance(threshold, (int, float)) or not 0 <= threshold <= 1:
            errors.append("eval.threshold must be a number from 0 to 1")
    elif not isinstance(raw, list):
        return None, ["eval must be a list of questions or a mapping with questions"]
    if not isinstance(questions_raw, list) or not questions_raw:
        errors.append("eval has no questions" if not questions_raw else "eval.questions must be a list")
        return None, errors
    questions = [_question(item, number, default_k, errors) for number, item in enumerate(questions_raw, start=1)]
    if errors:
        return None, errors
    return EvalConfig(questions=tuple(q for q in questions if q is not None), threshold=float(threshold)), []


def run_eval(bundle_root: Path, config: EvalConfig) -> tuple[list[QuestionResult], float]:
    """Return (per-question results, overall recall)."""
    root = bundle_root.resolve()
    conn, _refresh = open_index(root)
    try:
        concept_ids = {row["id"] for row in conn.execute("SELECT id FROM concepts")}
    finally:
        conn.close()
    results: list[QuestionResult] = []
    for question in config.questions:
        found = search(root, question.q, limit=question.k)
        top = tuple(hit.concept_id for hit in found.hits)
        hits = sum(1 for concept_id in question.expect if concept_id in top)
        results.append(
            QuestionResult(
                question=question,
                top=top,
                recall=hits / len(question.expect),
                missing_ids=tuple(concept_id for concept_id in question.expect if concept_id not in concept_ids),
            )
        )
    overall = sum(result.recall for result in results) / len(results) if results else 0.0
    return results, overall
