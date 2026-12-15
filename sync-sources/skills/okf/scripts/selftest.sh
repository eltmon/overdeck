#!/usr/bin/env bash
# Runs the pytest suite. Extra arguments pass through to pytest (e.g. -k model).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

exec "${PYTHON:-python3}" -m pytest -q "$ROOT/tests" "$@"
