#!/usr/bin/env node
// phone-sim-machine.mjs — the phone-app iOS Simulator test harness's isolated test machine
// (PAN-5043 WI-3): an Overdeck dashboard started from this branch's dist/, in its own HOME, that
// the Simulator phone pairs with and links to.
//
// Reaper-safe (D-6): always launched through a symlink (`<PHONE_SIM_DIR>/serve.js`), never
// `node dist/dashboard/server.js` directly — before PAN-7008 the host's orphan reaper
// (src/lib/cloister/orphan-dashboard-server-reaper.ts) killed any process with that command
// line; it now takes only servers with its own OVERDECK_HOME and API port.
//
// Requires `npm run build` first. By default it picks any free 127.0.0.1 port and prints the one
// it chose (a shared dev box can have port 3061 held by something unrelated indefinitely); pin
// one with `--port <n>` or `PHONE_SIM_MACHINE_PORT`. Run phone-sim-stack.mjs first, or alongside,
// so this machine's directory comes online; without it the machine still starts and only warns.
//
// Usage: node scripts/anywhere/phone-sim-machine.mjs [--fresh] [--port <n>]
import { spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ACCOUNT_PORT,
  assertResettable,
  DIRECTORY_PORT,
  MACHINE_ENVIRONMENT_ID,
  machineEnv,
  machineHomeFiles,
  phoneSimPaths,
  planMachineVersion,
  readMinPanVersion,
  readPorts,
  resolvePort,
  writePorts,
} from './phone-sim-lib.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const paths = phoneSimPaths(repo);
const fresh = process.argv.includes('--fresh');
const ENVIRONMENT_WAIT_MS = 90_000;
const DIRECTORY_ONLINE_WAIT_MS = 30_000;
const POLL_INTERVAL_MS = 500;

function requestedPort() {
  const index = process.argv.indexOf('--port');
  if (index !== -1 && process.argv[index + 1]) return Number(process.argv[index + 1]);
  if (process.env.PHONE_SIM_MACHINE_PORT) return Number(process.env.PHONE_SIM_MACHINE_PORT);
  return 0;
}

function resetDir(path) {
  assertResettable(path);
  rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { recursive: true });
}

function readRootVersion() {
  return JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version;
}

function preflight() {
  const server = join(repo, 'dist', 'dashboard', 'server.js');
  if (!existsSync(server)) {
    console.error('missing dist; run npm run build');
    process.exit(1);
  }
  return server;
}

function planVersion(rootVersion) {
  const configText = readFileSync(join(repo, 'apps', 'mobile', 'src', 'shell', 'config.ts'), 'utf8');
  return planMachineVersion(rootVersion, readMinPanVersion(configText));
}

function prepareTarget(serverPath, plan, rootVersion) {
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
  console.log(`version ${plan.stamp ? plan.version : rootVersion} (${plan.stamp ? 'stamped' : 'as built'})`);
  return target;
}

function prepareHome() {
  if (fresh) resetDir(paths.home);
  mkdirSync(paths.overdeckHome, { recursive: true });
  const { directoryPort = DIRECTORY_PORT, accountPort = ACCOUNT_PORT } = readPorts(paths);
  const files = machineHomeFiles(Date.now(), { directoryPort, accountPort });
  const accountPath = join(paths.overdeckHome, 'account.json');
  writeFileSync(accountPath, files['account.json'], { mode: 0o600 });
  chmodSync(accountPath, 0o600);
  writeFileSync(join(paths.overdeckHome, 'config.yaml'), files['config.yaml']);
  const environmentIdPath = join(paths.overdeckHome, 'environment-id.json');
  if (!existsSync(environmentIdPath)) writeFileSync(environmentIdPath, files['environment-id.json']);
}

function spawnChild(target, machinePort) {
  const logFd = openSync(paths.machineLog, 'a');
  const child = spawn(process.execPath, [paths.serveLink], {
    cwd: paths.home,
    env: machineEnv(process.env, paths, machinePort),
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

async function waitForEnvironment(child, machineBase) {
  const deadline = Date.now() + ENVIRONMENT_WAIT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      console.error(`machine exited before boot; see ${paths.machineLog}`);
      process.exit(1);
    }
    try {
      const response = await fetch(`${machineBase}/api/environment`);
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
async function checkAgentsEmpty(machineBase) {
  try {
    const token = readFileSync(join(paths.overdeckHome, 'internal-token'), 'utf8').trim();
    const response = await fetch(`${machineBase}/api/agents`, { headers: { 'x-overdeck-internal-token': token } });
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
  mkdirSync(paths.dir, { recursive: true });
  const rootVersion = readRootVersion();
  const serverPath = preflight();
  const machinePort = await resolvePort(requestedPort());
  writePorts(paths, { machinePort });
  const machineBase = `http://127.0.0.1:${machinePort}`;
  const plan = planVersion(rootVersion);
  const target = prepareTarget(serverPath, plan, rootVersion);
  prepareHome();

  let child = spawnChild(target, machinePort);
  await waitForEnvironment(child, machineBase);

  const online = await waitForDirectoryOnline();
  if (!online) {
    console.warn(
      `warning: "[anywhere] directory online" not seen within ${DIRECTORY_ONLINE_WAIT_MS / 1000}s; is the stack running? (node scripts/anywhere/phone-sim-stack.mjs)`,
    );
  }

  if (!(await checkAgentsEmpty(machineBase))) {
    console.log('terminal fallback: tmux');
    await stopChildGraceful(child);
    appendTerminalFallback();
    child = spawnChild(target, machinePort);
    await waitForEnvironment(child, machineBase);
    if (!(await checkAgentsEmpty(machineBase))) {
      console.error(`the isolated home still lists agents or would not boot after the tmux terminal fallback; see ${paths.machineLog}`);
      process.exit(1);
    }
  }

  const version = plan.stamp ? plan.version : rootVersion;
  console.log(`MACHINE pid=${child.pid} port=${machinePort} environment=${MACHINE_ENVIRONMENT_ID.slice(0, 8)} version=${version} log=${paths.machineLog}`);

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
