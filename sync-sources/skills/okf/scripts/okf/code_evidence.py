"""Code evidence: repo:<path>@<sha> citations, the code repo checkout, changed evidence (PRD OKF-6 D14-D16).

A concept cites code with a `sources[]` resource `repo:<path>@<sha>`: a file
in the paired code repository, pinned to a commit. `resolve_code_repo` finds
the local checkout from `.okf/config.yml` `code_repo` or `OKF_CODE_REPO`; it
never clones, fetches or touches the network. `changed_evidence` reports each
citation whose file changed after its commit as L_EVIDENCE_CHANGED, and
`sync_candidates` turns those findings and re-captured Sources into the
`okf.py sync --plan` list (D18).

Probes are any object with `which(name)` and `run(argv, cwd=None)`, such as
`okf.doctor.SystemProbes`; this module does not import `okf.doctor`, which
imports it.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import re
from typing import Mapping, Protocol

from okf.config import CONFIG_PATH, BundleConfig
from okf.findings import LINT, Finding
from okf.index import is_source
from okf.links import resolve_concept_link
from okf.model import concept_from_document
from okf.trust import format_instant, generated_at
from okf.walk import BundleWalk

REPO_CITATION = re.compile(r"^repo:/?(?P<path>[^@\s]+)@(?P<sha>[0-9a-fA-F]{7,40})$")
CLONE_URL = re.compile(r"^(?:https?|ssh|git)://|^[\w.-]+@[\w.-]+:")
SCP_URL = re.compile(r"^[\w.-]+@([\w.-]+):(?!//)(.*)$")
CODE_REPO_VARIABLE = "OKF_CODE_REPO"
NOT_CONFIGURED = f"no code_repo in {CONFIG_PATH}"
REACHABLE = "reachable"


class Probes(Protocol):
    def which(self, name: str) -> str | None: ...

    def run(self, argv: list[str], cwd: Path | None = None) -> tuple[int, str] | None: ...


@dataclass(frozen=True)
class RepoCitation:
    concept_id: str
    concept_path: str  # bundle-relative POSIX path of the citing concept
    path: str  # file path inside the code repo, relative to its root
    sha: str
    resource: str


@dataclass(frozen=True)
class CodeRepo:
    configured: bool
    value: str | None
    path: Path | None  # the checkout's git toplevel when reachable
    reachable: bool
    detail: str


@dataclass(frozen=True)
class EvidenceResult:
    findings: tuple[Finding, ...]
    cited: int  # concepts with at least one repo: citation
    note: str | None


def repo_citations(walk: BundleWalk) -> list[RepoCitation]:
    """Return the repo:<path>@<sha> citations of non-Source, non-deprecated concepts (D14)."""
    citations: dict[tuple[str, str, str], RepoCitation] = {}
    for document in walk.concepts:
        if is_source(document.frontmatter):
            continue
        concept = concept_from_document(document, walk.root)
        if concept.status == "deprecated":
            continue
        for source in concept.sources:
            match = REPO_CITATION.match(source.resource.strip())
            if match is None:
                continue
            path, sha = match.group("path"), match.group("sha")
            citations.setdefault(
                (concept.concept_id, path, sha),
                RepoCitation(concept.concept_id, concept.path, path, sha, source.resource),
            )
    return [citations[key] for key in sorted(citations)]


def normalize_remote(url: str) -> str:
    """Return `host/owner/repo` for a clone URL, so HTTPS, SCP-like and ssh forms compare equal (D15)."""
    text = url.strip()
    scp = SCP_URL.match(text)
    if scp:
        host, rest = scp.groups()
    else:
        text = re.sub(r"^(?:https?|ssh|git)://", "", text)
        text = re.sub(r"^[^@/]+@", "", text)  # the user in ssh://git@host/...
        host, _, rest = text.partition("/")
        host = host.split(":", 1)[0]  # a port
    rest = rest.strip("/")
    if rest.endswith(".git"):
        rest = rest[: -len(".git")]
    return f"{host.lower()}/{rest}"


def _git(probes: Probes, path: Path, *args: str) -> tuple[int, str] | None:
    return probes.run(["git", "-C", str(path), *args])


def _first_line(result: tuple[int, str] | None) -> str | None:
    if result is None or result[0] != 0:
        return None
    lines = result[1].strip().splitlines()
    return lines[0].strip() if lines else None


def _unreachable(value: str | None, detail: str, *, configured: bool = True) -> CodeRepo:
    return CodeRepo(configured=configured, value=value, path=None, reachable=False, detail=detail)


def _url_checkout(url: str, pointer: Path | None, cwd: Path, probes: Probes) -> Path | None:
    candidates: list[Path] = []
    if pointer is not None:
        candidates.append(pointer.parent)
    toplevel = _first_line(_git(probes, cwd, "rev-parse", "--show-toplevel"))
    if toplevel:
        candidates.append(Path(toplevel))
    wanted = normalize_remote(url)
    for candidate in candidates:
        origin = _first_line(_git(probes, candidate, "remote", "get-url", "origin"))
        if origin and normalize_remote(origin) == wanted:
            return candidate
    return None


def resolve_code_repo(
    bundle: Path,
    config: BundleConfig,
    *,
    environ: Mapping[str, str],
    pointer: Path | None,
    cwd: Path,
    probes: Probes,
) -> CodeRepo:
    """Find the local checkout of the code repo (D15). Never clones, fetches or uses the network."""
    override = environ.get(CODE_REPO_VARIABLE, "")
    raw = config.data.get("code_repo")
    if override:
        value: str = override
    elif raw is None:
        return _unreachable(None, NOT_CONFIGURED, configured=False)
    elif not isinstance(raw, str) or not raw.strip():
        return _unreachable(None, "code_repo must be a non-empty string")
    else:
        value = raw.strip()
    if probes.which("git") is None:
        return _unreachable(value, "git is not on PATH")

    if override:
        candidate = (cwd / Path(value).expanduser()).resolve()
    elif CLONE_URL.match(value):
        found = _url_checkout(value, pointer, cwd, probes)
        if found is None:
            return _unreachable(
                value, f"code_repo {value} has no local checkout here; run from a checkout or set {CODE_REPO_VARIABLE}"
            )
        candidate = found
    else:
        candidate = (bundle / Path(value).expanduser()).resolve()

    if _first_line(_git(probes, candidate, "rev-parse", "--is-inside-work-tree")) != "true":
        return _unreachable(value, f"{value} is not a git work tree")
    if _first_line(_git(probes, candidate, "rev-parse", "--is-shallow-repository")) != "false":
        return _unreachable(value, f"code repo {candidate} is a shallow clone; fetch its full history")
    toplevel = _first_line(_git(probes, candidate, "rev-parse", "--show-toplevel"))
    root = Path(toplevel) if toplevel else candidate
    return CodeRepo(configured=True, value=value, path=root, reachable=True, detail=REACHABLE)


def _citation_message(citation: RepoCitation, repo: Path, probes: Probes) -> str | None:
    sha, path, sha7 = citation.sha, citation.path, citation.sha[:7]
    exists = _git(probes, repo, "cat-file", "-e", f"{sha}^{{commit}}")
    if exists is None or exists[0] != 0:
        return f"cites repo:{path}@{sha}, but commit {sha} is not in the code repo; cite the evidence at a current commit"
    log = _git(probes, repo, "log", "--format=%h%x09%cs", f"{sha}..HEAD", "--", path)
    lines = [line for line in log[1].splitlines() if line.strip()] if log is not None and log[0] == 0 else []
    if lines:
        latest, _, day = lines[0].partition("\t")
        return (
            f"repo:{path}@{sha7} changed in {len(lines)} commit(s) (latest {latest} on {day}); "
            "rewrite this concept from its sources (okf.py sync --plan)"
        )
    present = _git(probes, repo, "cat-file", "-e", f"{sha}:{path}")
    if present is None or present[0] != 0:
        return f"repo:{path} does not exist at {sha7}; fix the citation"
    return None


def changed_evidence(walk: BundleWalk, code_repo: CodeRepo, probes: Probes) -> EvidenceResult:
    """Return one L_EVIDENCE_CHANGED finding per failing repo: citation (D16).

    Each distinct (path, sha) is checked once. With citations but no reachable
    code repo there are no findings and `note` says why.
    """
    citations = repo_citations(walk)
    cited = len({citation.concept_id for citation in citations})
    if cited == 0:
        return EvidenceResult(findings=(), cited=0, note=None)
    if not code_repo.reachable or code_repo.path is None:
        return EvidenceResult(findings=(), cited=cited, note=f"note - L_EVIDENCE_CHANGED not checked: {code_repo.detail}")
    cache: dict[tuple[str, str], str | None] = {}
    findings: list[Finding] = []
    for citation in citations:
        key = (citation.path, citation.sha)
        if key not in cache:
            cache[key] = _citation_message(citation, code_repo.path, probes)
        message = cache[key]
        if message is not None:
            findings.append(Finding(LINT, "L_EVIDENCE_CHANGED", citation.concept_path, message))
    return EvidenceResult(findings=tuple(findings), cited=cited, note=None)


@dataclass(frozen=True)
class SyncCandidate:
    concept_id: str
    path: str
    reasons: tuple[str, ...]


def sync_candidates(walk: BundleWalk, evidence: EvidenceResult) -> list[SyncCandidate]:
    """Return the non-Source, non-deprecated concepts to rewrite, sorted by concept ID (D18).

    Reasons are the concept's L_EVIDENCE_CHANGED messages, then one line per cited Source whose
    `generated.at` is later than the concept's, sorted by Source ID.
    """
    documents = {document.concept_id: document for document in walk.concepts}
    sources = {concept_id for concept_id, document in documents.items() if is_source(document.frontmatter)}
    evidence_by_path: dict[str, list[str]] = {}
    for finding in evidence.findings:
        evidence_by_path.setdefault(finding.path, []).append(finding.message)
    candidates: list[SyncCandidate] = []
    for concept_id in sorted(documents):
        if concept_id in sources:
            continue
        document = documents[concept_id]
        concept = concept_from_document(document, walk.root)
        if concept.status == "deprecated":
            continue
        reasons = list(evidence_by_path.get(concept.path, []))
        written = generated_at(concept)
        recaptured: dict[str, str] = {}
        for ref in concept.sources if written is not None else ():
            source_id = resolve_concept_link(document.path, ref.resource, walk.root)
            if source_id not in sources or source_id in recaptured:
                continue
            captured = generated_at(concept_from_document(documents[source_id], walk.root))
            if captured is not None and captured > written:
                recaptured[source_id] = (
                    f"source {source_id} re-captured at {format_instant(captured)} "
                    f"after this concept was generated at {format_instant(written)}"
                )
        reasons += [recaptured[source_id] for source_id in sorted(recaptured)]
        if reasons:
            candidates.append(SyncCandidate(concept_id=concept_id, path=concept.path, reasons=tuple(reasons)))
    return candidates
