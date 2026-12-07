#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

CLI_ENTRY="dist/cli/index.js"
MANIFEST_FILE="packages/contracts/src/composer-commands.generated.ts"

from_source=false
if [[ $# -gt 0 ]]; then
  if [[ "$1" == "--from-source" ]]; then
    from_source=true
    shift
  else
    echo "usage: $0 [--from-source]" >&2
    exit 2
  fi
fi
if [[ $# -gt 0 ]]; then
  echo "usage: $0 [--from-source]" >&2
  exit 2
fi

if [[ "$from_source" == false && ! -f "$CLI_ENTRY" ]]; then
  echo "dist/cli/index.js not found — run 'npm run build:cli' first" >&2
  exit 2
fi

tmp_manifest=$(mktemp)
trap 'rm -f "$tmp_manifest"' EXIT

if [[ "$from_source" == true ]]; then
  node scripts/generate-slash-commands.mjs --from-source --manifest-out "$tmp_manifest" >/dev/null
else
  node scripts/generate-slash-commands.mjs --manifest-out "$tmp_manifest" >/dev/null
fi

if ! diff -u "$MANIFEST_FILE" "$tmp_manifest"; then
  if [[ "$from_source" == true ]]; then
    echo "composer-command manifest has drifted from the CLI registry — run 'node scripts/generate-slash-commands.mjs --from-source' and commit the result" >&2
  else
    echo "composer-command manifest has drifted from the CLI registry — run 'npm run generate:slash-commands' and commit the result" >&2
  fi
  exit 1
fi

echo "✓ composer-command manifest matches the CLI registry"
