#!/usr/bin/env node
// phone-sim-stack.mjs — the phone-app iOS Simulator test harness's stand-in for overdeck.ai
// (PAN-5043 WI-2): the real services/connect Worker in Miniflare, and a Node account stub HTTP
// server answering the phone's sign-in, token-exchange, sign-out and pairing routes (FR-1 to
// FR-6).
//
// Ports: by default each picks any free 127.0.0.1 port and prints the ones it chose (a shared dev
// box can have 8790/8791 held by something unrelated indefinitely). Pin one with
// `--directory-port <n>` / `--account-port <n>` or `PHONE_SIM_DIRECTORY_PORT` /
// `PHONE_SIM_ACCOUNT_PORT`; phone-sim-rig.sh and phone-sim-check.mjs read the resolved values back
// from `<PHONE_SIM_DIR>/ports.json`, so nothing else needs to be told the chosen ports by hand.
//
// Requires `bun install` in services/connect (wrangler bundles it). Run `phone-sim-machine.mjs`
// separately: the two are different processes so the directory can keep running while the test
// machine restarts (PAN-5043 D-1).
//
// `/pair` mints a fresh pair link from the running test machine on every request (D-4); before the
// machine answers, it serves 503 `test machine not running on 127.0.0.1:<machine port>`.
//
// Usage: node scripts/anywhere/phone-sim-stack.mjs [--directory-port <n>] [--account-port <n>]
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  accountRpcStubSource,
  assertResettable,
  buildPairLink,
  createAccountStub,
  MACHINE_PORT,
  phoneSimPaths,
  readPorts,
  resolvePort,
  writePorts,
} from './phone-sim-lib.mjs';

const execFileAsync = promisify(execFile);
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONNECT_DIR = resolve(repo, 'services', 'connect');
const paths = phoneSimPaths(repo);

function requestedPort(flag, envVar) {
  const index = process.argv.indexOf(flag);
  if (index !== -1 && process.argv[index + 1]) return Number(process.argv[index + 1]);
  if (process.env[envVar]) return Number(process.env[envVar]);
  return 0;
}

async function preflight() {
  const wrangler = join(CONNECT_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  if (!existsSync(wrangler)) {
    console.error(`missing ${wrangler}; run bun install`);
    process.exit(1);
  }
  return wrangler;
}

function resetDir(path) {
  assertResettable(path);
  rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { recursive: true });
}

async function bundleWorker(wrangler) {
  resetDir(paths.bundle);
  resetDir(paths.directoryState);
  await execFileAsync(process.execPath, [wrangler, 'deploy', '--dry-run', '--outdir', paths.bundle], {
    cwd: CONNECT_DIR,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    maxBuffer: 16 * 1024 * 1024,
  });
  return readFileSync(join(paths.bundle, 'index.js'), 'utf8');
}

async function startDirectory(bundle, directoryPort, accountPort, directoryBase) {
  const { Miniflare } = createRequire(join(CONNECT_DIR, 'package.json'))('miniflare');
  const mf = new Miniflare({
    host: '127.0.0.1',
    port: directoryPort,
    resourcePersistencePath: paths.directoryState,
    handleStructuredLogs: (entry) => {
      void appendFile(paths.workerLog, `${new Date().toISOString()} ${entry.message}\n`).catch(() => {});
    },
    workers: [
      {
        config: {
          name: 'overdeck-connect',
          compatibilityDate: '2026-09-01',
          manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents: bundle } } },
          env: {
            DIRECTORY: { type: 'durable-object', worker: 'overdeck-connect', exportName: 'AccountDirectory' },
            INSTALLS: { type: 'durable-object', worker: 'overdeck-connect', exportName: 'IntegrationInstall' },
            ACCOUNT: { type: 'worker', worker: 'account-stub', exportName: 'AccountRpc' },
            PUBLIC_BASE_URL: { type: 'text', value: directoryBase },
            STUN_URLS: { type: 'text', value: '' },
          },
          exports: {
            AccountDirectory: { type: 'durable-object', storage: 'sqlite' },
            IntegrationInstall: { type: 'durable-object', storage: 'sqlite' },
          },
        },
      },
      {
        config: {
          name: 'account-stub',
          compatibilityDate: '2026-09-01',
          manifest: { mainModule: 'stub.js', modules: { 'stub.js': { type: 'esm', contents: accountRpcStubSource() } } },
        },
      },
    ],
  });
  await mf.ready;
  return mf;
}

async function checkHealth(directoryBase) {
  const response = await fetch(`${directoryBase}/healthz`);
  const body = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = null;
  }
  if (!parsed?.ok) {
    console.error(`the directory /healthz answered ${body}`);
    process.exit(1);
  }
}

/** D-4: mint a fresh pair link from the running test machine, or null while it does not answer. */
async function pairLink() {
  const machinePort = readPorts(paths).machinePort ?? MACHINE_PORT;
  const machineBase = `http://127.0.0.1:${machinePort}`;
  let token;
  try {
    token = readFileSync(join(paths.overdeckHome, 'internal-token'), 'utf8').trim();
  } catch {
    return null;
  }
  try {
    const credentialResponse = await fetch(`${machineBase}/api/pairing/credentials`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-overdeck-internal-token': token },
      body: '{}',
      signal: AbortSignal.timeout(1000),
    });
    if (!credentialResponse.ok) return null;
    const { credential, expiresAt } = await credentialResponse.json();
    const environmentResponse = await fetch(`${machineBase}/api/environment`, { signal: AbortSignal.timeout(1000) });
    if (!environmentResponse.ok) return null;
    const { environmentId, machineKey } = await environmentResponse.json();
    const link = buildPairLink({ environmentId, machineKeyHex: machineKey, code: credential });
    console.log(`pair link minted (expires ${expiresAt})`);
    return link;
  } catch {
    return null;
  }
}

function startAccountStub(accountPort) {
  const stub = createAccountStub({ pairLink, machinePort: readPorts(paths).machinePort ?? MACHINE_PORT });
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const answer = await stub.answer({ method: req.method, url: req.url, body });
      res.writeHead(answer.status, answer.headers);
      res.end(answer.body);
      const path = (req.url ?? '').split('?')[0];
      const line = `${new Date().toISOString()} account ${req.method} ${path} -> ${answer.status}`;
      console.log(line);
      void appendFile(paths.stackLog, `${line}\n`).catch(() => {});
    });
  });
  return new Promise((done) => {
    server.listen(accountPort, '127.0.0.1', () => done(server));
  });
}

async function main() {
  mkdirSync(paths.dir, { recursive: true });
  const wrangler = await preflight();
  const directoryPort = await resolvePort(requestedPort('--directory-port', 'PHONE_SIM_DIRECTORY_PORT'));
  const accountPort = await resolvePort(requestedPort('--account-port', 'PHONE_SIM_ACCOUNT_PORT'));
  const directoryBase = `http://127.0.0.1:${directoryPort}`;
  writePorts(paths, { directoryPort, accountPort });

  const bundle = await bundleWorker(wrangler);
  const mf = await startDirectory(bundle, directoryPort, accountPort, directoryBase);
  await checkHealth(directoryBase);
  const accountServer = await startAccountStub(accountPort);

  console.log(`STACK directory=${directoryBase} account=http://127.0.0.1:${accountPort} logs=${paths.stackLog},${paths.workerLog}`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await new Promise((done) => accountServer.close(done));
    await mf.dispose();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((error) => {
  console.error(error.stack ?? String(error));
  process.exit(1);
});
