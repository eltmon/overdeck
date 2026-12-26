#!/usr/bin/env bash
set -euo pipefail

case "$0" in */*) cd "${0%/*}/.." ;; *) cd .. ;; esac

fail=0

require_reference() {
  local file="$1" pattern="$2" label="$3"
  if ! rg -q "$pattern" "$file"; then
    echo "✗ pipeline-membership boundary: $label no longer delegates through the authoritative read door ($file)"
    fail=1
  fi
}

ban_pattern() {
  local file="$1" pattern="$2" label="$3"
  if rg -n "$pattern" "$file"; then
    echo "✗ pipeline-membership boundary: $label reintroduced legacy membership math ($file)"
    fail=1
  fi
}

DISPOSABLE_IMPORT="from ['\"][^'\"]*(database|review-status|agents|agent-state|tmux)"
ban_disposable_imports() {
  local file="$1"
  if rg -n "$DISPOSABLE_IMPORT" "$file"; then
    echo "✗ pipeline-membership boundary: disposable-state import in $file"
    fail=1
  fi
}

if [[ "${1:-}" == "--self-test" ]]; then
  fixture_dir="$(mktemp -d)"
  trap 'rm -rf "$fixture_dir"' EXIT
  printf '%s\n' 'const isInPipeline = existsSync(join(workspacesDir, `feature-${issueId}`));' > "$fixture_dir/consumer.ts"
  printf '%s\n' "import { getAllReviewStatusesFromDb } from './review-status-sync.js';" > "$fixture_dir/gatherer.ts"

  fail=0
  require_reference "$fixture_dir/consumer.ts" 'resolvePipelineMembership' 'seeded consumer'
  ban_pattern "$fixture_dir/consumer.ts" 'existsSync.*workspacesDir' 'seeded consumer'
  ban_disposable_imports "$fixture_dir/gatherer.ts"
  if (( fail == 0 )); then
    echo "pipeline-membership self-test failed to reject seeded violations" >&2
    exit 2
  fi
  echo "pipeline-membership self-test caught seeded consumer and durable-boundary violations"
  exit 1
fi

if [[ $# -gt 0 ]]; then
  echo "usage: bash scripts/lint-pipeline-membership.sh [--self-test]" >&2
  exit 2
fi

# The rules of this guard: file | pattern | label. A required reference is a
# plain word, which the shell finds itself. One rg looks for all banned patterns
# in all files; only when it finds one does each ban run, and report, alone
# (PAN-7178: one rg for each rule started 12 programs).
required=(
  'src/dashboard/server/services/resource-discovery.ts|readPipelineMembershipSnapshotsForProjects|resource discovery'
  'src/dashboard/frontend/src/lib/pipeline-state.ts|pipelineMembership|frontend pipeline state'
  'src/lib/reconstruct/enumerate-in-flight.ts|resolvePipelineMembership|in-flight reconstruction'
  'src/lib/cloister/merge-eligibility.ts|resolvePipelineMembership|merge eligibility'
  'sync-sources/skills/pipeline-status/SKILL.md|/api/pipeline/membership|pipeline-status skill'
)
for rule in "${required[@]}"; do
  IFS='|' read -r file word label <<< "$rule"
  if [[ ! -f "$file" ]] || [[ "$(< "$file")" != *"$word"* ]]; then
    require_reference "$file" "$word" "$label"
  fi
done

ban_files=(
  src/dashboard/server/services/resource-discovery.ts
  src/dashboard/frontend/src/lib/pipeline-state.ts
  src/lib/reconstruct/enumerate-in-flight.ts
  src/lib/cloister/merge-eligibility.ts
  sync-sources/skills/pipeline-status/SKILL.md
)
ban_patterns=(
  'filter\(\(issue\) => !isTerminalTrackerState'
  "stateType.*in_progress.*in_review"
  'openIssueIds|FEATURE_DIR_RE'
  'workspacesDir.*feature-'
  "in_progress','in_review"
)
ban_labels=('resource discovery' 'frontend pipeline state' 'in-flight reconstruction' 'merge eligibility' 'pipeline-status skill')
durable_files=(src/lib/pipeline-membership.ts src/lib/pipeline-membership-gather.ts)

search=()
for pattern in "${ban_patterns[@]}" "$DISPOSABLE_IMPORT"; do search+=(-e "$pattern"); done
# Exit 1 means no match in any file; a match (0) or an unreadable file (2) needs the rules one by one.
status=0
rg -q "${search[@]}" -- "${ban_files[@]}" "${durable_files[@]}" 2>/dev/null || status=$?
if (( status != 1 )); then
  for i in "${!ban_files[@]}"; do ban_pattern "${ban_files[$i]}" "${ban_patterns[$i]}" "${ban_labels[$i]}"; done
  for file in "${durable_files[@]}"; do ban_disposable_imports "$file"; done
fi

if (( fail )); then
  exit 1
fi

echo "✓ pipeline-membership boundary passed: six consumers delegate and durable lenses remain L5-free"
