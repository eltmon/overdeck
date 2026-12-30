#!/usr/bin/env bash
# PAN-7807: a ticket's project is looked up with the ticket's own id. Several registered projects can
# share a prefix, and each ticket runs in one of them, its home. A lookup by prefix takes the first
# project of the prefix, which is the wrong folder for the tickets of the others.
#
# Two patterns bring that lookup back, and both fail here outside the files listed below:
#   `${prefix}-1`     a made-up ticket that stands for its prefix
#   issue_prefixes    an own scan of the registry for the project of a prefix
#
# Use issueProjectPath / issueProjectConfig (src/lib/issue-project-path.ts) in a read,
# requireIssueHome / requireIssueProjectPath (src/lib/issue-home.ts) in a door, and
# projectsForPrefix (src/lib/projects.ts) for a fact about the whole prefix. List a file here only
# when it needs a fact that is the same for every ticket of the prefix, and give the reason.
#
#   bash scripts/lint-ticket-home.sh              check
#   bash scripts/lint-ticket-home.sh --self-test  prove that both patterns are rejected
set -euo pipefail
export LC_ALL=C

case "$0" in */*) cd "${0%/*}/.." ;; *) cd .. ;; esac

PROBE_PATTERN='\}-1`'
PROBE_FILES=(
  src/lib/tracker/status-owner.ts                # who owns the status: one answer per prefix
  src/dashboard/server/services/project-tracker.ts # the tracker of a project, for Settings
  src/dashboard/server/services/red-main.ts      # whether a project's tickets are GitHub issues
  src/dashboard/server/services/project-issues.ts # the GitHub repository of a prefix's issues
  src/cli/commands/workspace-create.ts           # a Docker container name, no ticket
)

SCAN_PATTERN='issue_prefixes'
SCAN_FILES=(
  # The registry, its index and the home itself.
  src/lib/projects.ts
  src/lib/projects-lookup-cache.ts
  src/lib/project-tracker-type.ts
  src/lib/tracker-utils.ts
  src/lib/issue-home.ts
  # They write or check a project's own prefixes.
  src/lib/projects/create.ts
  src/lib/projects/share-prefix.ts
  src/lib/projects/rename-key/registry.ts
  src/lib/overdeck/config.ts
  src/dashboard/server/services/linear-project-choice.ts
  # It copies the field of one project, found by its path, and looks up no ticket.
  src/lib/workspace-manager/overdeck-test-config.ts
  # They list the prefixes of one project, or all projects of a prefix, and then ask for each ticket's home.
  src/lib/tickets/ticket-work-search.ts
  src/dashboard/server/services/delivery-attempts.ts
  src/dashboard/server/services/project-spend.ts
  src/dashboard/server/services/project-tracker.ts
  src/dashboard/server/services/resource-discovery.ts
  src/dashboard/server/services/shared-tracker-poll.ts
  src/dashboard/server/services/usage-spend.ts
)

if ! command -v rg > /dev/null; then
  echo "✗ ticket home: ripgrep (rg) is not installed, so nothing was checked" >&2
  exit 2
fi

# `--no-ignore`: .gitignore names `workspaces/`, which also matches src/dashboard/server/routes/workspaces/.
# Prints `file:line:text` for each line that is no comment, in a source file that is not in the list.
violations() {
  local root="$1" pattern="$2"
  shift 2
  { rg --no-ignore -n --no-heading -g '*.ts' -g '*.tsx' -g '!*.test.ts' -g '!*.test.tsx' -g '!**/__tests__/**' -g '!**/node_modules/**' -e "$pattern" "$root" || true; } \
    | { grep -vE '^[^:]*:[0-9]+:[[:space:]]*(//|\*|/\*)' || true; } \
    | awk -F: -v list="$*" 'BEGIN { n = split(list, names, " "); for (i = 1; i <= n; i++) listed[names[i]] = 1 } !($1 in listed)'
}

check() {
  local root="$1" found fail=0
  found="$(violations "$root" "$PROBE_PATTERN" "${PROBE_FILES[@]}")"
  if [[ -n "$found" ]]; then
    printf '%s\n' "$found"
    echo "✗ ticket home: a made-up ticket stands for its prefix; ask with the ticket's own id (src/lib/issue-project-path.ts)"
    fail=1
  fi
  found="$(violations "$root" "$SCAN_PATTERN" "${SCAN_FILES[@]}")"
  if [[ -n "$found" ]]; then
    printf '%s\n' "$found"
    echo "✗ ticket home: an own scan of issue_prefixes; use projectsForPrefix (src/lib/projects.ts) or the ticket's home (src/lib/issue-home.ts)"
    fail=1
  fi
  return "$fail"
}

if [[ "${1:-}" == "--self-test" ]]; then
  fixture_dir="$(mktemp -d)"
  trap 'rm -rf "$fixture_dir"' EXIT
  printf '%s\n' '// a comment about `${prefix}-1`' 'const project = resolve(`${prefix}-1`);' > "$fixture_dir/probe.ts"
  printf '%s\n' '// a comment about issue_prefixes' 'const mine = all.find((p) => p.issue_prefixes?.includes(prefix));' > "$fixture_dir/scan.ts"
  output="$(check "$fixture_dir" || true)"
  printf '%s\n' "$output"
  if ! grep -q '/probe\.ts:2:' <<< "$output" || ! grep -q '/scan\.ts:2:' <<< "$output" || grep -qE '\.ts:1:' <<< "$output"; then
    echo "ticket home self-test did not name exactly the seeded lines" >&2
    exit 2
  fi
  echo "ticket home self-test caught the seeded probe and scan"
  exit 1
fi
if [[ $# -gt 1 ]]; then
  echo "usage: bash scripts/lint-ticket-home.sh [--self-test | <folder>]" >&2
  exit 2
fi

check "${1:-src}"
echo "✓ ticket home: no lookup by a made-up ticket or an own scan of issue_prefixes"
