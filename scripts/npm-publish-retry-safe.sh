#!/usr/bin/env bash
# Retry-safe npm publish for the release workflow (PAN-5595, PAN-6425). npm
# can hold a freshly accepted version: either in its own automated review
# ("Validating" on the package's Versions tab, which ends on its own, about
# 55 minutes observed (v0.96.4)) or as a staged version a maintainer must
# approve. While held, npm view cannot see it and the tarball 404s. The
# script skips a publish when the version is already on npm, treats an E409
# as "already held" rather than a failure, and then polls until the version
# is installable or the poll times out (exit 3, with recovery instructions).
#
# --skip-unpublished (PAN-6403): for a package that may not exist on npm yet.
# Trusted Publishing works only for a package that already exists, so while
# npm view answers E404 for the package name the script prints a ::warning::
# and exits 0 instead of publishing; any other npm view error fails the step.
#
# --secondary (PAN-6997): for @overdeck/okf, @overdeck/timelapse and
# @overdeck/xbrief. A publish
# that npm refuses with ENEEDAUTH, E401 or E404 records "failed <code>"; any
# other publish error records "unconfirmed <code>" unless npm then lists the
# version. Either way the script prints a ::warning:: with the cause and the
# recovery and exits 0, so the other packages, the wait step and the GitHub
# Release still go ahead. With --skip-unpublished, an npm view error other
# than E404 no longer fails the step: the normal publish flow decides.
#
# --mode publish|wait (PAN-6593): the release job publishes every package
# with --mode publish (no polling; it records what it did in --state-dir),
# then one --mode wait call polls all packages in shared rounds, so npm's
# reviews overlap. Without --mode the script publishes one package and
# waits for it.
#
# NPM_VISIBILITY_DEADLINE_SECONDS (PAN-6593) caps the wait in wall-clock
# seconds; the default is attempts x interval, and 0 turns the cap off.
#
# Usage:
#   scripts/npm-publish-retry-safe.sh --tag <dist-tag> [--skip-unpublished] [--secondary] <package.tgz|package-dir>
#   scripts/npm-publish-retry-safe.sh --mode publish --state-dir <dir> --tag <dist-tag> [--skip-unpublished] [--secondary] <package.tgz|package-dir>
#   scripts/npm-publish-retry-safe.sh --mode wait --state-dir <dir> <package.tgz|package-dir>...
set -euo pipefail

usage() {
  cat <<'USAGE' >&2
usage: scripts/npm-publish-retry-safe.sh --tag <dist-tag> [--skip-unpublished] [--secondary] <package.tgz|package-dir>
       scripts/npm-publish-retry-safe.sh --mode publish --state-dir <dir> --tag <dist-tag> [--skip-unpublished] [--secondary] <package.tgz|package-dir>
       scripts/npm-publish-retry-safe.sh --mode wait --state-dir <dir> <package.tgz|package-dir>...
USAGE
}

tag=""
skip_unpublished=0
secondary=0
run_mode=""
state_dir=""
pkgs=()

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
    --secondary)
      secondary=1
      shift
      ;;
    --mode)
      if [ $# -lt 2 ]; then
        usage
        exit 2
      fi
      run_mode="$2"
      shift 2
      ;;
    --state-dir)
      if [ $# -lt 2 ]; then
        usage
        exit 2
      fi
      state_dir="$2"
      shift 2
      ;;
    -*)
      usage
      exit 2
      ;;
    *)
      pkgs+=("$1")
      shift
      ;;
  esac
done

case "$run_mode" in
  ""|publish|wait) ;;
  *)
    usage
    exit 2
    ;;
esac

if [ "$run_mode" = publish ] || [ "$run_mode" = wait ]; then
  if [ -z "$state_dir" ]; then
    usage
    exit 2
  fi
elif [ -n "$state_dir" ]; then
  usage
  exit 2
fi

if [ "$run_mode" = wait ]; then
  if [ -n "$tag" ] || [ "$skip_unpublished" -eq 1 ] || [ "$secondary" -eq 1 ] || [ "${#pkgs[@]}" -lt 1 ]; then
    usage
    exit 2
  fi
else
  if [ -z "$tag" ] || [ "${#pkgs[@]}" -ne 1 ]; then
    usage
    exit 2
  fi
fi

if [ "$run_mode" != wait ]; then
  pkg="${pkgs[0]}"
fi

read_identity() {
  local p="$1"
  if [ -f "$p" ] && [[ "$p" == *.tgz ]]; then
    mode=tarball
  elif [ -d "$p" ] && [ -f "$p/package.json" ]; then
    mode=dir
  else
    usage
    exit 2
  fi

  if [ "$mode" = tarball ]; then
    if ! identity=$(tar -xOzf "$p" package/package.json | node -e 'const p=JSON.parse(require("fs").readFileSync(0));console.log(p.name+" "+p.version)'); then
      echo "could not read a package name and version from $p" >&2
      return 1
    fi
  else
    if ! identity=$(node -e 'const p=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log(p.name+" "+p.version)' "$p/package.json"); then
      echo "could not read a package name and version from $p/package.json" >&2
      return 1
    fi
  fi
  read -r name version <<< "$identity"
  if [ -z "$name" ] || [ -z "$version" ]; then
    echo "could not read a package name and version from $p" >&2
    return 1
  fi
}

if [ "$run_mode" != wait ]; then
  read_identity "$pkg"
fi

attempts="${NPM_VISIBILITY_POLL_ATTEMPTS:-150}"
interval="${NPM_VISIBILITY_POLL_INTERVAL_SECONDS:-30}"
deadline="${NPM_VISIBILITY_DEADLINE_SECONDS:-$(( attempts * interval ))}"
checks_done=0

listed=0
tarball_url=""

# One registry read per check (PAN-6425): sets listed=1 and tarball_url when npm
# lists ${name}@${version}. Empty or unparsable output means not listed.
# --fetch-timeout/--fetch-retries 0 (PAN-6593 review): npm's own defaults
# (5-minute timeout, 2 retries) can turn one slow or flaky read into ~16
# minutes, which can push a round past the shared deadline. A short,
# single-attempt read instead leaves the package pending for the next
# round — wait_for_packages already retries it there.
check_registry() {
  listed=0
  tarball_url=""
  local out fields listed_version url
  out=$(npm view "${name}@${version}" version dist.tarball --json --prefer-online --fetch-timeout 10000 --fetch-retries 0 2>/dev/null || true)
  [ -n "$out" ] || return 0
  fields=$(printf '%s' "$out" | node -e 'try{const j=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(String(j.version??"")+" "+String(j["dist.tarball"]??j.dist?.tarball??""))}catch{}' 2>/dev/null || true)
  read -r listed_version url <<< "$fields" || true
  if [ "$listed_version" = "$version" ]; then
    listed=1
    tarball_url="$url"
  fi
}

# HEAD only: never download the tarball (@overdeck/core is ~286 MB unpacked).
tarball_downloads() {
  [ -n "$tarball_url" ] || return 1
  curl --fail --silent --show-error --head --location --max-time 30 --output /dev/null "$tarball_url" >/dev/null 2>&1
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
    echo "::error::${name}@${version} is not visible on npm after ${checks_done} checks. npm refused a second publish (E409 previously staged version), so it is holding this version back: either its automated review has not finished or it is staged for a maintainer's approval."
  else
    echo "::error::${name}@${version} is not visible on npm after ${checks_done} checks. npm most likely still holds it in automated review, which ends on its own without a maintainer."
  fi
  print_hold_body
}

print_tarball_timeout_message() {
  local url="$1"
  cat <<EOF
::error::${name}@${version} is listed on npm, but its tarball did not download after ${checks_done} checks: ${url}
npm can list a version a few minutes before it serves the tarball. Wait until curl --head --fail ${url} succeeds, then re-run this failed job. The script finds the version, skips the publish and checks the tarball again.
Do not publish ${name}@${version} again: npm already has it.
EOF
}

# PAN-6997: the first "npm error code <CODE>" in npm's output, or "unknown".
npm_error_code() {
  local code
  code=$(printf '%s\n' "$1" | grep -oE 'npm error code [A-Z0-9]+' | head -1 | awk '{print $4}' || true)
  printf '%s' "${code:-unknown}"
}

# PAN-6997: ENEEDAUTH, E401 and E404 on a publish mean npm did not accept
# this workflow's OIDC identity for the package.
is_auth_code() {
  case "$1" in
    ENEEDAUTH|E401|E404) return 0 ;;
    *) return 1 ;;
  esac
}

print_trusted_publisher_cause() {
  local level="$1" code="$2"
  echo "::${level}::${name}@${version} was not published: npm refused the publish with ${code}. ${name} has no Trusted Publisher for eltmon/overdeck release.yml, or its Trusted Publisher does not allow npm publish."
}

print_job_rerun() {
  local run="${GITHUB_RUN_ID:-<run-id>}"
  echo "  gh run rerun ${run} --job \"\$(gh run view ${run} --json jobs --jq '.jobs[] | select(.name == \"npm\") | .databaseId')\""
}

# PAN-6997: a refused publish of a --secondary package. Exits 0.
secondary_failed() {
  local code="$1"
  print_trusted_publisher_cause warning "$code"
  echo "The other packages and the GitHub Release go ahead without it. To publish it: save the Trusted Publisher at https://www.npmjs.com/package/${name}/access (organization eltmon, repository overdeck, workflow release.yml, Allow npm publish checked), then re-run the npm job, which also re-runs the release job and rewrites the release notes:"
  print_job_rerun
  write_record failed "$code"
  exit 0
}

# PAN-6997: a --secondary publish error that does not prove the version is
# absent. Exits 0.
secondary_unconfirmed() {
  local code="$1"
  echo "::warning::npm did not confirm the publish of ${name}@${version}: npm failed with ${code} (see the npm output above), and npm view does not list the version yet."
  echo "The other packages and the GitHub Release go ahead without it. Check https://www.npmjs.com/package/${name}?activeTab=versions: if ${version} is there or shows Validating, npm has it and nothing more is needed. Otherwise fix the cause, then re-run the npm job (it skips versions npm already lists):"
  print_job_rerun
  write_record unconfirmed "$code"
  exit 0
}

w_name=()
w_version=()
w_staged=()
w_seen=()
w_url=()
w_done=()

# Polls every pending package in w_name/w_version once per round (one shared
# window, PAN-6593), sleeping only the remainder of $interval between
# rounds, until every package is installable, $attempts rounds have run, or
# $deadline wall-clock seconds have passed (D-15: a round in progress always
# finishes; only starting the next one is capped).
wait_for_packages() {
  local n=${#w_name[@]} i p pending wait_started round_end left
  wait_started="$(date +%s)"
  for ((i = 1; i <= attempts; i++)); do
    if [ "$i" -gt 1 ] && [ "$deadline" -gt 0 ]; then
      if [ $(( $(date +%s) - wait_started )) -ge "$deadline" ]; then
        break
      fi
    fi
    checks_done="$i"
    check_started="$(date +%s)"
    pending=0
    for ((p = 0; p < n; p++)); do
      if [ "${w_done[p]}" -eq 1 ]; then
        continue
      fi
      name="${w_name[p]}"
      version="${w_version[p]}"
      check_registry
      if [ "$listed" -eq 1 ]; then
        w_seen[p]=1
        w_url[p]="$tarball_url"
        if tarball_downloads; then
          echo "${name}@${version} is visible on npm and its tarball downloads."
          w_done[p]=1
          continue
        fi
      fi
      pending=$((pending + 1))
    done
    if [ "$pending" -eq 0 ]; then
      return 0
    fi
    if [ "$i" -lt "$attempts" ]; then
      # Bound each round to about $interval seconds total (PAN-6425 review):
      # without this, a tarball HEAD that takes close to --max-time 30 on
      # every check plus a full sleep after it can nearly double the
      # documented poll budget.
      round_end="$(date +%s)"
      elapsed=$(( round_end - check_started ))
      remaining=$(( interval - elapsed ))
      if [ "$deadline" -gt 0 ]; then
        left=$(( deadline - (round_end - wait_started) ))
        if [ "$left" -lt "$remaining" ]; then
          remaining="$left"
        fi
      fi
      if [ "$remaining" -gt 0 ]; then
        sleep "$remaining"
      fi
    fi
  done
  for ((p = 0; p < n; p++)); do
    if [ "${w_done[p]}" -eq 1 ]; then
      continue
    fi
    name="${w_name[p]}"
    version="${w_version[p]}"
    if [ "${w_seen[p]}" -eq 1 ]; then
      print_tarball_timeout_message "${w_url[p]}"
    else
      print_timeout_message "${w_staged[p]}"
    fi
  done
  return 3
}

write_record() {
  local word="$1"
  local url="${2:-}"
  if [ "$run_mode" = publish ]; then
    mkdir -p "$state_dir"
    if [ -n "$url" ]; then
      printf '%s %s\n' "$word" "$url" > "$state_dir/${name//\//+}@${version}"
    else
      printf '%s\n' "$word" > "$state_dir/${name//\//+}@${version}"
    fi
  fi
}

if [ "$run_mode" != wait ]; then
  if [ "$skip_unpublished" -eq 1 ]; then
    if ! exists_out=$(npm view "$name" name 2>&1); then
      if printf '%s' "$exists_out" | grep -q 'E404'; then
        echo "::warning::${name} is not on npm yet. Do the one-time bootstrap in docs/RELEASING.md, then publish ${version} by hand."
        write_record unpublished
        exit 0
      fi
      printf '%s\n' "$exists_out" >&2
      if [ "$secondary" -eq 1 ]; then
        echo "npm view ${name} failed; checking ${name}@${version} and publishing as usual."
      else
        exit 1
      fi
    fi
  fi

  check_registry
  if [ "$listed" -eq 1 ]; then
    echo "${name}@${version} is already visible on npm. Skipping the publish (retry-safe)."
  fi

  staged=0
  if [ "$listed" -eq 0 ]; then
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
        code=$(npm_error_code "$output")
        if [ "$secondary" -eq 1 ]; then
          if is_auth_code "$code"; then
            secondary_failed "$code"
          fi
          check_registry
          if [ "$listed" -eq 0 ]; then
            secondary_unconfirmed "$code"
          fi
          echo "${name}@${version} is visible on npm despite the publish error. The wait step checks its tarball."
        else
          if is_auth_code "$code"; then
            print_trusted_publisher_cause error "$code"
            echo "Save the Trusted Publisher at https://www.npmjs.com/package/${name}/access (organization eltmon, repository overdeck, workflow release.yml, Allow npm publish checked), then re-run the failed npm job: gh run rerun ${GITHUB_RUN_ID:-<run-id>} --failed"
          fi
          exit "$status"
        fi
      fi
    fi
  fi

  if [ "$run_mode" = publish ]; then
    if [ "$listed" -eq 1 ]; then
      write_record listed "$tarball_url"
    elif [ "$staged" -eq 1 ]; then
      write_record staged
    else
      write_record published
      echo "Published ${name}@${version}. The wait step (--mode wait) checks that npm makes it installable."
    fi
    exit 0
  fi
fi

if [ "$run_mode" = wait ]; then
  # D-3: each package's record (written by the --mode publish step) tells
  # the wait step what the publish step already knows and this step never
  # re-checks: an unpublished, failed or unconfirmed package is skipped
  # entirely (PAN-6997), a staged one keeps the E409 wording on timeout,
  # and a listed one starts already seen (PAN-6425's "never forget a
  # pre-publish listing").
  not_published_lines=()
  not_published_who=()
  not_confirmed_lines=()
  not_confirmed_who=()
  for p in "${pkgs[@]}"; do
    read_identity "$p"
    rec_status=""
    rec_url=""
    record_file="$state_dir/${name//\//+}@${version}"
    if [ -f "$record_file" ]; then
      read -r rec_status rec_url < "$record_file" || true
    fi
    if [ "$rec_status" = unpublished ]; then
      echo "Skipping the wait for ${name}@${version}: the publish step skipped it because ${name} is not on npm yet."
      not_published_lines+=("- \`${name}@${version}\` was not published: ${name} is not on npm yet (its one-time bootstrap publish has not been done).")
      not_published_who+=("${name}@${version}")
      continue
    fi
    if [ "$rec_status" = failed ]; then
      echo "Skipping the wait for ${name}@${version}: npm refused its publish (${rec_url})."
      not_published_lines+=("- \`${name}@${version}\` was not published: npm refused the publish with ${rec_url} (no Trusted Publisher for this workflow).")
      not_published_who+=("${name}@${version}")
      continue
    fi
    if [ "$rec_status" = unconfirmed ]; then
      echo "Skipping the wait for ${name}@${version}: npm did not confirm its publish (${rec_url})."
      not_confirmed_lines+=("- \`${name}@${version}\`: npm failed with ${rec_url}, so this release cannot confirm it is on npm. Check https://www.npmjs.com/package/${name}?activeTab=versions.")
      not_confirmed_who+=("${name}@${version}")
      continue
    fi
    w_name+=("$name")
    w_version+=("$version")
    if [ "$rec_status" = staged ]; then
      w_staged+=(1)
    else
      w_staged+=(0)
    fi
    if [ "$rec_status" = listed ]; then
      w_seen+=(1)
      w_url+=("$rec_url")
    else
      w_seen+=(0)
      w_url+=("")
    fi
    w_done+=(0)
  done

  # PAN-6997 FR-6: report every skipped package before polling the rest.
  for who in "${not_published_who[@]}"; do
    echo "::warning::${who} was not published to npm in this release."
  done
  for who in "${not_confirmed_who[@]}"; do
    echo "::warning::npm did not confirm ${who} in this release."
  done

  if [ "${#not_published_lines[@]}" -gt 0 ] || [ "${#not_confirmed_lines[@]}" -gt 0 ]; then
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
      {
        if [ "${#not_published_lines[@]}" -gt 0 ]; then
          echo "### npm packages not published"
          echo
          printf '%s\n' "${not_published_lines[@]}"
          echo
          echo 'Recovery: for a refused publish, docs/RELEASING.md "A secondary package was not published". For a package not on npm yet, docs/RELEASING.md "One-time setup per new package".'
          echo
        fi
        if [ "${#not_confirmed_lines[@]}" -gt 0 ]; then
          echo "### npm publishes not confirmed"
          echo
          printf '%s\n' "${not_confirmed_lines[@]}"
          echo
          echo 'Recovery: docs/RELEASING.md "A secondary package was not published".'
        fi
      } >> "$GITHUB_STEP_SUMMARY"
    fi
    if [ -n "${GITHUB_OUTPUT:-}" ]; then
      {
        echo "not_published_notes<<NOT_PUBLISHED_NOTES_EOF"
        if [ "${#not_published_lines[@]}" -gt 0 ]; then
          echo "## Not published to npm"
          echo
          printf '%s\n' "${not_published_lines[@]}"
          echo
        fi
        if [ "${#not_confirmed_lines[@]}" -gt 0 ]; then
          echo "## npm publish not confirmed"
          echo
          printf '%s\n' "${not_confirmed_lines[@]}"
        fi
        echo "NOT_PUBLISHED_NOTES_EOF"
      } >> "$GITHUB_OUTPUT"
    fi
  fi
else
  # Carry over the pre-publish check_registry result (PAN-6425 review): a
  # version already seen listed before the publish step must not be
  # forgotten if a later poll check transiently reports it as not listed.
  w_name=("$name")
  w_version=("$version")
  w_staged=("$staged")
  w_seen=("$listed")
  w_url=("$tarball_url")
  w_done=(0)
fi

wait_for_packages
exit $?
