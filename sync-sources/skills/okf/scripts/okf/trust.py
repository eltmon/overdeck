"""Trust and lifecycle helpers: instants, the injectable clock, trust settings and checks (PRD OKF-6 D9-D13).

Every time-dependent check reads `now` from `now_utc`, so tests and operators
pin the clock with the `OKF_NOW` environment variable instead of a flag.
`trust_findings` reports L_STALE, L_DRAFT_AGE and L_CONTESTED for okf.py lint;
Sources are exempt from all three.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
import os
from typing import Any, Mapping

from okf.config import BundleConfig
from okf.findings import LINT, Finding
from okf.index import is_source
from okf.model import Concept, concept_from_document
from okf.walk import BundleWalk

NOW_VARIABLE = "OKF_NOW"
DEFAULT_DRAFT_AGE_DAYS = 30
DEFAULT_COVERAGE_QUIET_DAYS = 90
DEFAULT_TYPE_KEY = "default"


class NowError(ValueError):
    """`OKF_NOW` is set but is not an ISO 8601 instant."""


def parse_instant(value: Any) -> datetime | None:
    """Return `value` as a timezone-aware UTC datetime, or None when it is not an instant (D9).

    A naive datetime or string is taken as UTC, and a date is midnight UTC.
    Python 3.10's `fromisoformat` cannot read a trailing `Z`, so it becomes `+00:00` first.
    """
    if isinstance(value, datetime):
        moment = value
    elif isinstance(value, date):
        moment = datetime(value.year, value.month, value.day)
    elif isinstance(value, str):
        text = value.strip()
        if text[-1:] in ("Z", "z"):
            text = text[:-1] + "+00:00"
        try:
            moment = datetime.fromisoformat(text)
        except ValueError:
            return None
    else:
        return None
    if moment.tzinfo is None or moment.utcoffset() is None:
        return moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc)


def format_instant(value: datetime) -> str:
    """Render `value` as `YYYY-MM-DDTHH:MM:SSZ` in UTC with whole seconds."""
    return value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def now_utc(environ: Mapping[str, str] | None = None) -> datetime:
    """Return `OKF_NOW` when it is set and not empty, otherwise the current UTC time (D10).

    Raises NowError when `OKF_NOW` is set but does not parse; its message is the
    `E_NOW_INVALID OKF_NOW: <message>` text a command reports.
    """
    env = os.environ if environ is None else environ
    raw = env.get(NOW_VARIABLE, "")
    if raw:
        moment = parse_instant(raw)
        if moment is None:
            raise NowError(f"{raw} is not an ISO 8601 instant")
        return moment
    return datetime.now(timezone.utc)


@dataclass(frozen=True)
class TrustSettings:
    """The `trust:`, `coverage:` settings of `.okf/config.yml` (D11)."""

    draft_age_days: int = DEFAULT_DRAFT_AGE_DAYS
    stale_after_days: tuple[tuple[str, int], ...] = ()
    coverage_topics: tuple[str, ...] = ()
    coverage_quiet_days: int = DEFAULT_COVERAGE_QUIET_DAYS


def _positive_int(value: Any) -> bool:
    return not isinstance(value, bool) and isinstance(value, int) and value > 0


def load_trust_settings(config: BundleConfig) -> tuple[TrustSettings, list[str]]:
    """Return the trust settings and their problems (messages without the `.okf/config.yml ` prefix).

    When there is any problem the settings are the defaults. `code_repo` is validated
    here too, so `okf.py lint` refuses a bad value; it is resolved by `okf.code_evidence`.
    """
    data = config.data
    errors: list[str] = []
    draft_age_days = DEFAULT_DRAFT_AGE_DAYS
    stale_after_days: tuple[tuple[str, int], ...] = ()
    coverage_topics: tuple[str, ...] = ()
    coverage_quiet_days = DEFAULT_COVERAGE_QUIET_DAYS

    raw_trust = data.get("trust")
    if raw_trust is not None and not isinstance(raw_trust, dict):
        errors.append("trust must be a mapping")
    elif raw_trust is not None:
        if "draft_age_days" in raw_trust:
            if _positive_int(raw_trust["draft_age_days"]):
                draft_age_days = raw_trust["draft_age_days"]
            else:
                errors.append("trust.draft_age_days must be a positive integer")
        if "stale_after_days" in raw_trust:
            raw_stale = raw_trust["stale_after_days"]
            if isinstance(raw_stale, dict) and all(
                isinstance(key, str) and key and _positive_int(days) for key, days in raw_stale.items()
            ):
                stale_after_days = tuple(raw_stale.items())
            else:
                errors.append("trust.stale_after_days must map concept types to positive integers")

    raw_coverage = data.get("coverage")
    if raw_coverage is not None and not isinstance(raw_coverage, dict):
        errors.append("coverage must be a mapping")
    elif raw_coverage is not None:
        if "topics" in raw_coverage:
            raw_topics = raw_coverage["topics"]
            if isinstance(raw_topics, list) and all(isinstance(topic, str) for topic in raw_topics):
                coverage_topics = tuple(raw_topics)
            else:
                errors.append("coverage.topics must be a list of strings")
        if "quiet_days" in raw_coverage:
            if _positive_int(raw_coverage["quiet_days"]):
                coverage_quiet_days = raw_coverage["quiet_days"]
            else:
                errors.append("coverage.quiet_days must be a positive integer")

    raw_repo = data.get("code_repo")
    if raw_repo is not None:
        if not isinstance(raw_repo, str) or not raw_repo.strip():
            errors.append("code_repo must be a non-empty string")

    if errors:
        return TrustSettings(), errors
    return (
        TrustSettings(
            draft_age_days=draft_age_days,
            stale_after_days=stale_after_days,
            coverage_topics=coverage_topics,
            coverage_quiet_days=coverage_quiet_days,
        ),
        errors,
    )


def _stale_rule(settings: TrustSettings, concept_type: str | None) -> tuple[str, int] | None:
    table = dict(settings.stale_after_days)
    if concept_type is not None and concept_type in table:
        return concept_type, table[concept_type]
    if DEFAULT_TYPE_KEY in table:
        return DEFAULT_TYPE_KEY, table[DEFAULT_TYPE_KEY]
    return None


def stale_days_for(settings: TrustSettings, concept_type: str | None) -> int | None:
    """Return the configured `stale_after_days` for `concept_type`, else its `default`, else None."""
    rule = _stale_rule(settings, concept_type)
    return None if rule is None else rule[1]


CONTESTED_SHAPE = "contested must be a list of {claim, sides, noted} with at least two sides each"
CLAIM_PREVIEW = 80
STALE_ADVICE = "re-check it against its sources and rewrite it, or ask a person to review it"


@dataclass(frozen=True)
class Staleness:
    """A concept's effective stale instant (D12): from `stale_after` or from a configured default."""

    since: datetime
    basis: str  # "explicit" or "default"
    days: int | None = None  # the configured stale_after_days, for a default
    anchor: datetime | None = None  # later of generated.at and the newest verified[].at, for a default
    rule: str | None = None  # the concept type or "default" whose days applied


def _anchor(concept: Concept) -> datetime | None:
    instants = [parse_instant(stamp.at) for stamp in concept.verified]
    if concept.generated is not None:
        instants.append(parse_instant(concept.generated.at))
    parsed = [instant for instant in instants if instant is not None]
    return max(parsed) if parsed else None


def staleness(concept: Concept, settings: TrustSettings) -> Staleness | str | None:
    """Return the concept's effective stale instant, a problem message, or None when nothing applies.

    The caller filters Sources and deprecated concepts. An explicit `stale_after` that does
    not parse is the problem message; with no `stale_after`, the configured default for the
    concept's type is added to its anchor, and no parseable anchor means None.
    """
    if "stale_after" in concept.frontmatter and concept.frontmatter["stale_after"] is not None:
        explicit = parse_instant(concept.frontmatter["stale_after"])
        if explicit is None:
            return f"stale_after {concept.stale_after} is not an ISO 8601 instant, so staleness cannot be checked"
        return Staleness(since=explicit, basis="explicit")
    rule = _stale_rule(settings, concept.type)
    anchor = _anchor(concept)
    if rule is None or anchor is None:
        return None
    key, days = rule
    return Staleness(since=anchor + timedelta(days=days), basis="default", days=days, anchor=anchor, rule=key)


def generated_at(concept: Concept) -> datetime | None:
    """Return the concept's parsed `generated.at`, or None."""
    return parse_instant(concept.generated.at) if concept.generated is not None else None


def draft_age_days(concept: Concept, now: datetime) -> int | None:
    """Return the whole days since `generated.at`, or None when it does not parse."""
    at = generated_at(concept)
    return None if at is None else (now - at) // timedelta(days=1)


def contested_claims(value: Any) -> list[str] | None:
    """Return the claim texts of a valid `contested` value, or None when its shape is wrong (D13)."""
    if not isinstance(value, list):
        return None
    claims: list[str] = []
    for entry in value:
        if not isinstance(entry, dict):
            return None
        claim, sides = entry.get("claim"), entry.get("sides")
        if not isinstance(claim, str) or not claim.strip():
            return None
        if not isinstance(sides, list) or len(sides) < 2:
            return None
        if not all(isinstance(side, dict) and "source" in side for side in sides):
            return None
        claims.append(" ".join(claim.split()))
    return claims


def _preview(text: str) -> str:
    return text if len(text) <= CLAIM_PREVIEW else text[: CLAIM_PREVIEW - 1] + "…"


def trust_concepts(walk: BundleWalk) -> list[Concept]:
    """Return every non-Source concept of the walk; Sources are exempt from the trust checks."""
    return [
        concept_from_document(document, walk.root) for document in walk.concepts if not is_source(document.frontmatter)
    ]


def stale_concepts(
    concepts: list[Concept], settings: TrustSettings, now: datetime
) -> list[tuple[Concept, Staleness | str]]:
    """Return the non-deprecated concepts that are stale at `now`, or whose `stale_after` does not parse (D12)."""
    stale: list[tuple[Concept, Staleness | str]] = []
    for concept in concepts:
        if concept.status == "deprecated":
            continue
        state = staleness(concept, settings)
        if isinstance(state, str) or (state is not None and now >= state.since):
            stale.append((concept, state))
    return stale


def draft_concepts(concepts: list[Concept]) -> list[Concept]:
    """Return the drafts: concepts whose status is draft."""
    return [concept for concept in concepts if concept.status == "draft"]


def contested_concepts(concepts: list[Concept]) -> list[tuple[Concept, list[str] | None]]:
    """Return the concepts with a non-empty `contested`, whatever their status, with their claims (None: bad shape)."""
    return [
        (concept, contested_claims(concept.frontmatter["contested"]))
        for concept in concepts
        if concept.frontmatter.get("contested")
    ]


def _stale_finding(concept: Concept, state: Staleness | str) -> Finding:
    if isinstance(state, str):
        return Finding(LINT, "L_STALE", concept.path, state)
    detail = ""
    if state.anchor is not None:
        detail = f" ({state.days} days after {format_instant(state.anchor)}, trust.stale_after_days for {state.rule})"
    return Finding(LINT, "L_STALE", concept.path, f"stale since {format_instant(state.since)}{detail}; {STALE_ADVICE}")


def _draft_finding(concept: Concept, settings: TrustSettings, now: datetime) -> list[Finding]:
    at = generated_at(concept)
    if at is None:
        return []
    age = (now - at) // timedelta(days=1)
    if age <= settings.draft_age_days:
        return []
    message = (
        f"draft for {age} days (since {format_instant(at)}), over the {settings.draft_age_days}-day limit; "
        "ask a person to review it (okf.py review)"
    )
    return [Finding(LINT, "L_DRAFT_AGE", concept.path, message)]


def _contested_finding(concept: Concept, claims: list[str] | None) -> Finding:
    if not claims:
        return Finding(LINT, "L_CONTESTED", concept.path, CONTESTED_SHAPE)
    message = (
        f'{len(claims)} contested claim(s), first: "{_preview(claims[0])}"; '
        "resolve it with a written note (references/trust.md)"
    )
    return Finding(LINT, "L_CONTESTED", concept.path, message)


def trust_findings(walk: BundleWalk, settings: TrustSettings, now: datetime) -> list[Finding]:
    """Return the L_STALE, L_DRAFT_AGE and L_CONTESTED findings of every non-Source concept (D12, D13)."""
    concepts = trust_concepts(walk)
    findings = [_stale_finding(concept, state) for concept, state in stale_concepts(concepts, settings, now)]
    for concept in draft_concepts(concepts):
        findings += _draft_finding(concept, settings, now)
    findings += [_contested_finding(concept, claims) for concept, claims in contested_concepts(concepts)]
    return findings
