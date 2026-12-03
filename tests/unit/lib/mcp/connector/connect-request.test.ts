import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';

import type { DirectoryWebClient } from '@overdeck/anywhere-channel/web';
import type { DirectoryMachine } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BOT_DEFAULT_SCOPES } from '../../../../../src/lib/access-tokens.js';
import type { ChannelSocket } from '../../../../../src/lib/anywhere/channel/channel-socket.js';
import { ChannelOpenError, setRtcDialer, type TransportUrl } from '../../../../../src/lib/anywhere/channel/open.js';
import type { ConnectorIo } from '../../../../../src/lib/mcp/connector/account.js';
import {
  ACCESS_REQUEST_PATH,
  CONNECTOR_REQUEST_SCOPES,
  type RequestInput,
  type RequestOutcome,
  requestMachineAccess,
  requestName,
} from '../../../../../src/lib/mcp/connector/connect-request.js';
import type { ConnectorRtc } from '../../../../../src/lib/mcp/connector/dial.js';
import {
  type ConnectorAccount,
  type ConnectorPendingRequest,
  ensureIdentity,
  readIdentity,
  readPairing,
  readPendingRequest,
  writePendingRequest,
} from '../../../../../src/lib/mcp/connector/home.js';
import { EXCHANGE_TIMEOUT_MS, type ConnectorDeps } from '../../../../../src/lib/mcp/connector/pair.js';

const ENV = '0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9';
const ENV_2 = '1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d';
const MACHINE_KEY = 'ab'.repeat(32);
const CONNECTOR_TOKEN = `odk_${'d'.repeat(64)}`;

function machine(environmentId: string, label: string): DirectoryMachine {
  return {
    environmentId,
    label,
    publicKeyHex: MACHINE_KEY,
    fingerprint: 'abab-abab-abab-abab-abab',
    online: true,
    lastSeenAt: '2026-11-04T00:00:00.000Z',
    serverVersion: '0.80.0',
    endpoints: [],
  };
}

const STUDIO = machine(ENV, 'studio');
const DESK = machine(ENV_2, 'desk');

const ACCOUNT: ConnectorAccount = {
  v: 1,
  baseUrl: 'https://account.example',
  directoryUrl: 'https://connect.example',
  accessToken: `odd_${'1'.repeat(64)}`,
  deviceId: 'dev-1',
  label: 'brave-otter',
  githubLogin: 'octo',
  signedInAt: '2026-11-04T00:00:00.000Z',
};

type Answer = { status: number; body: unknown } | 'hang' | 'drop';

let root: string;
let home: string;
let server: http.Server;
let received: Array<{ url?: string; body: unknown }>;
let answers: Answer[];
let io: ConnectorIo & { lines: string[] };
let outcomes: RequestOutcome[];

function approved(machineKey: string | undefined = MACHINE_KEY): Answer {
  return {
    status: 200,
    body: {
      v: 1,
      status: 'approved',
      token: CONNECTOR_TOKEN,
      tokenId: 'tok-1',
      scopes: [...BOT_DEFAULT_SCOPES],
      descriptor: { label: 'studio', ...(machineKey ? { machineKey } : {}) },
    },
  };
}

const created = (requestId = 'r'): Answer => ({ status: 201, body: { v: 1, status: 'pending', requestId, created: true } });
const waiting = (requestId = 'r'): Answer => ({ status: 202, body: { v: 1, status: 'pending', requestId } });

/** A ChannelSocket stand-in in connector-request mode, wired into the test http.Server. */
function fakeChannel(requestId: string, opts: { remoteKeyHex?: string; approvalSas?: string } = {}): ChannelSocket {
  const [a, b] = duplexPair();
  a.once('close', () => b.destroy());
  b.once('close', () => a.destroy());
  server.emit('connection', a);
  const shims = { setKeepAlive: () => b, setNoDelay: () => b, setTimeout: () => b, ref: () => b, unref: () => b };
  const channel = {
    mode: 'connector-request',
    remoteKeyHex: opts.remoteKeyHex ?? MACHINE_KEY,
    pairingId: null,
    requestId,
    ...(opts.approvalSas === undefined ? { approvalSas: '123 456' } : opts.approvalSas === '' ? {} : { approvalSas: opts.approvalSas }),
  };
  return Object.assign(b, shims, { channel }) as unknown as ChannelSocket;
}

function fakeDirectory(machines: DirectoryMachine[]) {
  return {
    state: 'off' as string,
    refusal: null,
    machines,
    relayAllowed: true,
    start: vi.fn(async function (this: { state: string }) {
      this.state = 'online';
    }),
    stop: vi.fn(),
    onStateChange: () => () => undefined,
  };
}

type TestDeps = ConnectorDeps & { urls: TransportUrl[]; requestIds: string[]; rtcStop: ReturnType<typeof vi.fn> };

function deps(
  opts: {
    machines?: DirectoryMachine[];
    relayRefusal?: string | null;
    open?: (url: TransportUrl, requestId: string) => Promise<ChannelSocket>;
  } = {},
): TestDeps {
  const urls: TransportUrl[] = [];
  const requestIds: string[] = [];
  const rtcStop = vi.fn();
  return {
    urls,
    requestIds,
    rtcStop,
    createDirectory: () => fakeDirectory(opts.machines ?? [STUDIO]) as unknown as DirectoryWebClient,
    createRtc: () => ({ dialer: vi.fn(), relayRefusal: () => opts.relayRefusal ?? null, stop: rtcStop, transport: {} }) as unknown as ConnectorRtc,
    openPairingChannel: async (url, channelOpts) => {
      urls.push(url);
      const requestId = (channelOpts as { requestId: string }).requestId;
      requestIds.push(requestId);
      expect(channelOpts.mode).toBe('connector-request');
      return (opts.open ?? (async (_url, id) => fakeChannel(id)))(url, requestId);
    },
    now: () => new Date('2026-12-02T12:00:00.000Z'),
  };
}

function input(overrides: Partial<RequestInput> = {}): RequestInput {
  return { home, name: 'grok-bot', platform: 'grok-bot', appVersion: '0.80.0', account: ACCOUNT, repairTarget: null, ...overrides };
}

async function ask(d: ConnectorDeps, overrides: Partial<RequestInput> = {}): Promise<RequestOutcome> {
  const outcome = await requestMachineAccess(input(overrides), io, d);
  outcomes.push(outcome);
  return outcome;
}

function statusOf(outcome: RequestOutcome) {
  if (outcome.kind !== 'stopped') throw new Error(`expected a stopped outcome, got ${outcome.kind}`);
  return outcome.status;
}

async function storedRequest(overrides: Partial<ConnectorPendingRequest> = {}): Promise<ConnectorPendingRequest> {
  const record: ConnectorPendingRequest = {
    v: 1,
    environmentId: ENV,
    machineLabel: 'studio',
    requestId: '0123456789abcdef0123456789abcdef',
    linkPublicKey: 'c'.repeat(64),
    linkSecretKey: 'e'.repeat(64),
    machineKeyHex: MACHINE_KEY,
    code: '654 321',
    createdAt: '2026-12-02T11:00:00.000Z',
    ...overrides,
  };
  await writePendingRequest(home, record);
  return record;
}

beforeEach(async () => {
  // setImmediate stays real so the http.Server and fs work run; only timers and Date are fake.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  root = await mkdtemp(join(tmpdir(), 'connector-request-'));
  home = join(root, 'home');
  received = [];
  answers = [];
  outcomes = [];
  const lines: string[] = [];
  io = { lines, out: (line) => lines.push(line), err: (line) => lines.push(line) };
  server = http.createServer((req, res) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      text += chunk;
    });
    req.on('end', () => {
      received.push({ url: req.url, body: text ? (JSON.parse(text) as unknown) : null });
      const next = answers.shift() ?? created();
      if (next === 'hang') return;
      if (next === 'drop') {
        req.socket.destroy();
        return;
      }
      res.statusCode = next.status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(next.body));
    });
  });
});

afterEach(async () => {
  // NFR-2: nothing printed or returned carries a token or a link secret key.
  const identity = await readIdentity(home).catch(() => null);
  const secrets = [identity?.linkSecretKey, 'e'.repeat(64)].filter((value): value is string => typeof value === 'string');
  const texts = [...io.lines, ...outcomes.map((outcome) => JSON.stringify(outcome.kind === 'stopped' ? outcome.status : outcome.pairing.machineLabel))];
  for (const text of texts) {
    expect(text).not.toMatch(/od[kld]_/);
    for (const secret of secrets) expect(text).not.toContain(secret);
  }
  vi.useRealTimers();
  setRtcDialer(null);
  server.close();
  await rm(root, { recursive: true, force: true });
});

describe('CONNECTOR_REQUEST_SCOPES', () => {
  it('equals the bot default scopes', () => {
    expect([...CONNECTOR_REQUEST_SCOPES]).toEqual([...BOT_DEFAULT_SCOPES]);
  });
});

describe('requestName', () => {
  it('cuts whole code points until the name fits in 64 UTF-16 units', () => {
    const name = requestName('😀'.repeat(40));
    expect(name.length).toBeLessThanOrEqual(64);
    expect(Array.from(name)).toHaveLength(32);
    expect(requestName('grok-bot')).toBe('grok-bot');
  });
});

describe('choosing the machine (AD-6)', () => {
  it('uses the only machine in the directory and posts the request there', async () => {
    const d = deps();
    const status = statusOf(await ask(d));
    expect(status).toMatchObject({ status: 'retry', code: 'machine-approval-pending' });
    expect(d.urls).toEqual([`rtc://${ENV}`]);
    const identity = await ensureIdentity(home);
    expect(received).toEqual([
      { url: ACCESS_REQUEST_PATH, body: { v: 1, clientId: identity.clientId, name: 'grok-bot', platform: 'grok-bot', scopes: ['read:state', 'read:conversations', 'tell'] } },
    ]);
    expect(await readPendingRequest(home)).toMatchObject({ environmentId: ENV, machineLabel: 'studio', requestId: d.requestIds[0] });
  });

  it('stops with machine-choice-needed and writes no file when the account has two machines and no target', async () => {
    const status = statusOf(await ask(deps({ machines: [STUDIO, DESK] })));
    expect(status).toMatchObject({ status: 'error', code: 'machine-choice-needed', detail: 'The account has 2 machines: studio, desk' });
    expect(existsSync(join(home, 'pending-request.json'))).toBe(false);
    expect(received).toEqual([]);
  });

  it('uses account.target when the account has two machines', async () => {
    const d = deps({ machines: [STUDIO, DESK] });
    await ask(d, { account: { ...ACCOUNT, target: { environmentId: ENV_2, label: 'desk' } } });
    expect(d.urls).toEqual([`rtc://${ENV_2}`]);
    expect(await readPendingRequest(home)).toMatchObject({ environmentId: ENV_2, machineLabel: 'desk' });
  });

  it('uses the repair target when there is no account target', async () => {
    const d = deps({ machines: [STUDIO, DESK] });
    await ask(d, { repairTarget: { environmentId: ENV_2, label: 'desk' } });
    expect(d.urls).toEqual([`rtc://${ENV_2}`]);
  });

  it('stops with machine-not-in-account when the directory lists no machine', async () => {
    const status = statusOf(await ask(deps({ machines: [] })));
    expect(status).toMatchObject({ status: 'error', code: 'machine-not-in-account', detail: 'This overdeck.ai account has no machine in its directory.' });
  });

  it('continues a stored request even when the directory lists two machines', async () => {
    await storedRequest();
    answers = [waiting()];
    const d = deps({ machines: [DESK, STUDIO] });
    expect(statusOf(await ask(d)).code).toBe('machine-approval-pending');
    expect(d.requestIds).toEqual(['0123456789abcdef0123456789abcdef']);
  });

  it('reports machine-offline for a stored machine the directory shows offline', async () => {
    await storedRequest();
    const status = statusOf(await ask(deps({ machines: [{ ...STUDIO, online: false }] })));
    expect(status).toMatchObject({ status: 'retry', code: 'machine-offline' });
  });
});

describe('dialing (answer matrix)', () => {
  const refused = (code: 'unsupported' | 'pairing-refused') => new ChannelOpenError(code, `refused: ${code}`);

  it('maps a direct unsupported refusal to machine-update-needed without a relay try', async () => {
    const d = deps({ open: async () => Promise.reject(refused('unsupported')) });
    expect(statusOf(await ask(d))).toMatchObject({ status: 'error', code: 'machine-update-needed' });
    expect(d.urls).toEqual([`rtc://${ENV}`]);
  });

  it('maps a direct pairing-refused to machine-busy without a relay try', async () => {
    const d = deps({ open: async () => Promise.reject(refused('pairing-refused')) });
    expect(statusOf(await ask(d))).toMatchObject({ status: 'retry', code: 'machine-busy' });
    expect(d.urls).toEqual([`rtc://${ENV}`]);
  });

  it('maps a direct failure with a relay refusal to relay-plan-needed', async () => {
    const d = deps({ relayRefusal: 'no relay plan', open: async () => Promise.reject(new Error('ice failed')) });
    expect(statusOf(await ask(d))).toMatchObject({ status: 'error', code: 'relay-plan-needed' });
    expect(d.urls).toEqual([`rtc://${ENV}`]);
  });

  it('maps relay refusals to machine-update-needed and machine-busy', async () => {
    for (const [code, expected] of [['unsupported', 'machine-update-needed'], ['pairing-refused', 'machine-busy']] as const) {
      const d = deps({ open: async (url) => Promise.reject(url.startsWith('rtc+turn') ? refused(code) : new Error('ice failed')) });
      expect(statusOf(await ask(d)).code).toBe(expected);
      expect(d.urls).toEqual([`rtc://${ENV}`, `rtc+turn://${ENV}`]);
    }
  });

  it('maps a relay leg with no TURN candidate to no-webrtc-egress', async () => {
    const noRelay = new ChannelOpenError('unreachable', 'relay connection: gathered no TURN relay candidate', { cause: 'no-relay-candidate' });
    const d = deps({ open: async () => Promise.reject(noRelay) });
    expect(statusOf(await ask(d))).toMatchObject({ status: 'error', code: 'no-webrtc-egress' });
  });

  it('maps any other relay failure to machine-unreachable', async () => {
    const d = deps({ open: async () => Promise.reject(new Error('ice failed')) });
    expect(statusOf(await ask(d))).toMatchObject({ status: 'retry', code: 'machine-unreachable' });
    expect(received).toEqual([]);
  });

  it('stops with machine-key-changed before any POST when the channel proves another key (FR-9)', async () => {
    const before = await storedRequest({ machineKeyHex: 'cd'.repeat(32) });
    const status = statusOf(await ask(deps()));
    expect(status).toMatchObject({ status: 'error', code: 'machine-key-changed' });
    expect(received).toEqual([]);
    expect(await readPendingRequest(home)).toEqual(before);
  });
});

describe('the POST (answer matrix)', () => {
  it('maps a dropped connection to machine-unreachable', async () => {
    answers = ['drop'];
    expect(statusOf(await ask(deps()))).toMatchObject({ status: 'retry', code: 'machine-unreachable' });
  });

  it('maps a POST with no answer within the deadline to machine-unreachable', async () => {
    answers = ['hang'];
    const pending = ask(deps());
    while (vi.getTimerCount() === 0) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(EXCHANGE_TIMEOUT_MS);
    expect(statusOf(await pending)).toMatchObject({ status: 'retry', code: 'machine-unreachable' });
  });

  it('stores the creating channel code and key on 201 and shows them', async () => {
    answers = [created()];
    const status = statusOf(await ask(deps()));
    expect(status).toMatchObject({
      status: 'retry',
      code: 'machine-approval-pending',
      detail: 'Approve "grok-bot" on studio in Needs you only if it shows code 123 456.',
    });
    expect(await readPendingRequest(home)).toMatchObject({ code: '123 456', machineKeyHex: MACHINE_KEY });
    expect(io.lines).toContain('Asked studio for access. Code: 123 456.');
  });

  it('replaces a stored code with the new channel code on 201 (H-2: the machine restarted)', async () => {
    await storedRequest({ code: '111 222' });
    answers = [created()];
    expect(statusOf(await ask(deps())).detail).toContain('123 456');
    expect((await readPendingRequest(home))?.code).toBe('123 456');
  });

  it('refuses a 201 whose channel carried no code and writes nothing', async () => {
    answers = [created()];
    const d = deps({ open: async (_url, id) => fakeChannel(id, { approvalSas: '' }) });
    expect(statusOf(await ask(d))).toMatchObject({ status: 'error', code: 'machine-request-failed' });
    expect((await readPendingRequest(home))?.code).toBeNull();
  });

  it('shows the stored code, not the channel code, on 202 and fills a missing machine key', async () => {
    await storedRequest({ machineKeyHex: null });
    answers = [waiting()];
    const d = deps({ open: async (_url, id) => fakeChannel(id, { approvalSas: '999 999' }) });
    expect(statusOf(await ask(d)).detail).toBe('Approve "grok-bot" on studio in Needs you only if it shows code 654 321.');
    expect(await readPendingRequest(home)).toMatchObject({ code: '654 321', machineKeyHex: MACHINE_KEY });
  });

  it('answers machine-approval-pending on five 202s in a row and never writes pairing.json', async () => {
    answers = [created(), waiting(), waiting(), waiting(), waiting()];
    for (let run = 0; run < 5; run += 1) {
      const status = statusOf(await ask(deps()));
      expect(status).toMatchObject({ status: 'retry', code: 'machine-approval-pending' });
      expect(status.detail).toContain('123 456');
      expect(existsSync(join(home, 'pairing.json'))).toBe(false);
    }
    expect(received).toHaveLength(5);
  });

  it('rotates on 202 with no stored code (H-3) and posts once more with a new request id', async () => {
    const before = await storedRequest({ code: null });
    answers = [waiting(), created()];
    const d = deps();
    expect(statusOf(await ask(d)).code).toBe('machine-approval-pending');
    expect(d.requestIds).toHaveLength(2);
    expect(d.requestIds[1]).not.toBe(before.requestId);
    const after = await readPendingRequest(home);
    expect(after).toMatchObject({ requestId: d.requestIds[1], code: '123 456', machineKeyHex: MACHINE_KEY });
    expect(after?.linkPublicKey).not.toBe(before.linkPublicKey);
  });

  it('writes pairing.json with the channel key on 200, takes the request link key and deletes the request', async () => {
    const request = await storedRequest();
    const identityBefore = await ensureIdentity(home);
    answers = [approved()];
    const outcome = await ask(deps());
    expect(outcome.kind).toBe('approved');
    expect(await readPairing(home)).toEqual({
      v: 1,
      environmentId: ENV,
      machineKeyHex: MACHINE_KEY,
      machineLabel: 'studio',
      token: CONNECTOR_TOKEN,
      tokenId: 'tok-1',
      scopes: ['read:state', 'read:conversations', 'tell'],
      pairedAt: '2026-12-02T12:00:00.000Z',
    });
    const identity = await readIdentity(home);
    expect(identity).toMatchObject({ clientId: identityBefore.clientId, linkPublicKey: request.linkPublicKey, linkSecretKey: request.linkSecretKey });
    expect(identity?.installPublicKey).toBe(identityBefore.installPublicKey);
    expect(existsSync(join(home, 'pending-request.json'))).toBe(false);
    expect(existsSync(join(home, 'local-token'))).toBe(true);
  });

  it('accepts a 200 whose descriptor carries no machine key', async () => {
    await storedRequest();
    answers = [approved(undefined)];
    expect((await ask(deps())).kind).toBe('approved');
  });

  it('refuses a 200 whose descriptor names another machine key and writes nothing', async () => {
    const before = await storedRequest();
    answers = [approved('cd'.repeat(32))];
    expect(statusOf(await ask(deps()))).toMatchObject({ status: 'error', code: 'machine-key-changed' });
    expect(existsSync(join(home, 'pairing.json'))).toBe(false);
    expect(await readPendingRequest(home)).toEqual(before);
  });

  it('refuses a 200 that does not parse', async () => {
    const before = await storedRequest();
    answers = [{ status: 200, body: { v: 1, status: 'approved' } }];
    expect(statusOf(await ask(deps()))).toMatchObject({ status: 'error', code: 'machine-request-failed' });
    expect(existsSync(join(home, 'pairing.json'))).toBe(false);
    expect(await readPendingRequest(home)).toEqual(before);
  });

  it('deletes the request and stops with machine-denied on 403', async () => {
    await storedRequest();
    answers = [{ status: 403, body: { code: 'request-denied' } }];
    expect(statusOf(await ask(deps()))).toMatchObject({ status: 'error', code: 'machine-denied' });
    expect(existsSync(join(home, 'pending-request.json'))).toBe(false);
  });

  it('rotates once on 409 link-key-in-use and stops on a second 409', async () => {
    const before = await storedRequest();
    answers = [
      { status: 409, body: { code: 'link-key-in-use' } },
      { status: 409, body: { code: 'link-key-in-use' } },
    ];
    const d = deps();
    expect(statusOf(await ask(d))).toMatchObject({ status: 'error', code: 'machine-request-failed' });
    expect(d.requestIds).toEqual([before.requestId, expect.not.stringMatching(before.requestId)]);
    expect(received).toHaveLength(2);
    const after = await readPendingRequest(home);
    expect(after?.requestId).toBe(d.requestIds[1]);
    expect(after?.code).toBeNull();
  });

  it('rotates on 409 key-mismatch and shows the new code', async () => {
    await storedRequest();
    answers = [{ status: 409, body: { code: 'key-mismatch' } }, created()];
    expect(statusOf(await ask(deps())).code).toBe('machine-approval-pending');
  });

  it('maps 429 to machine-busy, 5xx to machine-unreachable and any other status to machine-request-failed', async () => {
    const cases: Array<[Answer, string, string]> = [
      [{ status: 429, body: { code: 'too-many-requests' } }, 'retry', 'machine-busy'],
      [{ status: 503, body: { error: 'down' } }, 'retry', 'machine-unreachable'],
      [{ status: 400, body: { error: 'bad name' } }, 'error', 'machine-request-failed'],
      [{ status: 409, body: { code: 'other' } }, 'error', 'machine-request-failed'],
    ];
    for (const [answer, status, code] of cases) {
      await storedRequest();
      answers = [answer];
      expect(statusOf(await ask(deps()))).toMatchObject({ status, code });
    }
    expect(statusOf(outcomes[2]!).detail).toBe('HTTP 400 bad name');
  });
});

describe('logging', () => {
  it('never writes the link secret into a printed line or the request file name', async () => {
    answers = [created()];
    await ask(deps());
    const stored = await readFile(join(home, 'pending-request.json'), 'utf8');
    const record = JSON.parse(stored) as ConnectorPendingRequest;
    expect(io.lines.join('\n')).not.toContain(record.linkSecretKey);
  });
});
