"""Retrieval over a bundle: addresses, BM25, optional vectors (RRF) and optional mnemos.

search() never fails on retrieval problems; it degrades and says why in the
returned SearchResult (PRD OKF-3 §5.3, D7-D10):

- an address query (`concept-id#section-id`) returns that one section and never
  opens the index;
- a query with no BM25 hit returns tier `none` and the root index for navigation;
- Source concepts are excluded inside the ranked SQL unless include_sources;
- configuration problems come back as warning strings in backend["warnings"],
  which the command prints. The library prints nothing.
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from pathlib import Path
import json
import re
import sqlite3
import subprocess
from typing import Any

import yaml

from okf.config import BundleConfig, load_config
from okf.embed import QUERY_TIMEOUT, EmbedError, current_vectors, load_bundle_manifest, profile_config, profile_dim, provider_embed
from okf.frontmatter import OkfError, split_frontmatter
from okf.index import concept_description, concept_title, open_index
from okf.model import _status, trust_tier
from okf.sections import parse_address, resolve_address, section_text

STOPWORDS = frozenset(
    {
        "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does", "for", "from",
        "has", "have", "how", "i", "if", "in", "is", "it", "its", "of", "on", "or", "should", "that", "the",
        "this", "to", "was", "what", "when", "where", "which", "who", "why", "will", "with",
    }
)  # fmt: skip
RRF_K = 60
REASON_LIMIT = 160
MNEMOS_TIMEOUT = 30
BACKENDS = ("builtin", "mnemos")
INDEX_BEGIN = "<!-- OKF:INDEX:BEGIN -->"
INDEX_END = "<!-- OKF:INDEX:END -->"
BM25_SQL = """
SELECT c.*, bm25(concepts_fts, 1.0, 2.0, 2.0, 1.0) AS score
FROM concepts_fts JOIN concepts c ON c.rowid = concepts_fts.rowid
WHERE concepts_fts MATCH ? AND (? OR c.is_source = 0)
ORDER BY score ASC, c.id ASC LIMIT ?
"""


@dataclass(frozen=True)
class Hit:
    concept_id: str  # for an address: the full address
    path: str
    type: str
    title: str
    description: str
    status: str
    trust_tier: str
    body: str  # full body; for an address, the section text
    source: str  # "bm25" | "vector" | "bm25+vector" | "mnemos" | "address"
    rank: int  # 1-based
    score: float | None
    section: str | None = None


@dataclass(frozen=True)
class SearchResult:
    query: str
    tier: str  # hybrid | bm25-only | mnemos | address | address-unresolved | none
    hits: tuple[Hit, ...]
    vectors: dict[str, Any]  # {"status": off|used|unavailable|skipped, "profile": str|None, "reason": str|None}
    backend: dict[str, Any]  # {"configured": builtin|mnemos, "used": builtin|mnemos, "reason": str|None, "warnings": [str]}
    navigation: str | None = None  # root index text for tier none
    error: str | None = None  # address-unresolved reason
    skipped_files: int = 0  # walk errors in the index


def query_terms(query: str) -> list[str]:
    """The query's words with stopwords dropped, unless that leaves none (D8)."""
    terms = re.findall(r"\w+", query)
    return [term for term in terms if term.lower() not in STOPWORDS] or terms


def fts_match(query: str) -> str | None:
    """Quote each query term as an FTS5 string and join with OR; None when the query has no word."""
    terms = query_terms(query)
    if not terms:
        return None
    return " OR ".join('"' + term.replace('"', '""') + '"' for term in terms)


def navigation_text(bundle_root: Path) -> str:
    """The root index.md marker section (or its whole body) for a query with no hit."""
    path = bundle_root / "index.md"
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return "(no root index.md)"
    try:
        _frontmatter, body = split_frontmatter(text)
    except (OkfError, yaml.YAMLError):  # a root index without usable frontmatter is still navigation text
        body = text
    if INDEX_BEGIN in body and INDEX_END in body.split(INDEX_BEGIN, 1)[1]:
        return body.split(INDEX_BEGIN, 1)[1].split(INDEX_END, 1)[0].strip("\n")
    return body.strip()


def _vectors(status: str, profile: str | None = None, reason: str | None = None) -> dict[str, Any]:
    return {"status": status, "profile": profile, "reason": reason}


def resolve_backend(config: BundleConfig, requested: str | None) -> dict[str, Any]:
    """Pick builtin or mnemos from the argument or .okf/config.yml `search.backend` (D9, D10)."""
    warnings = list(config.errors)
    configured = "builtin"
    if requested is not None:
        configured = requested if requested in BACKENDS else "builtin"
    else:
        section = config.data.get("search")
        if section is not None and not isinstance(section, dict):
            warnings.append("search must be a mapping; using builtin")
        elif isinstance(section, dict) and section.get("backend") is not None:
            if section["backend"] in BACKENDS:
                configured = section["backend"]
            else:
                warnings.append("search.backend must be builtin or mnemos; using builtin")
    return {"configured": configured, "used": "builtin", "reason": None, "warnings": warnings}


def _address_result(root: Path, query: str, backend: dict[str, Any]) -> SearchResult:
    resolution = resolve_address(root, query)
    if resolution.status != "ok" or resolution.concept is None or resolution.section is None:
        return SearchResult(query, "address-unresolved", (), _vectors("skipped"), backend, error=resolution.reason)
    frontmatter = resolution.concept.frontmatter
    hit = Hit(
        concept_id=query,
        path=f"{resolution.concept_id}.md",
        type=str(frontmatter.get("type") or ""),
        title=concept_title(frontmatter, resolution.concept_id),
        description=concept_description(frontmatter),
        status=_status(frontmatter.get("status")),
        trust_tier=trust_tier(frontmatter),
        body=section_text(resolution.concept.body, resolution.section),
        source="address",
        rank=1,
        score=None,
        section=resolution.section.section_id,
    )
    return SearchResult(query, "address", (hit,), _vectors("skipped"), backend)


def _row_hit(row: sqlite3.Row, source: str, rank: int, score: float | None) -> Hit:
    return Hit(
        concept_id=row["id"],
        path=row["path"],
        type=row["type"],
        title=row["title"],
        description=row["description"],
        status=row["status"],
        trust_tier=row["trust_tier"],
        body=row["body"],
        source=source,
        rank=rank,
        score=score,
    )


def bm25_hits(conn: sqlite3.Connection, match: str, limit: int, include_sources: bool) -> list[Hit]:
    rows = conn.execute(BM25_SQL, (match, int(include_sources), limit)).fetchall()
    return [_row_hit(row, "bm25", rank, float(row["score"])) for rank, row in enumerate(rows, start=1)]


def _reason(error: BaseException) -> str:
    return " ".join(str(error).split())[:REASON_LIMIT]


def vector_hits(
    conn: sqlite3.Connection, root: Path, query: str, limit: int, include_sources: bool, profile: str | None
) -> tuple[list[Hit], dict[str, Any]]:
    """Rank concepts by their current vectors (D5); any EmbedError degrades with a reason (D6, D7)."""
    try:
        manifest = load_bundle_manifest(root)
    except EmbedError as error:
        return [], _vectors("unavailable", None, _reason(error))
    if manifest is None:
        return [], _vectors("off")
    name: str | None = None
    try:
        name, profile_cfg = profile_config(manifest, profile)
        dim = profile_dim(profile_cfg)
        stored = current_vectors(root, manifest, name)
        rows = conn.execute("SELECT * FROM concepts WHERE (? OR is_source = 0)", (int(include_sources),)).fetchall()
        candidates = [
            (row, stored[row["id"]][1])
            for row in rows
            if row["id"] in stored and stored[row["id"]][0] == row["content_hash"] and len(stored[row["id"]][1]) == dim
        ]
        if not candidates:
            raise EmbedError(f"no current vectors for profile {name}; run okf.py embed")
        query_vector = provider_embed(profile_cfg, [query], timeout=QUERY_TIMEOUT)[0]
    except EmbedError as error:
        return [], _vectors("unavailable", name, _reason(error))
    scored = [
        (sum(a * b for a, b in zip(query_vector, vector)), row)
        for row, vector in candidates
        if len(vector) == len(query_vector)
    ]
    scored.sort(key=lambda item: (-item[0], item[1]["id"]))
    hits = [_row_hit(row, "vector", rank, round(score, 6)) for rank, (score, row) in enumerate(scored[:limit], start=1)]
    return hits, _vectors("used", name)


def rrf_merge(bm25: list[Hit], vectors: list[Hit], limit: int) -> list[Hit]:
    """Reciprocal-rank fusion: score = sum of 1 / (RRF_K + rank) over both lists."""
    by_id: dict[str, Hit] = {}
    scores: dict[str, float] = {}
    sources: dict[str, set[str]] = {}
    for result_set in (bm25, vectors):
        for rank, hit in enumerate(result_set, start=1):
            by_id.setdefault(hit.concept_id, hit)
            scores[hit.concept_id] = scores.get(hit.concept_id, 0.0) + (1.0 / (RRF_K + rank))
            sources.setdefault(hit.concept_id, set()).add(hit.source)
    ordered = sorted(scores, key=lambda concept_id: (-scores[concept_id], concept_id))
    return [
        replace(by_id[concept_id], source="+".join(sorted(sources[concept_id])), rank=rank, score=round(scores[concept_id], 6))
        for rank, concept_id in enumerate(ordered[:limit], start=1)
    ]


def _mnemos_items(root: Path, query: str, limit: int) -> tuple[list[Any] | None, str | None]:
    """Run mnemos; return (items, None) or (None, one-line reason)."""
    command = ["mnemos", "search", str(root), query, "--json", "--limit", str(limit)]
    try:
        proc = subprocess.run(command, capture_output=True, text=True, timeout=MNEMOS_TIMEOUT, check=False)
    except FileNotFoundError:
        return None, "mnemos not found on PATH"
    except subprocess.TimeoutExpired:
        return None, f"mnemos timed out after {MNEMOS_TIMEOUT}s"
    except OSError as error:
        return None, f"mnemos could not run: {error}"
    if proc.returncode != 0:
        detail = " ".join((proc.stderr or "").split())
        return None, f"mnemos exited {proc.returncode}" + (f": {detail}" if detail else "")
    try:
        items = json.loads(proc.stdout or "")
    except ValueError:
        return None, "mnemos printed output that is not JSON"
    if not isinstance(items, list):
        return None, "mnemos printed JSON that is not a list"
    return items, None


def mnemos_hits(conn: sqlite3.Connection, items: list[Any], limit: int, include_sources: bool) -> list[Hit]:
    """Map mnemos items to concepts in the fresh index; unknown IDs and (by default) Sources are dropped."""
    hits: list[Hit] = []
    seen: set[str] = set()
    for item in items:
        if not isinstance(item, dict):
            continue
        citation = str(item.get("citation") or item.get("file") or "")
        concept_id = citation.split("#", 1)[0].removesuffix(".md")
        if not concept_id or concept_id in seen:
            continue
        row = conn.execute("SELECT * FROM concepts WHERE id = ? AND (? OR is_source = 0)", (concept_id, int(include_sources))).fetchone()
        if row is None:
            continue
        seen.add(concept_id)
        hits.append(_row_hit(row, "mnemos", len(hits) + 1, None))
        if len(hits) == limit:
            break
    return hits


def search(
    bundle_root: Path,
    query: str,
    *,
    limit: int = 10,
    include_sources: bool = False,
    profile: str | None = None,
    backend: str | None = None,
) -> SearchResult:
    root = bundle_root.resolve()
    config = load_config(root)
    backend_info = resolve_backend(config, backend)
    if "#" in query and parse_address(query) is not None:
        return _address_result(root, query, backend_info)

    conn, refresh = open_index(root, ignore_globs=config.ignore)
    try:
        skipped = len(refresh.errors)
        if backend_info["configured"] == "mnemos":
            items, reason = _mnemos_items(root, query, limit)
            if items is None:
                backend_info["reason"] = (reason or "mnemos failed")[:REASON_LIMIT]
            else:
                backend_info["used"] = "mnemos"
                hits = mnemos_hits(conn, items, limit, include_sources)
                if hits:
                    return SearchResult(query, "mnemos", tuple(hits), _vectors("skipped"), backend_info, skipped_files=skipped)
                return SearchResult(
                    query, "none", (), _vectors("skipped"), backend_info, navigation=navigation_text(root), skipped_files=skipped
                )
        match = fts_match(query)
        hits = bm25_hits(conn, match, limit, include_sources) if match is not None else []
        if not hits:
            return SearchResult(
                query, "none", (), _vectors("skipped"), backend_info, navigation=navigation_text(root), skipped_files=skipped
            )
        vector_list, vectors = vector_hits(conn, root, query, limit, include_sources, profile)
        if vectors["status"] == "used":
            return SearchResult(query, "hybrid", tuple(rrf_merge(hits, vector_list, limit)), vectors, backend_info, skipped_files=skipped)
        return SearchResult(query, "bm25-only", tuple(hits), vectors, backend_info, skipped_files=skipped)
    finally:
        conn.close()
