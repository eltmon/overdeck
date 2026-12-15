"""okf.py review: list what awaits a person (PRD OKF-6 D19, WI-11).

Five groups, each sorted by concept ID: drafts, contested concepts, stale
concepts, failed Sources and changed code evidence. The checks are the ones
okf.py lint runs (okf.trust, okf.code_evidence); review shows every draft,
not only the ones over trust.draft_age_days.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
import json
from pathlib import Path
from typing import Any

from okf.code_evidence import CodeRepo, Probes, changed_evidence
from okf.index import is_source
from okf.lint import LintSettings
from okf.model import concept_from_document
from okf.trust import (
    CONTESTED_SHAPE,
    Staleness,
    contested_concepts,
    draft_concepts,
    format_instant,
    generated_at,
    stale_concepts,
    trust_concepts,
)
from okf.walk import BundleWalk, walk_bundle

NEXT = "next - a person reviews each page; only a person runs okf.py verify <id> --by human:<id>"
NOTHING = "ok - nothing to review"


@dataclass(frozen=True)
class DraftItem:
    concept: str
    path: str
    generated_by: str | None
    generated_at: str | None
    age_days: int | None
    trust_tier: str


@dataclass(frozen=True)
class ContestedItem:
    concept: str
    path: str
    claims: tuple[str, ...]


@dataclass(frozen=True)
class StaleItem:
    concept: str
    path: str
    stale_since: str
    basis: str  # "explicit" or "default"
    days: int | None
    anchor: str | None


@dataclass(frozen=True)
class FailedSource:
    concept: str
    path: str
    outcome: str  # the captured.outcome, or "missing"
    reason: str | None
    resource: str | None


@dataclass(frozen=True)
class EvidenceItem:
    concept: str
    path: str
    messages: tuple[str, ...]


@dataclass(frozen=True)
class Review:
    now: str
    drafts: tuple[DraftItem, ...]
    contested: tuple[ContestedItem, ...]
    stale: tuple[StaleItem, ...]
    failed_sources: tuple[FailedSource, ...]
    evidence_checked: bool
    evidence_detail: str | None
    changed_evidence: tuple[EvidenceItem, ...]

    def is_empty(self) -> bool:
        return not (self.drafts or self.contested or self.stale or self.failed_sources or self.changed_evidence)


def _text(value: Any) -> str | None:
    return None if value is None or str(value) == "" else str(value)


def _failed_sources(walk: BundleWalk) -> list[FailedSource]:
    failed: list[FailedSource] = []
    for document in walk.concepts:
        if not is_source(document.frontmatter):
            continue
        captured = document.frontmatter.get("captured")
        outcome = captured.get("outcome") if isinstance(captured, dict) else None
        if outcome == "ok":
            continue
        concept = concept_from_document(document, walk.root)
        failed.append(
            FailedSource(
                concept=concept.concept_id,
                path=concept.path,
                outcome=_text(outcome) or "missing",
                reason=_text(captured.get("reason")) if isinstance(captured, dict) else None,
                resource=concept.resource,
            )
        )
    return failed


def collect_review(
    bundle: Path, settings: LintSettings, *, now: datetime, code_repo: CodeRepo, probes: Probes
) -> Review:
    """Walk the bundle once and gather the five review groups (D19)."""
    walk = walk_bundle(bundle, ignore_globs=settings.ignore)
    concepts = trust_concepts(walk)

    drafts = []
    for concept in draft_concepts(concepts):
        at = generated_at(concept)
        drafts.append(
            DraftItem(
                concept=concept.concept_id,
                path=concept.path,
                generated_by=concept.generated.by if concept.generated is not None else None,
                generated_at=format_instant(at) if at is not None else None,
                age_days=(now - at) // timedelta(days=1) if at is not None else None,
                trust_tier=concept.trust_tier,
            )
        )
    contested = [
        ContestedItem(concept.concept_id, concept.path, tuple(claims) if claims else (CONTESTED_SHAPE,))
        for concept, claims in contested_concepts(concepts)
    ]
    stale = []
    for concept, state in stale_concepts(concepts, settings.trust, now):
        if not isinstance(state, Staleness):
            continue  # an unparseable stale_after is a lint finding, not a known stale page
        anchor = format_instant(state.anchor) if state.anchor is not None else None
        stale.append(
            StaleItem(concept.concept_id, concept.path, format_instant(state.since), state.basis, state.days, anchor)
        )

    evidence = changed_evidence(walk, code_repo, probes)
    ids = {concept.path: concept.concept_id for concept in concepts}
    grouped: dict[str, list[str]] = {}
    for finding in evidence.findings:
        grouped.setdefault(finding.path, []).append(finding.message)
    items = [EvidenceItem(ids.get(path, path), path, tuple(messages)) for path, messages in grouped.items()]
    checked = evidence.note is None

    def by_id(item: Any) -> str:
        return item.concept

    return Review(
        now=format_instant(now),
        drafts=tuple(sorted(drafts, key=by_id)),
        contested=tuple(sorted(contested, key=by_id)),
        stale=tuple(sorted(stale, key=by_id)),
        failed_sources=tuple(sorted(_failed_sources(walk), key=by_id)),
        evidence_checked=checked,
        evidence_detail=None if checked else code_repo.detail,
        changed_evidence=tuple(sorted(items, key=by_id)),
    )


def _draft_line(item: DraftItem) -> str:
    age = f"{item.age_days} days ago" if item.age_days is not None else "age unknown"
    return f"* {item.concept} - generated by {item.generated_by or '-'} at {item.generated_at or '-'}, {age}; {item.trust_tier}"


def _contested_line(item: ContestedItem) -> str:
    noun = "claim" if len(item.claims) == 1 else "claims"
    return f"* {item.concept} - {len(item.claims)} {noun}: {'; '.join(item.claims)}"


def _stale_line(item: StaleItem) -> str:
    basis = "stale_after" if item.basis == "explicit" else f"trust.stale_after_days, {item.days} days after {item.anchor}"
    return f"* {item.concept} - stale since {item.stale_since} ({basis})"


def _failed_line(item: FailedSource) -> str:
    reason = f": {item.reason}" if item.reason else ""
    return f"* {item.concept} - {item.outcome}{reason} ({item.resource or '-'})"


def render_text(review: Review) -> str:
    lines = [f"review - as of {review.now}", f"## Drafts ({len(review.drafts)})"]
    lines += [_draft_line(item) for item in review.drafts]
    lines.append(f"## Contested ({len(review.contested)})")
    lines += [_contested_line(item) for item in review.contested]
    lines.append(f"## Stale ({len(review.stale)})")
    lines += [_stale_line(item) for item in review.stale]
    lines.append(f"## Failed sources ({len(review.failed_sources)})")
    lines += [_failed_line(item) for item in review.failed_sources]
    lines.append(f"## Changed evidence ({len(review.changed_evidence)})")
    if not review.evidence_checked:
        lines.append(f"  not checked: {review.evidence_detail}")
    for item in review.changed_evidence:
        lines.append(f"* {item.concept}")
        lines += [f"  - {message}" for message in item.messages]
    lines.append(NOTHING if review.is_empty() else NEXT)
    return "\n".join(lines) + "\n"


def render_json(review: Review) -> str:
    payload = {
        "now": review.now,
        "drafts": [
            {
                "concept": item.concept,
                "path": item.path,
                "generated_by": item.generated_by,
                "generated_at": item.generated_at,
                "age_days": item.age_days,
                "trust_tier": item.trust_tier,
            }
            for item in review.drafts
        ],
        "contested": [{"concept": i.concept, "path": i.path, "claims": list(i.claims)} for i in review.contested],
        "stale": [
            {"concept": i.concept, "path": i.path, "stale_since": i.stale_since, "basis": i.basis} for i in review.stale
        ],
        "failed_sources": [
            {"concept": i.concept, "path": i.path, "outcome": i.outcome, "reason": i.reason, "resource": i.resource}
            for i in review.failed_sources
        ],
        "changed_evidence": {
            "checked": review.evidence_checked,
            "detail": review.evidence_detail,
            "items": [
                {"concept": i.concept, "path": i.path, "messages": list(i.messages)} for i in review.changed_evidence
            ],
        },
    }
    return json.dumps(payload, sort_keys=True)
