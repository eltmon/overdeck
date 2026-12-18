#!/usr/bin/env bash
# PAN-6679: after a Pages deploy, polls the live report URL until its
# build-sha meta tag matches the commit just deployed, or the window runs
# out. The CDN caches the page for up to 10 minutes and ignores query
# strings, so the default window (60 attempts x 15 s = 15 min) gives margin
# over the cache lifetime instead of trying to bust it.
set -euo pipefail

usage() {
  echo "usage: scripts/pages-verify-build.sh <url> <sha>" >&2
}

if [ "$#" -ne 2 ]; then
  usage
  exit 2
fi

url="$1"
sha="$2"
attempts="${PAGES_VERIFY_ATTEMPTS:-60}"
interval="${PAGES_VERIFY_INTERVAL_SECONDS:-15}"

if ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
  echo "pages-verify-build: not a 40-character lowercase commit SHA: $sha" >&2
  exit 2
fi

seen=""
for ((attempt = 1; attempt <= attempts; attempt++)); do
  if body=$(curl -fsSL --max-time 20 -H 'Cache-Control: no-cache' "$url" 2>/dev/null); then
    seen=$(printf '%s' "$body" | grep -oE '<meta name="build-sha" content="[0-9a-f]{40}">' | head -n1 | sed -E 's/.*content="([0-9a-f]{40})".*/\1/')
    if [ -z "$seen" ]; then
      seen="no build-sha tag"
    fi
  else
    seen="fetch failed"
  fi

  if [ "$seen" = "$sha" ]; then
    echo "pages-verify-build: $url serves $sha (attempt $attempt/$attempts)"
    exit 0
  fi

  echo "pages-verify-build: attempt $attempt/$attempts: $url serves $seen, want $sha"
  if [ "$attempt" -lt "$attempts" ]; then
    sleep "$interval"
  fi
done

echo "::error::pages-verify-build: $url never served build $sha after $attempts attempts; last seen: $seen"
exit 1
