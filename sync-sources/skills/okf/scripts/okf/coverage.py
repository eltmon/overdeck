"""Coverage topics and L_COVERAGE_QUIET (PRD OKF-6 D13, WI-3).

Topics come from the bullets under root `schema.md` `## Coverage topics` and
from `.okf/config.yml` `coverage.topics`. A topic is covered by a concept whose
tag, concept ID segment or title has the same slug. Lint reports a topic with
no covering concept, or whose newest covering `generated.at` is more than
`coverage.quiet_days` whole days before `now`.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
import re

from okf.config import CONFIG_PATH
from okf.findings import LINT, Finding
from okf.frontmatter import normalize_newlines
from okf.index import is_source
from okf.model import Concept, concept_from_document
from okf.trust import TrustSettings, format_instant, generated_at
from okf.walk import BundleWalk

SCHEMA_FILE = "schema.md"
SCHEMA_ID = "schema"
TOPICS_HEADING = re.compile(r"^#{1,6}\s+Coverage topics\b", re.IGNORECASE)
BULLET = re.compile(r"^[-*]\s+(.+)$")
LINK = re.compile(r"\[([^\]]*)\]\([^)]*\)")
CUT = re.compile(r" - | — |: ")


@dataclass(frozen=True)
class Topic:
    text: str
    slug: str
    path: str  # where the topic is declared: schema.md or .okf/config.yml


def topic_slug(text: str) -> str:
    """Return the lowercase, hyphen-separated slug used to match a topic."""
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")


def _topic_text(item: str) -> str:
    text = LINK.sub(r"\1", item).replace("`", "")
    return CUT.split(text, maxsplit=1)[0].strip()


def schema_topics(root: Path) -> list[str]:
    """Return the bullet topics under the first `Coverage topics` heading of root `schema.md`."""
    try:
        text = normalize_newlines((root / SCHEMA_FILE).read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError):
        return []
    topics: list[str] = []
    inside = False
    for line in text.split("\n"):
        if not inside:
            inside = bool(TOPICS_HEADING.match(line))
            continue
        if line.startswith("#"):
            break
        match = BULLET.match(line)
        if match:
            topic = _topic_text(match.group(1))
            if topic:
                topics.append(topic)
    return topics


def _topics(root: Path, settings: TrustSettings) -> list[Topic]:
    topics: list[Topic] = []
    seen: set[str] = set()
    declared = [(text, SCHEMA_FILE) for text in schema_topics(root)]
    declared += [(_topic_text(text), CONFIG_PATH) for text in settings.coverage_topics]
    for text, path in declared:
        slug = topic_slug(text)
        if not text or slug in seen:
            continue
        seen.add(slug)
        topics.append(Topic(text=text, slug=slug, path=path))
    return topics


def _slugs(concept: Concept) -> set[str]:
    names = [*concept.tags, *concept.concept_id.split("/")]
    if concept.title:
        names.append(concept.title)
    return {slug for slug in (topic_slug(name) for name in names) if slug}


def coverage_findings(walk: BundleWalk, settings: TrustSettings, now: datetime) -> list[Finding]:
    """Return one L_COVERAGE_QUIET finding per uncovered or quiet coverage topic."""
    topics = _topics(walk.root, settings)
    if not topics:
        return []
    concepts = [
        concept
        for concept in (concept_from_document(document, walk.root) for document in walk.concepts)
        if not is_source(concept.frontmatter) and concept.status != "deprecated" and concept.concept_id != SCHEMA_ID
    ]
    slugs = {concept.concept_id: _slugs(concept) for concept in concepts}
    findings: list[Finding] = []
    for topic in topics:
        covering = [concept for concept in concepts if topic.slug in slugs[concept.concept_id]]
        if not covering:
            message = f'coverage topic "{topic.text}" has no concept; write one or remove the topic'
            findings.append(Finding(LINT, "L_COVERAGE_QUIET", topic.path, message))
            continue
        dated = [(at, concept.concept_id) for concept in covering if (at := generated_at(concept)) is not None]
        if not dated:
            continue
        newest, newest_id = max(dated)
        days = (now - newest) // timedelta(days=1)
        if days > settings.coverage_quiet_days:
            message = (
                f'coverage topic "{topic.text}" has had no update for {days} days '
                f"(newest: {newest_id} at {format_instant(newest)}); the limit is {settings.coverage_quiet_days} days"
            )
            findings.append(Finding(LINT, "L_COVERAGE_QUIET", topic.path, message))
    return findings
