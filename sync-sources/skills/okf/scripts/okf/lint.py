"""Deterministic house checks for okf.py lint (L_* codes).

These checks are not OKF v0.2 conformance rules; okf.py validate covers
conformance. Every finding is LINT tier and advisory, except that
`okf.py lint --gate` fails on a finding whose code is in the effective gate:
`.okf/config.yml` `lint.gate` when that key is present (even an empty list),
otherwise DEFAULT_GATE.

Settings come from the optional `lint` mapping in `.okf/config.yml`:
`gate` (a list of lint codes) and `oversized_tokens` (a positive integer).
The optional `trust`, `coverage` and `code_repo` keys are read by
`okf.trust.load_trust_settings` (PRD OKF-6 D11), and the time-dependent checks
use `now` from `okf.trust.now_utc` (`OKF_NOW`).
A `lint:` key with no value counts as absent. load_lint_settings never raises;
it returns the default settings together with the problems it found, and
okf.py lint refuses to run while there are any.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
import os
from pathlib import Path
import re
from typing import Any

from okf.code_evidence import CodeRepo, changed_evidence, resolve_code_repo
from okf.config import CONFIG_PATH, load_config
from okf.coverage import coverage_findings
from okf.doctor import SystemProbes
from okf.diagrams import diagram_findings
from okf.findings import LINT, Finding, sort_findings
from okf.index import is_source
from okf.links import markdown_links, resolve_concept_link, resolved_concept_links
from okf.model import ConceptDocument, concept_from_document
from okf.quotes import footnote_quotes, normalize_ws, quote_in
from okf.readable import body_digest
from okf.reading_path import path_findings, reading_path_id
from okf.reindex import BEGIN, END, listing_for_directory
from okf.sections import INBOUND_FILE, body_sections, load_inbound, resolve_address
from okf.trust import TrustSettings, load_trust_settings, now_utc, trust_findings
from okf.walk import BundleWalk, walk_bundle

CODES: dict[str, str] = {
    "L_DESCRIPTION_MISSING": "a concept has no description",
    "L_LINK_TARGET_MISSING": "a concept links to a concept that does not exist yet",
    "L_ORPHAN": "no other concept links to a concept",
    "L_INDEX_STALE": "an index.md marker section differs from what okf.py reindex would write",
    "L_OVERSIZED": "a concept body is over lint.oversized_tokens estimated tokens",
    "L_SECTION_ID_DUPLICATE": "two headings in a concept use the same section ID",
    "L_SECTION_ID_INVALID": "a heading's {#…} block does not match the section ID grammar",
    "L_INBOUND_INVALID": "references/inbound.yaml does not match its schema",
    "L_INBOUND_UNRESOLVED": "an address in references/inbound.yaml does not resolve",
    "L_SOURCE_MUTATED": "a Source body no longer matches its captured.sha256",
    "L_SOURCE_OUTCOME": "a Source has a non-ok or missing capture outcome",
    "L_QUOTE_NOT_IN_SOURCE": "a footnote quote is not in the Source it cites",
    "L_UNSOURCED": "an LLM-generated concept has no sources",
    "L_PATH_MISSING": "the reading path does not list a concept",
    "L_PATH_DUPLICATE": "the reading path lists a concept more than once",
    "L_PATH_STALE": "the reading path marker section differs from what okf.py reindex would write",
    "L_PATH_ORDER_INVALID": ".okf/reading-path.yml does not match its schema",
    "L_DIAGRAM_MANIFEST_INVALID": "the diagram manifest or raw/artifacts/live.yaml does not match its schema",
    "L_DIAGRAM_FILE_MISSING": "a current diagram's file is missing",
    "L_DIAGRAM_UNUSED": "no page embeds a current diagram",
    "L_DIAGRAM_NO_ALT": "a diagram embedding has no alt text",
    "L_DIAGRAM_NO_CAPTION": "a diagram embedding has no cited caption",
    "L_DIAGRAM_STALE": "a diagram's source version differs from the artifact's live version",
    "L_STALE": "a concept is past its stale_after instant",
    "L_DRAFT_AGE": "a draft is older than trust.draft_age_days",
    "L_CONTESTED": "a concept has a contested claim",
    "L_COVERAGE_QUIET": "a coverage topic has no concept or no recent update",
    "L_EVIDENCE_CHANGED": "a cited repo:<path>@<sha> changed in the code repo since that commit",
}
DEFAULT_GATE = frozenset({"L_INBOUND_INVALID", "L_INBOUND_UNRESOLVED", "L_SECTION_ID_DUPLICATE", "L_SECTION_ID_INVALID"})
DEFAULT_OVERSIZED_TOKENS = 4000
OUTCOME_PATTERN = re.compile(r"^(ok|silent|unreadable|skipped:[a-z0-9][a-z0-9-]*)$")
SHA256_PATTERN = re.compile(r"^[0-9a-f]{64}$")
QUOTE_PREVIEW = 80
NON_LLM_ACTORS = ("human:", "process:")


def is_answer(frontmatter: dict[str, Any]) -> bool:
    """An Answer filed back by /okf query (PRD OKF-7 D11)."""
    return str(frontmatter.get("type") or "").strip().casefold() == "answer"


@dataclass(frozen=True)
class LintSettings:
    gate: frozenset[str] = DEFAULT_GATE
    oversized_tokens: int = DEFAULT_OVERSIZED_TOKENS
    ignore: tuple[str, ...] = ()
    trust: TrustSettings = TrustSettings()


@dataclass(frozen=True)
class LintResult:
    findings: list[Finding] = field(default_factory=list)
    skipped: int = 0  # walked files that do not parse (okf.py validate reports them)
    notes: tuple[str, ...] = ()  # `note - …` lines for stderr, such as an unchecked L_EVIDENCE_CHANGED


def _parse_gate(raw: Any, errors: list[str]) -> frozenset[str] | None:
    if not isinstance(raw, list) or not all(isinstance(item, str) for item in raw):
        errors.append("lint.gate must be a list of lint codes")
        return None
    unknown = [code for code in dict.fromkeys(raw) if code not in CODES]
    errors.extend(f"lint.gate has unknown code {code}" for code in unknown)
    return None if unknown else frozenset(raw)


def _parse_oversized(raw: Any, errors: list[str]) -> int | None:
    if isinstance(raw, bool) or not isinstance(raw, int) or raw <= 0:
        errors.append("lint.oversized_tokens must be a positive integer")
        return None
    return raw


def load_lint_settings(bundle_root: Path) -> tuple[LintSettings, list[str]]:
    """Return the bundle's lint settings and its config problems (messages without the `.okf/config.yml ` prefix).

    When there is any problem the settings are the defaults with the config's ignore globs.
    """
    config = load_config(bundle_root)
    errors = [error.removeprefix(f"{CONFIG_PATH} ") for error in config.errors]
    raw_lint = config.data.get("lint")
    gate: frozenset[str] | None = DEFAULT_GATE
    oversized: int | None = DEFAULT_OVERSIZED_TOKENS
    if raw_lint is not None and not isinstance(raw_lint, dict):
        errors.append("lint must be a mapping")
    elif raw_lint is not None:
        if "gate" in raw_lint:
            gate = _parse_gate(raw_lint["gate"], errors)
        if "oversized_tokens" in raw_lint:
            oversized = _parse_oversized(raw_lint["oversized_tokens"], errors)
    trust, trust_errors = load_trust_settings(config)
    errors.extend(trust_errors)
    if errors or gate is None or oversized is None:
        return LintSettings(ignore=config.ignore), errors
    return LintSettings(gate=gate, oversized_tokens=oversized, ignore=config.ignore, trust=trust), errors


def _relative(root: Path, path: Path) -> str:
    return path.relative_to(root).as_posix()


def _check_description(concept: ConceptDocument, relative: str) -> list[Finding]:
    description = concept.frontmatter.get("description")
    if isinstance(description, str) and description.strip():
        return []
    return [Finding(LINT, "L_DESCRIPTION_MISSING", relative, "missing recommended description")]


def _check_link_targets(concept: ConceptDocument, relative: str, root: Path) -> list[Finding]:
    """D13: one finding per distinct missing target; a target is present when <bundle>/<target>.md is a file."""
    missing: dict[str, None] = {}
    for link in markdown_links(concept.body):
        target = resolve_concept_link(concept.path, link, root)
        if target is not None and not (root / f"{target}.md").is_file():
            missing[target] = None
    return [
        Finding(
            LINT,
            "L_LINK_TARGET_MISSING",
            relative,
            f"link target {target}.md does not exist; write the concept or fix the link",
        )
        for target in missing
    ]


def estimated_tokens(body: str) -> int:
    """D15: characters divided by four, rounded up (frontmatter excluded)."""
    return (len(body) + 3) // 4


def _check_oversized(concept: ConceptDocument, relative: str, limit: int) -> list[Finding]:
    tokens = estimated_tokens(concept.body)
    if tokens <= limit:
        return []
    return [
        Finding(
            LINT,
            "L_OVERSIZED",
            relative,
            f"body is about {tokens} tokens, over the {limit}-token limit; split it into smaller concepts",
        )
    ]


def _source_resources(frontmatter: dict[str, Any]) -> list[str]:
    raw = frontmatter.get("sources")
    entries = [raw] if isinstance(raw, dict) else raw if isinstance(raw, list) else []
    return [entry["resource"] for entry in entries if isinstance(entry, dict) and isinstance(entry.get("resource"), str)]


def _linked_concepts(concept: ConceptDocument, root: Path) -> set[str]:
    """Concept IDs this concept links to through body links and string sources[].resource values.

    A Source's body is captured text, so only its sources[].resource values count (D15).
    """
    targets = set() if is_source(concept.frontmatter) else set(resolved_concept_links(concept.path, concept.body, root))
    for resource in _source_resources(concept.frontmatter):
        target = resolve_concept_link(concept.path, resource, root)
        if target is not None:
            targets.add(target)
    targets.discard(concept.concept_id)
    return targets


def _check_orphans(walk: BundleWalk) -> list[Finding]:
    """D14: links from index.md, log.md and the concept itself do not count; an Answer is never an orphan (OKF-7 D11)."""
    linked: set[str] = set()
    for concept in walk.concepts:
        linked |= _linked_concepts(concept, walk.root)
    path_id = reading_path_id(walk)  # D9: index.md links the reading path
    return [
        Finding(LINT, "L_ORPHAN", _relative(walk.root, concept.path), "no other concept links to this concept")
        for concept in walk.concepts
        if concept.concept_id not in linked and concept.concept_id != path_id and not is_answer(concept.frontmatter)
    ]


def _check_section_ids(concept: ConceptDocument, relative: str) -> list[Finding]:
    findings: list[Finding] = []
    sections = body_sections(concept.body)
    id_counts: dict[str, int] = {}
    for section in sections:
        if section.section_id is not None:
            id_counts[section.section_id] = id_counts.get(section.section_id, 0) + 1
    for section_id, count in id_counts.items():
        if count > 1:
            findings.append(
                Finding(LINT, "L_SECTION_ID_DUPLICATE", relative, f"section ID {section_id} is used by {count} headings")
            )
    for section in sections:
        if section.invalid_id is not None:
            findings.append(
                Finding(
                    LINT,
                    "L_SECTION_ID_INVALID",
                    relative,
                    f'heading "{section.text}" has invalid section ID "{section.invalid_id}"; use a lowercase letter, '
                    "then lowercase letters, digits or hyphens, and do not start with fn- or fnref-",
                )
            )
    return findings


def _check_source(concept: ConceptDocument, relative: str) -> list[Finding]:
    """D14: a Source records an ok capture outcome and its body still matches captured.sha256."""
    captured = concept.frontmatter.get("captured")
    if not isinstance(captured, dict):
        message = "Source has no captured block, so its text cannot be verified; re-capture it with okf.py source add"
        return [Finding(LINT, "L_SOURCE_OUTCOME", relative, message)]
    findings: list[Finding] = []
    outcome = captured.get("outcome")
    if not isinstance(outcome, str) or not OUTCOME_PATTERN.match(outcome):
        message = "captured.outcome is missing or not one of ok, silent, unreadable, skipped:<reason>"
        findings.append(Finding(LINT, "L_SOURCE_OUTCOME", relative, message))
    elif outcome != "ok":
        reason = captured.get("reason")
        detail = f": {reason}" if isinstance(reason, str) and reason.strip() else ""
        resource = concept.frontmatter.get("resource")
        retry = f" {resource}" if isinstance(resource, str) and resource.strip() else ""
        message = f"capture outcome is {outcome}{detail}; retry with okf.py source add{retry}"
        findings.append(Finding(LINT, "L_SOURCE_OUTCOME", relative, message))
    sha256 = captured.get("sha256")
    if not isinstance(sha256, str) or not SHA256_PATTERN.match(sha256):
        message = "captured.sha256 is missing or not a SHA-256 hex digest, so the body cannot be checked"
        findings.append(Finding(LINT, "L_SOURCE_MUTATED", relative, message))
    elif body_digest(concept.body) != sha256:
        message = "body does not match captured.sha256; restore it from git or re-capture it with okf.py source add"
        findings.append(Finding(LINT, "L_SOURCE_MUTATED", relative, message))
    return findings


def _check_quotes(
    concept: ConceptDocument, relative: str, root: Path, sources_by_id: dict[str, ConceptDocument]
) -> list[Finding]:
    """D11: a quoted footnote whose label names a sources[] entry that resolves to a walked Source must quote it."""
    quotes = footnote_quotes(concept.body)
    if not quotes:
        return []
    resources: dict[str, str] = {}
    for ref in concept_from_document(concept, root).sources:
        if ref.id is not None:
            resources.setdefault(ref.id, ref.resource)
    messages: dict[str, None] = {}
    for item in quotes:
        resource = resources.get(item.label)
        target = resolve_concept_link(concept.path, resource, root) if resource is not None else None
        source = sources_by_id.get(target) if target is not None else None
        if source is None or quote_in(item.quote, source.body):
            continue
        shown = normalize_ws(item.quote)
        if len(shown) > QUOTE_PREVIEW:
            shown = shown[:QUOTE_PREVIEW] + "\u2026"
        messages[f'footnote [^{item.label}] quotes text that is not in {source.concept_id}: "{shown}"'] = None
    return [Finding(LINT, "L_QUOTE_NOT_IN_SOURCE", relative, message) for message in messages]


def _check_unsourced(concept: ConceptDocument, relative: str, root: Path) -> list[Finding]:
    """D13: a concept generated by an LLM actor (not human: or process:) must list its sources."""
    model = concept_from_document(concept, root)
    actor = model.generated.by if model.generated is not None else None
    if not actor or not actor.strip() or actor.startswith(NON_LLM_ACTORS) or model.sources:
        return []
    message = f"generated by {actor} but has no sources; cite the sources it was written from"
    return [Finding(LINT, "L_UNSOURCED", relative, message)]


def _check_index_stale(walk: BundleWalk) -> list[Finding]:
    """D16: only an existing index.md holding both markers is checked."""
    findings: list[Finding] = []
    for path in walk.index_files:
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue  # okf.py validate reports files it cannot read
        if BEGIN not in text or END not in text:
            continue
        current = text.split(BEGIN, 1)[1].split(END, 1)[0]
        if current != "\n" + listing_for_directory(walk.root, path.parent, walk):
            findings.append(
                Finding(
                    LINT,
                    "L_INDEX_STALE",
                    _relative(walk.root, path),
                    "marker-delimited index section is stale; run okf.py reindex",
                )
            )
    return findings


def _check_inbound(root: Path) -> list[Finding]:
    documents, errors = load_inbound(root)
    findings = [Finding(LINT, "L_INBOUND_INVALID", INBOUND_FILE, error) for error in errors]
    for document in documents:
        for address in document.cites:
            resolution = resolve_address(root, address)
            if resolution.status != "ok":
                findings.append(
                    Finding(
                        LINT,
                        "L_INBOUND_UNRESOLVED",
                        INBOUND_FILE,
                        f'"{document.title}" cites {address}, which does not resolve: {resolution.reason}',
                    )
                )
    return findings


def lint_bundle(
    bundle_root: Path,
    settings: LintSettings,
    *,
    now: datetime | None = None,
    code_repo: CodeRepo | None = None,
) -> LintResult:
    """Walk the bundle once and return its sorted lint findings.

    `now` defaults to `okf.trust.now_utc()`, which reads `OKF_NOW` and raises NowError on a bad value.
    `code_repo` defaults to resolving the bundle's own `code_repo` (PRD OKF-6 D15, D17); okf.py lint
    resolves it once and passes it for both trees of `--base`.
    """
    walk = walk_bundle(bundle_root, ignore_globs=settings.ignore)
    findings: list[Finding] = []
    sources_by_id = {concept.concept_id: concept for concept in walk.concepts if is_source(concept.frontmatter)}
    for concept in walk.concepts:
        relative = _relative(walk.root, concept.path)
        findings += _check_description(concept, relative)
        if is_source(concept.frontmatter):
            findings += _check_source(concept, relative)
            continue  # D15: a Source body is verbatim captured text, not authored text
        findings += _check_link_targets(concept, relative, walk.root)
        findings += _check_section_ids(concept, relative)
        findings += _check_oversized(concept, relative, settings.oversized_tokens)
        findings += _check_quotes(concept, relative, walk.root, sources_by_id)
        findings += _check_unsourced(concept, relative, walk.root)
    findings += _check_orphans(walk)
    findings += _check_index_stale(walk)
    findings += _check_inbound(walk.root)
    findings += path_findings(walk)
    findings += diagram_findings(walk)
    moment = now if now is not None else now_utc()
    findings += trust_findings(walk, settings.trust, moment)
    findings += coverage_findings(walk, settings.trust, moment)
    probes = SystemProbes()
    if code_repo is None:
        code_repo = resolve_code_repo(
            bundle_root, load_config(bundle_root), environ=os.environ, pointer=None, cwd=Path.cwd(), probes=probes
        )
    evidence = changed_evidence(walk, code_repo, probes)
    findings += evidence.findings
    notes = (evidence.note,) if evidence.note else ()
    return LintResult(findings=sort_findings(findings), skipped=len(walk.errors), notes=notes)
