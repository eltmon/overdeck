"""Disposable bundle copy for the ok viewer (OKF-8 D8).

make_snapshot() never writes inside the canonical bundle: it copies the
bundle into a fresh temporary directory, excluding .git, .ok and
.okf-index at every level, then git-inits the copy when git is available.
"""

from __future__ import annotations

from pathlib import Path
import shutil
import subprocess
import tempfile

SKIPPED = frozenset({".git", ".ok", ".okf-index"})


def _ignore(_directory: str, names: list[str]) -> set[str]:
    return {name for name in names if name in SKIPPED}


def make_snapshot(bundle: Path, git: str | None) -> Path:
    temp_dir = Path(tempfile.mkdtemp(prefix="okf-open-"))
    dest = temp_dir / "bundle"
    try:
        shutil.copytree(bundle, dest, symlinks=False, ignore=_ignore)
        if git is not None:
            subprocess.run([git, "init", "--quiet", str(dest)], capture_output=True, check=False)
    except BaseException:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise
    return dest


def remove_snapshot(snapshot: Path) -> None:
    shutil.rmtree(snapshot.parent, ignore_errors=True)
