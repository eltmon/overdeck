#!/usr/bin/env node
//
// run-hook-fixtures.mjs — the hook programs answer recorded inputs as they must (PAN-8130).
//
// Usage: npm run build:scripts && node scripts/run-hook-fixtures.mjs [--all | <Event or program>[-<case>] …]
//
// --all also fails when an event or a program has no fixture. .github/workflows/hooks-windows.yml runs it.
//
// Each fixture runs in its own temp home, whose path has a space, against a local server that stands
// for the dashboard. The program starts with process.execPath and arguments, without a shell, so the
// same run works on Linux, macOS and Windows.
//
// tests/fixtures/hooks/<Event>-<case>.json, or <program>-<case>.json for a program beside overdeck-hook.cjs:
//   event      the event, which is the first argument of overdeck-hook.cjs
//   program    instead of an event: a file of dist/hooks, or one without extension of sync-sources/hooks
//   env        variables beside HOME, PATH, OVERDECK_HOME and OVERDECK_DASHBOARD_URL
//   files      files to write first, by their path under OVERDECK_HOME
//   stdin      the payload: an object, or a text as it is
//   responses  { "<path>": { status, body } }; other requests get 200 and {}. null: no dashboard runs
//   expect     exit      the exit code
//              stdout    the JSON object printed, or the text
//              requests  { path, auth, body } of each request; the order counts for each path
//              files     files afterwards; null for one that must not exist. Others are not looked at
//
// A file is a text, an object (JSON), or an array (one JSON value for each line). In every text
// {{overdeckHome}} stands for OVERDECK_HOME; in `expect`, {{timestamp}} for a local time with its
// offset and {{any}} for any text. On Windows, \ and / count as the same.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES_DIR = join(ROOT, 'tests', 'fixtures', 'hooks');
const BUILT_DIR = join(ROOT, 'dist', 'hooks');
const HOOK_PROGRAM = 'overdeck-hook.cjs';
const TIMEOUT_MS = 30_000;

/** What --all wants a fixture for: each event of the hook program, and each program beside it. */
export const COVERED_EVENTS = [
  'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'SubagentStop', 'SessionStart',
  'Notification', 'UserPromptSubmit', 'PreCompact', 'PostCompact', 'PermissionRequest',
];
export const COVERED_PROGRAMS = ['agent-isolation-guard', 'codex-notify-hook', 'semgrep-edit-hook.js', 'statusline.cjs'];

/** The events and programs that none of these fixtures runs. */
export function withoutFixture(fixtures) {
  const covered = new Set(fixtures.map(({ fixture }) => fixture.program ?? fixture.event));
  return [...COVERED_EVENTS, ...COVERED_PROGRAMS].filter((name) => !covered.has(name));
}

/** A stand-in for the dashboard. `requests` holds { path, auth, body } in the order they came. */
export async function startHookServer(responses = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body = text;
      try {
        body = JSON.parse(text);
      } catch {
        // Kept as text.
      }
      const internal = req.headers['x-overdeck-internal-token'];
      requests.push({ path: req.url, auth: req.headers.authorization ?? (internal ? `internal ${internal}` : ''), body });
      const answer = responses[req.url] ?? {};
      res.writeHead(answer.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer.body ?? {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}

/** `value` with {{overdeckHome}} filled in, in every text of it and in every key. */
function fill(value, overdeckHome) {
  if (typeof value === 'string') return value.replaceAll('{{overdeckHome}}', overdeckHome);
  if (Array.isArray(value)) return value.map((item) => fill(item, overdeckHome));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [fill(key, overdeckHome), fill(item, overdeckHome)]));
}

const PLACEHOLDERS = { '{{timestamp}}': String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d`, '{{any}}': String.raw`[\s\S]*` };

const slashes = (text) => (process.platform === 'win32' ? text.replaceAll('\\', '/') : text);

function sameText(expectedText, actualText) {
  const [expected, actual] = [slashes(expectedText), slashes(actualText)];
  if (!/\{\{(timestamp|any)\}\}/.test(expected)) return expected === actual;
  const parts = expected.split(/(\{\{(?:timestamp|any)\}\})/);
  const pattern = parts.map((part) => PLACEHOLDERS[part] ?? part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
  return new RegExp(`^${pattern}$`).test(actual);
}

/** The first difference as `<where>: …`, or null. */
function difference(expected, actual, where) {
  const differs = () => `${where}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
  if (typeof expected === 'string') return typeof actual === 'string' && sameText(expected, actual) ? null : differs();
  if (expected === null || typeof expected !== 'object') return expected === actual ? null : differs();
  if (actual === null || typeof actual !== 'object' || Array.isArray(expected) !== Array.isArray(actual)) return differs();
  for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    if (!(key in expected) || !(key in actual)) return differs();
    const found = difference(expected[key], actual[key], `${where}.${key}`);
    if (found) return found;
  }
  return null;
}

function writeFixtureFile(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  if (typeof content === 'string') writeFileSync(path, content);
  else writeFileSync(path, Array.isArray(content) ? content.map((line) => `${JSON.stringify(line)}\n`).join('') : JSON.stringify(content));
}

function fileDifference(name, expected, path) {
  if (expected === null) return existsSync(path) ? `file ${name} must not exist` : null;
  if (!existsSync(path)) return `file ${name} is missing`;
  const text = readFileSync(path, 'utf8');
  if (typeof expected === 'string') return difference(expected, text, `file ${name}`);
  try {
    const actual = Array.isArray(expected) ? text.split('\n').filter(Boolean).map((line) => JSON.parse(line)) : JSON.parse(text);
    return difference(expected, actual, `file ${name}`);
  } catch {
    return `file ${name} holds no JSON: ${JSON.stringify(text)}`;
  }
}

function start(command, args, { env, cwd, stdin }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], timeout: TIMEOUT_MS, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (exit) => resolve({ exit, stdout, stderr }));
    // A program that ends before it reads stdin makes this write fail; its exit code is the answer.
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

/** Deletes a folder. On Windows it stays busy until the cost run in it ends, and rmSync's own retries do not cover that. */
async function remove(folder) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return rmSync(folder, { recursive: true, force: true });
    } catch (error) {
      if (attempt === 40) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

const byPath = (requests) => requests.map((request, index) => ({ request, index }))
  .sort((a, b) => (a.request.path < b.request.path ? -1 : a.request.path > b.request.path ? 1 : a.index - b.index))
  .map(({ request }) => request);

/** Runs one fixture with the programs built into `buildDir` and returns what differs; empty means it passed. */
export async function runHookFixture(fixture, buildDir = BUILT_DIR) {
  const name = fixture.program ?? HOOK_PROGRAM;
  const program = join(name.includes('.') ? buildDir : join(ROOT, 'sync-sources', 'hooks'), name);
  const root = mkdtempSync(join(tmpdir(), 'hook fixture '));
  const overdeckHome = join(root, '.overdeck');
  mkdirSync(overdeckHome);
  const server = await startHookServer(fixture.responses ?? {});
  // No dashboard: the port was free a moment ago, and nothing listens on it now.
  if (fixture.responses === null) await server.close();
  try {
    const { env, files, stdin, expect } = fill(
      { env: fixture.env ?? {}, files: fixture.files ?? {}, stdin: fixture.stdin, expect: fixture.expect },
      overdeckHome,
    );
    for (const [name, content] of Object.entries(files)) writeFixtureFile(join(overdeckHome, name), content);
    const result = await start(process.execPath, fixture.event ? [program, fixture.event] : [program], {
      cwd: tmpdir(),
      stdin: typeof stdin === 'string' ? stdin : JSON.stringify(stdin),
      env: {
        PATH: process.env.PATH,
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: root,
        USERPROFILE: root,
        TMPDIR: root,
        TEMP: root,
        OVERDECK_HOME: overdeckHome,
        OVERDECK_DASHBOARD_URL: server.url,
        // The cost run after a tool call works in the temp home, and Windows deletes no folder in use.
        OVERDECK_COST_DELAY_SECONDS: '2',
        ...env,
      },
    });

    let printed = result.stdout;
    if (typeof expect.stdout === 'object') {
      try {
        printed = JSON.parse(result.stdout);
      } catch {
        // Compared as text, which fails and shows it.
      }
    }
    return [
      difference(expect.exit, result.exit, 'exit code'),
      difference(expect.stdout, printed, 'stdout'),
      difference(byPath(expect.requests), byPath(server.requests), 'requests'),
      ...Object.entries(expect.files ?? {}).map(([name, content]) => fileDifference(name, content, join(overdeckHome, name))),
      result.stderr && `stderr: ${result.stderr}`,
    ].filter(Boolean);
  } finally {
    if (fixture.responses !== null) await server.close();
    await remove(root);
  }
}

/** Every fixture as { name, fixture }, sorted by name. */
export function readHookFixtures(dir = FIXTURES_DIR) {
  return readdirSync(dir).filter((file) => file.endsWith('.json')).sort()
    .map((file) => ({ name: basename(file, '.json'), fixture: JSON.parse(readFileSync(join(dir, file), 'utf8')) }));
}

async function main(args) {
  const all = args.includes('--all');
  const filters = args.filter((arg) => arg !== '--all');
  if (!existsSync(join(BUILT_DIR, HOOK_PROGRAM))) {
    console.error(`✖ ${join(BUILT_DIR, HOOK_PROGRAM)} is missing — run npm run build:scripts first.`);
    process.exit(1);
  }
  const chosen = readHookFixtures().filter(({ name }) => filters.length === 0 || filters.some((filter) => name === filter || name.startsWith(`${filter}-`)));
  const missing = all ? withoutFixture(chosen) : [];
  for (const name of missing) console.error(`✖ ${name} has no fixture`);
  let failed = missing.length + (chosen.length === 0 ? 1 : 0);
  if (chosen.length === 0) console.error('✖ no fixture has this name');
  for (const { name, fixture } of chosen) {
    const problems = await runHookFixture(fixture);
    if (problems.length > 0) failed += 1;
    console.log(problems.length > 0 ? `✖ ${name}\n${problems.map((problem) => `    ${problem}`).join('\n')}` : `✓ ${name}`);
  }
  process.exit(failed > 0 ? 1 : 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main(process.argv.slice(2));
