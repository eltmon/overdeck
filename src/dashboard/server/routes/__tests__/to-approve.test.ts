/**
 * PAN-7881: the routes of "To approve" through the real request gate and token registry. A
 * conversation's own token passes the gate, because it holds `approve`, and is refused all the same.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatFileRef } from '@overdeck/contracts';
import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const channel = vi.hoisted(() => ({ ofRequest: vi.fn((): unknown => null) }));
vi.mock('../../channel-peer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../channel-peer.js')>()),
  channelOfRequest: channel.ofRequest,
}));
vi.mock('../../services/approval-gate-facts.js', () => ({ describeTarget: (target: object) => target, othersCanWrite: async () => false }));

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
const { chatFileKey, chatFileRefs, ChatFiles } = await import('../../services/chat-files.js');
const { makeToApproveRouteLayer } = await import('../to-approve.js');

const run = vi.fn(async () => ({ ok: true as const }));
let ids = 0;
const PICTURE = [0x89, 0x50, 0x4e, 0x47, 1, 2, 3];
const PAGE = '<script>alert(1)</script>';
const FILES: Record<string, string | number[]> = { F1: PICTURE, F2: PAGE };
const gate = makeApprovalGate({ now: Date.now, newId: () => `m-${++ids}`, describeTarget: (target) => target as never, othersCanWrite: async () => false, files: new ChatFiles(), log: () => {} });
gate.register({
  name: 'slack',
  account: () => 'T1',
  tell: async () => {},
  allowed: async () => true,
  current: async () => 'same',
  run,
  files: {
    key: (payload: object) => chatFileKey('slack', 'T1', String((payload as { event?: number }).event)),
    refs: (payload: object) => chatFileRefs(payload as { fileRefs?: ChatFileRef[] }),
    load: async (_payload, { ref }) => ({ bytes: Buffer.from(FILES[ref!]!) }),
  },
});
const app = Layer.mergeAll(remoteRequestGateLayer, makeToApproveRouteLayer(gate));

async function answer(method: 'GET' | 'POST', path: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; headers: Record<string, string>; bytes: Uint8Array }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://dashboard.test${path}`, {
    method,
    headers: { ...headers, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })).modify({ remoteAddress: Option.some('192.0.2.45') });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  ))) as unknown as { status: number; headers: Record<string, string>; body: { body?: Uint8Array } };
  return { status: response.status, headers: response.headers, bytes: response.body.body! };
}

async function send(...call: Parameters<typeof answer>): Promise<{ status: number; json: Record<string, unknown>; cache: string | undefined }> {
  const { status, headers, bytes } = await answer(...call);
  return { status, json: JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>, cache: headers['cache-control'] };
}

let agent: Record<string, string>;
let device: Record<string, string>;
const internal = { [INTERNAL_TOKEN_HEADER]: internalToken };

let events = 0;
async function waiting(fileRefs: ChatFileRef[] = []): Promise<string> {
  const admission = await gate.admit({
    door: 'slack', eventKey: `e${++events}`, payload: { event: events, fileRefs }, writer: { id: `U${events}`, name: 'Mia' }, owner: { id: 'U0', name: 'Ed' },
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

  describe('a file of a message that waits (PAN-7891)', () => {
    const REFS: ChatFileRef[] = [
      { name: 'Bildschirm "1".png', type: 'image/png', size: null, ref: 'F1' },
      { name: 'page.html', type: 'text/html', size: null, ref: 'F2' },
    ];

    it.each([['an agent token with approve', () => agent], ['the internal token', () => internal]])('is refused to %s', async (_who, headers) => {
      const id = await waiting(REFS);
      await gate.idle();
      const { status, bytes } = await answer('GET', `/api/to-approve/${id}/files/2`, headers());
      expect(status).toBe(403);
      expect(new TextDecoder().decode(bytes)).not.toContain('script');
    });

    it('is given to the owner: a picture to look at, anything else only as a download', async () => {
      const id = await waiting(REFS);
      await gate.idle();
      const picture = await answer('GET', `/api/to-approve/${id}/files/1`, device);
      expect([picture.status, [...picture.bytes]]).toEqual([200, PICTURE]);
      const guard = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox' };
      expect(picture.headers).toMatchObject({ ...guard, 'content-type': 'image/png' });
      expect(picture.headers['content-disposition']).toMatch(/^inline; filename="Bildschirm _1_\.png"/);
      const page = await answer('GET', `/api/to-approve/${id}/files/2`, device);
      expect([page.status, new TextDecoder().decode(page.bytes)]).toEqual([200, PAGE]);
      expect(page.headers).toMatchObject({ ...guard, 'content-type': 'application/octet-stream' });
      expect(page.headers['content-disposition']).toMatch(/^attachment; filename="page\.html"/);
    });

    it('stays when a yes names no files, as an old page and a notification button send it', async () => {
      const id = await waiting(REFS);
      await gate.idle();
      expect(await send('POST', `/api/to-approve/${id}/approve`, device, { revision: 1 })).toMatchObject({
        status: 409,
        json: { code: 'files-not-shown', error: 'This message has 2 files, and this page is too old to pass them on. Reload the page or update the app. To send only the text, approve again.' },
      });
      expect(run).not.toHaveBeenCalled();
      expect((await answer('GET', `/api/to-approve/${id}/files/1`, device)).status).toBe(200);
    });

    it('is gone once the message was decided, and a number that is none finds nothing', async () => {
      const id = await waiting(REFS);
      await gate.idle();
      for (const n of ['0', '3', '1.0', '-1', 'x']) expect((await send('GET', `/api/to-approve/${id}/files/${n}`, device)).status, n).toBe(404);
      await send('POST', `/api/to-approve/${id}/approve`, device, { revision: 1, withFiles: true });
      expect(await send('GET', `/api/to-approve/${id}/files/1`, device)).toMatchObject({ status: 404, cache: 'no-store' });
    });
  });

  it('need the scope approve, for the reads too', () => {
    const rows = ROUTE_SCOPES.filter(({ path }) => path.startsWith('/api/to-approve'));
    expect(rows).toHaveLength(5);
    expect(rows.every(({ scope }) => scope === 'approve')).toBe(true);
  });

  it.each(['root-session', 'device', 'phone', 'internal-token', 'token', 'machine', 'connector', 'member'] as const)('and the feed follow one rule for %s', (kind) => {
    const isPerson = ['root-session', 'device', 'phone'].includes(kind);
    expect(isPersonCredential({ kind } as never)).toBe(isPerson);
    expect(mayReadFeed('toApprove', { kind, viaChannel: false })).toBe(isPerson);
  });
});
