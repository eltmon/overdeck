#!/usr/bin/env node
// Runs the frontend Playwright specs CI owns. Every tests/**/*.spec.ts runs unless its own file
// carries "// playwright-ci: exclude <reason>" as its first line, so adding a spec never edits a
// shared line (PAN-6567).
//
// PAN-7199: `--shard <i>/<n>` runs one of n groups of whole spec files, balanced by the measured
// seconds in playwright-ci-durations.json (Playwright's own --shard balances by test count). A spec
// without a measurement weighs the mean, so adding a spec never edits that file; refresh it with
// scripts/ci/playwright-durations.mjs.
//
//   node scripts/run-playwright-ci.mjs [--tests-dir <path>] [--shard <i>/<n>] [--dry-run] [...extra playwright args]

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const argv = process.argv.slice(2);
let testsDir = join(frontendRoot, 'tests');
let dryRun = false;
let shard = null;
const extra = [];

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === '--tests-dir') {
    testsDir = resolve(process.cwd(), argv[++i]);
  } else if (arg === '--dry-run') {
    dryRun = true;
  } else if (arg === '--shard' || arg.startsWith('--shard=')) {
    const value = arg === '--shard' ? argv[++i] : arg.slice('--shard='.length);
    const match = /^(\d+)\/(\d+)$/.exec(value ?? '');
    shard = match && { index: Number(match[1]), total: Number(match[2]) };
    if (!shard || shard.index < 1 || shard.index > shard.total) {
      console.error(`run-playwright-ci: --shard needs <i>/<n> with 1 <= i <= n, got "${value ?? ''}"`);
      process.exit(1);
    }
  } else {
    extra.push(arg);
  }
}

if (!existsSync(testsDir)) {
  console.error(`run-playwright-ci: ${testsDir} not found`);
  process.exit(1);
}

const testsDirParent = dirname(testsDir);

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full));
    } else if (entry.isFile() && entry.name.endsWith('.spec.ts')) {
      out.push(full);
    }
  }
  return out;
}

const MARKER_CANDIDATE = /^\s*\/\/\s*playwright-ci\b/;
const MARKER_VALID = /^\/\/ playwright-ci: exclude (\S.*)$/;

const specs = [];
const excluded = [];
const errors = [];

for (const file of walk(testsDir)) {
  const relPath = relative(testsDirParent, file).split(sep).join('/');
  const lines = readFileSync(file, 'utf-8').split('\n');

  let markerLineIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (MARKER_CANDIDATE.test(lines[i])) {
      markerLineIdx = i;
      break;
    }
  }

  if (markerLineIdx === -1) {
    specs.push(relPath);
    continue;
  }

  const lineNum = markerLineIdx + 1;
  if (lineNum !== 1) {
    errors.push(`run-playwright-ci: ${relPath}:${lineNum}: playwright-ci marker must be the first line`);
    continue;
  }

  const match = MARKER_VALID.exec(lines[markerLineIdx]);
  if (!match) {
    errors.push(
      `run-playwright-ci: ${relPath}:1: malformed playwright-ci marker (expected "// playwright-ci: exclude <reason>")`,
    );
    continue;
  }

  excluded.push({ path: relPath, reason: match[1] });
}

if (errors.length > 0) {
  for (const error of errors) console.error(error);
  process.exit(1);
}

specs.sort();
excluded.sort((a, b) => a.path.localeCompare(b.path));

if (specs.length === 0) {
  console.error(`run-playwright-ci: no CI specs found under ${testsDir}`);
  process.exit(1);
}

/** Longest spec first, each into the lightest group so far. Every shard computes the same groups. */
function shardSpecs(all, { index, total }) {
  const durations = JSON.parse(readFileSync(new URL('./playwright-ci-durations.json', import.meta.url), 'utf-8'));
  const known = Object.values(durations);
  const mean = known.reduce((sum, seconds) => sum + seconds, 0) / known.length;
  const weight = (spec) => durations[spec] ?? mean;
  const groups = Array.from({ length: total }, () => ({ seconds: 0, specs: [] }));
  for (const spec of [...all].sort((a, b) => weight(b) - weight(a))) {
    const lightest = groups.reduce((best, group) => (group.seconds < best.seconds ? group : best));
    lightest.specs.push(spec);
    lightest.seconds += weight(spec);
  }
  return groups[index - 1].specs.sort();
}

const selected = shard ? shardSpecs(specs, shard) : specs;
// Playwright without a spec argument runs every spec, so an empty shard must stop here.
if (selected.length === 0) {
  console.error(`run-playwright-ci: shard ${shard.index}/${shard.total} has no specs; use fewer shards`);
  process.exit(1);
}

const args = ['test', ...selected, ...extra];

if (dryRun) {
  console.log(JSON.stringify({ specs: selected, excluded, args }));
  process.exit(0);
}

const cli = createRequire(join(frontendRoot, 'package.json')).resolve('@playwright/test/cli');
const result = spawnSync(process.execPath, [cli, ...args], { cwd: testsDirParent, stdio: 'inherit' });
process.exit(result.status ?? 1);
