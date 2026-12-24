#!/usr/bin/env bash
#
# lint-file-size.sh — ceiling guard against god files (A3, codebase health).
# No new non-test src file may exceed CEILING lines. Existing files may not grow
# beyond their line count on BASE_REF, or beyond their scripts/file-size-allowlist.txt
# cap. A failing file is fixed by shrinking it. Raising a cap is an operator
# decision (scripts/guard-allowlist-raise.sh refuses agent raises at pre-push).
#
# Modes:
#   (default)       evaluate the working tree (local lint)
#   --at <commit>   evaluate the tree AT a commit — used by .husky/pre-push so
#                   a dirty working tree never blocks pushing already-committed,
#                   legal state, and an over-cap tip cannot hide behind a clean
#                   working tree
#   --lower         ratchet allowlist entries DOWN to the current line count of
#                   their file (never raises, never runs the guard). Files with
#                   uncommitted changes are skipped — a cap must never be pinned
#                   to uncommitted content. Explicit opt-in: a plain lint run
#                   must never rewrite the allowlist.
#
set -euo pipefail

case "$0" in */*) cd "${0%/*}/.." ;; *) cd .. ;; esac

MODE=tree
AT_REF=""
if [[ $# -gt 0 ]]; then
  if [[ "${1:-}" == "--at" && -n "${2:-}" && $# -eq 2 ]]; then
    MODE=at
    AT_REF="$2"
  elif [[ "${1:-}" == "--lower" && $# -eq 1 ]]; then
    MODE=lower
  else
    echo "usage: bash scripts/lint-file-size.sh [--at <commit> | --lower]" >&2
    exit 2
  fi
fi

CEILING=1000
BASE_REF="${FILE_SIZE_BASE_REF:-origin/main}"
ALLOWLIST="scripts/file-size-allowlist.txt"
ISSUE_REF_RE='([A-Z]+-[0-9]+|#[0-9]+)'

if ! git rev-parse --verify --quiet "${BASE_REF}^{commit}" >/dev/null; then
  echo "✖ file-size guard cannot resolve base ref '$BASE_REF'. Fetch the merge target, or set FILE_SIZE_BASE_REF to a resolvable commit or ref." >&2
  exit 1
fi

if [[ "$MODE" == "at" ]] && ! git rev-parse --verify --quiet "${AT_REF}^{commit}" >/dev/null; then
  echo "✖ file-size guard cannot resolve --at ref '$AT_REF'." >&2
  exit 1
fi

read_allowlist() {
  if [[ "$MODE" == "at" ]]; then
    git show "$AT_REF:$ALLOWLIST"
  else
    # The shell reads the file itself; this needs no program.
    printf '%s\n' "$(< "$ALLOWLIST")"
  fi
}

declare -A exceptions
line_number=0
entries=0
malformed=""
while IFS= read -r line || [[ -n "$line" ]]; do
  (( ++line_number ))
  [[ "$line" =~ ^[[:space:]]*$ ]] && continue
  [[ "$line" =~ ^[[:space:]]*# ]] && continue

  if [[ "$line" =~ ^([0-9]+)[[:space:]]+([^[:space:]#]+)[[:space:]]+#[[:space:]]*${ISSUE_REF_RE}[[:space:]]*$ ]]; then
    exceptions["${BASH_REMATCH[2]}"]="${BASH_REMATCH[1]}"
    (( ++entries ))
  else
    malformed="$line_number: $line"
    break
  fi
done < <(read_allowlist 2>/dev/null || true)

if [[ -n "$malformed" ]] || (( entries == 0 )); then
  if [[ "$MODE" == "at" ]] && ! git cat-file -e "$AT_REF:$ALLOWLIST" 2>/dev/null; then
    echo "✖ missing $ALLOWLIST at $AT_REF — restore the audited-growth allowlist." >&2
    exit 1
  elif [[ "$MODE" != "at" ]] && [[ ! -f "$ALLOWLIST" ]]; then
    echo "✖ missing $ALLOWLIST — restore the audited-growth allowlist." >&2
    exit 1
  elif [[ -n "$malformed" ]]; then
    echo "✖ malformed $ALLOWLIST line $malformed" >&2
    echo "  expected: <lines> <path> # <ISSUE-REF>" >&2
    exit 1
  fi
fi

if [[ "$MODE" == "lower" ]]; then
  changed=0
  new_rows=()
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" =~ ^[[:space:]]*$ ]] || [[ "$line" =~ ^[[:space:]]*# ]]; then
      new_rows+=("$line")
      continue
    fi
    [[ "$line" =~ ^([0-9]+)[[:space:]]+([^[:space:]#]+)[[:space:]]+#[[:space:]]*${ISSUE_REF_RE}[[:space:]]*$ ]]
    cap="${BASH_REMATCH[1]}"
    f="${BASH_REMATCH[2]}"
    ref="${BASH_REMATCH[3]}"
    if [[ ! -f "$f" ]]; then
      echo "· $f skipped — file no longer exists (entry left at $cap; drop it manually if the deletion is permanent)"
      new_rows+=("$cap $f # $ref")
      continue
    fi
    if [[ -n "$(git status --porcelain -- "$f")" ]]; then
      echo "· $f skipped — uncommitted changes (entry left at $cap; never pin a cap to uncommitted content)"
      new_rows+=("$cap $f # $ref")
      continue
    fi
    n=$(wc -l < "$f")
    if (( n < cap )); then
      echo "↓ $f $cap → $n"
      new_rows+=("$n $f # $ref")
      changed=1
    else
      new_rows+=("$line")
    fi
  done < "$ALLOWLIST"
  if (( changed )); then
    printf '%s\n' "${new_rows[@]}" > "$ALLOWLIST"
    echo "✓ allowlist lowered — review the diff and commit it"
  else
    echo "✓ no allowlist entry sits above its file's current line count"
  fi
  exit 0
fi

# file_list prints the files to check, line_counts one "<newlines> <path>" row for
# each of them. One program counts all files (PAN-7178): one `wc` per file started
# 10,800 processes on every lint, and more on every push (--at).
if [[ "$MODE" == "at" ]]; then
  file_list() {
    git ls-tree -r --name-only "$AT_REF" -- src \
      | grep -E '\.(ts|tsx)$' \
      | grep -vE '(\.test\.tsx?$|\.d\.ts$|/__tests__/|/node_modules/|/dist/)' \
      | sort
  }
  line_counts() {
    local paths
    paths=$(file_list || true)
    [[ -n "$paths" ]] || return 0
    printf '%s\n' "$AT_REF:${paths//$'\n'/$'\n'$AT_REF:}" | git cat-file --batch | perl -e '
      open(my $list, "<", $ARGV[0]) or die "file list: $!\n";
      binmode(STDIN);
      while (my $path = <$list>) {
        chomp $path;
        my $header = <STDIN> // "";
        $header =~ /^[0-9a-f]+ blob ([0-9]+)$/ or die "cannot read $path: $header\n";
        my $size = $1;
        my $blob = "";
        (read(STDIN, $blob, $size + 1) // 0) == $size + 1 or die "cannot read $path\n";
        chop $blob;
        print(($blob =~ tr/\n//), " $path\n");
      }
    ' <(printf '%s\n' "$paths")
  }
else
  file_list() {
    find src -type f \( -name '*.ts' -o -name '*.tsx' \) \
      ! -name '*.test.ts' ! -name '*.test.tsx' ! -name '*.d.ts' \
      ! -path '*/__tests__/*' ! -path '*/node_modules/*' ! -path '*/dist/*' \
      | sort
  }
  line_counts() {
    local files=()
    mapfile -t files < <(file_list)
    (( ${#files[@]} == 0 )) || wc -l -- "${files[@]}"
  }
fi

rows=$(line_counts)

fail=0
while read -r n f; do
  # Every path starts with src/; the other row is the "total" of wc.
  [[ "$f" == src/* ]] || continue
  if (( n <= CEILING )); then
    continue
  fi

  allowed="${exceptions["$f"]:-}"
  if [[ -z "$allowed" ]]; then
    if base_lines=$(git show "$BASE_REF:$f" 2>/dev/null | wc -l); then
      if (( base_lines > CEILING )); then
        allowed=$base_lines
      else
        allowed=$CEILING
      fi
    else
      allowed=$CEILING
    fi
  fi

  if (( n > allowed )); then
    echo "✖ $f is $n lines (allowed $allowed) — god files must shrink, not grow."
    echo "  Fix: shrink $f to $allowed lines or fewer (extract a module). The allowlist number must not increase."
    echo "  Raising a ceiling is an operator decision made in its own commit — see docs/codebase-health/A3-file-size-guard.md."
    fail=1
  fi
done <<< "$rows"

if (( fail )); then
  echo ""
  if [[ "$MODE" == "at" ]]; then
    echo "file-size guard failed at $AT_REF. Shrink each file above to its allowed count; do not raise the allowlist."
  else
    echo "file-size guard failed. Shrink each file above to its allowed count; do not raise the allowlist."
  fi
  exit 1
fi

if [[ "$MODE" == "at" ]]; then
  echo "✓ file-size guard passed at $AT_REF (no new god files; no existing god file grew past $BASE_REF)"
else
  echo "✓ file-size guard passed (no new god files; no existing god file grew past $BASE_REF)"
fi
