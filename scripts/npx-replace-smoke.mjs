#!/usr/bin/env node
/**
 * npx replace smoke (PAN-7119 WI-10): replace the npx folder under a running
 * dashboard and check that the dashboard keeps working, because it runs from
 * its own dashboard copy, and that a dashboard started in place answers the
 * typed files-changed error instead of a bare HTTP 500.
 *
 *   node scripts/npx-replace-smoke.mjs --tarball <@overdeck/core .tgz> --work-dir <new dir>
 *
 * 1. Version B is made from the tarball without the network: unpack it, set
 *    `version` to `<version>-smoke.2`, rename every dist/dashboard/*-<hash>.js
 *    chunk to *-<hash>b.js (one regular-expression pass over the references),
 *    and pack it again.
 * 2. Install A into an npx-style folder and run its `serve --no-open`: the
 *    dashboard must run from a dashboard copy and report version A.
 * 3. Install B into the same folder: same pid, health ok, and creating a
 *    conversation and summary-forking it (after writing it a one-line Claude
 *    transcript, so the fork reaches its lazy session-fork chunk) answer
 *    below 500, with no ERR_MODULE_NOT_FOUND in the dashboard output.
 * 4. B's `serve --no-open` exits 0 with one line naming both versions, and
 *    the pid is unchanged.
 * 5. B's `restart --now` moves the dashboard to version B in another copy.
 * 6. Control: in a second home on another port, start A's server.js directly
 *    from a second npx-style folder, replace it with B, repeat the requests:
 *    at least one answers 500, and every 500 has code dashboard-files-changed.
 *
 * Every child gets an isolated HOME and OVERDECK_HOME inside --work-dir and
 * OVERDECK_SKIP_SUPERVISOR_CYCLE=1. The script refuses (exit 2) when port
 * 3010, 3011 or 3012 has a listener or --work-dir is not empty, and stops
 * only the processes it started.
 *
 * Exit codes: 0 every check passed, 1 a check failed, 2 setup error, 64 bad usage.
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const HOST_PORTS = [3010, 3011, 3012];
const API_PORT = 3011;
const CONTROL_PORT = 3021;
const HEALTH_TIMEOUT_MS = 180_000;
const COMMAND_TIMEOUT_MS = 300_000;
const NPM_TIMEOUT_MS = 600_000;
const FILES_CHANGED_CODE = 'dashboard-files-changed';
const CHUNK_NAME = /^(.+-)([A-Za-z0-9_-]{8})\.js$/;

class SetupError extends Error {}
class CheckFailed extends Error {
  constructor(message, log) {
    super(message);
    this.log = log;
  }
}

function usage() {
  console.error('usage: node scripts/npx-replace-smoke.mjs --tarball <tgz> --work-dir <new dir>');
  process.exit(64);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--tarball') args.tarball = argv[++i];
    else if (argv[i] === '--work-dir') args.workDir = argv[++i];
    else usage();
  }
  if (!args.tarball || !args.workDir) usage();
  return { tarball: resolve(args.tarball), workDir: resolve(args.workDir) };
}

function portInUse(port) {
  return new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); done(true); });
    socket.once('error', () => done(false));
  });
}

function pass(message) {
  console.log(`ok   ${message}`);
}

const started = [];
/** Set once the ports were free: from then on, whatever answers on them was started here. */
let ownsPorts = false;

/** Every process the script started, killed by process group at exit. */
function track(child) {
  if (child.pid) started.push(child.pid);
  return child;
}

function stopStarted(extraPids) {
  for (const pid of started) {
    try { process.kill(-pid, 'SIGTERM'); } catch { /* already gone */ }
  }
  for (const pid of extraPids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  }
}

function envFor(home) {
  const env = {
    ...process.env,
    HOME: home,
    OVERDECK_HOME: join(home, '.overdeck'),
    OVERDECK_SKIP_SUPERVISOR_CYCLE: '1',
    OVERDECK_TELEMETRY: '0',
  };
  // A restart started by an agent waits for the operator; this one is not.
  delete env.OVERDECK_AGENT_ID;
  return env;
}

async function run(command, args, options) {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, { timeout: options.timeout ?? COMMAND_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, ...options });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? String(error) };
  }
}

async function npmInstall(prefix, tarball, env, log) {
  mkdirSync(prefix, { recursive: true });
  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await run('npm', ['install', '--prefix', prefix, '--no-audit', '--no-fund', tarball], { env, timeout: NPM_TIMEOUT_MS });
    writeFileSync(log, `${result.stdout}\n${result.stderr}\n`, { flag: 'a' });
    if (result.code === 0) return join(prefix, 'node_modules', '@overdeck', 'core');
  }
  throw new SetupError(`npm install of ${tarball} into ${prefix} failed twice; see ${log}`);
}

async function health(port) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_000);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: controller.signal });
    return { status: response.status, body: await response.json() };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForHealth(port, accept, log) {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  let last = null;
  while (Date.now() < deadline) {
    last = await health(port);
    if (last && accept(last)) return last;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new CheckFailed(`no matching /api/health answer on port ${port} within ${HEALTH_TIMEOUT_MS / 1000} s (last: ${JSON.stringify(last?.body ?? null).slice(0, 300)})`, log);
}

async function post(port, path, body) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: response.status, json, text };
  } catch (error) {
    return { status: 0, json: null, text: String(error) };
  }
}

/**
 * Create a conversation, give it a one-line Claude transcript, then
 * summary-fork it; the two answers. With a source transcript the fork gets
 * past its 400 checks to reserveSummaryForkSession, whose first-time
 * import('./session-fork.js') is the lazy chunk the PAN-7119 incident lost.
 */
async function conversationRequests(port, home) {
  const model = 'claude-sonnet-5-6';
  const created = await post(port, '/api/conversations', { message: 'npx replace smoke', harness: 'claude-code', model });
  const conv = created.json ?? {};
  if (typeof conv.cwd === 'string' && typeof conv.claudeSessionId === 'string') {
    const dir = join(home, '.claude', 'projects', conv.cwd.replace(/[^a-zA-Z0-9-]/g, '-'));
    mkdirSync(dir, { recursive: true });
    const entry = { type: 'user', uuid: 'npx-replace-smoke-1', timestamp: new Date().toISOString(), message: { role: 'user', content: 'npx replace smoke' } };
    writeFileSync(join(dir, `${conv.claudeSessionId}.jsonl`), `${JSON.stringify(entry)}\n`);
  }
  const name = typeof conv.name === 'string' ? conv.name : 'npx-replace-smoke-missing';
  const forked = await post(port, `/api/conversations/${encodeURIComponent(name)}/summary-fork`, { model, summaryModel: model, harness: 'claude-code' });
  return [created, forked];
}

function describe(answer) {
  return `${answer.status} ${answer.text.slice(0, 200)}`;
}

/** Unpack A, give it version <v>-smoke.2 and renamed chunks, and pack it again. */
async function makeVersionB(tarballA, workDir) {
  const dir = join(workDir, 'version-b');
  mkdirSync(dir, { recursive: true });
  const untar = await run('tar', ['-xzf', tarballA, '-C', dir], {});
  if (untar.code !== 0) throw new SetupError(`could not unpack ${tarballA}: ${untar.stderr}`);
  const pkgDir = join(dir, 'package');
  const pkgPath = join(pkgDir, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const versionA = pkg.version;
  pkg.version = `${versionA}-smoke.2`;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

  const dashboardDir = join(pkgDir, 'dist', 'dashboard');
  const renames = new Map();
  for (const name of readdirSync(dashboardDir)) {
    const match = CHUNK_NAME.exec(name);
    if (match) renames.set(name, `${match[1]}${match[2]}b.js`);
  }
  if (renames.size === 0) throw new SetupError(`no hashed chunks found in ${dashboardDir}`);
  for (const [from, to] of renames) renameSync(join(dashboardDir, from), join(dashboardDir, to));
  const pattern = new RegExp([...renames.keys()].map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'public') walk(path);
      } else if (/\.(m?js)$/.test(entry.name)) {
        const text = readFileSync(path, 'utf8');
        const replaced = text.replace(pattern, (name) => renames.get(name));
        if (replaced !== text) writeFileSync(path, replaced);
      }
    }
  };
  walk(join(pkgDir, 'dist'));

  // A package tarball is a gzipped `package/` folder. tar packs it without
  // npm pack, which runs the package's prepare script (husky) even with
  // --ignore-scripts and fails on a runner without the dev dependencies.
  const tarballB = join(workDir, `overdeck-core-${pkg.version}.tgz`);
  const packed = await run('tar', ['-czf', tarballB, '-C', dir, 'package'], {});
  if (packed.code !== 0) throw new SetupError(`packing version B failed: ${packed.stderr}`);
  return { tarballB, versionA, versionB: pkg.version, chunks: renames.size };
}

function tail(path, lines = 40) {
  if (!path || !existsSync(path)) return '';
  return readFileSync(path, 'utf8').split('\n').slice(-lines).join('\n');
}

async function main() {
  const { tarball, workDir } = parseArgs(process.argv.slice(2));
  if (!existsSync(tarball)) throw new SetupError(`no tarball at ${tarball}`);
  if (existsSync(workDir) && readdirSync(workDir).length > 0) throw new SetupError(`${workDir} exists and is not empty`);
  for (const port of [...HOST_PORTS, CONTROL_PORT]) {
    if (await portInUse(port)) throw new SetupError(`port ${port} is in use; stop whatever listens there first`);
  }
  ownsPorts = true;
  mkdirSync(workDir, { recursive: true });

  const { tarballB, versionA, versionB, chunks } = await makeVersionB(tarball, workDir);
  pass(`version B ${versionB} packed with ${chunks} renamed chunks`);

  // 2. A from an npx-style folder, through serve.
  const home = join(workDir, 'home');
  mkdirSync(home, { recursive: true });
  const env = envFor(home);
  const installLog = join(workDir, 'install.log');
  const npxPrefix = join(workDir, 'npx', '_npx', 'smoke');
  const coreA = await npmInstall(npxPrefix, tarball, env, installLog);
  const serveLog = join(workDir, 'serve.log');
  const serveOut = openSync(serveLog, 'a');
  track(spawn(process.execPath, [join(coreA, 'dist', 'cli', 'index.js'), 'serve', '--no-open'], {
    env, cwd: home, detached: true, stdio: ['ignore', serveOut, serveOut],
  }));
  const first = await waitForHealth(API_PORT, (answer) => answer.status === 200 && answer.body?.status === 'ok', serveLog);
  if (!String(first.body.serverPath).includes(`${join('.overdeck', 'dashboard-copies')}`)) {
    throw new CheckFailed(`the dashboard runs from ${first.body.serverPath}, not from a dashboard copy`, serveLog);
  }
  if (first.body.version !== versionA) throw new CheckFailed(`health reports version ${first.body.version}, expected ${versionA}`, serveLog);
  const pid = first.body.pid;
  pass(`serve runs version ${versionA} from ${first.body.serverPath} (pid ${pid})`);

  // 3. B replaces the npx folder under the running dashboard.
  await npmInstall(npxPrefix, tarballB, env, installLog);
  const after = await health(API_PORT);
  if (after?.status !== 200 || after.body?.status !== 'ok' || after.body.pid !== pid) {
    throw new CheckFailed(`after the replace, health is ${JSON.stringify(after?.body ?? null).slice(0, 300)}; expected ok from pid ${pid}`, serveLog);
  }
  pass('after npm replaced the folder, health is ok from the same pid');
  const copyAnswers = await conversationRequests(API_PORT, home);
  writeFileSync(join(workDir, 'requests.log'), `copy-run dashboard:\n${copyAnswers.map(describe).join('\n')}\n`, { flag: 'a' });
  for (const answer of copyAnswers) {
    if (answer.status === 0 || answer.status >= 500) throw new CheckFailed(`a conversation request answered ${describe(answer)}`, serveLog);
  }
  if (readFileSync(serveLog, 'utf8').includes('ERR_MODULE_NOT_FOUND')) {
    throw new CheckFailed('the dashboard output contains ERR_MODULE_NOT_FOUND', serveLog);
  }
  pass('conversation create and summary-fork answer below 500 with no ERR_MODULE_NOT_FOUND');

  // 4. B's serve leaves the running dashboard alone.
  const coreB = coreA;
  const serveB = await run(process.execPath, [join(coreB, 'dist', 'cli', 'index.js'), 'serve', '--no-open'], { env, cwd: home });
  writeFileSync(join(workDir, 'serve-b.log'), `${serveB.stdout}\n${serveB.stderr}\n`);
  const versionLine = serveB.stderr.split('\n').filter((line) => line.includes('already running'));
  if (serveB.code !== 0 || versionLine.length !== 1 || !versionLine[0].includes(versionA) || !versionLine[0].includes(versionB)) {
    throw new CheckFailed(`B's serve exited ${serveB.code} with stderr: ${serveB.stderr.slice(0, 400)}`, join(workDir, 'serve-b.log'));
  }
  if ((await health(API_PORT))?.body?.pid !== pid) throw new CheckFailed('B\'s serve changed the running dashboard', serveLog);
  pass(`B's serve exits 0 and prints: ${versionLine[0]}`);

  // 5. B's restart moves the dashboard to B in another copy.
  const restart = await run(process.execPath, [join(coreB, 'dist', 'cli', 'index.js'), 'restart', '--now'], { env, cwd: home });
  writeFileSync(join(workDir, 'restart.log'), `${restart.stdout}\n${restart.stderr}\n`);
  const moved = await waitForHealth(API_PORT, (answer) => answer.status === 200 && answer.body?.version === versionB, join(workDir, 'restart.log'));
  if (moved.body.serverPath === first.body.serverPath || !String(moved.body.serverPath).includes('dashboard-copies')) {
    throw new CheckFailed(`after restart the dashboard runs from ${moved.body.serverPath}`, join(workDir, 'restart.log'));
  }
  pass(`restart --now moved the dashboard to ${versionB} at ${moved.body.serverPath}`);

  // 6. Control: started in place, then replaced.
  const controlHome = join(workDir, 'control-home');
  mkdirSync(controlHome, { recursive: true });
  const controlEnv = { ...envFor(controlHome), PORT: String(CONTROL_PORT) };
  const controlPrefix = join(workDir, 'npx-control', '_npx', 'control');
  const controlCore = await npmInstall(controlPrefix, tarball, controlEnv, installLog);
  const controlLog = join(workDir, 'control.log');
  const controlOut = openSync(controlLog, 'a');
  track(spawn(process.execPath, [join(controlCore, 'dist', 'dashboard', 'server.js')], {
    env: controlEnv, cwd: controlHome, detached: true, stdio: ['ignore', controlOut, controlOut],
  }));
  await waitForHealth(CONTROL_PORT, (answer) => answer.status === 200, controlLog);
  await npmInstall(controlPrefix, tarballB, controlEnv, installLog);
  const answers = await conversationRequests(CONTROL_PORT, controlHome);
  writeFileSync(join(workDir, 'requests.log'), `in-place control:\n${answers.map(describe).join('\n')}\n`, { flag: 'a' });
  const failures = answers.filter((answer) => answer.status >= 500);
  if (failures.length === 0) throw new CheckFailed(`the in-place control never answered 500: ${answers.map(describe).join(' | ')}`, controlLog);
  const untyped = failures.filter((answer) => answer.json?.code !== FILES_CHANGED_CODE);
  if (untyped.length > 0) throw new CheckFailed(`a 500 without code ${FILES_CHANGED_CODE}: ${untyped.map(describe).join(' | ')}`, controlLog);
  pass(`the in-place control answers ${failures.length} typed 500(s) with code ${FILES_CHANGED_CODE}`);

  return [pid, moved.body.pid];
}

let extraPids = [];
let exitCode = 0;
try {
  extraPids = await main();
  console.log('npx-replace-smoke: every check passed');
} catch (error) {
  if (error instanceof SetupError) {
    console.error(`npx-replace-smoke: setup error: ${error.message}`);
    exitCode = 2;
  } else if (error instanceof CheckFailed) {
    console.error(`FAIL ${error.message}`);
    const lines = tail(error.log);
    if (lines) console.error(`--- last 40 lines of ${error.log} ---\n${lines}`);
    exitCode = 1;
  } else {
    console.error(`npx-replace-smoke: ${error?.stack ?? error}`);
    exitCode = 1;
  }
} finally {
  const live = [];
  for (const port of ownsPorts ? [API_PORT, CONTROL_PORT] : []) {
    const answer = await health(port);
    if (typeof answer?.body?.pid === 'number') live.push(answer.body.pid);
  }
  stopStarted([...extraPids, ...live]);
}
process.exit(exitCode);
