"""Embedding manifests, providers and shards (okf-embeddings v0.1).

Every provider, network, HTTP, timeout, manifest, profile and shard problem
becomes EmbedError with a one-line reason (PRD OKF-3 FR-1, §5.6). Reasons never
carry request headers or API keys; an HTTP error detail is at most 200
characters. Query-time callers pass QUERY_TIMEOUT; `okf.py embed` uses
BUILD_TIMEOUT. There are no retries.
"""

from __future__ import annotations

import http.client
import json
import math
import os
from pathlib import Path
from typing import Any
import urllib.error
import urllib.request
from urllib.parse import urlparse

import yaml

from okf.config import load_config
from okf.frontmatter import normalized_content, normalized_content_hash
from okf.walk import WalkError, walk_bundle

LOCALHOST_NAMES = {"localhost", "127.0.0.1", "::1"}
QUERY_TIMEOUT = 10
BUILD_TIMEOUT = 60
MANIFEST = "okf-embeddings.yaml"
HTTP_DETAIL_LIMIT = 200
HTTP_BODY_LIMIT = 2000

# Byte-identical to templates/okf-embeddings.yaml (a vendored .okf/scripts/ has no templates/).
DEFAULT_MANIFEST = """okf_embeddings_version: "0.1"
default_profile: local

profiles:
  local:
    provider: ollama
    model: nomic-embed-text
    dim: 768
    endpoint: http://localhost:11434
    share: true

chunking:
  strategy: concept
  max_tokens: 512

hash: sha256
vectors_dir: embeddings
"""


class EmbedError(RuntimeError):
    pass


def load_manifest(path: Path) -> dict[str, Any]:
    if not path.exists():
        raise EmbedError(f"missing manifest: {path}")
    try:
        manifest = yaml.safe_load(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError) as error:
        raise EmbedError(f"cannot read manifest {path}: {error}") from error
    except yaml.YAMLError as error:
        problem = getattr(error, "problem", None) or "invalid YAML"
        raise EmbedError(f"manifest does not parse: {problem}") from error
    if not isinstance(manifest, dict):
        raise EmbedError("manifest must be a mapping")
    if manifest.get("okf_embeddings_version") != "0.1":
        raise EmbedError("okf_embeddings_version must be 0.1")
    if manifest.get("hash") != "sha256":
        raise EmbedError("hash must be sha256")
    chunking = manifest.get("chunking")
    if not isinstance(chunking, dict) or chunking.get("strategy") != "concept":
        raise EmbedError("chunking.strategy must be concept")
    if "profiles" not in manifest or not isinstance(manifest["profiles"], dict):
        raise EmbedError("manifest missing profiles")
    return manifest


def load_bundle_manifest(bundle_root: Path) -> dict[str, Any] | None:
    """None when okf-embeddings.yaml is absent; EmbedError when it is unreadable or invalid."""
    path = bundle_root / MANIFEST
    if not path.exists():
        return None
    return load_manifest(path)


def profile_config(manifest: dict[str, Any], requested_profile: str | None) -> tuple[str, dict[str, Any]]:
    profile_name = requested_profile or manifest.get("default_profile")
    if not profile_name:
        raise EmbedError("manifest missing default_profile")
    profile = manifest["profiles"].get(profile_name)
    if not isinstance(profile, dict):
        raise EmbedError(f"profile not found: {profile_name}")
    for field in ("provider", "model", "dim"):
        if field not in profile or profile[field] in ("", None):
            raise EmbedError(f"profile {profile_name} missing {field}")
    return profile_name, profile


def ensure_ollama_localhost(profile: dict[str, Any]) -> None:
    endpoint = profile.get("endpoint", "http://localhost:11434")
    host = urlparse(endpoint).hostname
    if host not in LOCALHOST_NAMES:
        raise EmbedError(f"ollama endpoint must be localhost, got {endpoint}")


def l2_normalize(vector: list[float]) -> list[float]:
    length = math.sqrt(sum(value * value for value in vector))
    if length == 0:
        raise EmbedError("provider returned a zero vector")
    return [round(value / length, 6) for value in vector]


def fake_embed(texts: list[str], dim: int) -> list[list[float]]:
    vectors: list[list[float]] = []
    for text in texts:
        seed = sum((index + 1) * ord(char) for index, char in enumerate(text))
        raw = [float(((seed + i * 37) % 101) + 1) for i in range(dim)]
        vectors.append(l2_normalize(raw))
    return vectors


def _http_detail(error: urllib.error.HTTPError) -> str:
    """The provider's own error text (Ollama `error`, OpenAI `error.message`), never headers."""
    try:
        text = error.read(HTTP_BODY_LIMIT).decode("utf-8", errors="replace")
    except Exception:
        text = ""
    detail = text
    try:
        parsed = json.loads(text)
    except ValueError:
        parsed = None
    if isinstance(parsed, dict):
        inner = parsed.get("error")
        if isinstance(inner, str):
            detail = inner
        elif isinstance(inner, dict) and isinstance(inner.get("message"), str):
            detail = inner["message"]
    detail = " ".join(detail.split())
    if not detail:
        detail = " ".join(str(error.reason).split())
    return detail[:HTTP_DETAIL_LIMIT]


def post_json(
    url: str,
    payload: dict[str, Any],
    headers: dict[str, str],
    timeout: float = BUILD_TIMEOUT,
    *,
    provider: str = "provider",
    endpoint: str | None = None,
) -> Any:
    """POST JSON; raise EmbedError for every transport, HTTP or decoding failure."""
    where = endpoint or url
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers={"content-type": "application/json", **headers}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            raw = response.read()
    except urllib.error.HTTPError as error:  # before URLError: HTTPError is a subclass
        raise EmbedError(f"{provider} returned HTTP {error.code}: {_http_detail(error)}") from error
    except urllib.error.URLError as error:
        if isinstance(error.reason, TimeoutError):  # a connect timeout arrives wrapped in URLError
            raise EmbedError(f"{provider} timed out after {timeout:g}s") from error
        raise EmbedError(f"{provider} unreachable at {where}: {error.reason}") from error
    except TimeoutError as error:  # socket.timeout is TimeoutError on 3.10+
        raise EmbedError(f"{provider} timed out after {timeout:g}s") from error
    except (OSError, http.client.HTTPException) as error:
        raise EmbedError(f"{provider} unreachable at {where}: {error}") from error
    try:
        return json.loads(raw.decode("utf-8"))
    except ValueError as error:  # JSONDecodeError and UnicodeDecodeError
        raise EmbedError(f"{provider} returned a response that is not JSON") from error


def _data_embeddings(data: Any) -> Any:
    return [item["embedding"] for item in data.get("data", [])]


def _request_embeddings(profile: dict[str, Any], texts: list[str], timeout: float) -> Any:
    provider = profile["provider"]
    model = profile["model"]
    payload = {"model": model, "input": texts}

    if provider == "ollama":
        ensure_ollama_localhost(profile)
        endpoint = profile.get("endpoint", "http://localhost:11434").rstrip("/")
        data = post_json(f"{endpoint}/api/embed", payload, {}, timeout, provider=provider, endpoint=endpoint)
        return data.get("embeddings")
    if provider in {"openai", "voyage"}:
        default_env = "OPENAI_API_KEY" if provider == "openai" else "VOYAGE_API_KEY"
        default_url = "https://api.openai.com/v1/embeddings" if provider == "openai" else "https://api.voyageai.com/v1/embeddings"
        api_key = os.environ.get(profile.get("api_key_env", default_env))
        if not api_key:
            raise EmbedError(f"{provider} profile requires {default_env} or api_key_env")
        endpoint = profile.get("endpoint", default_url).rstrip("/")
        data = post_json(endpoint, payload, {"authorization": f"Bearer {api_key}"}, timeout, provider=provider, endpoint=endpoint)
        return _data_embeddings(data)
    if provider == "custom":
        endpoint = profile.get("endpoint")
        if not endpoint:
            raise EmbedError("custom profile missing endpoint")
        api_key_env = profile.get("api_key_env")
        headers = {}
        if api_key_env:
            api_key = os.environ.get(api_key_env)
            if not api_key:
                raise EmbedError(f"custom profile requires {api_key_env}")
            headers["authorization"] = f"Bearer {api_key}"
        endpoint = endpoint.rstrip("/")
        data = post_json(endpoint, payload, headers, timeout, provider=provider, endpoint=endpoint)
        return _data_embeddings(data)
    raise EmbedError(f"unsupported provider: {provider}")


def profile_dim(profile: dict[str, Any]) -> int:
    try:
        return int(profile["dim"])
    except (TypeError, ValueError) as error:
        raise EmbedError(f"profile dim must be an integer, got {profile['dim']!r}") from error


def provider_embed(profile: dict[str, Any], texts: list[str], timeout: float = BUILD_TIMEOUT) -> list[list[float]]:
    provider = profile["provider"]
    dim = profile_dim(profile)

    if provider == "fake":
        return fake_embed(texts, dim)

    try:
        embeddings = _request_embeddings(profile, texts, timeout)
        if not isinstance(embeddings, list) or len(embeddings) != len(texts):
            count = len(embeddings) if isinstance(embeddings, list) else 0
            raise EmbedError(f"{provider} returned {count} embeddings for {len(texts)} texts")
        vectors = [l2_normalize([float(value) for value in embedding]) for embedding in embeddings]
    except (KeyError, TypeError, ValueError, AttributeError) as error:  # AttributeError: a JSON body that is not an object
        raise EmbedError(f"{provider} returned an unexpected response: {error}") from error
    for vector in vectors:
        if len(vector) != dim:
            raise EmbedError(f"provider returned dim {len(vector)}, expected {dim}")
    return vectors


def shard_path(bundle_root: Path, vectors_dir: str, profile_name: str) -> Path:
    return bundle_root / vectors_dir / f"{profile_name}.okfe.jsonl"


def _shard_records(path: Path) -> list[tuple[str, dict[str, Any]]]:
    """Return (line, record) pairs; EmbedError for an unreadable file or a bad line."""
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as error:
        raise EmbedError(f"cannot read shard {path.name}: {error}") from error
    records: list[tuple[str, dict[str, Any]]] = []
    for number, line in enumerate(text.splitlines(), start=1):
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except ValueError as error:
            raise EmbedError(f"shard {path.name} line {number} is not JSON") from error
        if not isinstance(record, dict) or not isinstance(record.get("id"), str):
            raise EmbedError(f"shard {path.name} line {number} has no id")
        records.append((line, record))
    return records


def read_shard(path: Path) -> dict[str, tuple[str, dict[str, Any]]]:
    if not path.exists():
        return {}
    return {record["id"]: (line, record) for line, record in _shard_records(path)}


def current_vectors(bundle_root: Path, manifest: dict[str, Any], profile_name: str) -> dict[str, tuple[str, list[float]]]:
    """Read <vectors_dir>/<profile>.okfe.jsonl; return {concept_id: (hash, vector)}.

    Missing shard -> {}. Bad JSON line, missing key or non-numeric vector -> EmbedError.
    A concept with several records keeps its `#0` record (the only chunk in v0.1).
    """
    path = shard_path(bundle_root, manifest.get("vectors_dir", "embeddings"), profile_name)
    if not path.exists():
        return {}
    vectors: dict[str, tuple[str, list[float]]] = {}
    for number, (_line, record) in enumerate(_shard_records(path), start=1):
        concept_id = record.get("concept")
        digest = record.get("hash")
        raw = record.get("v")
        if not isinstance(concept_id, str) or not isinstance(digest, str) or not isinstance(raw, list):
            raise EmbedError(f"shard {path.name} record {number} needs concept, hash and v")
        if not raw or not all(isinstance(value, (int, float)) and not isinstance(value, bool) for value in raw):
            raise EmbedError(f"shard {path.name} record {number} has a non-numeric vector")
        if concept_id in vectors and record["id"] != f"{concept_id}#0":
            continue
        vectors[concept_id] = (digest, [float(value) for value in raw])
    return vectors


def shard_line(record: dict[str, Any]) -> str:
    rounded = {**record, "v": [round(float(value), 6) for value in record["v"]]}
    return json.dumps(rounded, sort_keys=True, separators=(",", ":"))


def write_shard(path: Path, lines_by_id: dict[str, str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    content = "".join(f"{lines_by_id[key]}\n" for key in sorted(lines_by_id))
    path.write_text(content, encoding="utf-8")


def concept_text(frontmatter: dict[str, Any], body: str, max_tokens: int) -> str:
    text = normalized_content(frontmatter, body)
    tokens = text.split()
    if len(tokens) <= max_tokens:
        return text
    return " ".join(tokens[:max_tokens])


def update_shard(
    bundle_root: Path,
    manifest: dict[str, Any],
    profile_name: str,
    profile: dict[str, Any],
    timeout: float = BUILD_TIMEOUT,
) -> tuple[int, int, Path, tuple[WalkError, ...]]:
    """Rewrite the profile's shard for every changed concept; return (rewritten, total, shard, walk errors).

    Files that do not parse are reported as walk errors and skipped.
    """
    vectors_dir = manifest.get("vectors_dir", "embeddings")
    chunking = manifest["chunking"]
    max_tokens = int(chunking.get("max_tokens", 512))
    dim = profile_dim(profile)
    path = shard_path(bundle_root, vectors_dir, profile_name)
    existing = read_shard(path)
    lines_by_id: dict[str, str] = {}
    pending: list[tuple[str, str, str, str]] = []

    walk = walk_bundle(bundle_root, ignore_globs=load_config(bundle_root).ignore)
    for concept in walk.concepts:
        if concept.frontmatter.get("x_embed") == "exclude":
            continue
        chunk_id = f"{concept.concept_id}#0"
        digest = normalized_content_hash(concept.frontmatter, concept.body)
        existing_line = existing.get(chunk_id)
        if existing_line and existing_line[1].get("hash") == digest and existing_line[1].get("dim") == dim:
            lines_by_id[chunk_id] = existing_line[0]
            continue
        pending.append((chunk_id, concept.concept_id, digest, concept_text(concept.frontmatter, concept.body, max_tokens)))

    if pending:
        vectors = provider_embed(profile, [item[3] for item in pending], timeout)
        for (chunk_id, concept_id, digest, _text), vector in zip(pending, vectors):
            lines_by_id[chunk_id] = shard_line(
                {
                    "id": chunk_id,
                    "concept": concept_id,
                    "hash": digest,
                    "dim": dim,
                    "v": vector,
                }
            )

    write_shard(path, lines_by_id)
    return len(pending), len(lines_by_id), path, walk.errors
