#!/usr/bin/env node
// lint-test-wall-clock.mjs — PAN-6580: ratchet real-time waits and
// wall-clock deadlines out of the root test suite. A sleep-then-assert
// budget decides a verdict from wall-clock time instead of the condition it
// is testing, so a slow CI runner turns a healthy test red (docs/TESTING.md,
// "Real-time waits"). New occurrences are refused; existing ones are
// tracked in scripts/test-wall-clock-baseline.txt and only ever lowered.
//
//   node scripts/lint-test-wall-clock.mjs            # check
//   node scripts/lint-test-wall-clock.mjs --update   # lower/drop rows to match the tree
//   node scripts/lint-test-wall-clock.mjs --regen    # rewrite the baseline from the tree

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const baselinePath = join(repoRoot, 'scripts', 'test-wall-clock-baseline.txt');

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.cache']);
const SKIP_SUBTREES = new Set(['src/dashboard/frontend']);
const WALK_ROOTS = ['tests', 'src', 'packages'];

// Decision 11's six patterns; each line counts at most once however many of
// these it matches. Kept as separate named regexes, not a combined one, so
// each stays readable and traceable to its PRD letter.
const P1_WAIT_FOR = /\bvi\.(?:waitFor|waitUntil)\s*\(/;
const P2_EXPECT_POLL = /\bexpect\.poll\s*\(/;
const P3_NOW_THEN_DEADLINE = /now\(\)\s*[<>]=?\s*[\w.]*deadline\b/i;
const P3_DEADLINE_THEN_NOW = /\b[\w.]*deadline\s*[<>]=?\s*[\w.]*now\(\)/i;
const P4_ELAPSED = /(?:Date|performance)\.now\(\)\s*-\s*[a-z_$][\w$.]*(?!\s*\()/;
const P5_CALLBACK_SLEEP = /[Ss]etTimeout\(\s*(?:r|res|resolve|done)\s*,\s*([A-Za-z_$][\w$.]*|[0-9][0-9_]*)\s*\)/;
const P6_EXPIRY_TIMER = /[Ss]etTimeout\(\s*\(\)\s*=>\s*(?:[\w.]*abort|resolve|reject|res|rej)\(/;

function matchesCallbackSleep(line) {
  const match = line.match(P5_CALLBACK_SLEEP);
  if (!match) return false;
  const arg = match[1];
  if (/^[0-9][0-9_]*$/.test(arg)) return Number(arg.replace(/_/g, '')) >= 1;
  return true; // an identifier argument always counts: its runtime value is unknown statically.
}

function lineMatches(line) {
  return (
    P1_WAIT_FOR.test(line) ||
    P2_EXPECT_POLL.test(line) ||
    P3_NOW_THEN_DEADLINE.test(line) ||
    P3_DEADLINE_THEN_NOW.test(line) ||
    P4_ELAPSED.test(line) ||
    matchesCallbackSleep(line) ||
    P6_EXPIRY_TIMER.test(line)
  );
}

function countMatches(content) {
  let count = 0;
  for (const line of content.split('\n')) {
    if (line.includes('// wall-clock-ok:')) continue;
    if (lineMatches(line)) count += 1;
  }
  return count;
}

function keepFile(relPath) {
  if (relPath.endsWith('.slow.test.ts')) return false;
  if (relPath.startsWith('tests/') && (relPath.endsWith('.test.ts') || relPath.endsWith('.spec.ts'))) return true;
  if (relPath.startsWith('tests/helpers/') && relPath.endsWith('.ts')) return true;
  if (relPath.startsWith('src/') && relPath.includes('/__tests__/') && relPath.endsWith('.ts')) return true;
  if (relPath.startsWith('packages/') && relPath.includes('/src/') && relPath.endsWith('.test.ts')) return true;
  return false;
}

function walk(absDir, relDir, out) {
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || SKIP_SUBTREES.has(rel)) continue;
      walk(join(absDir, entry.name), rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
}

/** Every kept file's current wall-clock wait count, omitting files with none. */
function computeCurrentCounts() {
  const files = [];
  for (const root of WALK_ROOTS) {
    const abs = join(repoRoot, root);
    if (existsSync(abs)) walk(abs, root, files);
  }
  const counts = new Map();
  for (const relPath of files) {
    if (!keepFile(relPath)) continue;
    const count = countMatches(readFileSync(join(repoRoot, relPath), 'utf8'));
    if (count > 0) counts.set(relPath, count);
  }
  return counts;
}

function readBaseline() {
  const baseline = new Map();
  if (!existsSync(baselinePath)) return baseline;
  for (const line of readFileSync(baselinePath, 'utf8').split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const spaceIndex = line.indexOf(' ');
    if (spaceIndex === -1) continue;
    const count = Number(line.slice(0, spaceIndex));
    const relPath = line.slice(spaceIndex + 1);
    if (Number.isFinite(count) && relPath) baseline.set(relPath, count);
  }
  return baseline;
}

/** WI-7's `# Burn-down: <issue URL> (<cluster>)` lines, verbatim, in file order. */
function readBurnDownComments() {
  if (!existsSync(baselinePath)) return [];
  return readFileSync(baselinePath, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('# Burn-down:'));
}

function writeBaseline(counts) {
  const lines = [
    '# Wall-clock wait ratchet (PAN-6580). Rows: <count> <path>.',
    '# Lower with: node scripts/lint-test-wall-clock.mjs --update',
    ...readBurnDownComments(),
    ...[...counts.keys()].sort().map((relPath) => `${counts.get(relPath)} ${relPath}`),
  ];
  writeFileSync(baselinePath, `${lines.join('\n')}\n`);
}

const mode = process.argv[2];
const current = computeCurrentCounts();

if (mode === '--regen') {
  writeBaseline(current);
  console.log(`wall-clock baseline regenerated: ${current.size} file(s)`);
  process.exit(0);
}

const baseline = readBaseline();

if (mode === '--update') {
  const updated = new Map();
  let lowered = 0;
  let dropped = 0;
  let unchanged = 0;
  for (const [relPath, baselineCount] of baseline) {
    const nowCount = current.get(relPath) ?? 0;
    if (nowCount > baselineCount) {
      updated.set(relPath, baselineCount); // never raise
      unchanged += 1;
    } else if (nowCount === 0) {
      dropped += 1; // omit: the row is removed
    } else if (nowCount < baselineCount) {
      updated.set(relPath, nowCount);
      lowered += 1;
    } else {
      updated.set(relPath, baselineCount);
      unchanged += 1;
    }
  }
  writeBaseline(updated);
  console.log(`wall-clock baseline updated: ${lowered} lowered, ${dropped} dropped, ${unchanged} unchanged`);
  process.exit(0);
}

// Default: check mode.
const errors = [];
const allPaths = new Set([...current.keys(), ...baseline.keys()]);
for (const relPath of [...allPaths].sort()) {
  const nowCount = current.get(relPath) ?? 0;
  const baselineCount = baseline.get(relPath);
  if (nowCount === 0 && baselineCount === undefined) continue;
  if (baselineCount === undefined) {
    errors.push(
      `✗ ${relPath} has ${nowCount} wall-clock wait(s) but is not baselined — use eventually() from tests/helpers/eventually.ts, fake timers, or a *.slow.test.ts file (docs/TESTING.md, "Real-time waits")`,
    );
  } else if (nowCount > baselineCount) {
    errors.push(`✗ ${relPath} has ${nowCount} wall-clock wait(s) (baseline ${baselineCount})`);
  } else if (nowCount < baselineCount) {
    errors.push(
      `✗ ${relPath} is baselined at ${baselineCount} but now has ${nowCount} wall-clock wait(s) — run: node scripts/lint-test-wall-clock.mjs --update`,
    );
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(error);
  process.exit(1);
}
console.log('✓ test wall-clock guard passed');
