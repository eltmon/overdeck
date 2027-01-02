/**
 * PAN-7881: the routes of "To approve" through the real request gate and token registry. A
 * conversation's own token passes the gate, because it holds `approve`, and is refused all the same.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatFileRef, MessageTarget, ToApproveAutomatic, ToApproveFeed } from '@overdeck/contracts';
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
const { DASHBOARD_CSRF_HEADER, dashboardCsrfToken, dashboardSessionCookieHeader } = await import('../dashboard-auth.js');
const { mayReadFeed } = await import('../../services/needs-you-access.js');
const { makeApprovalGate } = await import('../../services/approval-gate.js');
const { chatFileKey, chatFileRefs, ChatFiles } = await import('../../services/chat-files.js');
const { makeToApproveRouteLayer } = await import('../to-approve.js');

const run = vi.fn(async (..._call: unknown[]) => ({ ok: true as const }));
let ids = 0;
const PICTURE = [0x89, 0x50, 0x4e, 0x47, 1, 2, 3];
const PAGE = '<script>alert(1)</script>';
const FILES: Record<string, string | number[]> = { F1: PICTURE, F2: PAGE };
const gate = makeApprovalGate({ showFirst: () => true, saveShowFirst: async () => undefined, now: () => Date.now(), newId: () => `m-${++ids}`, describeTarget: (target) => target as never, othersCanWrite: async () => false, files: new ChatFiles(), people: { members: async () => ['U-MEMBER'], isOutside: async () => false }, log: () => {} });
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
// A service whose answers the owner can see first.
gate.register({ name: 'google-chat', account: () => '42', tell: async () => {}, allowed: async () => true, current: async () => 'same', run, postAnswer: async () => {} });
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
async function waiting(
  fileRefs: ChatFileRef[] = [],
  { writer, target = { issueId: 'PAN-1', conversation: null, projectKey: null, projects: [] }, door = 'slack', text = 'a secret plan' }: { writer?: string; text?: string; target?: MessageTarget; door?: 'slack' | 'google-chat' } = {},
): Promise<string> {
  const admission = await gate.admit({
    door, eventKey: `e${++events}`, payload: { event: events, fileRefs }, writer: { id: writer ?? `U${events}`, name: 'Mia' }, owner: { id: 'U0', name: 'Ed' },
    read: async () => ({ target, place: { key: 'C1', label: '#dev' }, threadKey: 't', text }),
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

  describe('of the countdown (PAN-8246)', () => {
    type Entry = ToApproveFeed['entries'][number];
    const feed = async () => (await send('GET', '/api/to-approve', device)).json as unknown as ToApproveFeed;
    const entry = async (id: string): Promise<Entry | undefined> => (await feed()).entries.find((one) => one.id === id);
    /** The four routes, each with a body that a person may send. */
    const calls = async (id: string, headers: Record<string, string>) => [
      await send('POST', `/api/to-approve/${id}/automatic`, headers, { seconds: 30 }),
      await send('POST', `/api/to-approve/${id}/hold`, headers, { revision: 1 }),
      await send('POST', `/api/to-approve/${id}/answer-first`, headers, { revision: 1, answerFirst: true }),
      await send('POST', '/api/to-approve/people', headers, { paused: false }),
    ];
    const talk = { issueId: null, conversation: 'otter', projectKey: null, projects: [] };

    beforeAll(() => gate.tick());

    it.each([
      ['an agent token with approve', () => agent, 403], ['the internal token', () => internal, 403], ['nobody', () => ({}), 401],
    ])('refuse %s and change nothing', async (_who, headers, status) => {
      const [counting, idle] = [await waiting([], { writer: 'U-kept' }), await waiting([], { target: talk })];
      await send('POST', `/api/to-approve/${counting}/automatic`, device, { seconds: 3_600 });
      const before = await feed();
      expect(await entry(counting)).toMatchObject({ automatic: { countdown: { seconds: 3_600 } } });
      const answers = [
        ...await calls(counting, headers()), ...await calls(idle, headers()),
        await send('POST', '/api/to-approve/people', headers(), { paused: true }),
        await send('POST', '/api/to-approve/people', headers(), { id: before.people![0]!.id, remove: true }),
        await send('POST', '/api/to-approve/people', headers(), { asker: 'tie-1|U-kept', mayStartWork: true }),
        await send('GET', '/api/to-approve', headers()),
      ];
      expect(answers.map((one) => one.status)).toEqual(answers.map(() => status));
      for (const { json } of answers) expect(JSON.stringify(json)).not.toMatch(/U-kept|Mia|a secret plan/);
      expect(await feed()).toEqual(before);
    });

    it.each(['machine', 'connector', 'member'] as const)('refuse a linked %s', async (kind) => {
      const id = await waiting();
      const before = await feed();
      const credential = { kind } as never;
      const results = [gate.switchOn(credential, id, { seconds: 30 }), gate.hold(credential, id, { revision: 1 }), gate.setAnswerFirst(credential, id, { revision: 1, answerFirst: true }), gate.changePeople(credential, { paused: true })];
      expect(results.map(({ status }) => status)).toEqual([403, 403, 403, 403]);
      expect(await feed()).toEqual(before);
    });

    it.each(['the root session', 'a paired device', 'a paired phone'])('let %s switch it on, stop one and tick the box', async (who) => {
      const phoneKey = 'c3'.repeat(32);
      const headers = who === 'a paired device' ? device
        : who === 'the root session' ? { cookie: dashboardSessionCookieHeader().split(';')[0]!, [DASHBOARD_CSRF_HEADER]: dashboardCsrfToken() }
          : { authorization: `Bearer ${(await createAccessToken({ name: 'phone:nine', kind: 'phone', scopes: [...PHONE_TOKEN_SCOPES], phoneKey, clientId: '55555555-5555-4555-8555-555555555555' })).token}` };
      const id = await waiting([], { target: talk, door: 'google-chat' });
      try {
        if (who === 'a paired phone') channel.ofRequest.mockReturnValue({ mode: 'link', remoteKeyHex: phoneKey, pairingId: null });
        expect((await calls(id, headers)).map(({ status }) => status)).toEqual([200, 200, 200, 200]);
      } finally {
        channel.ofRequest.mockReturnValue(null);
      }
      const { people } = await feed();
      const now = await entry(id);
      expect(people).toContainEqual(expect.objectContaining({ id: now?.automatic?.rule?.id, writerId: now?.writerId, seconds: 30 }));
      expect(now).toMatchObject({ answerFirst: true, automatic: { countdown: null, stopped: 'owner' } });
    });

    it('take only whole seconds from 5 to 3,600', async () => {
      const id = await waiting();
      const before = await feed();
      for (const seconds of [4, 3_601, 30.5, '30']) expect((await send('POST', `/api/to-approve/${id}/automatic`, device, { seconds })).status).toBe(400);
      expect(await feed()).toEqual(before);
    });

    // The checks of the interfaces "countdown of an entry" and "hold request".
    it('give the countdown to the feed, and { revision } stops one of two that count', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        await gate.tick();
        const [first, second] = [await waiting([], { writer: 'U-two' }), await waiting([], { writer: 'U-two', text: 'another plan' })];
        expect((await entry(first))?.automatic).toEqual({ rule: null, countdown: null, stopped: null });
        const start = Date.now();
        expect((await send('POST', `/api/to-approve/${first}/automatic`, device, { seconds: 5 })).json).toMatchObject({ paused: false });
        const rule = { id: expect.any(String) as string, seconds: 5 };
        const automatic: ToApproveAutomatic = { rule, countdown: { endsAt: new Date(start + 5_000).toISOString(), seconds: 5 }, stopped: null };
        expect((await entry(first))?.automatic).toEqual(automatic);
        expect((await entry(second))?.automatic).toEqual({ ...automatic, countdown: { endsAt: new Date(start + 10_000).toISOString(), seconds: 10 } });
        expect((await send('POST', `/api/to-approve/${first}/hold`, device, { revision: 1 })).status).toBe(200);
        expect((await entry(first))?.automatic).toEqual({ rule, countdown: null, stopped: 'owner' });
        for (const at of [5_000, 10_000]) {
          vi.setSystemTime(start + at);
          await gate.tick();
        }
        expect(run.mock.calls.map(([, , proof]) => (proof as { entryId: string }).entryId)).toEqual([second]);
        expect((await feed()).decided.find(({ id }) => id === second)).toMatchObject({ status: 'sent', automaticAfter: 10 });
        const person = (await feed()).people!.find(({ writerId }) => writerId === 'U-two')!;
        expect(person).toEqual({ id: person.id, service: 'slack', writerId: 'U-two', writerName: 'Mia', seconds: 5, since: new Date(start).toISOString() });
        expect((await send('POST', '/api/to-approve/people', device, { id: person.id, seconds: 60 })).json['people']).toContainEqual({ ...person, seconds: 60 });
        expect((await send('POST', '/api/to-approve/people', device, { id: person.id, remove: true })).json['people']).not.toContainEqual(expect.objectContaining({ id: person.id }));
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('who may ask for work is changed through people, by a person only (PAN-8477)', async () => {
    const ask = (headers: Record<string, string>, body: unknown) => send('POST', '/api/to-approve/people', headers, body);
    const tie = { id: 'tie-1', provider: 'google-chat', installationId: '42', place: 'C1', placeLabel: 'Team', conversation: 'badger', introduced: true, createdAt: 1 } as const;
    gate.readTiedPlaces({ all: async () => [tie], messages: async () => [] });
    try {
      await waiting([], { door: 'google-chat', writer: 'U-asks', target: { issueId: null, conversation: 'badger', projectKey: null, projects: [] } });
      const askers = async () => ((await send('GET', '/api/to-approve', device)).json as unknown as ToApproveFeed).askers;
      const off = [{ key: 'tie-1|U-asks', service: 'google-chat', personId: 'U-asks', personName: 'Mia', placeLabel: 'Team', since: null }];
      expect(await askers()).toEqual(off);
      for (const headers of [agent, internal]) expect((await ask(headers, { asker: 'tie-1|U-asks', mayStartWork: true })).status).toBe(403);
      for (const kind of ['machine', 'connector', 'member']) expect(await gate.changePeople({ kind } as never, { asker: 'tie-1|U-asks', mayStartWork: true })).toMatchObject({ status: 403 });
      expect(await askers()).toEqual(off);
      expect(await ask(device, { asker: 'tie-1|U-nobody', mayStartWork: true })).toMatchObject({ status: 404, json: { code: 'unknown-asker' } });
      const on = [{ ...off[0], since: expect.any(String) as string }];
      expect(await ask(device, { asker: 'tie-1|U-asks', mayStartWork: true })).toMatchObject({ status: 200, json: { askers: on }, cache: 'no-store' });
      expect(await askers()).toEqual(on);
      expect(await ask(device, { asker: 'tie-1|U-asks', mayStartWork: false })).toMatchObject({ status: 200, json: { askers: off } });
    } finally {
      gate.readTiedPlaces({ all: async () => [], messages: async () => [] });
    }
  });

  it('the feed has no path and no member id (PAN-8410)', async () => {
    const entryId = await waiting([], { door: 'google-chat', writer: 'U-eight', target: { issueId: null, conversation: 'otter', projectKey: null, projects: [] } });
    await send('POST', `/api/to-approve/${entryId}/approve`, device, { revision: 1 });
    const key = chatFileKey('google-chat', '42', 'answer:8410');
    const source = { path: '/home/ed/secret-folder/a.csv', sha256: 'f'.repeat(64) };
    await new ChatFiles().load(key, [{ name: 'a.csv', type: null, size: null, ref: 'a' }], async () => ({ bytes: Buffer.from('a'), source }));
    gate.keepAnswer({ entryId }, '8410', 'the answer with a file', { files: { key, names: ['a.csv'], kept: ['a.csv'], sources: [{ name: 'a.csv', ...source }] } });
    await gate.idle();
    const find = async () => ((await send('GET', '/api/to-approve', device)).json as unknown as ToApproveFeed).entries.find(({ text }) => text === 'the answer with a file')!;
    const { id } = await find();
    for (const headers of [agent, internal]) expect((await send('POST', `/api/to-approve/${id}/automatic`, headers, { seconds: 30 })).status).toBe(403);
    const switched = await send('POST', `/api/to-approve/${id}/automatic`, device, { seconds: 30 });
    expect(switched).toMatchObject({ status: 200, json: { recipients: [{ personId: 'U-eight', service: 'google-chat', seconds: 30 }] } });
    expect(await find()).toMatchObject({ outgoing: { person: { id: 'U-eight' }, waits: null }, automatic: { countdown: { seconds: 30 } } });
    const list = await send('GET', '/api/to-approve', device);
    for (const { json } of [switched, list]) expect(JSON.stringify(json)).not.toMatch(/secret-folder|ffffffff|sha256|U-MEMBER/);
  });

  it('need the scope approve, for the reads too', () => {
    const rows = ROUTE_SCOPES.filter(({ path }) => path.startsWith('/api/to-approve'));
    expect(rows).toHaveLength(9);
    expect(rows.every(({ scope }) => scope === 'approve')).toBe(true);
  });

  it.each(['root-session', 'device', 'phone', 'internal-token', 'token', 'machine', 'connector', 'member'] as const)('and the feed follow one rule for %s', (kind) => {
    const isPerson = ['root-session', 'device', 'phone'].includes(kind);
    expect(isPersonCredential({ kind } as never)).toBe(isPerson);
    expect(mayReadFeed('toApprove', { kind, viaChannel: false })).toBe(isPerson);
  });
});
