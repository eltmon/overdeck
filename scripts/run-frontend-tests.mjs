#!/usr/bin/env node
// Runs every frontend Vitest file in CI except the ones scripts/frontend-test-exclusions.txt
// names, each with an issue and a reason (PAN-7175). A new test file needs no entry anywhere.
//
//   node scripts/run-frontend-tests.mjs [--exclusions <path>] [--frontend-root <path>] [--dry-run] [...extra vitest args]
//
// The exclusions become `--exclude` flags, which Vitest adds to the excludes of
// vitest.config.ts, so `npx vitest run <excluded file>` still runs that file by hand.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const argv = process.argv.slice(2);
let listPath = join(repoRoot, 'scripts', 'frontend-test-exclusions.txt');
let frontendRoot = join(repoRoot, 'src', 'dashboard', 'frontend');
let dryRun = false;
const extra = [];

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === '--exclusions') {
    listPath = resolve(process.cwd(), argv[++i]);
  } else if (arg === '--frontend-root') {
    frontendRoot = resolve(process.cwd(), argv[++i]);
  } else if (arg === '--dry-run') {
    dryRun = true;
  } else {
    extra.push(arg);
  }
}

if (!existsSync(listPath)) {
  console.error(`run-frontend-tests: ${listPath} not found`);
  process.exit(1);
}

const ENTRY = /^(\S+)\s+#\s+([A-Z]+-\d+|#\d+):\s+(\S.*)$/;
const TEST_FILE = /^src\/.+\.(test|spec)\.tsx?$/;

const excluded = [];
const errors = [];
const seen = new Set();

readFileSync(listPath, 'utf-8').split('\n').forEach((rawLine, index) => {
  const line = rawLine.trim();
  if (!line || line.startsWith('#')) return;
  const at = `${listPath}:${index + 1}`;
  const match = ENTRY.exec(line);
  if (!match) {
    errors.push(`${at}: expected "<path>  # <issue>: <reason>", got "${line}"`);
    return;
  }
  const [, path, issue, reason] = match;
  if (!TEST_FILE.test(path)) {
    errors.push(`${at}: ${path} is not a frontend unit test path (src/**/*.test.ts or .tsx, relative to src/dashboard/frontend)`);
  } else if (seen.has(path)) {
    errors.push(`${at}: ${path} is listed twice`);
  } else if (!existsSync(join(frontendRoot, path))) {
    errors.push(`${at}: ${path} does not exist; remove the entry`);
  } else {
    excluded.push({ path, issue, reason });
  }
  seen.add(path);
});

if (errors.length > 0) {
  for (const error of errors) console.error(`run-frontend-tests: ${error}`);
  process.exit(1);
}

const args = [
  '--prefix', './src/dashboard/frontend', 'run', 'test', '--',
  ...excluded.flatMap(({ path }) => ['--exclude', path]),
  ...extra,
];

if (dryRun) {
  console.log(JSON.stringify({ command: 'npm', args, excluded }));
  process.exit(0);
}

for (const { path, issue, reason } of excluded) console.log(`excluded: ${path} (${issue}: ${reason})`);
const result = spawnSync('npm', args, { cwd: repoRoot, stdio: 'inherit', shell: process.platform === 'win32' });
process.exit(result.status ?? 1);
