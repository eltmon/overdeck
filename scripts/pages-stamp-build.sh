#!/usr/bin/env bash
# PAN-6679: writes the build-sha meta tag into the staged copy of the token
# spend report at Pages-deploy stage time, so .github/workflows/pages.yml can
# later verify the live page serves the commit it built. Refuses to touch a
# file that already carries a build-sha tag, so docs/token-spend-report/index.html
# is never double-stamped if a regenerated report accidentally commits one.
set -euo pipefail

usage() {
  echo "usage: scripts/pages-stamp-build.sh <html-file> <sha>" >&2
}

if [ "$#" -ne 2 ]; then
  usage
  exit 2
fi

file="$1"
sha="$2"

if ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
  echo "pages-stamp-build: not a 40-character lowercase commit SHA: $sha" >&2
  exit 2
fi

if [ ! -f "$file" ] || [ ! -r "$file" ]; then
  echo "pages-stamp-build: cannot read $file" >&2
  exit 1
fi

if grep -q 'name="build-sha"' "$file"; then
  echo "pages-stamp-build: $file already has a build-sha tag; remove it from docs/token-spend-report/index.html, the workflow adds it at stage time" >&2
  exit 1
fi

tmp="${file}.tmp"

if awk -v sha="$sha" '
  {
    print
    if (!found && ($0 ~ /<head>/ || $0 ~ /<head /)) {
      print "<meta name=\"build-sha\" content=\"" sha "\">"
      found=1
    }
  }
  END { exit(found ? 0 : 1) }
' "$file" > "$tmp"; then
  mv "$tmp" "$file"
else
  rm -f "$tmp"
  echo "pages-stamp-build: no <head> tag in $file" >&2
  exit 1
fi

count=$(grep -c 'name="build-sha"' "$file")
if [ "$count" -ne 1 ]; then
  echo "pages-stamp-build: expected exactly one build-sha tag in $file, found $count" >&2
  exit 1
fi

echo "pages-stamp-build: stamped $file with $sha"
