"""Findings shared by okf.py validate and okf.py lint.

A Finding is one reported problem: its tier (ERROR for conformance, LINT for
house checks), a stable code, the bundle-relative path and a message. The
line() and key() formats match the legacy scripts/validate.py, so shim output
is unchanged. COMMAND_CODES are the codes a command prints when it cannot run
at all; they are not findings.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable, Iterable, Mapping

ERROR = "ERROR"
LINT = "LINT"

COMMAND_CODES: dict[str, str] = {
    "E_BUNDLE_MISSING": "the bundle directory does not exist",
    "E_CONFIG_INVALID": ".okf/config.yml cannot be used by okf.py lint or okf.py eval",
    "E_BASE_REF": "okf.py lint --base cannot read the base tree",
    "E_EMBED_FAILED": "okf.py embed cannot read the manifest or reach the provider",
    "E_INIT_FAILED": "okf.py init cannot scaffold the bundle or write the pointer",
    "E_UPGRADE_FAILED": "okf.py upgrade-bundle cannot vendor the scripts into the bundle",
    "E_SOURCE_FAILED": "okf.py source add cannot read an input or write the Source",
    "E_NOW_INVALID": "OKF_NOW is not an ISO 8601 instant",
    "E_SYNC_FAILED": "okf.py sync was run without --plan",
    "E_MIGRATE_FAILED": "okf.py migrate was given a bad actor or concept, or cannot write a page",
    "E_VERIFY_FAILED": "okf.py verify cannot resolve a concept or write its frontmatter",
    "E_COMMIT_FAILED": "okf.py commit cannot make the commit, branch or pull request",
    "E_NO_VIEWER": "okf.py open finds no viewer it may launch",
    "E_VIEWER_FAILED": "okf.py open cannot start the viewer, or the viewer exits with an error",
}


@dataclass(frozen=True)
class Finding:
    tier: str
    code: str
    path: str
    message: str

    def key(self) -> str:
        return f"{self.tier}:{self.code}:{self.path}:{self.message}"

    def line(self) -> str:
        return f"{self.tier} {self.code} {self.path}: {self.message}"


def sort_findings(findings: Iterable[Finding]) -> list[Finding]:
    """Return the findings ordered by (path, code, message)."""
    return sorted(findings, key=lambda f: (f.path, f.code, f.message))


def finding_dicts(
    findings: Iterable[Finding],
    extra: Callable[[Finding], Mapping[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Return one dict per finding with code, message, path and tier, plus extra(f) keys."""
    result: list[dict[str, Any]] = []
    for finding in findings:
        item: dict[str, Any] = {
            "code": finding.code,
            "message": finding.message,
            "path": finding.path,
            "tier": finding.tier,
        }
        if extra is not None:
            item.update(extra(finding))
        result.append(item)
    return result


def command_error(code: str, path: str, message: str) -> str:
    """Return the one-line `ERROR <code> <path>: <message>` a command prints when it cannot run."""
    return f"{ERROR} {code} {path}: {message}"
