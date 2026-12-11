#!/usr/bin/env bash
# Retry-safe npm publish for the release workflow (PAN-5595, PAN-6425). npm
# can hold a freshly accepted version: either in its own automated review
# ("Validating" on the package's Versions tab, which ends on its own, about
# 30 minutes observed) or as a staged version a maintainer must approve.
# While held, npm view cannot see it and the tarball 404s. The script skips
# a publish when the version is already on npm, treats an E409 as "already
# held" rather than a failure, and then polls until the version is
# installable or the poll times out (exit 3, with recovery instructions).
#
# --skip-unpublished (PAN-6403): for a package that may not exist on npm yet.
# Trusted Publishing works only for a package that already exists, so while
# npm view answers E404 for the package name the script prints a ::warning::
# and exits 0 instead of publishing; any other npm view error fails the step.
#
# Usage:
#   scripts/npm-publish-retry-safe.sh --tag <dist-tag> [--skip-unpublished] <package.tgz|package-dir>
set -euo pipefail

usage() {
  echo "usage: scripts/npm-publish-retry-safe.sh --tag <dist-tag> [--skip-unpublished] <package.tgz|package-dir>" >&2
}

tag=""
pkg=""
skip_unpublished=0

while [ $# -gt 0 ]; do
  case "$1" in
    --tag)
      if [ $# -lt 2 ]; then
        usage
        exit 2
      fi
      tag="$2"
      shift 2
      ;;
    --skip-unpublished)
      skip_unpublished=1
      shift
      ;;
    -*)
      usage
      exit 2
      ;;
    *)
      if [ -n "$pkg" ]; then
        usage
        exit 2
      fi
      pkg="$1"
      shift
      ;;
  esac
done

if [ -z "$tag" ] || [ -z "$pkg" ]; then
  usage
  exit 2
fi

if [ -f "$pkg" ] && [[ "$pkg" == *.tgz ]]; then
  mode=tarball
elif [ -d "$pkg" ] && [ -f "$pkg/package.json" ]; then
  mode=dir
else
  usage
  exit 2
fi

if [ "$mode" = tarball ]; then
  if ! identity=$(tar -xOzf "$pkg" package/package.json | node -e 'const p=JSON.parse(require("fs").readFileSync(0));console.log(p.name+" "+p.version)'); then
    echo "could not read a package name and version from $pkg" >&2
    exit 1
  fi
else
  if ! identity=$(node -e 'const p=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log(p.name+" "+p.version)' "$pkg/package.json"); then
    echo "could not read a package name and version from $pkg/package.json" >&2
    exit 1
  fi
fi
read -r name version <<< "$identity"
if [ -z "$name" ] || [ -z "$version" ]; then
  echo "could not read a package name and version from $pkg" >&2
  exit 1
fi

attempts="${NPM_VISIBILITY_POLL_ATTEMPTS:-90}"
interval="${NPM_VISIBILITY_POLL_INTERVAL_SECONDS:-30}"

is_visible() {
  local out
  out=$(npm view "${name}@${version}" version --prefer-online 2>/dev/null || true)
  [ "$(printf '%s' "$out" | tr -d '[:space:]')" = "$version" ]
}

print_hold_body() {
  cat <<EOF
First open the package's Versions tab: https://www.npmjs.com/package/${name}?activeTab=versions
If ${version} shows the status "Validating" ("Automated review hasn't finished"), npm is still reviewing it and no maintainer action is needed. Wait until npm view ${name}@${version} version prints ${version}, then re-run this failed job. The script finds the version and skips the publish.
If the Versions tab does not show ${version} as Validating, check for a staged version on a machine logged in to npm as an @overdeck maintainer (npm 11.15 or later):
  npx --yes npm@11 stage list ${name}
  npx --yes npm@11 stage view <stage-id>
A package can have several staged versions. Approve only a stage id whose stage view output shows ${name} and version ${version}:
  npx --yes npm@11 stage approve <stage-id>    (prompts for 2FA)
Or approve it under Staged Packages in your npmjs.com account settings.
If stage list shows no staged ${version}, approve nothing: check npm's status page and re-run this failed job once npm view ${name}@${version} version prints ${version}.
Do not publish ${name}@${version} again: npm refuses a second publish of a version it is holding.
EOF
}

print_timeout_message() {
  local staged_now="$1"
  if [ "$staged_now" -eq 1 ]; then
    echo "::error::${name}@${version} is not visible on npm after ${attempts} checks. npm refused a second publish (E409 previously staged version), so it is holding this version back: either its automated review has not finished or it is staged for a maintainer's approval."
  else
    echo "::error::${name}@${version} is not visible on npm after ${attempts} checks. npm most likely still holds it in automated review, which ends on its own without a maintainer."
  fi
  print_hold_body
}

if [ "$skip_unpublished" -eq 1 ]; then
  if ! exists_out=$(npm view "$name" name 2>&1); then
    if printf '%s' "$exists_out" | grep -q 'E404'; then
      echo "::warning::${name} is not on npm yet. Do the one-time bootstrap in docs/RELEASING.md, then publish ${version} by hand."
      exit 0
    fi
    printf '%s\n' "$exists_out" >&2
    exit 1
  fi
fi

if is_visible; then
  echo "${name}@${version} is already visible on npm. Skipping the publish (retry-safe)."
  exit 0
fi

staged=0
if [ "$mode" = tarball ]; then
  if output=$(npm publish "$pkg" --ignore-scripts --provenance --access public --tag "$tag" 2>&1); then
    status=0
  else
    status=$?
  fi
else
  if output=$(cd "$pkg" && npm publish --ignore-scripts --provenance --access public --tag "$tag" 2>&1); then
    status=0
  else
    status=$?
  fi
fi
printf '%s\n' "$output"

if [ "$status" -ne 0 ]; then
  if printf '%s' "$output" | grep -qi 'previously staged version'; then
    staged=1
    echo "${name}@${version} is already staged on npm. Skipping the publish and waiting for it to become visible."
  else
    exit "$status"
  fi
fi

for ((i = 1; i <= attempts; i++)); do
  if is_visible; then
    echo "${name}@${version} is visible on npm."
    exit 0
  fi
  if [ "$i" -lt "$attempts" ]; then
    sleep "$interval"
  fi
done

print_timeout_message "$staged"
exit 3
