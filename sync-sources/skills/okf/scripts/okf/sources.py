"""Capture sources verbatim into a bundle's references/ layer (PRD OKF-5 WI-3).

One input (an http/https URL, a file, or "-" for stdin) becomes one Source
concept `references/<slug>.md` whose body is canonical text and whose
`captured` block records the body digest and the outcome (D6, D18). HTML,
PDF and unsupported originals are kept as `references/assets/<slug>.<ext>`.

Re-adding a source with the same `resource` (D5): an unchanged ok capture
writes nothing; a failed capture keeps an earlier ok one; anything else
rewrites the Source in place. Every capture appends one log.md line (D4).
Nothing here commits, reindexes or reads templates/.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
import http.client
from pathlib import Path, PurePosixPath
import re
import unicodedata
from typing import Any, BinaryIO
import urllib.error
import urllib.parse
import urllib.request

import okf
from okf.frontmatter import serialize_concept
from okf.index import is_source
from okf.log import append_log_entry, format_op_entry
from okf.readable import NO_TEXT_REASON, body_digest, read_original
from okf.walk import WalkError, parse_file

GENERATED_BY = "process:okf-capture"
FETCH_TIMEOUT_S = 30
MAX_BYTES = 50 * 1024 * 1024
USER_AGENT = f"okf-capture/{okf.__version__} (+https://github.com/eltmon/okf)"
REFERENCES_DIR = "references"
ASSETS_DIR = "references/assets"
TOO_LARGE_OUTCOME = "skipped:too-large"
TOO_LARGE_PREFIX = "original is over "
SLUG_LIMIT = 60
MAX_SUFFIX = 99
TEXT_LIMIT = 160
ID_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{0,59}$")
SCHEME_PATTERN = re.compile(r"^([A-Za-z][A-Za-z0-9+.-]*)://")
RESERVED_SLUGS = {"index", "log"}


class SourceArgsError(Exception):
    """A bad argument or naming conflict: E_SOURCE_FAILED, exit 2, nothing written."""

    def __init__(self, path: str, message: str):
        super().__init__(message)
        self.path = path
        self.message = message


@dataclass(frozen=True)
class InputSpec:
    raw: str  # the argument as given
    via: str  # "url" | "file" | "stdin"
    resource: str | None
    slug_hint: str
    id: str | None
    title: str | None
    description: str | None
    file_path: Path | None = None  # the resolved file for via "file"


@dataclass(frozen=True)
class CaptureResult:
    input: str
    path: str  # bundle-relative, e.g. "references/llm-wiki.md"
    status: str  # "created" | "updated" | "unchanged" | "kept"
    outcome: str
    reason: str | None
    sha256: str
    bytes: int
    log_line: str  # the "* **Op**: ..." entry that was appended


def _now() -> str:
    """Return the capture time as UTC `YYYY-MM-DDTHH:MM:SSZ`; tests monkeypatch it."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def slugify(text: str) -> str:
    """Return the D9 slug: ASCII, lowercase, `-` separated, at most 60 characters."""
    ascii_text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii")
    slug = re.sub(r"[^a-z0-9]+", "-", ascii_text.lower()).strip("-")[:SLUG_LIMIT].strip("-")
    if not slug:
        return "source"
    return f"{slug}-source" if slug in RESERVED_SLUGS else slug


def url_slug(url: str) -> str:
    """Return the slug for a URL: last path stem (skipping index/default), else the host."""
    parsed = urllib.parse.urlsplit(url)
    stems = [PurePosixPath(urllib.parse.unquote(part)).stem for part in parsed.path.split("/") if part]
    while stems and stems[-1].lower() in {"index", "default"}:
        stems.pop()
    candidate = stems[-1] if stems else ""
    if not candidate.strip():
        host = (parsed.hostname or "").lower()
        candidate = host[4:] if host.startswith("www.") else host
    return slugify(candidate)


def _single_input_options(**options: str | None) -> list[str]:
    return [f"--{name}" for name, value in options.items() if value is not None]


def plan_inputs(
    raw_inputs: list[str],
    *,
    id: str | None,
    title: str | None,
    description: str | None,
    resource: str | None,
    cwd: Path,
) -> list[InputSpec]:
    """Check every argument (D19) and return one InputSpec per input; raise SourceArgsError."""
    single = _single_input_options(id=id, title=title, description=description, resource=resource)
    if single and len(raw_inputs) > 1:
        raise SourceArgsError(single[0], f"{', '.join(single)} need exactly one input, got {len(raw_inputs)}")
    if id is not None and (not ID_PATTERN.match(id) or id in RESERVED_SLUGS):
        raise SourceArgsError("--id", f"--id {id!r} must match ^[a-z0-9][a-z0-9-]{{0,59}}$ and not be index or log")
    if raw_inputs.count("-") > 1:
        raise SourceArgsError("-", "stdin (-) can be read only once")
    specs: list[InputSpec] = []
    for raw in raw_inputs:
        specs.append(_plan_one(raw, id=id, title=title, description=description, resource=resource, cwd=cwd))
    return specs


def _plan_one(
    raw: str, *, id: str | None, title: str | None, description: str | None, resource: str | None, cwd: Path
) -> InputSpec:
    if raw == "-":
        if id is None:
            raise SourceArgsError("-", "stdin (-) needs --id to name the Source")
        return InputSpec(raw, "stdin", resource, id, id, title, description)
    scheme = SCHEME_PATTERN.match(raw)
    if scheme:
        if scheme.group(1).lower() not in {"http", "https"}:
            raise SourceArgsError(raw, f"unsupported URL scheme {scheme.group(1)}; only http and https are fetched")
        return InputSpec(raw, "url", resource or raw, id or url_slug(raw), id, title, description)
    path = Path(raw).expanduser()
    absolute = (path if path.is_absolute() else cwd / path).resolve()
    if not absolute.is_file():
        raise SourceArgsError(raw, "not a URL, - or a regular file")
    if resource is None:
        try:
            resource = absolute.relative_to(cwd.resolve()).as_posix()
        except ValueError:
            resource = absolute.name
    return InputSpec(raw, "file", resource, id or slugify(absolute.stem), id, title, description, absolute)


def _content_type(header: str | None) -> tuple[str | None, str | None]:
    if not header:
        return None, None
    parts = header.split(";")
    media_type = parts[0].strip().lower() or None
    charset = None
    for parameter in parts[1:]:
        name, _, value = parameter.partition("=")
        if name.strip().lower() == "charset":
            charset = value.strip().strip("\"'") or None
    return media_type, charset


def _reason(text: str) -> str:
    return " ".join(text.split())[:TEXT_LIMIT]


def _too_large(data: bytes) -> bool:
    return len(data) > MAX_BYTES


def fetch(spec: InputSpec, stdin: BinaryIO | None = None) -> tuple[bytes | None, str | None, str | None, str | None]:
    """Return (data, media_type, charset, failure reason); data is None on failure or too-large (D7)."""
    too_large = f"{TOO_LARGE_PREFIX}{MAX_BYTES} bytes"
    if spec.via == "stdin":
        data = stdin.read(MAX_BYTES + 1) if stdin is not None else b""
        return (None, "text/plain", None, too_large) if _too_large(data) else (data, "text/plain", None, None)
    if spec.via == "file":
        try:
            with open(spec.file_path or spec.raw, "rb") as handle:
                data = handle.read(MAX_BYTES + 1)
        except OSError as error:
            return None, None, None, _reason(f"cannot read file: {error.strerror or error}")
        return (None, None, None, too_large) if _too_large(data) else (data, None, None, None)
    request = urllib.request.Request(spec.raw, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(request, timeout=FETCH_TIMEOUT_S) as response:
            media_type, charset = _content_type(response.headers.get("Content-Type"))
            data = response.read(MAX_BYTES + 1)
    except urllib.error.HTTPError as error:
        return None, None, None, _reason(f"HTTP {error.code} {error.reason}")
    except urllib.error.URLError as error:
        if isinstance(error.reason, TimeoutError):
            return None, None, None, f"timed out after {FETCH_TIMEOUT_S}s"
        return None, None, None, _reason(f"network error: {error.reason}")
    except TimeoutError:
        return None, None, None, f"timed out after {FETCH_TIMEOUT_S}s"
    except (OSError, http.client.HTTPException) as error:
        return None, None, None, _reason(f"network error: {error}")
    return (None, media_type, charset, too_large) if _too_large(data) else (data, media_type, charset, None)


def source_frontmatter(
    *,
    title: str,
    description: str,
    resource: str | None,
    at: str,
    sha256: str,
    outcome: str,
    via: str,
    size: int,
    asset: str | None,
    reason: str | None,
) -> dict[str, Any]:
    """Return the D18 Source frontmatter in its fixed key order."""
    captured: dict[str, Any] = {"sha256": sha256, "outcome": outcome, "via": via, "bytes": size}
    if asset is not None:
        captured["asset"] = asset
    if reason is not None:
        captured["reason"] = reason
    frontmatter: dict[str, Any] = {"type": "Source", "title": title, "description": description}
    if resource is not None:
        frontmatter["resource"] = resource
    frontmatter["generated"] = {"by": GENERATED_BY, "at": at}
    frontmatter["captured"] = captured
    frontmatter["status"] = "stable"
    frontmatter["x_visibility"] = "private"
    return frontmatter


def _existing_sources(bundle_root: Path) -> list[Any]:
    directory = bundle_root / REFERENCES_DIR
    if not directory.is_dir():
        return []
    found = []
    for path in sorted(directory.glob("*.md")):
        if path.name in {"index.md", "log.md"} or not path.is_file():
            continue
        parsed = parse_file(bundle_root, path)
        if not isinstance(parsed, WalkError) and is_source(parsed.frontmatter):
            found.append(parsed)
    return found


def _find_slot(bundle_root: Path, spec: InputSpec) -> tuple[str, Any | None]:
    """Return (slug, existing Source or None) per the D8 identity and D9 naming rules."""
    references = bundle_root / REFERENCES_DIR
    if spec.resource is None:
        path = references / f"{spec.slug_hint}.md"
        if not path.exists():
            return spec.slug_hint, None
        parsed = parse_file(bundle_root, path)
        if isinstance(parsed, WalkError) or not is_source(parsed.frontmatter) or "resource" in parsed.frontmatter:
            raise SourceArgsError(f"{REFERENCES_DIR}/{path.name}", "already holds a different source; choose another --id")
        return spec.slug_hint, parsed
    for existing in _existing_sources(bundle_root):
        if existing.frontmatter.get("resource") == spec.resource:
            return existing.path.stem, existing
    if spec.id is not None:
        if (references / f"{spec.id}.md").exists():
            raise SourceArgsError(f"{REFERENCES_DIR}/{spec.id}.md", "already holds a different source; choose another --id")
        return spec.id, None
    for number in range(1, MAX_SUFFIX + 1):
        slug = spec.slug_hint if number == 1 else f"{spec.slug_hint}-{number}"
        if not (references / f"{slug}.md").exists():
            return slug, None
    raise SourceArgsError(f"{REFERENCES_DIR}/{spec.slug_hint}.md", f"slugs up to -{MAX_SUFFIX} are taken; pass --id")


def _log_title(title: str) -> str:
    return " ".join(title.split()).replace("[", "(").replace("]", ")")


def _first_line(text: str) -> str | None:
    for line in text.split("\n"):
        if line.strip():
            return " ".join(line.split())[:TEXT_LIMIT]
    return None


def _old_asset_path(bundle_root: Path, captured: dict[str, Any]) -> Path | None:
    asset = captured.get("asset")
    if not isinstance(asset, str) or not asset.strip("/"):
        return None
    path = (bundle_root / asset.lstrip("/")).resolve()
    assets_root = (bundle_root / ASSETS_DIR).resolve()
    return path if path.parent == assets_root else None


def capture(bundle_root: Path, spec: InputSpec, stdin: BinaryIO | None = None) -> CaptureResult:
    """Capture one input into references/, apply the D5 re-add rules, log one line and report."""
    data, media_type, charset, failure = fetch(spec, stdin)
    title_found = description_found = asset_ext = None
    if data is None:
        too_large = failure is not None and failure.startswith(TOO_LARGE_PREFIX)
        outcome, reason, text = (TOO_LARGE_OUTCOME if too_large else "unreadable"), failure, ""
    else:
        suffix = PurePosixPath(urllib.parse.urlsplit(spec.raw).path).suffix if spec.via == "url" else Path(spec.raw).suffix
        readable = read_original(data, media_type, suffix if spec.via != "stdin" else None, charset)
        outcome, reason, text = readable.outcome, readable.reason, readable.text
        title_found, description_found, asset_ext = readable.title, readable.description, readable.asset_ext
    if outcome == "silent":
        reason = reason or NO_TEXT_REASON
    slug, existing = _find_slot(bundle_root, spec)
    relative = f"{REFERENCES_DIR}/{slug}.md"
    digest, size = body_digest(text), len(text.encode("utf-8"))
    if outcome == "ok":
        title = spec.title or title_found or slug
        description = spec.description or description_found or _first_line(text) or title
    else:
        title = spec.title or (str(existing.frontmatter.get("title") or "") if existing is not None else "") or slug
        description = spec.description or f"Not captured ({outcome}): {reason}"

    existing_captured: dict[str, Any] = {}
    if existing is not None and isinstance(existing.frontmatter.get("captured"), dict):
        existing_captured = existing.frontmatter["captured"]
    existing_ok = existing is not None and existing_captured.get("outcome") == "ok"
    link_title = _log_title(str(existing.frontmatter.get("title") or slug)) if existing is not None else ""

    if existing_ok and outcome == "ok" and digest == existing_captured.get("sha256") == body_digest(existing.body):
        status, entry = "unchanged", format_op_entry("Skipped", f"[{link_title}](/{relative}) (unchanged)")
    elif existing_ok and outcome != "ok":
        status = "kept"
        entry = format_op_entry("Capture", f"[{link_title}](/{relative}) ({outcome}: {reason}; kept the earlier ok capture)")
    else:
        status = "created" if existing is None else "updated"
        asset = _write_capture(bundle_root, slug, data, asset_ext)
        frontmatter = source_frontmatter(
            title=title, description=description, resource=spec.resource, at=_now(), sha256=digest,
            outcome=outcome, via=spec.via, size=size, asset=asset, reason=None if outcome == "ok" else reason,
        )
        (bundle_root / relative).write_bytes(serialize_concept(frontmatter, text).encode("utf-8"))
        old_asset = _old_asset_path(bundle_root, existing_captured)
        if old_asset is not None and asset != f"/{old_asset.relative_to(bundle_root.resolve()).as_posix()}":
            old_asset.unlink(missing_ok=True)
        if outcome == "ok":
            detail = f"ok, {size} bytes" + (", updated" if status == "updated" else "")
        else:
            detail = f"{outcome}: {reason}"
        entry = format_op_entry("Capture", f"[{_log_title(title)}](/{relative}) ({detail})")
    append_log_entry(bundle_root, entry)
    return CaptureResult(spec.raw, relative, status, outcome, reason, digest, size, f"* {entry}")


def _write_capture(bundle_root: Path, slug: str, data: bytes | None, asset_ext: str | None) -> str | None:
    """Create references/ (and the asset, when there is one); return the asset's bundle-root path."""
    (bundle_root / REFERENCES_DIR).mkdir(parents=True, exist_ok=True)
    if data is None or asset_ext is None:
        return None
    assets = bundle_root / ASSETS_DIR
    assets.mkdir(parents=True, exist_ok=True)
    (assets / f"{slug}{asset_ext}").write_bytes(data)
    return f"/{ASSETS_DIR}/{slug}{asset_ext}"
