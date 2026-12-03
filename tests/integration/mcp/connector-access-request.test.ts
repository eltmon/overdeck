/**
 * PAN-5799 WI-8: the stringless `connect` end to end against the real machine side (PAN-5686).
 *
 * The connector runs `runConnectorConnect` with no pairing string. Its RTC dialer is an in-memory
 * duplex pair into the real channel listener (`acceptRawChannel(…, { viaDirectory: true })`), so
 * every run opens a real connector-request channel (Noise XX with commit-then-reveal and a SAS)
 * and posts to the real `handleConnectorAccessRequest`, which keeps the real access-request store
 * and mints a real `connector` token after `decideConnectorAccessRequest(id, 'approve')`. The
 * verify step opens a real link channel pinned by that token's key. Only overdeck.ai (the account
 * fetch and the directory) is faked.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';

import type { DirectoryWebClient } from '@overdeck/anywhere-channel/web';
import type { DirectoryMachine } from '@overdeck/contracts';
import { HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn() }));

import { _resetChannelListenerForTests, acceptRawChannel, installChannelListener } from '../../../src/dashboard/server/channel-listener.js';
import { channelOfIncoming } from '../../../src/dashboard/server/channel-peer.js';
import {
  _resetConnectorAccessRequestsForTests,
  canAdmitConnectorRequest,
  decideConnectorAccessRequest,
  listPendingConnectorAccessRequests,
} from '../../../src/dashboard/server/connector-access-requests.js';
import { handleConnectorAccessRequest } from '../../../src/dashboard/server/routes/connector-access-requests.js';
import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, findActiveChannelTokenByKey } from '../../../src/lib/access-tokens.js';
import { openChannel, setRtcDialer } from '../../../src/lib/anywhere/channel/open.js';
import { _resetLinkClientForTests } from '../../../src/lib/anywhere/link-client.js';
import { ensureMachineKey, type MachineKeyPair, publicKeyHex } from '../../../src/lib/anywhere/machine-key.js';
import type { ConnectorIo } from '../../../src/lib/mcp/connector/account.js';
import { type ConnectDeps, runConnectorConnect } from '../../../src/lib/mcp/connector/connect.js';
import { CONNECT_STATUS_PREFIX, type ConnectStatus } from '../../../src/lib/mcp/connector/connect-output.js';
import type { ConnectorRtc } from '../../../src/lib/mcp/connector/dial.js';
import { readPairing, readPendingRequest } from '../../../src/lib/mcp/connector/home.js';

const ENV = '0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9';
const ACCOUNT_URL = 'https://account.example';
const DEVICE_TOKEN = `odd_${'1'.repeat(64)}`;

const originalOverdeckHome = process.env.OVERDECK_HOME;
let root: string;
let connectorHome: string;
let server: http.Server;
let serverKey: MachineKeyPair;
let io: ConnectorIo & { lines: string[] };
const closers: Array<() => void> = [];

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** overdeck.ai's account service: one device code, an approved token with no target, one user. */
const accountFetch = (async (input: string | URL | Request) => {
  const url = String(input);
  if (url.endsWith('/oauth/device/code')) {
    return json(200, {
      device_code: 'oddc_1',
      user_code: 'CODE0001',
      verification_uri: `${ACCOUNT_URL}/activate`,
      verification_uri_complete: `${ACCOUNT_URL}/activate?user_code=CODE0001`,
      expires_in: 900,
      interval: 5,
    });
  }
  if (url.endsWith('/oauth/token')) return json(200, { access_token: DEVICE_TOKEN, token_type: 'Bearer', device_id: 'dev-1', label: 'bot box' });
  if (url.endsWith('/v1/me')) {
    return json(200, { userId: 'u', githubId: 7, githubLogin: 'octo', deviceId: 'dev-1', access: { status: 'active', expiresAt: null } });
  }
  throw new Error(`unexpected ${url}`);
}) as typeof fetch;

function machine(): DirectoryMachine {
  return {
    environmentId: ENV,
    label: 'studio',
    publicKeyHex: publicKeyHex(serverKey),
    fingerprint: 'abab-abab-abab-abab-abab',
    online: true,
    lastSeenAt: '2026-12-02T00:00:00.000Z',
    serverVersion: '0.92.2',
    endpoints: [],
  };
}

function connectDeps(): ConnectDeps {
  return {
    createDirectory: () =>
      ({
        state: 'off',
        refusal: null,
        machines: [machine()],
        relayAllowed: true,
        async start(this: { state: string }) {
          this.state = 'online';
        },
        stop: () => undefined,
        send: () => undefined,
        onStateChange: () => () => undefined,
      }) as unknown as DirectoryWebClient,
    // The in-memory directory route: every dial is one duplex pair into the real channel listener.
    createRtc: () =>
      ({
        dialer: async () => {
          const [a, b] = duplexPair();
          a.once('close', () => b.destroy());
          b.once('close', () => a.destroy());
          closers.push(() => a.destroy());
          void acceptRawChannel(a, { viaDirectory: true });
          return b;
        },
        relayRefusal: () => null,
        stop: () => undefined,
        transport: { close: () => undefined },
      }) as unknown as ConnectorRtc,
    openPairingChannel: openChannel,
    now: () => new Date(),
    fetch: accountFetch,
  };
}

const run = (): Promise<number> =>
  runConnectorConnect(
    { name: 'grok-bot', platform: 'grok-bot', waitSeconds: 120, accountUrl: ACCOUNT_URL, home: connectorHome, env: {}, appVersion: '0.92.2' },
    io,
    connectDeps(),
  );

function lastStatus(): ConnectStatus {
  const last = io.lines.at(-1) ?? '';
  expect(last.startsWith(CONNECT_STATUS_PREFIX)).toBe(true);
  return JSON.parse(last.slice(CONNECT_STATUS_PREFIX.length)) as ConnectStatus;
}

/** Run 2: the sign-in poll waits one interval, so fake that wait; everything after it is real I/O. */
async function runWithSignInPoll(): Promise<number> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    const result = run();
    while (vi.getTimerCount() === 0) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(5_000);
    return await result;
  } finally {
    vi.useRealTimers();
  }
}

/** Runs 1 and 2: authorize, then the first access request. */
async function signInAndAsk(): Promise<void> {
  expect(await run()).toBe(3);
  expect(lastStatus()).toMatchObject({ status: 'authorize', url: `${ACCOUNT_URL}/activate?user_code=CODE0001` });
  expect(await runWithSignInPoll()).toBe(4);
  const pending = listPendingConnectorAccessRequests();
  expect(pending).toHaveLength(1);
  const status = lastStatus();
  expect(status).toMatchObject({ status: 'retry', code: 'machine-approval-pending' });
  expect(status.status === 'retry' && status.detail).toContain(pending[0]!.code);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pan-5799-access-request-'));
  process.env.OVERDECK_HOME = join(root, 'overdeck');
  connectorHome = join(root, 'connector');
  _resetAccessTokensForTests();
  _resetConnectorAccessRequestsForTests();
  _resetChannelListenerForTests();
  // The 200 answer's descriptor names ensureMachineKey()'s key, so the listener must prove the same one.
  serverKey = await ensureMachineKey();
  const lines: string[] = [];
  io = { lines, out: (line) => lines.push(line), err: (line) => lines.push(line) };

  server = http.createServer((req, res) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      text += chunk;
    });
    req.on('end', () => {
      void (async () => {
        const channel = channelOfIncoming(req);
        if (channel?.mode === 'connector-request' && req.method === 'POST' && req.url === '/api/connectors/access-request') {
          const web = HttpServerResponse.toWeb(await handleConnectorAccessRequest(text, channel));
          res.writeHead(web.status, { 'content-type': 'application/json' }).end(await web.text());
          return;
        }
        const record = channel?.mode === 'link' ? findActiveChannelTokenByKey(channel.remoteKeyHex) : null;
        if (record && req.method === 'GET' && req.url === '/api/connectors/self') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({ id: record.id, name: record.name, scopes: record.scopes, clientId: record.clientId ?? null, machine: { environmentId: ENV, label: 'studio' } }),
          );
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not found' }));
      })();
    });
  });
  installChannelListener(server, {
    primary: true,
    localKey: async () => serverKey,
    isPinnedPeer: (key) => findActiveChannelTokenByKey(key) !== null,
    takePairing: () => 'unknown',
    onPairingFailure: () => undefined,
    takeConnectorRequest: canAdmitConnectorRequest,
    serverVersion: async () => '0.92.2',
    log: () => undefined,
    debug: () => undefined,
  });
});

afterEach(async () => {
  // NFR-2: nothing the connector prints carries a token or the device code.
  for (const line of io.lines) expect(line).not.toMatch(/od[kld]_|oddc_/);
  for (const close of closers.splice(0).reverse()) close();
  setRtcDialer(null);
  _resetLinkClientForTests();
  _resetChannelListenerForTests();
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  _resetConnectorAccessRequestsForTests();
  if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalOverdeckHome;
  await rm(root, { recursive: true, force: true });
});

describe('connect without a pairing string against the real machine side (PAN-5799)', () => {
  it('authorizes, asks the machine, and is ready after the sign-in and the machine approval', async () => {
    await signInAndAsk();
    const [request] = listPendingConnectorAccessRequests();
    expect(decideConnectorAccessRequest(request!.id, 'approve')).toBe('ok');

    expect(await run()).toBe(0);
    expect(lastStatus()).toMatchObject({ status: 'ready', machine: 'studio', environmentId: ENV, scopes: ['read:state', 'read:conversations', 'tell'] });
    expect((await readPairing(connectorHome))?.machineKeyHex).toBe(publicKeyHex(serverKey));
    expect(await readPendingRequest(connectorHome)).toBeNull();
  });

  it('never prints ready while the machine has not approved', async () => {
    await signInAndAsk();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await run()).toBe(4);
      expect(lastStatus()).toMatchObject({ status: 'retry', code: 'machine-approval-pending' });
      expect(await readPairing(connectorHome)).toBeNull();
      expect(listPendingConnectorAccessRequests()).toHaveLength(1);
    }
  });
});
