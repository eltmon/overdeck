// phone-sim-lib.mjs — constants and pure helpers for the phone-app iOS Simulator test harness
// (PAN-5043 WI-1). No top-level side effects, Node built-ins only.
//
// This module is the one place that knows the stand-in's ports, ids and token format. The other
// phone-sim-*.mjs scripts (stack, machine, check) import it; none of them re-derive a constant or
// a format rule defined here.
//
// `verifyPhoneToken` is embedded into the Miniflare AccountRpc Worker by `accountRpcStubSource()`
// (via `Function.prototype.toString()`), so it must stand alone: no reference to any name outside
// its own body, and only `crypto.subtle`/`TextEncoder` (both available in Workers and in Node).
//
// Ports are resolved at runtime, never pinned to one host-wide value: a shared dev box can have
// any of 8790/8791/3061 held by something unrelated indefinitely (PAN-5043 follow-up). The
// constants below are defaults for the pure helpers below (so existing callers that pass no port
// keep their old behavior); phone-sim-stack.mjs, phone-sim-machine.mjs and phone-sim-check.mjs
// resolve their real ports with `resolvePort()` and hand them down explicitly. A script's own
// default is `0` (pick any free port), not these constants — `resolvePort(0)` picks one; an
// explicit `--port`/env override, including one of these values, is still honored.
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

export const DIRECTORY_PORT = 8790;
export const ACCOUNT_PORT = 8791;
export const MACHINE_PORT = 3061;
export const MACHINE_ENVIRONMENT_ID = '50430000-0000-4000-8000-000000005043';
export const MACHINE_LABEL = 'phone-sim';
export const MACHINE_TOKEN = `odd_${'a'.repeat(63)}1`;
export const MACHINE_DEVICE_ID = 'd-machine';
export const NATIVE_REDIRECT = 'ai.overdeck.app:/oauth/callback';
export const TESTER_USER_ID = 'u-phone-sim';

const ENVIRONMENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Paths the harness reads and writes, all under one directory so cleanup is one rmSync. */
export function phoneSimPaths(repo, env = process.env) {
  const dir = env.PHONE_SIM_DIR ?? join(repo, '.tmp', 'phone-sim');
  const home = join(dir, 'home');
  return {
    dir,
    home,
    overdeckHome: join(home, '.overdeck'),
    machineLog: join(dir, 'machine.log'),
    machinePid: join(dir, 'machine.pid'),
    serveLink: join(dir, 'serve.js'),
    app: join(dir, 'app'),
    bundle: join(dir, 'bundle'),
    directoryState: join(dir, 'directory-state'),
    workerLog: join(dir, 'worker.log'),
    stackLog: join(dir, 'stack.log'),
    steps: join(dir, 'steps'),
    stepsLog: join(dir, 'steps.log'),
  };
}

/** Throws unless `path` is one of the harness's own directories. Call before any recursive delete. */
export function assertResettable(path) {
  if (!/\/phone-sim\/(home|directory-state|bundle|app)$/.test(path)) {
    throw new Error(`refusing to reset ${path}`);
  }
}

/**
 * Binds `127.0.0.1:<requested>` momentarily to confirm it is free, or `127.0.0.1:0` (`requested`
 * falsy) to have the OS pick any free port; resolves the bound port either way. Rejects with
 * `port <requested> is in use` when an explicit request is already taken.
 */
export function resolvePort(requested) {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', (error) => {
      if (requested && error.code === 'EADDRINUSE') fail(new Error(`port ${requested} is in use`));
      else fail(error);
    });
    server.listen(requested || 0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

/** Where the stand-in's resolved ports are shared between its separate processes. */
export function portsFilePath(paths) {
  return join(paths.dir, 'ports.json');
}

/** The ports earlier phone-sim-*.mjs processes resolved and wrote, or `{}` before any have. */
export function readPorts(paths) {
  try {
    return JSON.parse(readFileSync(portsFilePath(paths), 'utf8'));
  } catch {
    return {};
  }
}

/** Merges `ports` into the shared ports file (a process's own keys only; never clears another's). */
export function writePorts(paths, ports) {
  writeFileSync(portsFilePath(paths), JSON.stringify({ ...readPorts(paths), ...ports }, null, 2));
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/** A phone token for `clientId` (a lowercase UUID v4): `odd_` + its hex (32) + a bound digest (32). */
export async function phoneTokenFor(clientId) {
  const idHex = clientId.replace(/-/g, '');
  const digest = await sha256Hex(`phone-sim:${idHex}`);
  return `odd_${idHex}${digest.slice(0, 32)}`;
}

/**
 * The inverse of `phoneTokenFor`: `{ environmentId, deviceId }` for a token this module minted,
 * `null` for anything else (a tampered token, `MACHINE_TOKEN`, or garbage). Self-contained: no
 * reference to any name outside this function body.
 */
export async function verifyPhoneToken(token) {
  const match = /^odd_([0-9a-f]{32})([0-9a-f]{32})$/.exec(token);
  if (!match) return null;
  const [, idHex, bound] = match;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`phone-sim:${idHex}`));
  const expected = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
  if (expected !== bound) return null;
  const environmentId = [idHex.slice(0, 8), idHex.slice(8, 12), idHex.slice(12, 16), idHex.slice(16, 20), idHex.slice(20, 32)].join(
    '-',
  );
  return { environmentId, deviceId: `d-phone-${idHex.slice(0, 8)}` };
}

/** The Worker module text for the Miniflare `ACCOUNT` binding, embedding `verifyPhoneToken` itself. */
export function accountRpcStubSource() {
  return `import { WorkerEntrypoint } from 'cloudflare:workers';
const MACHINE_TOKEN = ${JSON.stringify(MACHINE_TOKEN)};
const MACHINE_ENVIRONMENT_ID = ${JSON.stringify(MACHINE_ENVIRONMENT_ID)};
const verifyPhoneToken = ${verifyPhoneToken.toString()};
export class AccountRpc extends WorkerEntrypoint {
  async verifyDevice(token) {
    const tester = { userId: ${JSON.stringify(TESTER_USER_ID)}, githubId: 1, entitlement: { plan: 'tester', maxDevices: null } };
    if (token === MACHINE_TOKEN) return { ok: true, ...tester, deviceId: 'd-machine', environmentId: MACHINE_ENVIRONMENT_ID };
    const phone = await verifyPhoneToken(token);
    return phone ? { ok: true, ...tester, ...phone } : { ok: false, error: 'invalid_token' };
  }
}
export default { fetch() { return new Response('phone-sim account stub'); } };
`;
}

function base64url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function s256Challenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

/**
 * The Node HTTP account stub's routing: `{ answer(request) }`, `request = { method, url, body }`
 * (`url` is path + query, `body` a string), `answer` resolves to `{ status, headers, body }`.
 * `pairLink()` resolves to a pair-link string or `null`. `machinePort` names the port the 503
 * message blames when `pairLink()` resolves `null` (the caller's actual resolved machine port;
 * defaults to the historical `MACHINE_PORT` for a caller that never resolved one).
 */
export function createAccountStub({ pairLink, machinePort = MACHINE_PORT }) {
  const challenges = new Map();

  const json = (status, value) => ({
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  });

  return {
    async answer(request) {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (request.method === 'GET' && url.pathname === '/auth/start') {
        const state = url.searchParams.get('state');
        const redirectUri = url.searchParams.get('redirect_uri');
        const codeChallenge = url.searchParams.get('code_challenge');
        const environmentId = url.searchParams.get('environment_id');
        if (
          state === null ||
          redirectUri !== NATIVE_REDIRECT ||
          codeChallenge === null ||
          environmentId === null ||
          !ENVIRONMENT_ID_RE.test(environmentId)
        ) {
          return json(400, { error: 'invalid_request' });
        }
        challenges.set(codeChallenge, environmentId);
        return {
          status: 302,
          headers: { location: `${redirectUri}?code=stub&state=${state}` },
          body: '',
        };
      }
      if (request.method === 'POST' && url.pathname === '/oauth/token') {
        const form = new URLSearchParams(request.body ?? '');
        const grantType = form.get('grant_type');
        const code = form.get('code');
        const verifier = form.get('code_verifier');
        if (grantType !== 'authorization_code' || code !== 'stub' || verifier === null) {
          return json(400, { error: 'invalid_grant' });
        }
        const challenge = await s256Challenge(verifier);
        const environmentId = challenges.get(challenge);
        if (environmentId === undefined) {
          return json(400, { error: 'invalid_grant' });
        }
        challenges.delete(challenge);
        const accessToken = await phoneTokenFor(environmentId);
        return json(200, { access_token: accessToken, device_id: `d-phone-${environmentId.slice(0, 8)}`, label: MACHINE_LABEL });
      }
      if (request.method === 'DELETE' && url.pathname.startsWith('/v1/devices/')) {
        return { status: 204, headers: {}, body: '' };
      }
      if (request.method === 'GET' && url.pathname === '/pair') {
        const link = await pairLink();
        if (link === null) {
          return { status: 503, headers: { 'content-type': 'text/plain' }, body: `test machine not running on 127.0.0.1:${machinePort}` };
        }
        return { status: 302, headers: { location: link }, body: '' };
      }
      return json(404, { error: 'not_found' });
    },
  };
}

/** The same string `buildPhonePairLink` (`packages/contracts/src/phone-pairing.ts`) builds. */
export function buildPairLink({ environmentId, machineKeyHex, code }) {
  return `ai.overdeck.app:/pair#v=1&e=${environmentId}&k=${machineKeyHex}&c=${code}`;
}

/** -1, 0 or 1 comparing two `x.y.z` version strings numerically, segment by segment. */
export function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/** `MIN_PAN_VERSION` out of `apps/mobile/src/shell/config.ts`'s text. */
export function readMinPanVersion(configText) {
  const match = /MIN_PAN_VERSION = '(\d+\.\d+\.\d+)'/.exec(configText);
  if (!match) throw new Error('MIN_PAN_VERSION not found in config text');
  return match[1];
}

/** Whether the test machine needs its `dist/` stamped down to `minVersion` (D-5). */
export function planMachineVersion(repoVersion, minVersion) {
  if (compareVersions(repoVersion, minVersion) < 0) return { stamp: true, version: minVersion };
  return { stamp: false };
}

const DROPPED_ENV_KEYS = ['OVERDECK_INTERNAL_TOKEN', 'OVERDECK_AGENT_ID', 'OVERDECK_DASHBOARD_SPAWNED_BY', 'DASHBOARD_URL', 'HOST'];

/**
 * An isolated environment for the test machine: `baseEnv` minus the agent/dashboard keys, plus
 * the harness's own. `machinePort` is the caller's actual resolved machine port (defaults to the
 * historical `MACHINE_PORT`).
 */
export function machineEnv(baseEnv, paths, machinePort = MACHINE_PORT) {
  const env = { ...baseEnv };
  for (const key of DROPPED_ENV_KEYS) delete env[key];
  env.HOME = paths.home;
  env.OVERDECK_HOME = paths.overdeckHome;
  env.API_PORT = String(machinePort);
  env.PORT = String(machinePort);
  env.OVERDECK_DASHBOARD_URL = `http://127.0.0.1:${machinePort}`;
  env.DASHBOARD_URL = `http://127.0.0.1:${machinePort}`;
  env.OVERDECK_DISABLE_DEACON = '1';
  env.OVERDECK_ANYWHERE_SUPERVISOR = '1';
  env.OVERDECK_ANYWHERE_DEBUG = '1';
  env.OVERDECK_NO_RESUME = '1';
  env.OVERDECK_TELEMETRY = '0';
  return env;
}

/**
 * The test home's three files, keyed by their file name under `.overdeck/`. `ports` carries the
 * caller's actual resolved `accountPort`/`directoryPort` (each defaults to its historical
 * constant).
 */
export function machineHomeFiles(now, ports = {}) {
  const { accountPort = ACCOUNT_PORT, directoryPort = DIRECTORY_PORT } = ports;
  const createdAt = new Date(now).toISOString();
  return {
    'environment-id.json': JSON.stringify(
      { v: 1, environmentId: MACHINE_ENVIRONMENT_ID, label: MACHINE_LABEL, createdAt },
      null,
      2,
    ),
    'account.json': JSON.stringify(
      {
        v: 1,
        baseUrl: `http://127.0.0.1:${accountPort}`,
        accessToken: MACHINE_TOKEN,
        deviceId: MACHINE_DEVICE_ID,
        label: MACHINE_LABEL,
        githubLogin: MACHINE_LABEL,
        githubId: 1,
        signedInAt: createdAt,
      },
      null,
      2,
    ),
    'config.yaml': `anywhere:\n  directory_url: http://127.0.0.1:${directoryPort}\n`,
  };
}
