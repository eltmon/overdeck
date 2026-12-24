#!/usr/bin/env bash
#
# lint-overdeck-boundaries.sh — the cutover GATE for the Overdeck migration.
#
# Fails when any CONSUMER (lib logic, dashboard server, CLI, hook, script) still
# reaches the OLD panopticon.db — either by calling getDatabase() or by importing
# an old `src/lib/database/*` store module — instead of going through an overdeck
# door (src/lib/overdeck/*). It also flags code that grabs the raw overdeck `Db`
# handle directly instead of a domain resolver/writer.
#
# The violation COUNT is the remaining consumer-cutover work. Zero means every
# consumer is on the doors and the big-bang cutover to overdeck.db is safe.
#
# Exemptions are ONLY structural, never per-domain "deferred" passes:
#   - src/lib/overdeck/**   the new doors themselves
#   - src/lib/database/**   the OLD store layer — deleted wholesale at cutover,
#                           not a "consumer to repoint" (the shared sqlite driver
#                           lives here too and is allowed everywhere)
#   - tests / *.md / db-bootstrap scripts
# There are NO src/lib/{costs,conversations,xbrief,reconstruct}/** or
# agent-backfill exemptions — if a file there still touches the old DB, that IS
# the work, and the gate must show it.
#
# Enforced in CI via PAN_OVERDECK_BOUNDARY_LINT=1.
set -euo pipefail
case "$0" in */*) cd "${0%/*}/.." ;; *) cd .. ;; esac

if [[ "${PAN_OVERDECK_BOUNDARY_LINT:-0}" != "1" ]]; then
  echo "✓ overdeck boundary gate: set PAN_OVERDECK_BOUNDARY_LINT=1 to enforce"
  exit 0
fi

INCLUDES=(
  'src/lib/'
  'src/dashboard/server/'
  'src/cli/'
  'scripts/'
)

EXCLUDES=(
  ':!src/lib/overdeck/**'
  ':!src/lib/database/**'
  ':!src/**/__tests__/**'
  ':!tests/**'
  ':!**/*.test.ts'
  ':!*.md'
  ':!scripts/create-overdeck-db.ts'
  # PAN-4650: the two-machine smoke seeds the throwaway databases of its own .tmp homes (a test harness).
  ':!scripts/anywhere/two-machine-smoke.mjs'
  ':!scripts/drizzle-node-sqlite-smoke.ts'
  ':!scripts/lint-overdeck-boundaries.sh'
  ':!scripts/recover-costs-deep.mjs'
  ':!scripts/recover-costs-proportional.mjs'
  ':!scripts/recover-costs.mjs'
)

# Skip comment lines so a stale comment mentioning the old DB never false-flags.
comment_filter() {
  perl -ne '
    next unless length;
    my ($prefix, $content) = /^([^:]+:\d+:)(.*)$/ ? ($1, $2) : ("", $_);
    next if $content =~ m{^\s*(#|//|\*|/\*)};
    print;
  '
}

# 1) Direct calls to getDatabase() — the panopticon.db handle.
getdb=$(
  { git grep -nE --untracked -e "\\bgetDatabase[[:space:]]*\\(" \
      -- "${INCLUDES[@]}" "${EXCLUDES[@]}"; } || true
)

# 2) Imports of any OLD store module under src/lib/database/, EXCEPT the shared
#    sqlite driver (which overdeck uses too).
dbimport=$(
  { git grep -nE --untracked \
      -e "from[[:space:]]*['\"][^'\"]*\\bdatabase/[A-Za-z0-9_-]+(\\.js)?['\"]" \
      -- "${INCLUDES[@]}" "${EXCLUDES[@]}"; } \
    | grep -vE "database/driver(\\.js)?['\"]" || true
)

# 3) Grabbing the raw overdeck Db handle instead of going through a door.
rawdb=$(
  { git grep -nE --untracked \
      -e "import[[:space:]]*\\{[^}]*\\bDb\\b[^}]*\\}[[:space:]]*from[[:space:]]*['\"][^'\"]*overdeck/infra(\\.js)?['\"]" \
      -- "${INCLUDES[@]}" "${EXCLUDES[@]}"; } || true
)

# 4) Referencing the panopticon.db file path directly — a consumer building or
#    opening the OLD db behind the gate's back (the event-store evasion). The
#    only sanctioned reference is the read-only cutover seed in dashboard main.ts.
panloc=$(
  { git grep -nE --untracked -e "overdeck\\.db" \
      -- "${INCLUDES[@]}" "${EXCLUDES[@]}" ':!src/dashboard/server/main.ts'; } || true
)

violations=$(
  { printf '%s\n' "$getdb" "$dbimport" "$rawdb" "$panloc"; } \
    | grep -vE '^[[:space:]]*$' | comment_filter | sort -u || true
)

failed=0
if [[ -n "$violations" ]]; then
  count=$(printf '%s\n' "$violations" | grep -c .)
  files=$(printf '%s\n' "$violations" | sed -E 's/:[0-9]+:.*//' | sort -u | grep -c .)
  echo "✗ overdeck boundary gate: ${count} site(s) across ${files} file(s) still on the OLD panopticon.db" >&2
  echo "" >&2
  echo "$violations" >&2
  echo "" >&2
  echo "Each must go through an overdeck door (src/lib/overdeck/*) — not getDatabase() or a database/* store." >&2
  failed=1
else
  echo "✓ overdeck boundary gate: zero consumers on the old database"
fi

# 5) PAN-6230: the pre-rename product name. Allowed only in src/lib/legacy-names.ts
#    and the paths listed in scripts/legacy-name-allowlist.txt (history, legacy detection).
#    Checks tracked file contents and tracked file names.
# The guard's own files are always allowed; a checkout without the allowlist file allows nothing else.
legacy_allow=(src/lib/legacy-names.ts scripts/legacy-name-allowlist.txt scripts/lint-overdeck-boundaries.sh)
if [[ -f scripts/legacy-name-allowlist.txt ]]; then
  mapfile -t -O "${#legacy_allow[@]}" legacy_allow < <(sed -E 's/[[:space:]]*#.*$//; /^[[:space:]]*$/d' scripts/legacy-name-allowlist.txt)
fi
legacy_excludes=()
for p in "${legacy_allow[@]}"; do legacy_excludes+=(":(exclude,glob)$p"); done
legacy_word='panopticon'
legacy_hits=$( { git grep -n -I -i -e "$legacy_word" -- . "${legacy_excludes[@]}"; } || true )
legacy_names=$(
  git ls-files | { grep -i "$legacy_word" || true; } | while IFS= read -r f; do
    keep=1
    for p in "${legacy_allow[@]}"; do
      if [[ "$p" == */\*\* ]]; then
        [[ "$f" == "${p%/\*\*}"/* ]] && keep=0
      else
        # shellcheck disable=SC2053 # $p is a glob on purpose
        [[ "$f" == $p ]] && keep=0
      fi
    done
    if (( keep )); then echo "$f"; fi
  done
)
if [[ -n "$legacy_hits" || -n "$legacy_names" ]]; then
  echo "✗ legacy-name guard: the pre-rename product name appears outside the allowlist; rename it to Overdeck, or add a legacy-detection constant in src/lib/legacy-names.ts" >&2
  [[ -n "$legacy_hits" ]] && printf '%s\n' "$legacy_hits" >&2
  [[ -n "$legacy_names" ]] && printf '%s\n' "$legacy_names" | sed 's/^/file name: /' >&2
  failed=1
else
  echo "✓ legacy-name guard: the pre-rename name appears only in legacy constants and allowlisted paths"
fi

exit "$failed"
