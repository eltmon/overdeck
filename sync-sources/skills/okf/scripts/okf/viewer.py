"""Pick the viewer okf.py open launches (OKF-8 D4): pan, overdeck-okf, npx, or ok on request.

plan_viewer() is pure given Probes: it runs only `pan knowledge open --help` and `node --version` through probes.run.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import re
import shlex

from okf.doctor import Probes
from okf.resolve import Resolution

NPX_PACKAGE = "@overdeck/okf"
MIN_NODE_MAJOR = 22

_NODE_VERSION_RE = re.compile(r"^v(\d+)\.")


@dataclass(frozen=True)
class Launch:
    tier: str                    # "pan" | "overdeck-okf" | "npx" | "ok"
    argv: tuple[str, ...]        # for "ok": (ok_path,) only; the command builds init/start argv
    cwd: Path | None


@dataclass(frozen=True)
class NoViewer:
    reasons: tuple[str, ...]     # D4 reason strings, in tier order
    ok_available: bool


def _extra_args(no_browser: bool, no_open_flag: str, port: int | None) -> list[str]:
    extra: list[str] = []
    if no_browser:
        extra.append(no_open_flag)
    if port is not None:
        extra.extend(["--port", str(port)])
    return extra


def _plan_pan(resolution: Resolution, probes: Probes, no_browser: bool, port: int | None) -> tuple[Launch | None, str | None]:
    pan_path = probes.which("pan")
    if pan_path is None:
        return None, "pan: not on PATH"
    if resolution.source != "okf.yml":
        return None, "pan: skipped (bundle not resolved from .okf.yml)"
    assert resolution.pointer is not None
    cwd = resolution.pointer.parent
    help_result = probes.run([pan_path, "knowledge", "open", "--help"], cwd=cwd)
    if help_result is not None and help_result[0] == 0 and "--native" in help_result[1]:
        argv = [pan_path, "knowledge", "open", "--native", *_extra_args(no_browser, "--no-browser", port)]
        return Launch("pan", tuple(argv), cwd), None
    return None, "pan: knowledge open --native not supported"


def _plan_overdeck_okf(resolution: Resolution, probes: Probes, no_browser: bool, port: int | None) -> tuple[Launch | None, str | None]:
    path = probes.which("overdeck-okf")
    if path is None:
        return None, "overdeck-okf: not on PATH"
    argv = [path, str(resolution.bundle), *_extra_args(no_browser, "--no-open", port)]
    return Launch("overdeck-okf", tuple(argv), None), None


def _plan_npx(resolution: Resolution, probes: Probes, no_install: bool, no_browser: bool, port: int | None) -> tuple[Launch | None, str | None]:
    if no_install:
        return None, "npx: skipped (--no-install)"
    npx_path = probes.which("npx")
    if npx_path is None:
        return None, "npx: not on PATH"
    node_path = probes.which("node")
    if node_path is None:
        return None, "node: not on PATH"
    version_result = probes.run([node_path, "--version"])
    if version_result is None or version_result[0] != 0:
        return None, "node: version unknown"
    version_text = version_result[1].strip()
    match = _NODE_VERSION_RE.match(version_text)
    if not match:
        return None, "node: version unknown"
    major = int(match.group(1))
    if major < MIN_NODE_MAJOR:
        return None, f"node: {version_text} is older than {MIN_NODE_MAJOR}"
    argv = [npx_path, NPX_PACKAGE, str(resolution.bundle), *_extra_args(no_browser, "--no-open", port)]
    return Launch("npx", tuple(argv), None), None


def _plan_ok(probes: Probes) -> Launch | NoViewer:
    ok_path = probes.which("ok")
    if ok_path is None:
        return NoViewer(reasons=("ok: not on PATH",), ok_available=False)
    return Launch("ok", (ok_path,), None)


def plan_viewer(
    resolution: Resolution,
    probes: Probes,
    *,
    viewer: str = "auto",
    no_install: bool = False,
    no_browser: bool = False,
    port: int | None = None,
) -> Launch | NoViewer:
    if viewer == "ok":
        return _plan_ok(probes)

    reasons: list[str] = []

    for plan in (
        lambda: _plan_pan(resolution, probes, no_browser, port),
        lambda: _plan_overdeck_okf(resolution, probes, no_browser, port),
        lambda: _plan_npx(resolution, probes, no_install, no_browser, port),
    ):
        launch, reason = plan()
        if launch is not None:
            return launch
        assert reason is not None
        reasons.append(reason)

    ok_available = probes.which("ok") is not None
    return NoViewer(reasons=tuple(reasons), ok_available=ok_available)


def ok_init_argv(ok: str, snapshot: str) -> list[str]:
    return [ok, "--cwd", snapshot, "init", "--no-mcp", "--no-skills", "--local-only", "--content-dir", ".", "--json"]


def ok_start_argv(ok: str, snapshot: str, api_port: str, ui_port: str, open_browser: bool) -> list[str]:
    argv = [
        ok,
        "--cwd",
        snapshot,
        "start",
        "--port",
        api_port,
        "--ui-port",
        ui_port,
        "--host",
        "127.0.0.1",
        "--mode",
        "browser",
    ]
    if open_browser:
        argv.append("--open")
    return argv


def launch_line(launch: Launch, argv: list[str]) -> str:
    line = f"okf open: {launch.tier}: {shlex.join(argv)}"
    if launch.cwd is not None:
        line += f" (in {launch.cwd})"
    return line


def no_viewer_lines(bundle: Path, result: NoViewer, viewer: str) -> list[str]:
    lines = [f"  {reason}" for reason in result.reasons]
    if viewer == "auto":
        lines.append(f"Install Node.js 22 or newer, then run: npx {NPX_PACKAGE} {bundle}")
    if result.ok_available:
        lines.append(f"Or run the OpenKnowledge editor on a copy: okf.py open --viewer ok --bundle {shlex.quote(str(bundle))}")
    return lines
