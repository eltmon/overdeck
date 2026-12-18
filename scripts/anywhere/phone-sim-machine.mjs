#!/usr/bin/env node
// phone-sim-machine.mjs — the phone-app iOS Simulator test harness's isolated test machine
// (PAN-5043 WI-3): an Overdeck dashboard started from this branch's dist/, in its own HOME, that
// the Simulator phone pairs with and links to.
//
// Reaper-safe (D-6): always launched through a symlink (`<PHONE_SIM_DIR>/serve.js`), never
// `node dist/dashboard/server.js` directly — the host's orphan reaper
// (src/lib/cloister/orphan-dashboard-server-reaper.ts) kills any process whose command line
// contains that literal path.
//
// Requires `npm run build` first and port 3061 free. Run phone-sim-stack.mjs first, or alongside,
// so this machine's directory comes online; without it the machine still starts and only warns.
//
// Usage: node scripts/anywhere/phone-sim-machine.mjs [--fresh]
import { spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertResettable,
  MACHINE_ENVIRONMENT_ID,
  MACHINE_PORT,
  machineEnv,
  machineHomeFiles,
  phoneSimPaths,
  planMachineVersion,
  readMinPanVersion,
} from './phone-sim-lib.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const paths = phoneSimPaths(repo);
const fresh = process.argv.includes('--fresh');
const MACHINE_BASE = `http://127.0.0.1:${MACHINE_PORT}`;
const ENVIRONMENT_WAIT_MS = 90_000;
const DIRECTORY_ONLINE_WAIT_MS = 30_000;
const POLL_INTERVAL_MS = 500;

function portFree(port) {
  return new Promise((done) => {
    const probe = createNetServer();
    probe.once('error', () => done(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => done(true)));
  });
}

function resetDir(path) {
  assertResettable(path);
  rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { recursive: true });
}

function readRootVersion() {
  return JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version;
}

async function preflight() {
  const server = join(repo, 'dist', 'dashboard', 'server.js');
  if (!existsSync(server)) {
    console.error('missing dist; run npm run build');
    process.exit(1);
  }
  if (!(await portFree(MACHINE_PORT))) {
    console.error(`port ${MACHINE_PORT} is in use`);
    process.exit(1);
  }
  return server;
}

function planVersion(rootVersion) {
  const configText = readFileSync(join(repo, 'apps', 'mobile', 'src', 'shell', 'config.ts'), 'utf8');
  return planMachineVersion(rootVersion, readMinPanVersion(configText));
}

function prepareTarget(serverPath, plan) {
  let target = serverPath;
  if (plan.stamp) {
    resetDir(paths.app);
    cpSync(join(repo, 'dist'), join(paths.app, 'dist'), { recursive: true });
    const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
    pkg.version = plan.version;
    writeFileSync(join(paths.app, 'package.json'), JSON.stringify(pkg, null, 2));
    target = join(paths.app, 'dist', 'dashboard', 'server.js');
  }
  mkdirSync(paths.dir, { recursive: true });
  try {
    unlinkSync(paths.serveLink);
  } catch {
    // no existing link
  }
  symlinkSync(target, paths.serveLink);
  return target;
}

function prepareHome() {
  if (fresh) resetDir(paths.home);
  mkdirSync(paths.overdeckHome, { recursive: true });
  const files = machineHomeFiles(Date.now());
  const accountPath = join(paths.overdeckHome, 'account.json');
  writeFileSync(accountPath, files['account.json'], { mode: 0o600 });
  chmodSync(accountPath, 0o600);
  writeFileSync(join(paths.overdeckHome, 'config.yaml'), files['config.yaml']);
  const environmentIdPath = join(paths.overdeckHome, 'environment-id.json');
  if (!existsSync(environmentIdPath)) writeFileSync(environmentIdPath, files['environment-id.json']);
}

function spawnChild(target) {
  const logFd = openSync(paths.machineLog, 'a');
  const child = spawn(process.execPath, [paths.serveLink], {
    cwd: paths.home,
    env: machineEnv(process.env, paths),
    stdio: ['ignore', logFd, logFd],
  });
  writeFileSync(paths.machinePid, String(child.pid));
  return child;
}

function stopChildGraceful(child) {
  return new Promise((done) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      done();
    };
    child.once('exit', finish);
    child.kill('SIGTERM');
    setTimeout(() => {
      if (settled) return;
      child.kill('SIGKILL');
      finish();
    }, 5000);
  });
}

async function waitForEnvironment(child) {
  const deadline = Date.now() + ENVIRONMENT_WAIT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      console.error(`machine exited before boot; see ${paths.machineLog}`);
      process.exit(1);
    }
    try {
      const response = await fetch(`${MACHINE_BASE}/api/environment`);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  console.error(`machine did not answer within ${ENVIRONMENT_WAIT_MS / 1000}s; see ${paths.machineLog}`);
  process.exit(1);
}

async function waitForDirectoryOnline() {
  const deadline = Date.now() + DIRECTORY_ONLINE_WAIT_MS;
  while (Date.now() < deadline) {
    const text = existsSync(paths.machineLog) ? readFileSync(paths.machineLog, 'utf8') : '';
    if (text.includes('[anywhere] directory online')) return true;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  return false;
}

/** Implementation checkpoint: the isolated home must boot with no agents already listed. */
async function checkAgentsEmpty() {
  try {
    const token = readFileSync(join(paths.overdeckHome, 'internal-token'), 'utf8').trim();
    const response = await fetch(`${MACHINE_BASE}/api/agents`, { headers: { 'x-overdeck-internal-token': token } });
    if (!response.ok) return false;
    const agents = await response.json();
    return Array.isArray(agents) && agents.length === 0;
  } catch {
    return false;
  }
}

function appendTerminalFallback() {
  const configPath = join(paths.overdeckHome, 'config.yaml');
  const current = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  writeFileSync(configPath, `${current}terminal:\n  backend: tmux\n`);
}

async function main() {
  const rootVersion = readRootVersion();
  const serverPath = await preflight();
  const plan = planVersion(rootVersion);
  const target = prepareTarget(serverPath, plan);
  prepareHome();

  let child = spawnChild(target);
  await waitForEnvironment(child);

  const online = await waitForDirectoryOnline();
  if (!online) {
    console.warn(
      `warning: "[anywhere] directory online" not seen within ${DIRECTORY_ONLINE_WAIT_MS / 1000}s; is the stack running? (node scripts/anywhere/phone-sim-stack.mjs)`,
    );
  }

  if (!(await checkAgentsEmpty())) {
    console.log('terminal fallback: tmux');
    await stopChildGraceful(child);
    appendTerminalFallback();
    child = spawnChild(target);
    await waitForEnvironment(child);
    if (!(await checkAgentsEmpty())) {
      console.error(`the isolated home still lists agents or would not boot after the tmux terminal fallback; see ${paths.machineLog}`);
      process.exit(1);
    }
  }

  const version = plan.stamp ? plan.version : rootVersion;
  console.log(`MACHINE pid=${child.pid} port=${MACHINE_PORT} environment=${MACHINE_ENVIRONMENT_ID.slice(0, 8)} version=${version} log=${paths.machineLog}`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await stopChildGraceful(child);
    try {
      unlinkSync(paths.machinePid);
    } catch {
      // already gone
    }
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((error) => {
  console.error(error.stack ?? String(error));
  process.exit(1);
});
