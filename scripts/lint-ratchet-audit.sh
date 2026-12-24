#!/usr/bin/env bash
#
# lint-ratchet-audit.sh — require issue references for ratchet increases.
# File-size exceptions carry their issue reference in each mandatory allowlist
# row and are validated by lint-file-size.sh before this audit runs. Removing
# ESLint or React Compiler allowlist entries and updating circular baseline paths to follow
# source-file renames are always free. Raising any remaining ratchet must
# happen in a commit whose message includes an issue reference matching
# ([A-Z]+-[0-9]+|#[0-9]+).
#
set -euo pipefail
cd "$(dirname "$0")/.."

MODE=last
RANGE=""
if [[ "${1:-}" == "--range" && -n "${2:-}" && $# -eq 2 ]]; then
  MODE=range
  RANGE="$2"
elif [[ $# -ne 0 ]]; then
  echo "usage: bash scripts/lint-ratchet-audit.sh [--range <base>..<head>]" >&2
  exit 2
fi

CIRCULAR_BASELINE="scripts/circular-deps-baseline.txt"
EFFECT_DIAG_BASELINE="scripts/effect-diagnostics-baseline.txt"
EFFECT_FACADES_BASELINE="scripts/effect-facades-baseline.txt"
HARNESS_BRANCHES_BASELINE="scripts/harness-branches-baseline.txt"
REACT_COMPILER_SKIP_BASELINE="scripts/react-compiler-skip-baseline.txt"
MANUAL_MEMO_BASELINE="scripts/manual-memo-baseline.txt"
TMUX_PROBE_BASELINE="scripts/tmux-session-exists-baseline.txt"
TEST_WALL_CLOCK_BASELINE="scripts/test-wall-clock-baseline.txt"
FETCH_LIMIT_BASELINE="scripts/fetch-limit-baseline.txt"
ESLINT_ALLOWLIST="eslint-any-allowlist.json"
ESLINT_COMPILER_ALLOWLIST="eslint-react-compiler-allowlist.json"
ISSUE_REF_RE='([A-Z]+-[0-9]+|#[0-9]+)'

declare -A seen_commits

# JSON allowlists are arrays of paths (eslint-any-allowlist.json,
# eslint-react-compiler-allowlist.json). Removing an entry is free; adding one
# is an increase.
json_allowlist_at() {
  local file="$1" rev="$2"
  { git show "$rev:$file" 2>/dev/null || true; } |
    node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{if(!d.trim())return;JSON.parse(d).forEach(p=>console.log(p))})" |
    sort -u
}

circular_baseline_at() {
  local rev="$1"
  { git show "$rev:$CIRCULAR_BASELINE" 2>/dev/null || true; } | grep -v '^[[:space:]]*$' | sort -u
}

parent_circular_baseline_at() {
  for parent in "$@"; do
    circular_baseline_at "$parent"
  done | sort -u
}

effect_diag_baseline_at() {
  local rev="$1"
  { git show "$rev:$EFFECT_DIAG_BASELINE" 2>/dev/null || true; } |
    sed -E '/^[[:space:]]*(#|$)/d' | sort -u
}

parent_effect_diag_baseline_at() {
  for parent in "$@"; do
    effect_diag_baseline_at "$parent"
  done | sort -u
}

# Usage: json_allowlist_increases_for_commit <file> <label> <commit> <parents...>
json_allowlist_increases_for_commit() {
  local file="$1" label="$2" commit="$3"
  shift 3
  local parent has_parent_allowlist=false
  for parent in "$@"; do
    if git cat-file -e "$parent:$file" 2>/dev/null; then
      has_parent_allowlist=true
      break
    fi
  done
  # The first allowlist is an initialization, not a ratchet increase.
  if [[ "$has_parent_allowlist" != true ]]; then
    return 0
  fi

  local old_file new_file
  old_file=$(mktemp)
  new_file=$(mktemp)
  for parent in "$@"; do
    json_allowlist_at "$file" "$parent"
  done | sort -u > "$old_file"
  json_allowlist_at "$file" "$commit" > "$new_file"
  comm -13 "$old_file" "$new_file" | sed "s|^|$label added: |"
  rm -f "$old_file" "$new_file"
}

effect_diag_baseline_increases_for_commit() {
  local commit="$1"
  shift
  local parent has_parent_baseline=false
  for parent in "$@"; do
    if git cat-file -e "$parent:$EFFECT_DIAG_BASELINE" 2>/dev/null; then
      has_parent_baseline=true
      break
    fi
  done
  # The first baseline is an initialization, not a ratchet increase. Subsequent
  # additions compare against it and require an issue reference.
  if [[ "$has_parent_baseline" != true ]]; then
    return 0
  fi

  local old_file new_file
  old_file=$(mktemp)
  new_file=$(mktemp)
  parent_effect_diag_baseline_at "$@" > "$old_file"
  effect_diag_baseline_at "$commit" > "$new_file"
  comm -13 "$old_file" "$new_file" | sed 's/^/effect diagnostics baseline added: /'
  rm -f "$old_file" "$new_file"
}

effect_facades_baseline_at() {
  local rev="$1"
  { git show "$rev:$EFFECT_FACADES_BASELINE" 2>/dev/null || true; } |
    sed -E '/^[[:space:]]*(#|$)/d' | sort -u
}

# Rows are "<shape> <count> <path>" (PAN-3958). Compare by <shape> <path>: a
# lowered count is free; a raised count or a new row is an increase. Across a
# merge commit's parents the highest count per key is the old value.
effect_facades_baseline_increases_for_commit() {
  local commit="$1"
  shift
  local parent has_parent_baseline=false
  for parent in "$@"; do
    if git cat-file -e "$parent:$EFFECT_FACADES_BASELINE" 2>/dev/null; then
      has_parent_baseline=true
      break
    fi
  done
  # The first baseline is an initialization, not a ratchet increase.
  if [[ "$has_parent_baseline" != true ]]; then
    return 0
  fi

  local old_file new_file
  old_file=$(mktemp)
  new_file=$(mktemp)
  for parent in "$@"; do
    effect_facades_baseline_at "$parent"
  done > "$old_file"
  effect_facades_baseline_at "$commit" > "$new_file"
  awk '
    FILENAME == ARGV[1] {
      if (NF >= 3) { key = $1 " " $3; if (!(key in old) || $2 + 0 > old[key] + 0) old[key] = $2 }
      next
    }
    NF >= 3 {
      key = $1 " " $3
      if (!(key in old) || $2 + 0 > old[key] + 0) print "effect facades baseline increased: " $0
    }
  ' "$old_file" "$new_file"
  rm -f "$old_file" "$new_file"
}

count_path_baseline_at() {
  local file="$1" rev="$2"
  { git show "$rev:$file" 2>/dev/null || true; } |
    sed -E '/^[[:space:]]*(#|$)/d' | sort -u
}

# Rows are "<count> <path>" (harness branches PAN-4562; tmux sessionExists
# PAN-5652; React Compiler skips
# and manual memo PAN-4561). Compare by <path>: a lowered count is free; a
# raised count or a new row is an increase. Across a merge commit's parents
# the highest count per path is the old value.
# Usage: count_path_baseline_increases_for_commit <file> <label> <commit> <parents...>
count_path_baseline_increases_for_commit() {
  local file="$1" label="$2" commit="$3"
  shift 3
  local parent has_parent_baseline=false
  for parent in "$@"; do
    if git cat-file -e "$parent:$file" 2>/dev/null; then
      has_parent_baseline=true
      break
    fi
  done
  # The first baseline is an initialization, not a ratchet increase.
  if [[ "$has_parent_baseline" != true ]]; then
    return 0
  fi

  local old_file new_file
  old_file=$(mktemp)
  new_file=$(mktemp)
  for parent in "$@"; do
    count_path_baseline_at "$file" "$parent"
  done > "$old_file"
  count_path_baseline_at "$file" "$commit" > "$new_file"
  awk -v label="$label" '
    FILENAME == ARGV[1] {
      if (NF >= 2) { key = $2; if (!(key in old) || $1 + 0 > old[key] + 0) old[key] = $1 }
      next
    }
    NF >= 2 {
      key = $2
      if (!(key in old) || $1 + 0 > old[key] + 0) print label " increased: " $0
    }
  ' "$old_file" "$new_file"
  rm -f "$old_file" "$new_file"
}

circular_baseline_increases_for_commit() {
  local commit="$1"
  shift
  local old_file new_file added_file removed_file renames_file
  old_file=$(mktemp)
  new_file=$(mktemp)
  added_file=$(mktemp)
  removed_file=$(mktemp)
  renames_file=$(mktemp)
  parent_circular_baseline_at "$@" > "$old_file"
  circular_baseline_at "$commit" > "$new_file"
  comm -13 "$old_file" "$new_file" > "$added_file"
  comm -23 "$old_file" "$new_file" > "$removed_file"
  git log --format= --name-status --find-renames "$commit" > "$renames_file"
  node - "$removed_file" "$added_file" "$renames_file" <<'NODE'
const fs = require('fs')
const [removedPath, addedPath, renamesPath] = process.argv.slice(2)
const lines = (path) => fs.readFileSync(path, 'utf8').split('\n').filter(Boolean)
const removed = lines(removedPath)
const added = lines(addedPath)
const renameEdges = new Map()

for (const line of lines(renamesPath)) {
  const [status, from, to] = line.split('\t')
  if (!/^R\d*$/.test(status) || !from || !to) continue
  const destinations = renameEdges.get(from) ?? new Set()
  destinations.add(to)
  renameEdges.set(from, destinations)
}

function followsRename(from, to) {
  if (from === to) return true
  const pending = [from]
  const seen = new Set(pending)
  while (pending.length > 0) {
    const current = pending.pop()
    for (const next of renameEdges.get(current) ?? []) {
      if (next === to) return true
      if (!seen.has(next)) {
        seen.add(next)
        pending.push(next)
      }
    }
  }
  return false
}

for (const addition of added) {
  const addedPaths = addition.split(' > ')
  const migratedIndex = removed.findIndex((candidate) => {
    const removedPaths = candidate.split(' > ')
    return removedPaths.length === addedPaths.length &&
      removedPaths.some((path, index) => path !== addedPaths[index]) &&
      removedPaths.every((path, index) => followsRename(path, addedPaths[index]))
  })
  if (migratedIndex >= 0) {
    removed.splice(migratedIndex, 1)
  } else {
    console.log(`circular baseline added: ${addition}`)
  }
}
NODE
  rm -f "$old_file" "$new_file" "$added_file" "$removed_file" "$renames_file"
}

commit_has_issue_ref() {
  local commit="$1"
  grep -Eq "$ISSUE_REF_RE" <<< "$(git log -1 --format=%B "$commit")"
}

audit_commit() {
  local commit="$1"

  if [[ -n "${seen_commits[$commit]:-}" ]]; then
    return 0
  fi
  seen_commits["$commit"]=1

  if ! git rev-parse -q --verify "$commit^" >/dev/null; then
    echo "⚠ ratchet audit: cannot see parent of ${commit:0:12} — skipping (pre-push range mode is the primary gate)"
    return 0
  fi

  local parents
  read -r -a parents <<< "$(git rev-list --parents -n 1 "$commit" | cut -d' ' -f2-)"

  local increases
  increases=$(
    json_allowlist_increases_for_commit "$ESLINT_ALLOWLIST" "allowlist" "$commit" "${parents[@]}"
    json_allowlist_increases_for_commit "$ESLINT_COMPILER_ALLOWLIST" "react-compiler allowlist" "$commit" "${parents[@]}"
    circular_baseline_increases_for_commit "$commit" "${parents[@]}"
    effect_diag_baseline_increases_for_commit "$commit" "${parents[@]}"
    effect_facades_baseline_increases_for_commit "$commit" "${parents[@]}"
    count_path_baseline_increases_for_commit "$HARNESS_BRANCHES_BASELINE" "harness branches baseline" "$commit" "${parents[@]}"
    count_path_baseline_increases_for_commit "$REACT_COMPILER_SKIP_BASELINE" "react-compiler skip baseline" "$commit" "${parents[@]}"
    count_path_baseline_increases_for_commit "$MANUAL_MEMO_BASELINE" "manual-memo baseline" "$commit" "${parents[@]}"
    count_path_baseline_increases_for_commit "$TMUX_PROBE_BASELINE" "tmux sessionExists baseline" "$commit" "${parents[@]}"
    count_path_baseline_increases_for_commit "$TEST_WALL_CLOCK_BASELINE" "test wall-clock baseline" "$commit" "${parents[@]}"
    count_path_baseline_increases_for_commit "$FETCH_LIMIT_BASELINE" "fetch limit baseline" "$commit" "${parents[@]}"
  )

  if [[ -z "$increases" ]]; then
    return 0
  fi

  if commit_has_issue_ref "$commit"; then
    return 0
  fi

  local subject
  subject=$(git log -1 --format=%s "$commit")
  echo "✖ ratchet audit: commit ${commit:0:12} ($subject) increases a ratchet without an issue reference"
  echo "$increases"
  echo "A ratchet increase must reference an issue — amend the commit message with e.g. PAN-XXXX."
  exit 1
}

commits_for_file() {
  local file="$1"
  if [[ "$MODE" == "range" ]]; then
    git rev-list --reverse "$RANGE" -- "$file"
  else
    git log -1 --format=%H -- "$file"
  fi
}

for file in "$ESLINT_ALLOWLIST" "$ESLINT_COMPILER_ALLOWLIST" "$CIRCULAR_BASELINE" "$EFFECT_DIAG_BASELINE" "$EFFECT_FACADES_BASELINE" "$HARNESS_BRANCHES_BASELINE" "$REACT_COMPILER_SKIP_BASELINE" "$MANUAL_MEMO_BASELINE" "$TMUX_PROBE_BASELINE" "$TEST_WALL_CLOCK_BASELINE" "$FETCH_LIMIT_BASELINE"; do
  while IFS= read -r commit; do
    [[ -z "$commit" ]] && continue
    audit_commit "$commit"
  done < <(commits_for_file "$file")
done

echo "✓ ratchet audit passed (no unaudited ESLint/compiler/memo/circular/Effect/harness-branch/tmux-probe/test-wall-clock ratchet increases)"
