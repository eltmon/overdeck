#!/usr/bin/env bash
#
# guard-no-state-layer.sh — PAN-3917 (W3): CI guard for the state-layer cut.
#
# Overdeck stores no status it can derive. This guard fails when a file under
# the scan root (default: src/) references the deleted record plane, the
# deleted status-mirror fields, the deleted pipeline-record type, or the
# deleted state-branch/door names. It is deliberately broad — a false
# positive here is cheaper than a resurrected mirror.
#
# Excludes __fixtures__ directories and the migrate-plan-home bridge, whose one
# job is reading the legacy records/ shape off the archived state branch.
# (fixtures intentionally exercise legacy
# shapes for migration/no-loss tests). Everything else under the scan root is
# checked, including test files: no test may construct an IssueRecord either.
#
# A second pass scans the Markdown that SHIPS TO AGENTS — the runtime prompts
# under src/lib/cloister/prompts/, the role prompts under roles/ (PAN-3934),
# and everything under sync-sources/ (rules,
# skills, agent definitions). A prompt telling an agent to write a
# statusOverride or push to overdeck-state resurrects the mirror just as surely
# as code does, and the code pass never saw those files (PAN-3917 finding 17).
# The Markdown pass uses the same pattern set as the code pass plus the deleted
# /api/review/:id/status endpoint. Agent-shipped Markdown must not name a
# deleted field at all: in practice every prose hit was an instruction ("read
# readyForMerge", a SQL query against the deleted review-status table), not
# vocabulary (PAN-3929). Prose that explains what the fields used to be belongs
# in docs/, which this guard does not scan.
#
# Two files legitimately name the deleted plane and are exempt by name:
# sync-sources/rules/protect-overdeck-state-branch.md (the rule that forbids
# deleting the archived branch) and
# sync-sources/skills/pan-admin-migrate-plan-home/SKILL.md (the doc for the
# migration bridge that reads it), matching the migrate-plan-home.ts exemption.
#
# Each pass first narrows its file list with one `grep -l` pass against a
# single combined alternation of all of that pass's patterns, then re-greps
# only those candidate files per-pattern to recover the matched label and line
# number — this is what keeps the guard fast across the full repository.
#
# Usage: bash scripts/guard-no-state-layer.sh [scan-root]
#
# Expected to fail on this branch until every worker's re-point lands
# (PAN-3917 wave B); it is a checkpoint gate, not a per-commit gate.
set -euo pipefail

if [[ $# -gt 1 ]]; then
  echo "usage: bash scripts/guard-no-state-layer.sh [scan-root]" >&2
  exit 2
fi

scan_root="${1:-src}"

if [[ ! -d "$scan_root" ]]; then
  echo "guard-no-state-layer: scan root does not exist: $scan_root" >&2
  exit 2
fi

# label -> extended-regex pattern (grep -P). Order matches the spec list.
labels=(
  'records/'
  'statusOverrides'
  'recoveryTrips'
  'readyForMerge'
  'reviewStatus|testStatus|verificationStatus|inspectStatus|mergeStatus|releaseStatus'
  'overdeck-state'
  'task-door'
  'auto-commit'
  'IssueRecord'
)
patterns=(
  '(?<![A-Za-z0-9_-])records/'
  '\bstatusOverrides\b'
  '\brecoveryTrips\b'
  '\breadyForMerge\b'
  '\b(reviewStatus|testStatus|verificationStatus|inspectStatus|mergeStatus|releaseStatus)\b'
  'overdeck-state'
  '\btask-door\b'
  '\bauto-commit\b'
  '\bIssueRecord\b'
)

# Agent-facing Markdown: the code pass's full set, plus the deleted endpoint.
md_labels=(
  'records/'
  'statusOverrides'
  'recoveryTrips'
  'readyForMerge'
  'reviewStatus|testStatus|verificationStatus|inspectStatus|mergeStatus|releaseStatus'
  'overdeck-state'
  'task-door'
  'auto-commit'
  'IssueRecord'
  '/api/review/:id/status'
)
md_patterns=(
  '(?<![A-Za-z0-9_-])records/'
  '\bstatusOverrides\b'
  '\brecoveryTrips\b'
  '\breadyForMerge\b'
  '\b(reviewStatus|testStatus|verificationStatus|inspectStatus|mergeStatus|releaseStatus)\b'
  'overdeck-state'
  '\btask-door\b'
  '\bauto-commit\b'
  '\bIssueRecord\b'
  '/api/review/[^/\s]+/status'
)

# Wraps each pattern in a non-capturing group and joins them with `|` into one
# PCRE alternation, for the single `grep -l` prefilter pass.
join_alternation() {
  local joined="" sep=""
  for p in "$@"; do
    joined+="${sep}(?:${p})"
    sep='|'
  done
  printf '%s' "$joined"
}

combined=$(join_alternation "${patterns[@]}")
md_combined=$(join_alternation "${md_patterns[@]}")

hit_count=0

# Prints, NUL-separated, the files that `find <args...>` selects and that match a
# pattern: one find and one grep, however many files there are.
matching_files() {
  local pattern="$1" files=()
  shift
  mapfile -d '' -t files < <(find "$@" -type f -print0)
  (( ${#files[@]} == 0 )) || grep -l --null -P -e "$pattern" -- "${files[@]}" 2>/dev/null || true
}

report_md_hits() {
  local file="$1" rel_file i lineno _rest
  rel_file=$(realpath --relative-to="$PWD" -- "$file")
  for i in "${!md_patterns[@]}"; do
    while IFS=: read -r lineno _rest; do
      [[ -z "$lineno" ]] && continue
      echo "${rel_file}:${lineno}: ${md_labels[$i]}"
      hit_count=$((hit_count + 1))
    done < <(grep -nP -- "${md_patterns[$i]}" "$file" 2>/dev/null || true)
  done
}

while IFS= read -r -d '' file; do
  # Report paths relative to the invoking directory (matches the other
  # lint:* scripts) regardless of whether scan_root was passed as a relative
  # or absolute path.
  rel_file=$(realpath --relative-to="$PWD" -- "$file")
  for i in "${!patterns[@]}"; do
    while IFS=: read -r lineno _rest; do
      [[ -z "$lineno" ]] && continue
      echo "${rel_file}:${lineno}: ${labels[$i]}"
      hit_count=$((hit_count + 1))
    done < <(grep -nP -- "${patterns[$i]}" "$file" 2>/dev/null || true)
  done
done < <(matching_files "$combined" "$scan_root" \
  \( -name '*.ts' -o -name '*.tsx' -o -name '*.js' -o -name '*.jsx' -o -name '*.mjs' -o -name '*.cjs' \) \
  -not -path '*/__fixtures__/*' \
  -not -name 'migrate-plan-home.ts')

# Markdown that ships to agents. Only scanned when the caller did not narrow the
# code scan root, so `guard-no-state-layer.sh <some-dir>` stays a code-only scan.
if [[ $# -eq 0 ]]; then
  md_roots=()
  for md_root in src/lib/cloister/prompts sync-sources roles; do
    [[ ! -d "$md_root" ]] || md_roots+=("$md_root")
  done
  if (( ${#md_roots[@]} > 0 )); then
    while IFS= read -r -d '' file; do
      report_md_hits "$file"
    done < <(matching_files "$md_combined" "${md_roots[@]}" -name '*.md' \
      -not -path '*/__fixtures__/*' \
      -not -path '*/protect-overdeck-state-branch.md' \
      -not -path '*/pan-admin-migrate-plan-home/*')
  fi
fi

if [[ "$hit_count" -gt 0 ]]; then
  echo "✗ guard-no-state-layer: ${hit_count} state-layer reference(s) found under ${scan_root}" >&2
  exit 1
fi

echo "✓ guard-no-state-layer passed: no state-layer references under ${scan_root}"
exit 0
