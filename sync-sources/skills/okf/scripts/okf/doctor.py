"""okf.py doctor: report the bundle, its versions and config, walk errors and capabilities (PRD §4.8).

Probes are injected so tests never touch the network or real binaries.
SystemProbes never raises: subprocesses time out after 5 s and HTTP after 2 s.
Embedding providers: ollama is contacted only on a localhost endpoint; remote
providers (openai, voyage, custom) are never contacted, only their API-key
variable is checked.
"""

from __future__ import annotations

import http.client
import json
import os
from pathlib import Path
import shutil
import subprocess
from typing import Any, Mapping, Protocol
from urllib.parse import urlparse
import urllib.request

import yaml

import okf
from okf.code_evidence import resolve_code_repo
from okf.config import load_config
from okf.frontmatter import OkfError, split_frontmatter
from okf.resolve import Resolution
from okf.walk import walk_bundle

SUBPROCESS_TIMEOUT = 5
HTTP_TIMEOUT = 2
MANIFEST = "okf-embeddings.yaml"
DEFAULT_OLLAMA_ENDPOINT = "http://localhost:11434"
LOCALHOST_NAMES = {"localhost", "127.0.0.1", "::1"}
REMOTE_PROVIDERS = ("openai", "voyage", "custom")
REMOTE_KEY_ENV = {"openai": "OPENAI_API_KEY", "voyage": "VOYAGE_API_KEY"}


class Probes(Protocol):
    def which(self, name: str) -> str | None: ...

    def run(self, argv: list[str], cwd: Path | None = None) -> tuple[int, str] | None: ...

    def get_json(self, url: str) -> tuple[Any | None, str | None]: ...


class SystemProbes:
    def which(self, name: str) -> str | None:
        return shutil.which(name)

    def run(self, argv: list[str], cwd: Path | None = None) -> tuple[int, str] | None:
        try:
            proc = subprocess.run(
                argv,
                cwd=cwd,
                capture_output=True,
                text=True,
                timeout=SUBPROCESS_TIMEOUT,
                check=False,
            )
        except (OSError, subprocess.SubprocessError, ValueError):
            return None
        return proc.returncode, proc.stdout

    def get_json(self, url: str) -> tuple[Any | None, str | None]:
        try:
            with urllib.request.urlopen(url, timeout=HTTP_TIMEOUT) as response:
                return json.loads(response.read().decode("utf-8")), None
        except (OSError, ValueError, http.client.HTTPException) as error:
            return None, " ".join(str(error).split()) or type(error).__name__


def skill_dir() -> Path:
    """The scripts/ directory that holds okf.py and the okf package."""
    return Path(okf.__file__).resolve().parent.parent


def _root_okf_version(bundle: Path) -> str | None:
    index = bundle / "index.md"
    try:
        text = index.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None
    if not text.startswith("---"):
        return None
    try:
        frontmatter, _body = split_frontmatter(text)
    except (OkfError, yaml.YAMLError):
        return None
    value = frontmatter.get("okf_version")
    return None if value is None else str(value)


def _vendored_version(bundle: Path) -> str | None:
    try:
        lines = (bundle / ".okf" / "VERSION").read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError):
        return None
    first = lines[0].strip() if lines else ""
    return first or None


def _bundle_section(resolution: Resolution) -> dict[str, Any]:
    bundle = resolution.bundle
    section: dict[str, Any] = {
        "path": str(bundle),
        "source": resolution.source,
        "pointer": None if resolution.pointer is None else str(resolution.pointer),
        "exists": resolution.exists,
        "resolution_errors": list(resolution.errors),
        "config": None,
        "config_errors": [],
        "okf_version": None,
        "vendored_version": None,
        "concepts": 0,
        "index_files": 0,
        "log_files": 0,
        "walk_errors": [],
    }
    if not resolution.exists:
        return section
    config = load_config(bundle)
    walk = walk_bundle(bundle, ignore_globs=config.ignore)
    section.update(
        {
            "config": None if config.path is None else config.path.relative_to(bundle).as_posix(),
            "config_errors": list(config.errors),
            "okf_version": _root_okf_version(bundle),
            "vendored_version": _vendored_version(bundle),
            "concepts": len(walk.concepts),
            "index_files": len(walk.index_files),
            "log_files": len(walk.log_files),
            "walk_errors": [{"code": e.code, "path": e.path, "message": e.message} for e in walk.errors],
        }
    )
    return section


def _git(resolution: Resolution, probes: Probes) -> dict[str, Any]:
    available = probes.which("git") is not None
    repo = False
    remote = None
    if available and resolution.exists:
        inside = probes.run(["git", "-C", str(resolution.bundle), "rev-parse", "--is-inside-work-tree"])
        repo = inside is not None and inside[0] == 0 and inside[1].strip() == "true"
        if repo:
            origin = probes.run(["git", "-C", str(resolution.bundle), "remote", "get-url", "origin"])
            if origin is not None and origin[0] == 0:
                remote = origin[1].strip() or None
    return {"available": available, "repo": repo, "remote": remote}


def _gh(probes: Probes) -> dict[str, Any]:
    available = probes.which("gh") is not None
    authenticated = None
    if available:
        status = probes.run(["gh", "auth", "status"])
        authenticated = None if status is None else status[0] == 0
    return {"available": available, "authenticated": authenticated}


def _manifest_profile(bundle: Path) -> tuple[str, dict[str, Any]] | str:
    """Return (profile name, profile) from okf-embeddings.yaml, or a reason it is unusable."""
    try:
        manifest = yaml.safe_load((bundle / MANIFEST).read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError) as error:
        return f"cannot read {MANIFEST}: {error}"
    except yaml.YAMLError as error:
        problem = getattr(error, "problem", None) or "invalid YAML"
        return f"{MANIFEST} does not parse: {problem}"
    if not isinstance(manifest, dict):
        return f"{MANIFEST} must be a mapping"
    name = manifest.get("default_profile")
    profiles = manifest.get("profiles")
    if not isinstance(name, str) or not name:
        return "no default_profile"
    if not isinstance(profiles, dict) or not isinstance(profiles.get(name), dict):
        return f"profile not found: {name}"
    return name, profiles[name]


def _is_localhost(endpoint: str) -> bool:
    try:
        return urlparse(endpoint).hostname in LOCALHOST_NAMES
    except ValueError:
        return False


def _model_listed(tags: Any, model: str | None) -> bool:
    models = tags.get("models") if isinstance(tags, dict) else None
    names = {entry.get("name") for entry in models or [] if isinstance(entry, dict)}
    if model is None:
        return False
    return model in names or (":" not in model and f"{model}:latest" in names)


def _probe_ollama(profile: dict[str, Any], model: str | None, probes: Probes) -> dict[str, Any]:
    endpoint = str(profile.get("endpoint") or DEFAULT_OLLAMA_ENDPOINT)
    if not _is_localhost(endpoint):
        return {"reachable": False, "model_present": None, "detail": "ollama endpoint must be localhost"}
    tags, error = probes.get_json(endpoint.rstrip("/") + "/api/tags")
    if error is not None or tags is None:
        return {"reachable": False, "model_present": None, "detail": f"ollama unreachable: {error or 'no response'}"}
    present = _model_listed(tags, model)
    detail = "ollama reachable; model present" if present else "ollama reachable; model not pulled"
    return {"reachable": True, "model_present": present, "detail": detail}


def _remote_detail(provider: str, profile: dict[str, Any], environ: Mapping[str, str]) -> str:
    variable = profile.get("api_key_env") or REMOTE_KEY_ENV.get(provider)
    if not variable:
        return f"{provider}: not probed (remote provider); no api_key_env"
    state = "set" if environ.get(str(variable)) else "missing"
    return f"{provider}: not probed (remote provider); {variable} {state}"


def _embeddings(resolution: Resolution, probes: Probes, environ: Mapping[str, str]) -> dict[str, Any]:
    report: dict[str, Any] = {
        "configured": False,
        "profile": None,
        "provider": None,
        "model": None,
        "reachable": None,
        "model_present": None,
        "detail": f"no {MANIFEST}",
    }
    if not (resolution.exists and (resolution.bundle / MANIFEST).is_file()):
        return report
    report["configured"] = True
    selected = _manifest_profile(resolution.bundle)
    if isinstance(selected, str):
        report["detail"] = f"manifest invalid: {selected}"
        return report
    name, profile = selected
    provider = profile.get("provider")
    model = profile.get("model")
    report.update(
        {
            "profile": name,
            "provider": None if provider is None else str(provider),
            "model": None if model is None else str(model),
        }
    )
    if provider == "fake":
        report.update({"reachable": True, "model_present": True, "detail": "fake provider (no network)"})
    elif provider == "ollama":
        report.update(_probe_ollama(profile, report["model"], probes))
    elif provider in REMOTE_PROVIDERS:
        report["detail"] = _remote_detail(str(provider), profile, environ)
    else:
        report["detail"] = f"unsupported provider: {provider}"
    return report


def _trust(resolution: Resolution, probes: Probes, environ: Mapping[str, str], git: dict[str, Any]) -> dict[str, Any]:
    """The D8 trust section: write mode, default-branch protection, advice and code repo reachability."""
    from okf.commit import Protection, branch_protection, protection_advice, write_mode  # okf.commit imports okf.init, which imports this module

    if not resolution.exists:
        return {
            "write_mode": None,
            "write_mode_valid": False,
            "default_branch": None,
            "protected": None,
            "protection_detail": None,
            "advice": None,
            "code_repo": {"configured": None, "value": None, "path": None, "reachable": None, "detail": "bundle missing"},
        }
    config = load_config(resolution.bundle)
    mode, error = write_mode(config)
    if not git["available"]:
        protection = Protection(None, None, "git is not on PATH")
    elif not git["repo"]:
        protection = Protection(None, None, "the bundle is not in a git repository")
    else:
        protection = branch_protection(resolution.bundle, probes)
    code_repo = resolve_code_repo(
        resolution.bundle, config, environ=environ, pointer=resolution.pointer, cwd=Path.cwd(), probes=probes
    )
    return {
        "write_mode": mode,
        "write_mode_valid": error is None,
        "default_branch": protection.default_branch,
        "protected": protection.protected,
        "protection_detail": protection.detail,
        "advice": protection_advice(mode, protection) if error is None else None,
        "code_repo": {
            "configured": code_repo.configured,
            "value": code_repo.value,
            "path": None if code_repo.path is None else str(code_repo.path),
            "reachable": code_repo.reachable,
            "detail": code_repo.detail,
        },
    }


def build_report(
    resolution: Resolution,
    probes: Probes,
    environ: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    env = os.environ if environ is None else environ
    git = _git(resolution, probes)
    return {
        "okf_doctor": 1,
        "skill": {"version": okf.__version__, "path": str(skill_dir())},
        "bundle": _bundle_section(resolution),
        "capabilities": {
            "git": git,
            "gh": _gh(probes),
            "pan": {"available": probes.which("pan") is not None},
            "ok": {"available": probes.which("ok") is not None},
            "mnemos": {"available": probes.which("mnemos") is not None},
            "embeddings": _embeddings(resolution, probes, env),
        },
        "trust": _trust(resolution, probes, env, git),
    }


def _yes_no(value: Any) -> str:
    return {True: "yes", False: "no", None: "unknown"}.get(value, str(value))


def render_text(report: dict[str, Any]) -> str:
    bundle = report["bundle"]
    caps = report["capabilities"]
    lines = [
        f"okf {report['skill']['version']} ({report['skill']['path']})",
        f"bundle: {bundle['path']} (from {bundle['source']}){'' if bundle['exists'] else ' - MISSING'}",
    ]
    for error in bundle["resolution_errors"]:
        lines.append(f"  resolution error: {error}")
    if bundle["exists"]:
        lines.append(f"  okf_version: {bundle['okf_version'] or '-'}; vendored: {bundle['vendored_version'] or '-'}")
        lines.append(f"  config: {bundle['config'] or '-'}")
        for error in bundle["config_errors"]:
            lines.append(f"  config error: {error}")
        lines.append(
            f"  concepts: {bundle['concepts']}; index files: {bundle['index_files']}; log files: {bundle['log_files']}"
        )
        for error in bundle["walk_errors"]:
            lines.append(f"  ERROR {error['code']} {error['path']}: {error['message']}")
    lines.append("capabilities:")
    git = caps["git"]
    lines.append(f"  git: available {_yes_no(git['available'])}; repo {_yes_no(git['repo'])}; remote {git['remote'] or '-'}")
    lines.append(f"  gh: available {_yes_no(caps['gh']['available'])}; authenticated {_yes_no(caps['gh']['authenticated'])}")
    for name in ("pan", "ok", "mnemos"):
        lines.append(f"  {name}: available {_yes_no(caps[name]['available'])}")
    embeddings = caps["embeddings"]
    lines.append(f"  embeddings: {embeddings['detail']}")
    trust = report["trust"]
    mode = trust["write_mode"] or "-"
    if trust["write_mode"] is not None and not trust["write_mode_valid"]:
        mode += " (invalid: must be direct, branch or pr)"
    lines.append("trust:")
    lines.append(
        f"  write_mode: {mode}; default branch: {trust['default_branch'] or '-'}; "
        f"protected: {_yes_no(trust['protected'])} ({trust['protection_detail'] or '-'})"
    )
    if trust["advice"]:
        lines.append(f"  advice: {trust['advice']}")
    code_repo = trust["code_repo"]
    if code_repo["reachable"]:
        lines.append(f"  code_repo: {code_repo['value']} -> {code_repo['path']} (reachable)")
    else:
        lines.append(f"  code_repo: {code_repo['value'] or '-'} ({code_repo['detail']})")
    return "\n".join(lines) + "\n"
