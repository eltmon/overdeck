#!/usr/bin/env bash
#
# lint-ratchet-audit.sh — require issue references for ratchet increases.
# File-size exceptions carry their issue reference in each mandatory allowlist
# row and are validated by lint-file-size.sh before this audit runs. Removing
# ESLint, React Compiler or a11y allowlist entries and updating circular baseline paths to follow
# source-file renames are always free. Raising any remaining ratchet must
# happen in a commit whose message includes an issue reference matching
# ([A-Z]+-[0-9]+|#[0-9]+). A ratchet marked `locked` can only go down: no issue
# reference allows a raise or a new row (PAN-7438).
#
# One Node process compares every commit (PAN-7178). Git is asked once per ratchet
# file for the commits to audit, and once each for all parents and all contents.
set -euo pipefail
case "$0" in */*) cd "${0%/*}/.." ;; *) cd .. ;; esac

RANGE=""
if [[ "${1:-}" == "--range" && -n "${2:-}" && $# -eq 2 ]]; then
  RANGE="$2"
elif [[ $# -ne 0 ]]; then
  echo "usage: bash scripts/lint-ratchet-audit.sh [--range <base>..<head>]" >&2
  exit 2
fi

exec node - "$RANGE" <<'NODE'
const { spawnSync } = require('node:child_process')

const range = process.argv[2]
const ISSUE_REF_RE = /[A-Z]+-[0-9]+|#[0-9]+/

// Each ratchet file with the function that lists what a commit raised in it.
// The order is the order of the report.
const RATCHETS = [
  { file: 'eslint-any-allowlist.json', raised: addedPaths('allowlist') },
  { file: 'eslint-react-compiler-allowlist.json', raised: addedPaths('react-compiler allowlist') },
  { file: 'eslint-a11y-allowlist.json', raised: addedPaths('a11y allowlist') },
  { file: 'scripts/circular-deps-baseline.txt', raised: addedCycles },
  { file: 'scripts/effect-diagnostics-baseline.txt', raised: addedFindings },
  // Rows are "<shape> <count> <path>" (PAN-3958), compared by <shape> <path>.
  { file: 'scripts/effect-facades-baseline.txt', raised: raisedCounts('effect facades baseline', 3) },
  // Rows are "<count> <path>", compared by <path>.
  { file: 'scripts/harness-branches-baseline.txt', raised: raisedCounts('harness branches baseline', 2) },
  { file: 'scripts/react-compiler-skip-baseline.txt', raised: raisedCounts('react-compiler skip baseline', 2) },
  { file: 'scripts/manual-memo-baseline.txt', raised: raisedCounts('manual-memo baseline', 2) },
  { file: 'scripts/tmux-session-exists-baseline.txt', raised: raisedCounts('tmux sessionExists baseline', 2) },
  { file: 'scripts/test-wall-clock-baseline.txt', raised: raisedCounts('test wall-clock baseline', 2) },
  { file: 'scripts/fetch-limit-baseline.txt', raised: raisedCounts('fetch limit baseline', 2) },
  { file: 'scripts/state-words-baseline.txt', raised: raisedCounts('state words baseline', 2) },
  { file: 'scripts/running-color-baseline.txt', raised: raisedCounts('running color baseline', 2) },
  { file: 'scripts/anywhere-commands-baseline.txt', raised: raisedCounts('Anywhere commands baseline', 2) },
  { file: 'scripts/a11y-baseline.txt', raised: raisedCounts('a11y baseline', 2) },
  // Rows are "<count> <quiet|changed>/<caller>": what a start may ask GitHub (PAN-7438).
  { file: 'scripts/github-start-ceilings.txt', raised: raisedCounts('GitHub start ceiling', 2), locked: true },
  // Rows are "<count> <kind>": what one event of a kind may ask GitHub (PAN-7501).
  { file: 'scripts/github-event-ceilings.txt', raised: raisedCounts('GitHub event ceiling', 2), locked: true },
]

function git(args, input) {
  const result = spawnSync('git', args, { input, maxBuffer: 1024 ** 3, stdio: ['pipe', 'pipe', 'inherit'] })
  if (result.error) throw result.error
  return { ok: result.status === 0, out: result.stdout }
}

function mustGit(args, input) {
  const { ok, out } = git(args, input)
  if (!ok) {
    console.error(`✖ ratchet audit: git ${args[0]} failed`)
    process.exit(1)
  }
  return out
}

const nonBlankLines = (text) => text.split('\n').filter((line) => line.trim() !== '')
const rowsOf = (text) => [...new Set(nonBlankLines(text).filter((line) => !/^\s*#/.test(line)))].sort()

// The raised() functions take the commit's content, the contents its parents
// have, and the commit. The first version of a file is an initialization, not
// an increase, except for the circular baseline.

// JSON allowlists are arrays of paths. Removing one is free; adding one is an increase.
function addedPaths(label) {
  const paths = (text) => (text.trim() ? JSON.parse(text).map(String) : [])
  return (text, parentTexts) => {
    if (parentTexts.length === 0) return []
    const old = new Set(parentTexts.flatMap(paths))
    return [...new Set(paths(text))].filter((path) => !old.has(path)).sort().map((path) => `${label} added: ${path}`)
  }
}

function addedFindings(text, parentTexts) {
  if (parentTexts.length === 0) return []
  const old = new Set(parentTexts.flatMap(rowsOf))
  return rowsOf(text).filter((row) => !old.has(row)).map((row) => `effect diagnostics baseline added: ${row}`)
}

// A lowered count is free; a raised count or a new row is an increase. Across a
// merge commit's parents the highest count per key is the old value.
function raisedCounts(label, fields) {
  const parse = (row) => {
    const parts = row.trim().split(/\s+/)
    if (parts.length < fields) return null
    return fields === 3
      ? { key: `${parts[0]} ${parts[2]}`, count: Number.parseFloat(parts[1]) || 0 }
      : { key: parts[1], count: Number.parseFloat(parts[0]) || 0 }
  }
  return (text, parentTexts) => {
    if (parentTexts.length === 0) return []
    const old = new Map()
    for (const row of parentTexts.flatMap(rowsOf)) {
      const parsed = parse(row)
      if (parsed) old.set(parsed.key, Math.max(parsed.count, old.get(parsed.key) ?? parsed.count))
    }
    return rowsOf(text).filter((row) => {
      const parsed = parse(row)
      return parsed && !(parsed.count <= old.get(parsed.key))
    }).map((row) => `${label} increased: ${row}`)
  }
}

// A cycle whose files were only renamed replaces the old line for free.
function addedCycles(text, parentTexts, commit) {
  const cycles = (value) => [...new Set(nonBlankLines(value))].sort()
  const now = cycles(text)
  const before = [...new Set(parentTexts.flatMap(cycles))].sort()
  const added = now.filter((cycle) => !before.includes(cycle))
  // The rename map walks the whole history; only an added cycle needs it.
  if (added.length === 0) return []
  const removed = before.filter((cycle) => !now.includes(cycle))

  const renameEdges = new Map()
  for (const line of mustGit(['log', '--format=', '--name-status', '--find-renames', commit]).toString().split('\n')) {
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

  const increases = []
  for (const addition of added) {
    const addedFiles = addition.split(' > ')
    const migratedIndex = removed.findIndex((candidate) => {
      const removedFiles = candidate.split(' > ')
      return removedFiles.length === addedFiles.length &&
        removedFiles.some((path, index) => path !== addedFiles[index]) &&
        removedFiles.every((path, index) => followsRename(path, addedFiles[index]))
    })
    if (migratedIndex >= 0) removed.splice(migratedIndex, 1)
    else increases.push(`circular baseline added: ${addition}`)
  }
  return increases
}

// Every commit that touched a ratchet file, in the order it is audited. A range
// git cannot resolve audits nothing; git prints why.
const commits = new Set()
for (const { file } of RATCHETS) {
  const { out } = git(range ? ['rev-list', '--reverse', range, '--', file] : ['log', '-1', '--format=%H', '--', file])
  for (const commit of out.toString().split('\n').filter(Boolean)) commits.add(commit)
}

const parentsOf = new Map()
const contents = new Map()
if (commits.size > 0) {
  const list = `${[...commits].join('\n')}\n`
  for (const line of mustGit(['rev-list', '--parents', '--no-walk=unsorted', '--stdin'], list).toString().split('\n').filter(Boolean)) {
    const [commit, ...parents] = line.split(' ')
    parentsOf.set(commit, parents)
  }
  const revisions = new Set([...commits].flatMap((commit) => [commit, ...(parentsOf.get(commit) ?? [])]))
  const objects = [...revisions].flatMap((revision) => RATCHETS.map(({ file }) => `${revision}:${file}`))

  // Ask for the blob ids first, then read each different blob once.
  const ids = mustGit(['cat-file', '--batch-check=%(objectname)'], `${objects.join('\n')}\n`).toString().split('\n')
  const blobs = new Map()
  const wanted = [...new Set(ids.filter((id) => /^[0-9a-f]+$/.test(id)))]
  const output = wanted.length > 0 ? mustGit(['cat-file', '--batch'], `${wanted.join('\n')}\n`) : Buffer.alloc(0)
  let offset = 0
  for (const id of wanted) {
    const headerEnd = output.indexOf('\n', offset)
    const size = Number(output.toString('utf8', offset, headerEnd).split(' ')[2])
    blobs.set(id, output.toString('utf8', headerEnd + 1, headerEnd + 1 + size))
    offset = headerEnd + 1 + size + 1
  }
  objects.forEach((object, index) => { if (blobs.has(ids[index])) contents.set(object, blobs.get(ids[index])) })
}

for (const commit of commits) {
  const parents = parentsOf.get(commit) ?? []
  if (parents.length === 0) {
    console.log(`⚠ ratchet audit: cannot see parent of ${commit.slice(0, 12)} — skipping (pre-push range mode is the primary gate)`)
    continue
  }

  const increases = RATCHETS.flatMap(({ file, raised, locked = false }) => {
    const text = contents.get(`${commit}:${file}`)
    const parentTexts = parents.map((parent) => contents.get(`${parent}:${file}`)).filter((value) => value !== undefined)
    // Without the file, or with the content of a parent, nothing was raised.
    return text === undefined || parentTexts.includes(text) ? [] : raised(text, parentTexts, commit).map((line) => ({ line, locked }))
  })
  if (increases.length === 0) continue

  const subject = mustGit(['log', '-1', '--format=%s', commit]).toString().trimEnd()
  const forbidden = increases.filter(({ locked }) => locked)
  if (forbidden.length > 0) {
    console.log(`✖ ratchet audit: commit ${commit.slice(0, 12)} (${subject}) raises a locked ratchet`)
    for (const { line } of forbidden) console.log(line)
    console.log('A locked ratchet only goes down, also with an issue reference. Make the change cost less instead.')
    process.exit(1)
  }

  const message = mustGit(['log', '-1', '--format=%B', commit]).toString()
  if (ISSUE_REF_RE.test(message)) continue

  console.log(`✖ ratchet audit: commit ${commit.slice(0, 12)} (${subject}) increases a ratchet without an issue reference`)
  for (const { line } of increases) console.log(line)
  console.log('A ratchet increase must reference an issue — amend the commit message with e.g. PAN-XXXX.')
  process.exit(1)
}

console.log('✓ ratchet audit passed (no unaudited ESLint/compiler/memo/circular/Effect/harness-branch/tmux-probe/test-wall-clock ratchet increases)')
NODE
