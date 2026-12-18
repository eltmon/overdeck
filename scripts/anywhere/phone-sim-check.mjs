#!/usr/bin/env node
// phone-sim-check.mjs — host-only self-check of the phone-app iOS Simulator test harness's
// stand-in for overdeck.ai (PAN-5043 WI-4). Probes a running phone-sim-stack.mjs exactly as the
// phone app and the directory protocol do: /auth/start, /oauth/token, and a directory socket
// offering the phone's bearer subprotocol. When phone-sim-machine.mjs also answers, it checks
// that machine online in the welcome-client frame and mints a pair link from /pair.
//
// Never prints a full token or pairing code (NFR-2): every id is cut to 8 characters.
//
// Ports: read back from `<PHONE_SIM_DIR>/ports.json`, which phone-sim-stack.mjs and
// phone-sim-machine.mjs write with whatever they actually bound (each defaults to any free
// 127.0.0.1 port, never a fixed one a shared dev box might hold indefinitely).
//
// Usage: node scripts/anywhere/phone-sim-check.mjs
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parsePhonePairLink } from '@overdeck/contracts';

import { ACCOUNT_PORT, DIRECTORY_PORT, MACHINE_ENVIRONMENT_ID, MACHINE_PORT, NATIVE_REDIRECT, phoneSimPaths, readPorts } from './phone-sim-lib.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const paths = phoneSimPaths(repo);
const ports = readPorts(paths);
const DIRECTORY_BASE = `http://127.0.0.1:${ports.directoryPort ?? DIRECTORY_PORT}`;
const ACCOUNT_BASE = `http://127.0.0.1:${ports.accountPort ?? ACCOUNT_PORT}`;
const MACHINE_BASE = `http://127.0.0.1:${ports.machinePort ?? MACHINE_PORT}`;
const CHECK_CLIENT_ID = '50430000-0000-4000-8000-00000000c0de';
const HELLO_TIMEOUT_MS = 10_000;

function cut(value) {
  return String(value).slice(0, 8);
}

async function runStep(name, fn) {
  try {
    const result = await fn();
    console.log(`ok ${name}: ${result.detail}`);
    return result;
  } catch (error) {
    console.error(`FAILED at ${name}: ${error.message}`);
    process.exit(1);
  }
}

function base64url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return Buffer.from(binary, 'binary').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function s256Challenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

async function checkHealthz() {
  const response = await fetch(`${DIRECTORY_BASE}/healthz`);
  const body = await response.json();
  if (!body.ok) throw new Error(`healthz answered ${JSON.stringify(body)}`);
  return { detail: 'ok:true' };
}

async function checkAuthStart() {
  const state = randomBytes(8).toString('hex');
  const verifier = base64url(randomBytes(32));
  const challenge = await s256Challenge(verifier);
  const params = new URLSearchParams({
    redirect_uri: NATIVE_REDIRECT,
    state,
    code_challenge: challenge,
    environment_id: CHECK_CLIENT_ID,
  });
  const response = await fetch(`${ACCOUNT_BASE}/auth/start?${params.toString()}`, { redirect: 'manual' });
  if (response.status !== 302) throw new Error(`status ${response.status}`);
  const expected = `${NATIVE_REDIRECT}?code=stub&state=${state}`;
  const location = response.headers.get('location');
  if (location !== expected) throw new Error(`Location was ${location}`);
  return { detail: `302 code=stub state=${cut(state)}`, verifier, state };
}

async function checkToken(verifier) {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: 'stub',
    code_verifier: verifier,
    redirect_uri: NATIVE_REDIRECT,
  });
  const response = await fetch(`${ACCOUNT_BASE}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  if (response.status !== 200) throw new Error(`status ${response.status}`);
  const body = await response.json();
  if (!/^odd_[0-9a-f]{64}$/.test(body.access_token ?? '')) throw new Error('access_token did not match odd_<64 hex>');
  return { detail: `access_token=${cut(body.access_token)}…`, token: body.access_token };
}

async function checkHelloClient(token) {
  const { WebSocket } = createRequire(resolve(repo, 'package.json'))('ws');
  const protocol = `overdeck.bearer.${token}`;
  return new Promise((done, fail) => {
    const ws = new WebSocket(`${DIRECTORY_BASE.replace(/^http/, 'ws')}/v1/directory`, [protocol]);
    const timer = setTimeout(() => {
      ws.terminate();
      fail(new Error(`no welcome-client within ${HELLO_TIMEOUT_MS / 1000} s`));
    }, HELLO_TIMEOUT_MS);
    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          type: 'hello-client',
          protocol: 1,
          clientId: CHECK_CLIENT_ID,
          label: 'phone-sim-check',
          publicKeyHex: randomBytes(32).toString('hex'),
          appVersion: '0.0.0',
          platform: 'ios',
        }),
      );
    });
    ws.on('message', (data) => {
      const frame = JSON.parse(String(data));
      if (frame.type !== 'welcome-client') return;
      clearTimeout(timer);
      ws.close();
      done({ detail: `welcome-client machines=${frame.machines.length}`, machines: frame.machines });
    });
    ws.on('error', (error) => {
      clearTimeout(timer);
      fail(error);
    });
  });
}

async function checkMachine(machines) {
  let environmentResponse;
  try {
    environmentResponse = await fetch(`${MACHINE_BASE}/api/environment`, { signal: AbortSignal.timeout(2000) });
  } catch {
    environmentResponse = null;
  }
  if (!environmentResponse?.ok) {
    console.log('skip machine: test machine not running');
    return;
  }
  const online = machines.some((machine) => machine.environmentId === MACHINE_ENVIRONMENT_ID && machine.online);
  if (!online) throw new Error(`welcome-client did not list ${cut(MACHINE_ENVIRONMENT_ID)} online`);

  const pairResponse = await fetch(`${ACCOUNT_BASE}/pair`, { redirect: 'manual' });
  if (pairResponse.status !== 302) throw new Error(`/pair answered ${pairResponse.status}`);
  const location = pairResponse.headers.get('location') ?? '';
  const parsed = parsePhonePairLink(location);
  if (!parsed || parsed.environmentId !== MACHINE_ENVIRONMENT_ID) throw new Error(`/pair Location was ${location}`);
  console.log(`ok machine: online, pair code=${cut(parsed.code)}…`);
}

async function main() {
  await runStep('healthz', checkHealthz);
  const { verifier } = await runStep('auth-start', checkAuthStart);
  const { token } = await runStep('token', () => checkToken(verifier));
  const { machines } = await runStep('hello-client', () => checkHelloClient(token));
  try {
    await checkMachine(machines);
  } catch (error) {
    console.error(`FAILED at machine: ${error.message}`);
    process.exit(1);
  }
  console.log('OK: phone-sim stand-in answers like overdeck.ai');
}

main().catch((error) => {
  console.error(`FAILED: ${error.stack ?? String(error)}`);
  process.exit(1);
});
