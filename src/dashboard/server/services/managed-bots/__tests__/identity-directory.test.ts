/** PAN-8186 WI-2: one directory, read through the browser route, the CLI verbs and the MCP tool. The credential is a fake. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BotDirectory, ManagedBotEntry } from '@overdeck/contracts';

import type { DashboardCredential } from '../../../routes/dashboard-auth.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8186-directory-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8186-test-token');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { listManagedBots } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const { insertBotTask } = await import('../../../../../lib/overdeck/bot-task-records.js');
const { requiredScopeFor } = await import('../../../route-scopes.js');
const { makeManagedBotsRouteLayer } = await import('../../../routes/managed-bots.js');
const { profilesManagedBotIdentity } = await import('../identity-profiles.js');
const { directoryManagedBotIdentity } = await import('../identity-directory.js');
const { runBotCreate, runBotEdit, runBotList, runBotShow, runBotState } = await import('../../../../../cli/commands/bot-managed.js');
const { runBotTell } = await import('../../../../../cli/commands/bot-tell.js');
const { BOT_TASK_TOOLS } = await import('../../../../../lib/mcp/tools-bot-tasks.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const LAPTOP = '22222222-2222-4222-8222-222222222222';
const GROK = 'odc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const CHATGPT = 'odc_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const BROWSER: DashboardCredential = { kind: 'root-session' };
const CLI: DashboardCredential = { kind: 'internal-token' };
const READER: DashboardCredential = { kind: 'token', tokenId: 't', scopes: ['read:state'] };
const LINK = { id: 'link-1', environmentId: LAPTOP, label: 'Laptop', revokedAt: null as string | null };

let linkState: string;
let links: Array<typeof LINK>;

const signIn = (clientId: string, clientName: string) => ({
  familyId: `f-${clientId}`, clientId, clientName, level: 'message' as const, scopes: ['read:state' as const], createdAt: '2026-12-01T00:00:00.000Z',
  lastUsedAt: null, accessExpiresAt: null, refreshExpiresAt: '2027-12-01T00:00:00.000Z', headless: false, sharedAddress: false,
});

const layer = makeManagedBotsRouteLayer(directoryManagedBotIdentity({
  profiles: profilesManagedBotIdentity({
    now: () => Date.parse('2026-12-30T12:00:00.000Z'),
    self: async () => ({ environmentId: HERE, label: 'Desk' }),
    links: async () => links,
    localProjects: async () => ['overdeck'],
    linkedProjects: () => [],
    defaultModel: () => 'claude-sonnet-5-6',
    defaultHarness: () => 'claude-code',
    runtimeRefusal: async () => null,
  }),
  selfId: async () => HERE,
  links: async () => links,
  linkState: () => linkState,
  listSignIns: async () => [signIn(GROK, 'Cursor'), signIn(CHATGPT, 'ChatGPT')],
}));

async function call(credential: DashboardCredential | null, method: string, path: string, body?: unknown) {
  auth.credential = credential;
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method,
    // The token passes the request check of every route; the fake credential decides who the caller is.
    headers: { 'x-overdeck-internal-token': 'pan-8186-test-token', 'Content-Type': 'application/json' },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const payload = response.body as unknown as { body: Uint8Array };
  return { status: response.status, json: JSON.parse(new TextDecoder().decode(payload.body)) as Record<string, unknown> };
}

let out: string[];
let err: string[];
const cli = {
  callDashboard: async (path: string, init: { method: string; body?: unknown }) => {
    if (path === '/api/fleet/machines') return Response.json([{ environmentId: HERE, label: 'Desk' }, { environmentId: LAPTOP, label: 'Laptop' }]);
    const { status, json } = await call(CLI, init.method, path, init.body);
    return Response.json(json, { status });
  },
  stdout: (line: string) => { out.push(line); },
  stderr: (line: string) => { err.push(line); },
  env: {}, cwd: '/', now: () => 0,
};

let operations = 0;
async function create(bot: Record<string, unknown>): Promise<ManagedBotEntry> {
  const answer = await call(BROWSER, 'POST', '/api/managed-bots', { bot, operationId: `operation-${++operations}` });
  expect(answer.status, JSON.stringify(answer.json)).toBe(201);
  return answer.json['bot'] as ManagedBotEntry;
}

beforeEach(() => {
  linkState = 'online';
  links = [LINK];
  out = [];
  err = [];
  listManagedBots();
  for (const table of ['managed_bots', 'managed_bot_projects', 'managed_bot_operations']) getOverdeckDatabase().exec(`DELETE FROM ${table}`);
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('directory.ac1', () => {
  it('gives the browser, the CLI and a scoped MCP reader the same tagged ids', async () => {
    const here = await create({ name: 'Ops' });
    const there = await create({ name: 'Docs', hostId: LAPTOP });
    const ids = (bots: Array<{ kind: string; id: string }>) => bots.map((bot) => `${bot.kind}:${bot.id}`).sort();
    const expected = [`connected:${GROK}`, `connected:${CHATGPT}`, `managed:${here.id}`, `managed:${there.id}`].sort();

    const browser = await call(BROWSER, 'GET', '/api/managed-bots');
    expect(ids((browser.json as unknown as BotDirectory).bots)).toEqual(expected);
    expect(browser.json['mayManage']).toBe(true);

    expect(await runBotList(cli, { json: true })).toBe(0);
    expect(ids(JSON.parse(out.join('\n')))).toEqual(expected);

    const tool = BOT_TASK_TOOLS.find((candidate) => candidate.name === 'list_bots')!;
    const api = { request: async (method: string, path: string) => call(READER, method, path) };
    const result = await tool.run({}, { api, scopes: ['read:state'], isAgent: false } as never);
    const read = JSON.parse((result.content[0] as { text: string }).text) as BotDirectory;
    expect(ids(read.bots)).toEqual(expected);
    expect(read.mayManage).toBe(false);
  });

  it('shows a connected bot no other connected bot, and a teammate nothing', async () => {
    const own = await call({ kind: 'token', tokenId: 'b', scopes: ['read:state'], oauthClientId: GROK }, 'GET', '/api/managed-bots');
    expect((own.json as unknown as BotDirectory).bots.map((bot) => bot.id)).toEqual([GROK]);
    expect((await call({ kind: 'member', tokenId: 'm', userId: 'u', orgId: 'o', login: 'l', scopes: [] }, 'GET', '/api/managed-bots')).status).toBe(403);
  });

  it('refuses every write of a credential that is not the operator, whatever its scopes', async () => {
    const bot = await create({ name: 'Ops' });
    const others = [
      READER,
      { kind: 'token', tokenId: 'a', scopes: ['admin'] },
      { kind: 'token', tokenId: 'c', scopes: ['approve', 'operate', 'tell'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' },
      { kind: 'device', deviceId: 'd', scopes: ['approve', 'operate'] },
      { kind: 'machine', tokenId: 'm', environmentId: LAPTOP, scopes: ['operate'], actor: 'operator', access: 'operator' },
    ] as unknown as DashboardCredential[];
    const writes = [['POST', '/api/managed-bots'], ['PATCH', `/api/managed-bots/${bot.id}`], ['POST', `/api/managed-bots/${bot.id}/state`], ['POST', '/api/managed-bots/preview']] as const;
    const body = { bot: { name: 'New' }, changes: { name: 'New' }, action: 'pause', revision: 1, operationId: 'operation-other' };
    for (const credential of others) {
      for (const [method, path] of writes) {
        expect(await call(credential, method, path, body), `${credential.kind} ${path}`).toMatchObject({ status: 403, json: { code: 'operator-only' } });
      }
    }
    expect(listManagedBots()).toMatchObject([{ name: 'Ops', status: 'active', revision: 1 }]);
    for (const [method, path] of writes) expect(requiredScopeFor(method, path), path).toBe('admin');
    expect(requiredScopeFor('GET', '/api/managed-bots')).toBe('read:state');
  });

  it.each([['online', 'available'], ['connecting', 'connecting'], ['offline', 'unavailable'], ['unsupported', 'unavailable']])('shows a bot whose computer is %s as %s', async (state, availability) => {
    const bot = await create({ name: 'Docs', hostId: LAPTOP });
    linkState = state;
    expect((await call(READER, 'GET', `/api/managed-bots/find?bot=${bot.id}`)).json['bot']).toMatchObject({ availability });
  });

  it('keeps showing a bot whose computer is no longer linked', async () => {
    await create({ name: 'Docs', hostId: LAPTOP });
    links = [];
    expect(await runBotList(cli, {})).toBe(0);
    expect(out.join('\n')).toMatch(/Docs \(@docs\) +managed +active +Laptop +unavailable \(computer not linked\)/);
  });
});

describe('directory.ac2', () => {
  it('fails for a name of two bots with both candidates, and takes an id or a computer instead', async () => {
    const here = await create({ name: 'Ops' });
    const there = await create({ name: 'Ops', hostId: LAPTOP });
    expect(await runBotState(cli, 'ops', 'pause', {})).toBe(1);
    expect(err[0]).toBe('more than one bot has this name; pass an id (ambiguous-bot)');
    expect(err.join('\n')).toContain(`${here.id}  Ops (@ops)  managed on Desk, active`);
    expect(err.join('\n')).toContain(`${there.id}  Ops (@ops)  managed on Laptop, active`);
    expect(listManagedBots().every((bot) => bot.status === 'active')).toBe(true);

    expect(await runBotState(cli, 'laptop/ops', 'pause', {})).toBe(0);
    expect(await runBotState(cli, `${HERE}/${here.id}`, 'archive', {})).toBe(0);
    expect(Object.fromEntries(listManagedBots().map((bot) => [bot.id, bot.status]))).toEqual({ [here.id]: 'archived', [there.id]: 'paused' });
  });

  it('does not hide a connected bot behind a managed bot of the same name', async () => {
    await create({ name: 'ChatGPT' });
    const answer = await call(CLI, 'GET', '/api/managed-bots/find?bot=chatgpt');
    expect(answer).toMatchObject({ status: 409, json: { code: 'ambiguous-bot' } });
    expect((answer.json['candidates'] as Array<{ kind: string }>).map((candidate) => candidate.kind).sort()).toEqual(['connected', 'managed']);
    expect((await call(CLI, 'GET', '/api/managed-bots/find?bot=chatgpt&kind=managed')).status).toBe(200);
  });

  it('leaves pan bot tell as it was: one POST to the bot task route', async () => {
    const calls: unknown[] = [];
    const task = { id: 'bt_1', bot: { clientId: GROK, name: 'Grok Bot' }, sender: { kind: 'operator', id: null, label: 'the operator' }, status: 'queued' };
    const deps = { ...cli, callDashboard: async (path: string, init: { method: string; body?: unknown }) => { calls.push([init.method, path, init.body]); return Response.json({ task }, { status: 201 }); } };
    expect(await runBotTell(deps, 'Grok Bot', 'Post it', {})).toBe(0);
    expect(calls).toEqual([['POST', '/api/bot-tasks', { bot: 'Grok Bot', text: 'Post it' }]]);
  });
});

describe('the CLI verbs', () => {
  it('creates on a named computer, edits, and prints JSON', async () => {
    expect(await runBotCreate(cli, 'Docs', { host: 'laptop', purpose: 'Keep the docs right', json: true })).toBe(0);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ kind: 'managed', name: 'Docs', hostId: LAPTOP, availability: 'available', inFlight: 0, revision: 1 });
    out = [];
    expect(await runBotEdit(cli, '@docs', { name: 'Handbook', effort: 'low' })).toBe(0);
    expect(out[0]).toBe('Changed Handbook (@docs) on Laptop.');
    out = [];
    expect(await runBotShow(cli, 'handbook', {})).toBe(0);
    expect(out).toContain('Agent:     claude-code · claude-sonnet-5-6 · effort low');
  });

  it('names the computers when --host fits none, and refuses an edit without a change', async () => {
    expect(await runBotCreate(cli, 'Docs', { host: 'tower' })).toBe(1);
    expect(err).toEqual(['No linked computer is named tower.', `  ${HERE}  Desk`, `  ${LAPTOP}  Laptop`]);
    expect(await runBotEdit(cli, 'docs', { project: [], skill: [] })).toBe(1);
    expect(listManagedBots()).toEqual([]);
  });

  it('counts the tasks in flight', async () => {
    const bot = await create({ name: 'Ops' });
    insertBotTask({
      id: 'bt_00000000000000aa', botClientId: bot.id, botName: 'Ops', senderKind: 'operator', senderId: null, senderLabel: 'the operator',
      text: 'x', createdAtMs: 0, expiresAtMs: 1, deliveryState: 'none',
    }, []);
    expect(await runBotState(cli, bot.id, 'pause', {})).toBe(0);
    expect(out).toContain('In flight: 1');
  });
});
