"""Materialize a bundle's base tree for `okf.py lint --base <ref>` (PRD OKF-2 D17).

The base is `git merge-base <ref> HEAD`, or <ref> itself when there is no
merge base. The bundle's directory at the base is read with `git archive` of
the base commit's tree and extracted with the stdlib tarfile module into a
temporary directory: only regular files and directories, never absolute names
or names with a `..` part.
A bundle in a subdirectory of the repository works through
`git rev-parse --show-prefix`.
"""

from __future__ import annotations

from contextlib import contextmanager
import io
from pathlib import Path, PurePosixPath
import subprocess
import tarfile
import tempfile
from typing import Iterator


class BaseRefError(Exception):
    """The base tree cannot be read; okf.py lint prints `ERROR E_BASE_REF <path>: <message>`."""

    def __init__(self, path: str, message: str) -> None:
        super().__init__(f"{path}: {message}")
        self.path = path
        self.message = message


def _git(args: list[str], cwd: Path, bundle_root: Path) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(["git", *args], cwd=cwd, capture_output=True, check=False)
    except FileNotFoundError as error:
        raise BaseRefError(str(bundle_root), "git is not available") from error


def _text(output: bytes) -> str:
    return output.decode("utf-8", errors="replace").strip()


def _first_line(output: bytes) -> str:
    lines = _text(output).splitlines()
    return lines[0] if lines else "no error output"


def _safe_name(name: str) -> bool:
    return not name.startswith("/") and ".." not in PurePosixPath(name).parts


def _extract(archive: bytes, destination: Path) -> None:
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        for member in tar.getmembers():
            if not (member.isdir() or member.isfile()) or not _safe_name(member.name):
                continue
            target = destination / member.name
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            source = tar.extractfile(member)
            if source is None:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(source.read())


@contextmanager
def materialize_base(bundle_root: Path, ref: str) -> Iterator[tuple[Path | None, str]]:
    """Yield (base_bundle_dir or None when the bundle is absent at the base, note or "")."""
    location = _git(["rev-parse", "--show-toplevel", "--show-prefix"], bundle_root, bundle_root)
    if location.returncode != 0:
        raise BaseRefError(str(bundle_root), "is not inside a git repository")
    lines = location.stdout.decode("utf-8").split("\n")
    toplevel = Path(lines[0])
    prefix = (lines[1] if len(lines) > 1 else "").strip().rstrip("/")

    verified = _git(["rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"], bundle_root, bundle_root)
    if verified.returncode != 0:
        raise BaseRefError(ref, "is not a commit")
    commit = _text(verified.stdout)

    note = ""
    merge_base = _git(["merge-base", ref, "HEAD"], bundle_root, bundle_root)
    if merge_base.returncode == 0:
        base = _text(merge_base.stdout)
    else:
        base = commit
        note = f"note - no merge base between {ref} and HEAD; comparing with {ref} itself"

    if prefix and _git(["cat-file", "-e", f"{base}:{prefix}"], bundle_root, bundle_root).returncode != 0:
        yield None, note
        return

    # Archive the tree, not the commit: a commit adds a pax global header, and tarfile cannot read
    # that header alone when the tree is empty.
    archive_args = ["archive", "--format=tar", f"{base}^{{tree}}"] + (["--", prefix] if prefix else [])
    archive = _git(archive_args, toplevel, bundle_root)
    if archive.returncode != 0:
        raise BaseRefError(ref, f"git archive failed: {_first_line(archive.stderr)}")

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        try:
            _extract(archive.stdout, root)
        except tarfile.TarError as error:
            raise BaseRefError(ref, f"git archive output does not read as tar: {error}") from error
        yield (root / prefix if prefix else root), note
