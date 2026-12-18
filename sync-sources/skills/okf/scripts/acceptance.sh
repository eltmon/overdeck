#!/usr/bin/env bash
# Runs the whole /okf loop offline in a temporary directory:
#   init, source add, ingest, extract, query --file, lint, review, verify, then migrate.
# The steps an agent writes (one concept, one answer) are stub files from tests/acceptance/stub/.
# Run it from a checkout of eltmon/okf: bash scripts/acceptance.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STUB="$ROOT/tests/acceptance/stub"
PY="${PYTHON:-python3}"
WORK="$(mktemp -d)"
trap 'rm -rf -- "${WORK:?}"' EXIT

unset OKF_BUNDLE OKF_CODE_REPO
export OKF_NOW="2027-01-10T12:00:00Z"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=okf-acceptance GIT_AUTHOR_EMAIL=okf-acceptance@example.invalid
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"

okf() { "$PY" "$ROOT/scripts/okf.py" "$@"; }
step() { printf '== %s\n' "$1"; }
fail() { printf 'FAIL - %s\n' "$1" >&2; exit 1; }

# expect <exit code> <command...>: run, print the output, and fail on any other exit code.
expect() {
  local want="$1" code=0
  shift
  OUT="$("$@" 2>&1)" || code=$?
  printf '%s\n' "$OUT"
  [ "$code" -eq "$want" ] || fail "expected exit $want, got $code: $*"
}
has() { case "$OUT" in *"$1"*) ;; *) fail "output does not contain: $1" ;; esac; }
file_has() { grep -qF -- "$2" "$1" || fail "$1 does not contain: $2"; }
file_lacks() { if grep -qF -- "$2" "$1"; then fail "$1 still contains: $2"; fi; }

# finish <op> <log text> <commit summary>: the sequence every write playbook ends with.
finish() {
  expect 0 okf reindex --bundle "$BUNDLE"
  expect 0 okf log "$1" "$2" --bundle "$BUNDLE"
  expect 0 okf validate --bundle "$BUNDLE"
  OUT="$(okf lint --json --bundle "$BUNDLE")" || [ $? -eq 1 ] || fail "lint did not run"
  for code in L_QUOTE_NOT_IN_SOURCE L_UNSOURCED L_LINK_TARGET_MISSING L_DESCRIPTION_MISSING L_INDEX_STALE; do
    case "$OUT" in *"\"$code\""*) printf '%s\n' "$OUT"; fail "lint reports $code" ;; esac
  done
  expect 0 okf commit "$1" "$3" --bundle "$BUNDLE"
}

CODE="$WORK/acme"
BUNDLE="$WORK/acme-knowledge"
mkdir -p "$CODE"
git -C "$CODE" init -q

step "init"
cd "$CODE"
expect 0 okf init
file_has "$CODE/.okf.yml" "bundle: ../acme-knowledge"
expect 0 okf validate
git -C "$BUNDLE" add -A
git -C "$BUNDLE" commit -q -m "okf init"

step "source add"
cp "$STUB/article.md" "$WORK/article.md"
expect 0 okf source add "$WORK/article.md" --id payroll-rounding --title "Notes on payroll rounding"
file_has "$BUNDLE/references/payroll-rounding.md" "type: Source"

step "ingest (stub concept)"
mkdir -p "$BUNDLE/payroll"
cp "$STUB/concept.md" "$BUNDLE/payroll/rounding.md"
finish ingest "[Notes on payroll rounding](/references/payroll-rounding.md) → created [Payroll rounding](/payroll/rounding.md)" "payroll rounding"

step "extract"
expect 0 okf extract "how are payroll hours rounded" --json
has '"payroll/rounding"'

step "query --file (stub answer)"
mkdir -p "$BUNDLE/answers"
cp "$STUB/answer.md" "$BUNDLE/answers/how-are-payroll-hours-rounded.md"
finish query "\"How are payroll hours rounded?\" → filed [answers/how-are-payroll-hours-rounded](/answers/how-are-payroll-hours-rounded.md)" "file back: payroll rounding"

step "review"
expect 1 okf review
has "payroll/rounding"
has "answers/how-are-payroll-hours-rounded"

step "verify"
expect 0 okf verify payroll/rounding answers/how-are-payroll-hours-rounded --by human:acceptance
file_has "$BUNDLE/payroll/rounding.md" "status: stable"
file_has "$BUNDLE/payroll/rounding.md" "by: human:acceptance"
expect 0 okf commit verify "payroll rounding reviewed"
[ -z "$(git -C "$BUNDLE" status --porcelain)" ] || fail "the bundle has uncommitted changes"
ops="$(git -C "$BUNDLE" log --reverse --format='%(trailers:key=Okf-Op,valueonly,separator=)' | paste -sd ' ' -)"
[ "$ops" = " ingest query verify" ] || fail "unexpected commit ops: $ops"

step "migrate (v0.1 fixture)"
V01="$WORK/v01"
cp -R "$ROOT/tests/fixtures/v01_minimal" "$V01"
expect 0 okf migrate --dry-run --bundle "$V01"
has "-timestamp: 2026-07-07T00:00:00Z"
has "+  at: 2026-07-07T00:00:00Z"
diff -r "$ROOT/tests/fixtures/v01_minimal" "$V01" || fail "migrate --dry-run changed a file"
expect 0 okf migrate --bundle "$V01"
file_has "$V01/systems/payroll.md" "[^c1]: [Payroll README](https://example.com/payroll)"
file_lacks "$V01/systems/payroll.md" "# Citations"
file_lacks "$V01/systems/payroll.md" "timestamp:"
file_has "$V01/index.md" 'okf_version: "0.2"'
expect 0 okf validate --bundle "$V01"
expect 0 okf migrate --bundle "$V01"
has "nothing to migrate"

echo "ok - acceptance loop passed"
