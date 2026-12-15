"""okf write modes: one commit per write op with an Okf-Op trailer, and branch protection (PRD OKF-6 D5, D7).

`write_mode` reads `.okf/config.yml` `write_mode` (`direct`, `branch` or `pr`;
absent means `direct`). `branch_protection` asks GitHub, through `gh`, whether
the bundle's default branch blocks direct pushes; it answers unknown (`None`)
whenever it cannot tell, and an unknown never blocks a commit.

`commit_op` is the only code that commits (D5). It stages and commits only
the bundle directory, adds the `Okf-Op: <op>` trailer, and never pushes in
`direct` or `branch` mode; `pr` mode pushes the new branch and runs
`gh pr create`.

Probes are any object with `which(name)` and `run(argv, cwd=None)`, such as
`okf.doctor.SystemProbes`; git and gh writes go through an `okf.init.Runner`.
`okf.init` imports `okf.doctor`, so `okf.doctor` imports this module inside
a function, never at module level.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
import re

from okf.code_evidence import Probes
from okf.config import CONFIG_PATH, BundleConfig, load_config
from okf.init import GH_TIMEOUT, GIT_TIMEOUT, Runner
from okf.validate import validate_bundle

WRITE_MODES = ("direct", "branch", "pr")
DEFAULT_WRITE_MODE = "direct"
WRITE_MODE_ERROR = "write_mode must be one of direct, branch, pr"
OP_PATTERN = re.compile(r"^[a-z][a-z0-9-]{0,39}$")
SUMMARY_LIMIT = 200
BRANCH_ATTEMPTS = 99
TRAILER_KEY = "Okf-Op"
PROTECTING_RULES = ("pull_request", "required_status_checks", "update")
GITHUB_URLS = (
    re.compile(r"^https://github\.com/(?P<owner>[^/\s]+)/(?P<repo>[^/\s]+?)(?:\.git)?/?$", re.IGNORECASE),
    re.compile(r"^git@github\.com:(?P<owner>[^/\s]+)/(?P<repo>[^/\s]+?)(?:\.git)?$", re.IGNORECASE),
    re.compile(r"^ssh://git@github\.com/(?P<owner>[^/\s]+)/(?P<repo>[^/\s]+?)(?:\.git)?/?$", re.IGNORECASE),
)


@dataclass(frozen=True)
class Protection:
    default_branch: str | None
    protected: bool | None  # None when it cannot be told
    detail: str


def write_mode(config: BundleConfig) -> tuple[str, str | None]:
    """Return (mode, error): absent is ("direct", None); an invalid value is (its text, WRITE_MODE_ERROR)."""
    raw = config.data.get("write_mode")
    if raw is None:
        return DEFAULT_WRITE_MODE, None
    if isinstance(raw, str) and raw in WRITE_MODES:
        return raw, None
    return str(raw), WRITE_MODE_ERROR


def github_repo(url: str) -> str | None:
    """Return `owner/repo` for a GitHub HTTPS, SCP-like or ssh URL, else None (D7 step 3)."""
    for pattern in GITHUB_URLS:
        match = pattern.match(url.strip())
        if match:
            return f"{match.group('owner')}/{match.group('repo')}"
    return None


def _first_line(result: tuple[int, str] | None) -> str | None:
    if result is None or result[0] != 0:
        return None
    lines = [line.strip() for line in result[1].splitlines() if line.strip()]
    return lines[0] if lines else None


def _default_branch(bundle: Path, repo: str, probes: Probes) -> str | None:
    ref = _first_line(probes.run(["git", "-C", str(bundle), "symbolic-ref", "--short", "refs/remotes/origin/HEAD"]))
    if ref:
        return ref.removeprefix("origin/")
    if probes.which("gh") is None:
        return None
    return _first_line(
        probes.run(["gh", "repo", "view", repo, "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"])
    )


def branch_protection(bundle: Path, probes: Probes) -> Protection:
    """Report whether GitHub blocks direct pushes to the bundle's default branch (D7)."""
    if probes.which("git") is None:
        return Protection(None, None, "git is not on PATH")
    origin = _first_line(probes.run(["git", "-C", str(bundle), "remote", "get-url", "origin"]))
    if origin is None:
        return Protection(None, None, "no origin remote")
    repo = github_repo(origin)
    if repo is None:
        return Protection(None, None, "origin is not a GitHub repository")
    branch = _default_branch(bundle, repo, probes)
    if branch is None:
        return Protection(None, None, "default branch unknown")
    if probes.which("gh") is None:
        return Protection(branch, None, "gh is not on PATH")

    answer = probes.run(["gh", "api", f"repos/{repo}/branches/{branch}", "--jq", ".protected"])
    lines = [line.strip() for line in answer[1].splitlines()] if answer is not None and answer[0] == 0 else []
    flag = next((line for line in lines if line in ("true", "false")), None)
    if flag is None:
        return Protection(branch, None, "gh api failed")
    if flag == "true":
        return Protection(branch, True, f"{branch} has branch protection")

    rules = probes.run(["gh", "api", f"repos/{repo}/rules/branches/{branch}", "--jq", '[.[].type] | join(",")'])
    names = (_first_line(rules) or "").split(",")
    matched = [name.strip() for name in names if name.strip() in PROTECTING_RULES]
    if matched:
        return Protection(branch, True, f"{branch} has repository rules ({', '.join(matched)})")
    return Protection(branch, False, f"{branch} is not protected")


def protection_advice(mode: str, protection: Protection) -> str | None:
    """Return the D8 advice when a direct write would hit a protected default branch, else None."""
    if mode != "direct" or protection.protected is not True:
        return None
    return (
        f"write_mode is direct but {protection.default_branch} is protected; "
        f"set write_mode: branch or pr in {CONFIG_PATH}"
    )


class CommitError(Exception):
    """A problem that stops okf.py commit; `path` is the bundle-relative path or `.` the error names."""

    def __init__(self, path: str, message: str) -> None:
        super().__init__(f"{path}: {message}")
        self.path = path
        self.message = message


@dataclass(frozen=True)
class CommitResult:
    mode: str
    status: str  # "committed" or "nothing"
    branch: str  # the branch that holds the commit (the current branch when nothing was committed)
    sha: str | None
    pr_url: str | None
    lines: tuple[str, ...]  # stdout lines, already prefixed "ok - "


def _git(runner: Runner, bundle: Path, *args: str, timeout: float = GIT_TIMEOUT) -> tuple[int, str]:
    return runner.run(["git", *args], bundle, timeout)


def _first(output: str) -> str:
    lines = [line.strip() for line in output.splitlines() if line.strip()]
    return lines[0] if lines else "no output"


def _check_message(op: str, summary: str) -> str:
    if not OP_PATTERN.match(op):
        raise CommitError(
            ".", f"op {op} must be 1 to 40 lowercase letters, digits or hyphens, starting with a letter"
        )
    text = summary.strip()
    if not text or "\n" in text or "\r" in text:
        raise CommitError(".", "summary must be one non-empty line")
    if len(text) > SUMMARY_LIMIT:
        raise CommitError(".", f"summary is {len(text)} characters; the limit is {SUMMARY_LIMIT}")
    return text


def _preconditions(bundle: Path, mode: str, runner: Runner, ignore: tuple[str, ...]) -> str:
    """Check D5 preconditions 1 to 4 and the pr-mode tools; return the current branch."""
    if runner.which("git") is None:
        raise CommitError(".", "git is not on PATH")
    code, output = _git(runner, bundle, "rev-parse", "--is-inside-work-tree")
    if code != 0 or output.strip() != "true":
        raise CommitError(".", "the bundle is not inside a git work tree")
    code, output = _git(runner, bundle, "symbolic-ref", "--short", "-q", "HEAD")
    if code != 0 or not output.strip():
        raise CommitError(".", "HEAD is detached; switch to a branch first")
    branch = output.strip()
    findings = validate_bundle(bundle, ignore_globs=ignore)
    if findings:
        first = findings[0]
        raise CommitError(
            first.path, f"okf.py validate reports {len(findings)} error(s), first {first.code}: {first.message}"
        )
    if mode in ("branch", "pr"):
        code, _output = _git(runner, bundle, "rev-parse", "--verify", "-q", "HEAD")
        if code != 0:
            raise CommitError(
                ".", "the bundle repository has no commits yet; make the first commit with write_mode direct or by hand"
            )
    if mode == "pr":
        if runner.which("gh") is None:
            raise CommitError(".", "gh is not on PATH; write_mode pr needs the GitHub CLI")
        code, output = runner.run(["gh", "auth", "status"], bundle, GH_TIMEOUT)
        if code != 0:
            raise CommitError(".", f"gh is not signed in ({_first(output)}); run gh auth login")
        code, _output = _git(runner, bundle, "remote", "get-url", "origin")
        if code != 0:
            raise CommitError(".", "the bundle repository has no origin remote; write_mode pr pushes to origin")
    return branch


def _commit(bundle: Path, subject: str, op: str, runner: Runner) -> str:
    code, output = _git(runner, bundle, "add", "-A", "--", ".")
    if code != 0:
        raise CommitError(".", f"git add failed: {_first(output)}")
    code, output = _git(runner, bundle, "commit", "-q", "-m", subject, "-m", f"{TRAILER_KEY}: {op}", "--", ".")
    if code != 0:
        raise CommitError(".", f"git commit failed: {_first(output)}")
    code, output = _git(runner, bundle, "rev-parse", "--short", "HEAD")
    return output.strip() if code == 0 else "HEAD"


def _free_branch(bundle: Path, op: str, now: datetime, runner: Runner) -> str:
    base = f"okf/{op}-{now.astimezone(timezone.utc).date().isoformat()}"
    for attempt in range(1, BRANCH_ATTEMPTS + 1):
        name = base if attempt == 1 else f"{base}-{attempt}"
        code, _output = _git(runner, bundle, "show-ref", "--verify", "-q", f"refs/heads/{name}")
        if code != 0:
            return name
    raise CommitError(".", f"branches {base} to {base}-{BRANCH_ATTEMPTS} already exist; merge or delete some")


def _switch_back(bundle: Path, original: str, runner: Runner) -> None:
    code, output = _git(runner, bundle, "switch", "-q", original)
    if code != 0:
        raise CommitError(".", f"could not switch back to {original}: {_first(output)}")


def commit_op(bundle: Path, op: str, summary: str, *, runner: Runner, probes: Probes, now: datetime) -> CommitResult:
    """Commit the bundle's changes as one write op, following its write_mode (D5); raise CommitError."""
    text = _check_message(op, summary)
    subject = f"okf {op}: {text}"
    config = load_config(bundle)
    mode, error = write_mode(config)
    if error is not None:
        raise CommitError(CONFIG_PATH, error)
    original = _preconditions(bundle, mode, runner, config.ignore)

    code, output = _git(runner, bundle, "status", "--porcelain", "--untracked-files=all", "--", ".")
    if code != 0:
        raise CommitError(".", f"git status failed: {_first(output)}")
    if not output.strip():
        return CommitResult(mode, "nothing", original, None, None, ("ok - nothing to commit",))

    if mode == "direct":
        protection = branch_protection(bundle, probes)
        if protection.protected is True and original == protection.default_branch:
            raise CommitError(
                ".",
                f"{original} is protected on GitHub, so a direct push would be rejected; "
                f"set write_mode: branch or pr in {CONFIG_PATH}",
            )
        sha = _commit(bundle, subject, op, runner)
        line = f"ok - committed {sha} on {original} (write_mode direct); push when ready"
        return CommitResult(mode, "committed", original, sha, None, (line,))

    name = _free_branch(bundle, op, now, runner)
    code, output = _git(runner, bundle, "switch", "-q", "-c", name)
    if code != 0:
        raise CommitError(".", f"git switch -c {name} failed: {_first(output)}")
    try:
        sha = _commit(bundle, subject, op, runner)
    except CommitError:
        _switch_back(bundle, original, runner)
        raise
    if mode == "branch":
        _switch_back(bundle, original, runner)
        line = f"ok - committed {sha} on {name}; back on {original}; merge {name} when it has been reviewed"
        return CommitResult(mode, "committed", name, sha, None, (line,))

    code, output = _git(runner, bundle, "push", "-q", "-u", "origin", name, timeout=GH_TIMEOUT)
    if code != 0:
        _switch_back(bundle, original, runner)
        raise CommitError(".", f"git push failed: {_first(output)}; the commit is on local branch {name}")
    body = f"{TRAILER_KEY}: {op}\n\n{text}\n\nCreated by okf.py commit (write_mode pr)."
    code, output = runner.run(
        ["gh", "pr", "create", "--base", original, "--head", name, "--title", subject, "--body", body],
        bundle,
        GH_TIMEOUT,
    )
    _switch_back(bundle, original, runner)
    if code != 0:
        raise CommitError(".", f"branch {name} is pushed but gh pr create failed: {_first(output)}; open the PR by hand")
    lines = [line.strip() for line in output.splitlines() if line.strip()]
    url = lines[-1] if lines else name
    return CommitResult(mode, "committed", name, sha, url, (f"ok - opened {url}",))
