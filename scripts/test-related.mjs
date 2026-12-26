#!/usr/bin/env node
/**
 * Run the changed test files and the tests nearest to the changed files (PAN-7337).
 *
 * Usage: npm run test:related [-- --list]
 *
 * For the root and the frontend Vitest suites: read what imports what, pick at
 * most LIMIT_PER_SUITE test files (more only when more test files changed) and
 * run them once. TEST_RELATED_BASE names the ref to compare with (default
 * origin/main); nothing is fetched. --list prints the selection and runs no test.
 *
 * A green run against origin/main without arguments is recorded, so `pan done` does
 * not repeat it on the same tree (PAN-7390, src/lib/work/passed-checks.ts).
 *
 * Exit 0: all passed or nothing selected. Exit 1: a test run failed.
 * Exit 2: the selection could not be made.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { selectRelatedTests } from './lib/related-tests.mjs';

const LIMIT_PER_SUITE = 100;
const SUITES = [
  { name: 'root', dir: '.' },
  { name: 'frontend', dir: 'src/dashboard/frontend', exclusions: 'scripts/frontend-test-exclusions.txt' },
];
/** `pan done` shows the last 40 lines, so the failure block must stay shorter. */
const MAX_FAILURES_SHOWN = 10;
const KEPT_OVERDECK_VARIABLES = new Set(['OVERDECK_HOME', 'OVERDECK_GATE_ADMITTED', 'OVERDECK_GATE_ADMISSION']);

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(scriptDir);
const DEFAULT_BASE = 'origin/main';
const base = process.env.TEST_RELATED_BASE || DEFAULT_BASE;
const listOnly = process.argv.includes('--list');

/** An agent shell's OVERDECK_* variables make some tests falsely red. */
function childEnvironment() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith('OVERDECK_') || KEPT_OVERDECK_VARIABLES.has(name)) env[name] = value;
  }
  // Makes vitest.config.ts leave out quarantined files.
  env.OVERDECK_VERIFICATION = '1';
  return env;
}

function git(args) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const reason = String(error.stderr || error.message).trim().split('\n')[0];
    throw new Error(`git ${args.join(' ')} failed: ${reason}`);
  }
}

/** Committed, uncommitted and untracked. Deleted files and both names of a rename stay in. */
function changedFiles() {
  const mergeBase = git(['merge-base', base, 'HEAD']).trim();
  const tracked = git(['diff', '--name-only', '--no-renames', '-z', mergeBase]);
  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z']);
  return [...new Set(`${tracked}${untracked}`.split('\0').filter(Boolean))];
}

function excludedTests(suite) {
  if (!suite.exclusions || !existsSync(join(repoRoot, suite.exclusions))) return new Set();
  return new Set(
    readFileSync(join(repoRoot, suite.exclusions), 'utf8')
      .split('\n')
      .map((line) => line.split('#')[0].trim())
      .filter(Boolean)
      .map((path) => join(suite.dir, path)),
  );
}

function readImportGraph(suite, tempDir, env) {
  const outFile = join(tempDir, `${suite.name}-graph.json`);
  const script = join(scriptDir, 'lib', 'test-import-graph.mjs');
  const child = spawnSync(process.execPath, [script, join(repoRoot, suite.dir), repoRoot, outFile], {
    cwd: repoRoot,
    env,
    stdio: 'inherit',
  });
  if (child.status !== 0) {
    throw new Error(`${suite.name}: reading the imports failed (${child.signal ?? `exit ${child.status}`})`);
  }
  const { tests, graph } = JSON.parse(readFileSync(outFile, 'utf8'));
  if (tests.length > 0 && !Object.values(graph).some((imports) => imports.length > 0)) {
    // A Vitest upgrade could drop the import data. Never pass with nothing selected for that reason.
    throw new Error(`${suite.name}: ${tests.length} test files but Vitest reported no imports`);
  }
  return { tests, graph };
}

function firstErrorLine(result) {
  const failed = result.assertionResults.find((assertion) => assertion.status === 'failed');
  const message = failed?.failureMessages?.[0] || result.message || 'no error message';
  const line = stripVTControlCharacters(message).split('\n').find((text) => text.trim()) ?? '';
  return line.trim().slice(0, 200);
}

/** Run one suite's selected files; return its red files and, if it is red without one, why. */
function runSuite(suite, files, tempDir, env) {
  const suiteRoot = join(repoRoot, suite.dir);
  const reportFile = join(tempDir, `${suite.name}-report.json`);
  const child = spawnSync(
    'npx',
    [
      'vitest', 'run', '--configLoader', 'runner', '--retry', '1',
      '--reporter=default', '--reporter=json', `--outputFile.json=${reportFile}`,
      ...files.map((file) => relative(suite.dir, file)),
    ],
    { cwd: suiteRoot, env, stdio: 'inherit' },
  );
  let results = [];
  try {
    results = JSON.parse(readFileSync(reportFile, 'utf8')).testResults;
  } catch {
    // No report: the exit status below still fails the run.
  }
  const failures = results
    .filter((result) => result.status === 'failed')
    .map((result) => ({ suite, file: relative(repoRoot, result.name), error: firstErrorLine(result) }));
  const unexplained = child.status !== 0 && failures.length === 0
    ? `${suite.name}: vitest ${child.signal ?? `exited ${child.status}`} without a failed test file; read the output above`
    : null;
  return { failures, unexplained };
}

function failureBlock(failures, unexplained) {
  const lines = [];
  if (failures.length > 0) {
    lines.push(`test-related: ${failures.length} test files failed:`);
    for (const { file, error } of failures.slice(0, MAX_FAILURES_SHOWN)) lines.push(`  ${file}`, `    ${error}`);
    if (failures.length > MAX_FAILURES_SHOWN) lines.push(`  … and ${failures.length - MAX_FAILURES_SHOWN} more`);
    for (const suite of SUITES) {
      const red = failures.filter((failure) => failure.suite === suite).map((failure) => relative(suite.dir, failure.file));
      if (red.length === 0) continue;
      const prefix = suite.dir === '.' ? '' : `cd ${suite.dir} && `;
      lines.push(`Rerun: ${prefix}npx vitest run --configLoader runner ${red.join(' ')}`);
    }
  }
  for (const reason of unexplained) lines.push(`test-related: ${reason}`);
  return `${lines.join('\n')}\n`;
}

function run(tempDir) {
  const changed = changedFiles();
  const env = childEnvironment();
  const failures = [];
  const unexplained = [];
  for (const suite of SUITES) {
    if (!existsSync(join(repoRoot, suite.dir, 'vitest.config.ts'))) continue;
    const { tests, graph } = readImportGraph(suite, tempDir, env);
    const excluded = excludedTests(suite);
    const { selected, changedTests, related } = selectRelatedTests({
      graph,
      tests: tests.filter((test) => !excluded.has(test)),
      changed,
      limit: LIMIT_PER_SUITE,
    });
    process.stdout.write(
      `test-related: ${suite.name}: ${selected.length} of ${related} related test files (${changedTests} changed)\n`,
    );
    if (listOnly) {
      for (const file of selected) process.stdout.write(`${file}\n`);
      continue;
    }
    if (selected.length === 0) continue;
    const result = runSuite(suite, selected, tempDir, env);
    failures.push(...result.failures);
    if (result.unexplained) unexplained.push(result.unexplained);
  }
  if (failures.length === 0 && unexplained.length === 0) return 0;
  process.stderr.write(failureBlock(failures, unexplained));
  return 1;
}

/** Read the tree before the run; the returned function records that it passed. Null when this run does not count. */
async function passRecorder() {
  if (base !== DEFAULT_BASE || process.argv.length > 2) return null;
  try {
    const { register } = await import('tsx/esm/api');
    register();
    const { readCheckState, recordPassedChecks } = await import(new URL('../src/lib/work/passed-checks.ts', import.meta.url).href);
    const before = await readCheckState(repoRoot, base);
    // The exact command of the related-tests row in scripts/contract-gates.json.
    return before && (() => recordPassedChecks(repoRoot, base, before, ['npm run test:related']));
  } catch (error) {
    process.stderr.write(`test-related: this run is not recorded: ${String(error.message).split('\n')[0]}\n`);
    return null;
  }
}

// Exit only after the temporary folder is gone: process.exit inside the try would skip `finally`.
let tempDir;
try {
  tempDir = mkdtempSync(join(tmpdir(), 'test-related-'));
  const recordPass = await passRecorder();
  process.exitCode = run(tempDir);
  if (process.exitCode === 0) await recordPass?.();
} catch (error) {
  process.stderr.write(`test-related: ${error.message}\n`);
  process.exitCode = 2;
} finally {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
}
