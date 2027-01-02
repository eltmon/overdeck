/** PAN-8206 WI-1: what is published, how far it reaches, and how it ends. The database is real; the requests are given as facts. */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ServedReach, ServingView } from '@overdeck/contracts';

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../dashboard/server/routes/dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../dashboard/server/routes/dashboard-auth.js')>()),
  resolveRequestCredential: () => auth.credential,
  rejectUnauthorizedDashboardRequest: () => null,
  rejectUnsafeDashboardMutationRequest: () => null,
}));

import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { remoteGateRejection } from '../../../dashboard/server/remote-request-gate.js';
import { makeAgentServingRouteLayer, servedFactsOf } from '../../../dashboard/server/routes/agent-serving.js';
import { _resetAgentDirectoryForTests, forgetAgentDirectory, getAgentDirectory } from '../../../dashboard/server/services/agent-directory.js';
import { invalidatePublicMcpConfig } from '../../mcp/public-mcp.js';
import { getManagedBotJob, insertManagedBotJob, liveManagedBotGrant, revokeManagedBotGrant } from '../../overdeck/managed-bot-authority-records.js';
import { openManagedBotChat } from '../../overdeck/managed-bot-chat-records.js';
import { insertManagedBot, setManagedBotState } from '../../overdeck/managed-bot-records.js';
import { registerClient } from '../client-register.js';
import { publishServe, reachesServed, type ServedRequestFacts, ServeError, type ServePublishDeps } from '../serve-publish.js';
import { catalogTags } from '../tags-catalog.js';

const HERE = '11111111-1111-4111-8111-111111111111';
const T0 = Date.parse('2026-12-31T12:00:00.000Z');
const [QA, OPS] = [`mb_${'a'.repeat(32)}`, `mb_${'b'.repeat(32)}`];
const OWNER = { id: HERE, label: 'You', administers: true };
const LOCAL: ServedRequestFacts = { ingress: null, local: true, clientIp: '127.0.0.1', host: '127.0.0.1:3011' };
const LAN: ServedRequestFacts = { ingress: null, local: false, clientIp: '192.168.1.50', host: '192.168.1.20:3011' };
const PUBLIC = 'https://desk.example.com';

let db: OverdeckTestDb;
let now: number;
let facts: ServedRequestFacts;
let publicOrigins: string[];
let changed: ReturnType<typeof vi.fn<() => void>>;
const NO_CALLS = { door: null as never, perMinute: () => true, perHour: () => true };
const deps = (): ServePublishDeps => ({ now: () => now, loopbackOrigin: () => 'http://127.0.0.1:3011', publicOrigins: () => publicOrigins, changed });

let revision = 0;
const op = () => ({ id: `operation-${++revision}`, fingerprint: 'x' });
function bot(id: string, name: string): void {
  insertManagedBot({
    id, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle: name.toLowerCase(), name, purpose: 'Knows /home/me/secret-project', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['overdeck', 'secret-project'], skills: ['internal-deploy'],
  }, op(), T0);
}

async function door(method: string, path: string, body?: unknown, operator: unknown = OWNER): Promise<{ status: number; text: string; json: any }> {
  const layer = makeAgentServingRouteLayer({ ...NO_CALLS, ...deps(), editor: async () => operator as never, factsOf: () => facts });
  const init = body === undefined ? { method } : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  const text = new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body);
  return { status: response.status, text, json: JSON.parse(text) };
}
const cardOf = (id: string) => door('GET', `/a2a/${id}/.well-known/agent-card.json`);
const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof ServeError) return error.code;
    throw error;
  }
  return 'done';
};
const publish = (input: Record<string, unknown> = {}) => publishServe.publish(OWNER, { target: QA, name: 'QA', description: 'Tests phone apps.', skills: ['mobile-qa'], ...input }, deps());

beforeEach(() => {
  db = setupOverdeckTestDb();
  now = T0;
  facts = LOCAL;
  publicOrigins = [];
  changed = vi.fn();
  bot(QA, 'Tester');
  bot(OPS, 'Ops');
  catalogTags.edit(OWNER, { id: `${HERE}/${QA}`, ownerId: `operator:${HERE}` }, 0, { tags: ['mobile-qa', 'payroll'] }, T0);
});
afterEach(() => {
  invalidatePublicMcpConfig();
  _resetAgentDirectoryForTests();
  teardownOverdeckTestDb(db);
});

describe('publish.ac1: only what was published can be found, with only what was chosen for it', () => {
  it('serves nothing until the operator publishes one bot, and then only that one', async () => {
    const before = await door('GET', '/api/agent-directory/serving');
    expect(before.json.served).toEqual([]);
    expect((before.json as ServingView).candidates.map(({ name }) => name).sort()).toEqual(['Ops', 'Tester']);
    for (const guess of [QA, OPS, 'f'.repeat(32), `${HERE}%2F${QA}`]) expect(await cardOf(guess)).toMatchObject({ status: 404, json: { error: 'not found' } });

    const { json } = await door('POST', '/api/agent-directory/serving', { target: QA, description: 'Tests phone apps.', skills: ['mobile-qa'] });
    expect(json.served).toHaveLength(1);
    expect((await cardOf(json.servedId)).status).toBe(200);
    expect(json.candidates.map(({ botId }: { botId: string }) => botId)).toEqual([OPS]);
    expect((await cardOf(OPS)).status).toBe(404);
  });

  it('the card names the chosen tags, one binding, and nothing private', async () => {
    const id = publish();
    const { text, json } = await cardOf(id);
    expect(json).toMatchObject({
      name: 'QA', description: 'Tests phone apps.', skills: [{ id: 'mobile-qa' }],
      supportedInterfaces: [{ url: `http://127.0.0.1:3011/a2a/${id}`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    });
    // `11111111-` is the start of HERE. The hyphen keeps it out of the random served ID, which the card holds (PAN-8495).
    expect(text).not.toMatch(/payroll|secret-project|internal-deploy|\/home|Tester|Ops|mb_|11111111-/);
    // The client of PAN-8205 takes it as it is.
    const base = `http://127.0.0.1:3011/a2a/${id}`;
    const { agent } = await registerClient({ cardUrl: base, gateway: 'desk' }, {
      gateway: () => ({ name: 'desk', baseUrl: base, keyRef: 'GATEWAY_DESK_KEY', headers: {}, models: [] }) as never,
      readKey: async () => 'oda_key',
      fetchImpl: (async (_url: string, init: RequestInit) => {
        const rpc = init.method === 'POST' ? JSON.parse(String(init.body)) as { id: string } : null;
        return new Response(rpc ? JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32001, message: 'Task not found' } }) : text, { status: 200, headers: { 'content-type': 'application/json' } });
      }) as never,
    });
    expect(agent).toMatchObject({ binding: 'JSONRPC', endpoint: base });
  });

  it('a tag that the bot loses leaves the card, and one it never had cannot be published', () => {
    const id = publish({ skills: ['mobile-qa', 'payroll'] });
    catalogTags.edit(OWNER, { id: `${HERE}/${QA}`, ownerId: `operator:${HERE}` }, 1, { tags: ['mobile-qa'] }, T0);
    expect((publishServe.card(id)!['skills'] as Array<{ id: string }>).map((skill) => skill.id)).toEqual(['mobile-qa']);
    expect(codeOf(() => publishServe.publish(OWNER, { target: OPS, description: 'x', skills: ['mobile-qa'] }, deps()))).toBe('invalid-request');
  });

  it('a conversation is served through its bot, and one without a bot is refused', () => {
    const { chat } = openManagedBotChat({
      id: 'mbc_1', botId: QA, hostId: HERE, hostIsLocal: true, kind: 'side', threadKey: 'thread:1', projectKey: null, title: 'One', owner: { kind: 'operator', id: HERE, label: 'You' },
      installation: HERE, source: 'dashboard', runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' },
    }, T0);
    db.raw().prepare('UPDATE managed_bot_chats SET conversation = ? WHERE id = ?').run('20261231-0001', chat.id);
    expect(codeOf(() => publish({ target: 'conversation:20261231-0002' }))).toBe('not-a-bot');
    const id = publish({ target: 'conversation:20261231-0001' });
    expect(publishServe.live(id)?.botId).toBe(QA);
    expect(JSON.stringify(publishServe.card(id))).not.toContain('20261231');
    expect([...publishServe.servedConversations(['20261231-0001', '20261231-0002'])]).toEqual(['20261231-0001']);
  });

  it.each([
    ['somebody else than the operator', null, {}, 'not-allowed'],
    ['a sign-in that may not administer', { ...OWNER, administers: false }, {}, 'not-allowed'],
    ['another owner', { ...OWNER, id: '22222222-2222-4222-8222-222222222222' }, {}, 'unknown-bot'],
    ['a second time', OWNER, { twice: true }, 'already-published'],
    ['without a description', OWNER, { description: ' ' }, 'invalid-request'],
    ['a credential in the description', OWNER, { description: `use ghp_${'a1'.repeat(18)}` }, 'invalid-request'],
  ])('refuses %s', (_what, operator, { twice, ...input }: Record<string, unknown>, code) => {
    if (twice) publish();
    expect(codeOf(() => publishServe.publish(operator, { target: QA, description: 'x', ...input }, deps()))).toBe(code);
  });
});

describe('publish.ac2: nothing listens for others by default, and unpublishing ends everything at once', () => {
  const at = (reach: ServedReach, origin: string) => ({ reach, origin });
  const relay: ServedRequestFacts = { ingress: 'relay', local: false, clientIp: '203.0.113.9', host: 'desk.example.com' };

  it.each<[string, { reach: ServedReach; origin: string }, ServedRequestFacts, boolean]>([
    ['loopback, from here', at('loopback', 'http://127.0.0.1:3011'), LOCAL, true],
    ['loopback, by the name of this computer', at('loopback', 'http://127.0.0.1:3011'), { ...LOCAL, host: 'localhost:3011' }, true],
    ['loopback, a page that rebinds its name', at('loopback', 'http://127.0.0.1:3011'), { ...LOCAL, host: 'evil.example' }, false],
    ['loopback, from the local network', at('loopback', 'http://127.0.0.1:3011'), LAN, false],
    ['loopback, from the local network with a false Host', at('loopback', 'http://127.0.0.1:3011'), { ...LAN, host: '127.0.0.1:3011' }, false],
    ['loopback, from the internet', at('loopback', 'http://127.0.0.1:3011'), { ...relay, host: '127.0.0.1:3011' }, false],
    ['private, at its address', at('private', 'http://192.168.1.20:3011'), LAN, true],
    ['private, at another address', at('private', 'http://192.168.1.20:3011'), { ...LAN, host: '192.168.1.21:3011' }, false],
    ['private, from a public address', at('private', 'http://192.168.1.20:3011'), { ...LAN, clientIp: '203.0.113.9' }, false],
    ['private, caller unknown', at('private', 'http://192.168.1.20:3011'), { ...LAN, clientIp: 'unknown' }, false],
    ['private, through the relay', at('private', PUBLIC), relay, false],
    ['a Tailscale address, from the tailnet', at('private', 'https://desk.tail1.ts.net'), { ...LAN, clientIp: '100.101.1.1', host: 'desk.tail1.ts.net' }, true],
    ['a local address, from a provider network', at('private', 'http://192.168.1.20:3011'), { ...LAN, clientIp: '100.101.1.1' }, false],
    ['public, through the relay', at('public', PUBLIC), relay, true],
    ['public, at an address that is no longer switched on', at('public', 'https://old.example.com'), { ...relay, host: 'old.example.com' }, false],
    ['public, through the shared address', at('public', PUBLIC), { ...relay, ingress: 'gateway' }, false],
  ])('%s', (_what, served, asked, reached) => {
    expect(reachesServed(served, asked, [PUBLIC])).toBe(reached);
  });

  it('publishes to this computer unless the operator says otherwise, and to the internet only after a second yes', async () => {
    const id = publish();
    facts = LAN;
    expect((await cardOf(id)).status).toBe(404);
    publishServe.unpublish(OWNER, id, deps());

    const open = (input: Record<string, unknown>) => codeOf(() => publish({ reach: 'public', origin: PUBLIC, ...input }));
    expect(open({})).toBe('public-not-confirmed');
    expect(open({ confirmPublic: 'true' })).toBe('public-not-confirmed');
    expect(open({ confirmPublic: true })).toBe('public-off');
    publicOrigins = [PUBLIC];
    expect(open({ confirmPublic: true, origin: 'https://elsewhere.example.com' })).toBe('public-off');
    expect(open({ confirmPublic: true })).toBe('done');
  });

  it.each([
    ['http://example.com', 'invalid-address'], ['http://169.254.169.254', 'invalid-address'], ['http://0.0.0.0:3011', 'invalid-address'],
    ['http://me:pw@192.168.1.20', 'invalid-address'], ['http://192.168.1.20/path', 'invalid-address'], ['192.168.1.20:3011', 'invalid-address'],
    ['http://192.168.1.20:3011', 'done'], ['https://desk.internal.example', 'done'],
  ])('a private address %s: %s', (origin, code) => {
    expect(codeOf(() => publish({ reach: 'private', origin }))).toBe(code);
  });

  it('the gate of the internet stays shut on a default install, and then opens only these two addresses', () => {
    const id = 'a'.repeat(32);
    const passes = (method: string, path: string, funnel = true) => remoteGateRejection(HttpServerRequest.fromWeb(new Request(`http://desk.example.com${path}`, { method, headers: funnel ? { 'tailscale-funnel-request': '?1' } : {} }))) === null;
    invalidatePublicMcpConfig();
    expect(passes('GET', `/a2a/${id}/.well-known/agent-card.json`)).toBe(false);
    writeFileSync(join(db.home, 'config.yaml'), 'mcp:\n  public:\n    enabled: true\n');
    invalidatePublicMcpConfig();
    expect(passes('GET', `/a2a/${id}/.well-known/agent-card.json`)).toBe(true);
    expect(passes('POST', `/a2a/${id}`)).toBe(true);
    for (const [method, path] of [['GET', `/a2a/${id}`], ['POST', `/a2a/${id}/x`], ['POST', `/a2a/..%2Fapi`], ['GET', '/api/agent-directory/serving'], ['POST', '/api/agent-directory/serving'], ['GET', '/a2a/']] as const) {
      expect(passes(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it('the facts of a request come from its socket: a false header makes nobody local', () => {
    const request = (remoteAddress: string, headers: Record<string, string>) => servedFactsOf(
      Object.create(HttpServerRequest.fromWeb(new Request('http://localhost/a2a/x')), { remoteAddress: { value: remoteAddress }, headers: { value: headers } }) as HttpServerRequest.HttpServerRequest);
    expect(request('192.168.1.50', { host: '127.0.0.1:3011', 'x-forwarded-for': '127.0.0.1' })).toMatchObject({ local: false, clientIp: '192.168.1.50' });
    expect(request('127.0.0.1', { host: '127.0.0.1:3011', 'tailscale-funnel-request': '?1' })).toMatchObject({ local: false, ingress: 'funnel' });
  });

  it('unpublishing ends the address, the credentials and the open work, and a new publication has a new address', async () => {
    const id = publish();
    const { id: caller, token } = publishServe.addCaller(OWNER, id, { label: 'Build server' }, deps());
    expect(publishServe.callerOf(token, now)).toMatchObject({ id: caller, servedId: id, botId: QA });
    const principal = { kind: 'a2a', id: caller, label: 'Build server' } as const;
    insertManagedBotJob({ jobId: 'mbj_1', parentJobId: null, principal, installation: HERE, source: 'a2a', botId: QA, hostId: HERE, projectKey: null, text: 'hi', messageId: null, createdAtMs: now }, op(), now);
    expect(getManagedBotJob('mbj_1')?.status).toBe('queued');

    const { json } = await door('DELETE', `/api/agent-directory/serving/${id}`);
    expect(json.served).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(2);
    expect((await cardOf(id)).status).toBe(404);
    expect(publishServe.callerOf(token, now)).toBeNull();
    expect(liveManagedBotGrant(QA, principal, now)).toBeNull();
    expect(getManagedBotJob('mbj_1')?.status).toBe('stopped');
    expect((await door('DELETE', `/api/agent-directory/serving/${id}`)).status).toBe(404);

    const again = publish();
    expect(again).not.toBe(id);
    expect((await cardOf(id)).status).toBe(404);
    expect(publishServe.callerOf(token, now)).toBeNull();
  });

  it('the Agents Directory forgets a published conversation without waiting for its cache', async () => {
    let served = new Set(['20261231-0001']);
    const directory = () => getAgentDirectory(24, {
      now: () => now, listAgentStates: async () => [], getBackendPanes: async () => [], listExternalEntries: async () => [], servedConversations: () => served,
      listConversations: async () => [{ name: '20261231-0001', tmuxSession: 'conv-1', title: 'One', harness: null, model: null, issueId: null, projectKey: null, cwd: '/x', createdAt: new Date(now).toISOString(), endedAt: null, lastActivityAt: null, sessionAlive: false, isWorking: false, pendingInputCount: 0, totalCost: null }],
    } as never).then(({ entries }) => entries.map(({ servedOutside }) => servedOutside));
    expect(await directory()).toEqual([true]);
    served = new Set();
    expect(await directory()).toEqual([true]);
    forgetAgentDirectory();
    expect(await directory()).toEqual([undefined]);
  });

  it('archiving the bot, or taking the grant away on its own page, counts as well', () => {
    const id = publish();
    const { id: caller, token } = publishServe.addCaller(OWNER, id, { label: 'Build server' }, deps());
    revokeManagedBotGrant(liveManagedBotGrant(QA, { kind: 'a2a', id: caller }, now)!.id, now);
    expect(publishServe.callerOf(token, now)).toBeNull();
    expect(publishServe.view(OWNER, deps()).served[0]?.callers).toEqual([]);
    setManagedBotState(QA, 1, 'archive', op(), now);
    expect(publishServe.live(id)).toBeNull();
  });
});
