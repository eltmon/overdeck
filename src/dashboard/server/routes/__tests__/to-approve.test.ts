/**
 * PAN-7881: the routes of "To approve" through the real request gate and token registry. A
 * conversation's own token passes the gate, because it holds `approve`, and is refused all the same.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const channel = vi.hoisted(() => ({ ofRequest: vi.fn((): unknown => null) }));
vi.mock('../../channel-peer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../channel-peer.js')>()),
  channelOfRequest: channel.ofRequest,
}));
vi.mock('../../services/approval-gate-facts.js', () => ({ NOT_WAITING_YET: new Set(['linear']), describeTarget: (target: object) => target, othersCanWrite: () => false }));

const oldHome = process.env.OVERDECK_HOME;
const home = mkdtempSync(join(tmpdir(), 'pan-7881-routes-'));
process.env.OVERDECK_HOME = home;

const { ensureInternalToken, INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const internalToken = ensureInternalToken();
const { _settleAccessTokenWritesForTests, createAccessToken, PHONE_TOKEN_SCOPES } = await import('../../../../lib/access-tokens.js');
const { AGENT_TOKEN_SCOPES } = await import('../../../../lib/mcp/agent-token.js');
const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { remoteRequestGateLayer } = await import('../../remote-request-gate.js');
const { ROUTE_SCOPES } = await import('../../route-scopes.js');
const { isPersonCredential } = await import('../../person-credential.js');
const { DASHBOARD_CSRF_HEADER, dashboardCsrfToken } = await import('../dashboard-auth.js');
const { mayReadFeed } = await import('../../services/needs-you-access.js');
const { makeApprovalGate } = await import('../../services/approval-gate.js');
const { makeToApproveRouteLayer } = await import('../to-approve.js');

const run = vi.fn(async () => ({ ok: true as const }));
let ids = 0;
const gate = makeApprovalGate({ now: Date.now, newId: () => `m-${++ids}`, describeTarget: (target) => target as never, othersCanWrite: () => false, log: () => {} });
gate.register({
  name: 'slack',
  tell: async () => {},
  allowed: async () => true,
  current: async () => 'same',
  run,
});
const app = Layer.mergeAll(remoteRequestGateLayer, makeToApproveRouteLayer(gate));

async function send(method: 'GET' | 'POST', path: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; json: Record<string, unknown>; cache: string | undefined }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://dashboard.test${path}`, {
    method,
    headers: { ...headers, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })).modify({ remoteAddress: Option.some('192.0.2.45') });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  ))) as unknown as { status: number; headers: Record<string, string>; body: { body?: Uint8Array } };
  return { status: response.status, json: JSON.parse(new TextDecoder().decode(response.body.body)) as Record<string, unknown>, cache: response.headers['cache-control'] };
}

let agent: Record<string, string>;
let device: Record<string, string>;
const internal = { [INTERNAL_TOKEN_HEADER]: internalToken };

let events = 0;
async function waiting(): Promise<string> {
  const admission = await gate.admit({
    door: 'slack', eventKey: `e${++events}`, payload: {}, writer: { id: `U${events}`, name: 'Mia' }, owner: { id: 'U0', name: 'Ed' },
    read: async () => ({ target: { issueId: 'PAN-1', conversation: null, projectKey: null, projects: [] }, place: { key: 'C1', label: '#dev' }, threadKey: 't', text: 'a secret plan' }),
  });
  return (admission as { waits: string }).waits;
}

beforeAll(async () => {
  agent = { authorization: `Bearer ${(await createAccessToken({ name: 'flywheel', kind: 'token', scopes: [...AGENT_TOKEN_SCOPES.conversation], agentId: 'conv-flywheel', agentKind: 'conversation', role: 'conversation' })).token}` };
  device = { authorization: `Bearer ${(await createAccessToken({ name: 'laptop', kind: 'device', scopes: ['read:state', 'read:conversations', 'approve'] })).token}`, [DASHBOARD_CSRF_HEADER]: dashboardCsrfToken() };
});
beforeEach(() => { run.mockClear(); });

afterAll(async () => {
  await _settleAccessTokenWritesForTests();
  closeOverdeckDatabase();
  if (oldHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

describe('the routes of "To approve"', () => {
  it.each([['an agent token with approve', () => agent], ['the internal token', () => internal]])('refuse %s, to read and to decide', async (_who, headers) => {
    const id = await waiting();
    const calls = [
      await send('GET', '/api/to-approve', headers()),
      await send('POST', `/api/to-approve/${id}/approve`, headers(), { revision: 1 }),
      await send('POST', `/api/to-approve/${id}/decline`, headers(), { revision: 1 }),
      await send('POST', '/api/to-approve/notice-seen', headers(), {}),
    ];
    for (const { status, json } of calls) {
      expect(status).toBe(403);
      expect(JSON.stringify(json)).not.toContain('a secret plan');
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('let a paired device read and decide', async () => {
    const id = await waiting();
    const list = await send('GET', '/api/to-approve', device);
    expect(list).toMatchObject({ status: 200, cache: 'no-store' });
    expect((list.json['entries'] as { id: string; text: string }[]).find((entry) => entry.id === id)?.text).toBe('a secret plan');
    expect((await send('POST', `/api/to-approve/${id}/approve`, device, { revision: 1 })).status).toBe(200);
    expect(run).toHaveBeenCalledTimes(1);
    expect((await send('POST', `/api/to-approve/${id}/approve`, device, { revision: 1 })).status).toBe(409);
    expect((await send('POST', `/api/to-approve/${await waiting()}/decline`, device, { revision: 1, reason: 'no' })).status).toBe(200);
    expect((await send('POST', '/api/to-approve/notice-seen', device, {})).status).toBe(200);
  });

  it('let the phone app read, edit, approve and decline through its encrypted channel, with its own sign-in only', async () => {
    const phoneKey = 'a1'.repeat(32);
    const { token } = await createAccessToken({ name: 'phone:pixel', kind: 'phone', scopes: [...PHONE_TOKEN_SCOPES], phoneKey, clientId: '44444444-4444-4444-8444-444444444444' });
    // The app sends no Origin, no cookie and no CSRF token.
    const phone = { authorization: `Bearer ${token}` };
    const id = await waiting();
    try {
      channel.ofRequest.mockReturnValue({ mode: 'link', remoteKeyHex: phoneKey, pairingId: null });
      const list = await send('GET', '/api/to-approve', phone);
      expect((list.json['entries'] as { id: string; text: string }[]).find((entry) => entry.id === id)?.text).toBe('a secret plan');
      expect((await send('POST', `/api/to-approve/${id}/approve`, phone, { revision: 1, text: 'the edited plan' })).status).toBe(200);
      expect(run).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ text: 'the edited plan' }), expect.anything());
      expect((await send('POST', `/api/to-approve/${await waiting()}/decline`, phone, { revision: 1 })).status).toBe(200);
      // The same token from another key.
      channel.ofRequest.mockReturnValue({ mode: 'link', remoteKeyHex: 'b2'.repeat(32), pairingId: null });
      expect((await send('GET', '/api/to-approve', phone)).status).toBe(401);
    } finally {
      channel.ofRequest.mockReturnValue(null);
    }
  });

  it('need the scope approve, for the read too', () => {
    const rows = ROUTE_SCOPES.filter(({ path }) => path.startsWith('/api/to-approve'));
    expect(rows).toHaveLength(4);
    expect(rows.every(({ scope }) => scope === 'approve')).toBe(true);
  });

  it.each(['root-session', 'device', 'phone', 'internal-token', 'token', 'machine', 'connector', 'member'] as const)('and the feed follow one rule for %s', (kind) => {
    const isPerson = ['root-session', 'device', 'phone'].includes(kind);
    expect(isPersonCredential({ kind } as never)).toBe(isPerson);
    expect(mayReadFeed('toApprove', { kind, viaChannel: false })).toBe(isPerson);
  });
});
