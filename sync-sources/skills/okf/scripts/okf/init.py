"""Scaffold an OKF bundle and connect it to its code repository (OKF-4 D6, D9-D15).

init_bundle() never overwrites an existing file except the idempotent cases in D6.
Every check runs before the first write, so a rejected init writes nothing.
Subprocesses go through a Runner so tests never reach the real gh or the user's git config.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from typing import Any, Mapping, Protocol

import yaml

import okf
from okf.doctor import skill_dir
from okf.log import append_log_entry, format_op_entry, log_day
from okf.reindex import reindex_directory
from okf.resolve import POINTER
from okf.upgrade import VERSION_PATH, parse_version, read_vendored_version, vendor_into

GIT_TIMEOUT = 30.0
GH_TIMEOUT = 120.0
GITHUB_HANDLE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$")
REPO_ROOT_ONLY = (".github", "CODEOWNERS")  # GitHub reads these only at the repository root (D13)
DISCOVERY_MARKER = "<!-- okf:discovery -->"
INSTRUCTION_FILES = ("AGENTS.md", "CLAUDE.md")  # searched and appended to in this order (D11)


class InitError(Exception):
    """A problem that stops init; .path is the path the command error names."""

    def __init__(self, path: str, message: str) -> None:
        super().__init__(f"{path}: {message}")
        self.path = path
        self.message = message


class Runner(Protocol):
    def which(self, name: str) -> str | None: ...

    def run(self, argv: list[str], cwd: Path, timeout: float) -> tuple[int, str]: ...


@dataclass
class SubprocessRunner:
    """Runs real subprocesses; env None means os.environ. An OSError or timeout is exit 127."""

    env: Mapping[str, str] | None = None

    def which(self, name: str) -> str | None:
        path = self.env.get("PATH") if self.env is not None else None
        return shutil.which(name, path=path)

    def run(self, argv: list[str], cwd: Path, timeout: float) -> tuple[int, str]:
        try:
            proc = subprocess.run(
                argv,
                cwd=cwd,
                env=dict(self.env) if self.env is not None else None,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                timeout=timeout,
                check=False,
            )
        except subprocess.TimeoutExpired:
            return 127, f"{argv[0]} timed out after {timeout:g}s"
        except OSError as error:
            return 127, f"{argv[0]}: {error.strerror or error}"
        return proc.returncode, proc.stdout or ""


@dataclass(frozen=True)
class InitResult:
    bundle: Path
    actions: tuple[str, ...]  # "created <path>", "updated <path>", "ran git init in <path>", ...
    notes: tuple[str, ...]  # complete lines, already prefixed "note - " or "next - "


def _first_line(text: str) -> str:
    for line in text.splitlines():
        if line.strip():
            return line.strip()
    return "no output"


def find_code_repo(cwd: Path, ceiling: Path | None = None) -> Path | None:
    """The nearest directory from cwd up to ceiling (default: the filesystem root) that holds .git (D21)."""
    start = cwd.resolve()
    stop = ceiling.resolve() if ceiling is not None else None
    for directory in (start, *start.parents):
        if (directory / ".git").exists():
            return directory
        if directory == stop:
            return None
    return None


def _inside(path: Path, root: Path) -> bool:
    return path != root and root in path.parents


def plan_target(code_repo: Path, cwd: Path, dir_arg: str | None, local_arg: str | None) -> tuple[Path, str, str]:
    """Return (target, "peer" or "local", pointer value) for the D9 target rules; raise InitError."""
    repo = code_repo.resolve()
    if dir_arg and local_arg:
        raise InitError(dir_arg, "--dir and --local cannot be used together")
    if local_arg:
        if Path(local_arg).is_absolute():
            raise InitError(local_arg, "--local must be a relative subdirectory of the code repository")
        target = (repo / local_arg).resolve()
        if not _inside(target, repo):
            raise InitError(local_arg, "--local must be a subdirectory of the code repository")
        mode = "local"
    else:
        if dir_arg:
            target = (cwd / dir_arg).resolve()
            if target == repo or _inside(target, repo):
                raise InitError(dir_arg, "--dir is inside the code repository; use --local <subdir>")
        else:
            target = repo.parent / f"{repo.name}-knowledge"
        mode = "peer"
    return target, mode, Path(os.path.relpath(target, repo)).as_posix()


def resolve_owner(code_repo: Path, runner: Runner) -> str | None:
    """The CODEOWNERS owner: git config github.user, else user.name, when it is a GitHub handle (D12)."""
    for key in ("github.user", "user.name"):
        code, output = runner.run(["git", "config", "--get", key], code_repo, GIT_TIMEOUT)
        value = output.strip()
        if code == 0 and GITHUB_HANDLE.match(value):
            return value
    return None


def _read_pointer(pointer: Path) -> dict[str, Any]:
    try:
        data = yaml.safe_load(pointer.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, yaml.YAMLError) as error:
        raise InitError(str(pointer), f"does not parse: {' '.join(str(error).split())}") from error
    if not isinstance(data, dict) or not isinstance(data.get("bundle"), str) or not data["bundle"]:
        raise InitError(str(pointer), "must be a mapping with a non-empty string bundle")
    return data


def check_pointer(code_repo: Path, target: Path) -> dict[str, Any] | None:
    """The existing .okf.yml when it points at target, None when there is none; InitError otherwise (D10)."""
    pointer = code_repo / POINTER
    if not pointer.is_file():
        return None
    data = _read_pointer(pointer)
    if (code_repo / data["bundle"]).resolve() != target.resolve():
        raise InitError(
            str(pointer),
            f"{POINTER} already points at {data['bundle']}; pass --dir <that path> or remove {POINTER}",
        )
    return data


def _yaml_scalar(value: str) -> str:
    """value as a YAML scalar: plain when it loads back unchanged, else double-quoted."""
    try:
        if yaml.safe_load(f"key: {value}") == {"key": value}:
            return value
    except yaml.YAMLError:
        pass
    return json.dumps(value)


def write_pointer(code_repo: Path, value: str, remote: str | None) -> str | None:
    """Write .okf.yml, or add a missing remote line to a matching one; return the action or None (D10)."""
    pointer = code_repo / POINTER
    if not pointer.exists():
        text = f"bundle: {_yaml_scalar(value)}\n"
        if remote:
            text += f"remote: {_yaml_scalar(remote)}\n"
        pointer.write_text(text, encoding="utf-8")
        return f"created {POINTER}"
    if not remote or "remote" in _read_pointer(pointer):
        return None
    text = pointer.read_text(encoding="utf-8")
    if text and not text.endswith("\n"):
        text += "\n"
    pointer.write_text(f"{text}remote: {_yaml_scalar(remote)}\n", encoding="utf-8")
    return f"updated {POINTER}"


def discovery_line(value: str) -> str:
    """The one line that tells agents where the bundle is (D11)."""
    return (
        f"- Project knowledge: the OKF bundle at `{value}` (see `{POINTER}`). "
        f"Read its `index.md` first; use `/okf` to update it. {DISCOVERY_MARKER}"
    )


def ensure_discovery_line(code_repo: Path, value: str) -> str | None:
    """Leave exactly one discovery line in AGENTS.md or CLAUDE.md; return the action or None (D11)."""
    line = discovery_line(value)
    for name in INSTRUCTION_FILES:
        path = code_repo / name
        if not path.is_file():
            continue
        lines = path.read_text(encoding="utf-8").splitlines(keepends=True)
        for index, existing in enumerate(lines):
            if DISCOVERY_MARKER not in existing:
                continue
            body = existing.rstrip("\r\n")
            if body == line:
                return None
            lines[index] = line + existing[len(body) :]
            path.write_text("".join(lines), encoding="utf-8")
            return f"updated {name}"
    for name in INSTRUCTION_FILES:
        path = code_repo / name
        if path.is_file():
            text = path.read_text(encoding="utf-8")
            if text and not text.endswith("\n"):
                text += "\n"
            if text and not text.endswith("\n\n"):
                text += "\n"
            path.write_text(f"{text}{line}\n", encoding="utf-8")
            return f"updated {name}"
    (code_repo / "AGENTS.md").write_text(f"# Agent instructions\n\n{line}\n", encoding="utf-8")
    return "created AGENTS.md"


def _check_remote(repo: Path, local: bool, runner: Runner) -> None:
    """D15 checks for --remote, before any write."""
    if local:
        raise InitError("--remote", "--remote cannot be used with --local; a local bundle shares the code repository")
    if runner.which("gh") is None or runner.run(["gh", "auth", "status"], repo, GH_TIMEOUT)[0] != 0:
        raise InitError("--remote", "--remote needs an authenticated gh (run gh auth login)")


def _origin_url(target: Path, runner: Runner) -> str | None:
    code, output = runner.run(["git", "remote", "get-url", "origin"], target, GIT_TIMEOUT)
    url = output.strip()
    return url if code == 0 and url else None


def _ensure_remote(target: Path, remote: bool, runner: Runner, actions: list[str]) -> str | None:
    """The peer bundle's origin URL: an existing origin, else a new private GitHub repo with --remote (D15)."""
    url = _origin_url(target, runner)
    if url is not None or not remote:
        return url
    argv = ["gh", "repo", "create", target.name, "--private", "--source", str(target), "--remote", "origin"]
    code, output = runner.run(argv, target, GH_TIMEOUT)
    if code != 0:
        raise InitError(str(target), f"gh repo create failed: {_first_line(output)}")
    url = _origin_url(target, runner)
    if url is None:
        raise InitError(str(target), "gh repo create did not add an origin remote")
    actions.append(f"created GitHub repo {url}")
    return url


def _template_files(template_dir: Path, local: bool) -> list[str]:
    files: list[str] = []
    for root, dirs, names in os.walk(template_dir):
        dirs[:] = sorted(d for d in dirs if d != "__pycache__")
        for name in sorted(names):
            rel = (Path(root) / name).relative_to(template_dir)
            if local and rel.parts[0] in REPO_ROOT_ONLY:
                continue
            files.append(rel.as_posix())
    return files


def _copy_template(target: Path, template_dir: Path, local: bool, owner: str | None, actions: list[str]) -> set[str]:
    created: set[str] = set()
    for rel in _template_files(template_dir, local):
        destination = target / rel
        if destination.exists() or destination.is_symlink():
            continue
        destination.parent.mkdir(parents=True, exist_ok=True)
        if rel == "CODEOWNERS" and owner is not None:
            destination.write_text(f"* @{owner}\n", encoding="utf-8")
        else:
            shutil.copyfile(template_dir / rel, destination)
        created.add(rel)
        actions.append(f"created {rel}")
    return created


def _vendor(target: Path, scripts_dir: Path, actions: list[str], notes: list[str]) -> None:
    if not (target / VERSION_PATH).exists():
        actions.extend(vendor_into(target, scripts_dir).changed)
        return
    vendored = read_vendored_version(target)
    vendored_key = parse_version(vendored) if vendored is not None else None
    current_key = parse_version(okf.__version__)
    if vendored_key is not None and current_key is not None and vendored_key < current_key:
        notes.append(f"note - .okf/scripts is okf {vendored}; run okf.py upgrade-bundle to refresh it")


def init_bundle(
    code_repo: Path,
    cwd: Path,
    *,
    dir_arg: str | None = None,
    local_arg: str | None = None,
    remote: bool = False,
    today: str | None = None,
    runner: Runner | None = None,
    template_dir: Path | None = None,
    scripts_dir: Path | None = None,
) -> InitResult:
    """Scaffold or connect the bundle for code_repo and report what changed; raise InitError."""
    runner = runner if runner is not None else SubprocessRunner()
    scripts_dir = scripts_dir if scripts_dir is not None else skill_dir()
    template_dir = template_dir if template_dir is not None else skill_dir().parent / "templates" / "repo"
    repo = code_repo.resolve()

    # Step 1: every check, before any write.
    if not template_dir.is_dir():
        raise InitError(
            str(template_dir),
            "templates/repo not found; run okf.py init from the okf skill checkout, not from a bundle's .okf/scripts",
        )
    try:
        day = log_day(today)
    except ValueError as error:
        raise InitError("log.md", str(error)) from error
    target, mode, value = plan_target(repo, cwd, dir_arg, local_arg)
    if target.exists() and not target.is_dir():
        raise InitError(str(target), "the bundle path exists and is not a directory")
    check_pointer(repo, target)
    local = mode == "local"
    if remote:
        _check_remote(repo, local, runner)
    owner = None if local else resolve_owner(repo, runner)

    actions: list[str] = []
    notes: list[str] = []
    try:
        # Step 2-6: the bundle directory, template files, root listing, log entry, vendored scripts.
        target.mkdir(parents=True, exist_ok=True)
        created = _copy_template(target, template_dir, local, owner, actions)
        if "index.md" in created:
            reindex_directory(target, target)
        if "log.md" in created:
            entry = format_op_entry("init", f"Created this knowledge bundle with okf {okf.__version__}.")
            append_log_entry(target, entry, day)
        _vendor(target, scripts_dir, actions, notes)
    except OSError as error:
        raise InitError(str(error.filename or target), error.strerror or str(error)) from error

    # Step 7: a peer bundle is its own git repository.
    if not local and not (target / ".git").exists():
        code, output = runner.run(["git", "init", "-q"], target, GIT_TIMEOUT)
        if code != 0:
            raise InitError(str(target), f"git init failed: {_first_line(output)}")
        actions.append(f"ran git init in {target}")
        notes.append(f'next - git -C {target} add -A && git -C {target} commit -m "okf init"')

    # Step 8: the peer bundle's remote, then connect the code repository.
    remote_url = None if local else _ensure_remote(target, remote, runner, actions)
    try:
        for action in (write_pointer(repo, value, remote_url), ensure_discovery_line(repo, value)):
            if action is not None:
                actions.append(action)
    except OSError as error:
        raise InitError(str(error.filename or repo), error.strerror or str(error)) from error

    if local:
        notes.append(
            f'note - local bundle: add "python3 {value}/.okf/scripts/okf.py validate --bundle {value}" '
            "to the code repository's CI"
        )
    return InitResult(bundle=target, actions=tuple(actions), notes=tuple(notes))
