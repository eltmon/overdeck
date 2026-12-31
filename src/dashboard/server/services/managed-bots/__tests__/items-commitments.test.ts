/** PAN-8190 WI-1: what a bot promised, through the served routes and on a real database. Credentials, GitHub, the tracker and agents are fakes. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { KnownPullRequest, ManagedBotItemSources } from '../items-commitments.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8190-items-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8190-test-token');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));

const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { insertManagedBot } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const authority = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { makeManagedBotItemsRouteLayer } = await import('../../../routes/managed-bots.js');
const { chatThreadRequester, emptyChatRecord } = await import('../../chat-threads.js');
const { slackRecordKey, SlackThreadStore } = await import('../../slack-threads.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { commitmentsManagedBotItems, defaultManagedBotItemsDeps } = await import('../items-commitments.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const OPS = `mb_${'a'.repeat(32)}`;
const [HEAD, NEXT_HEAD] = ['a'.repeat(40), 'b'.repeat(40)];

const OWNER: DashboardCredential = { kind: 'root-session' };
const member = (id: string): DashboardCredential => ({ kind: 'member', tokenId: `t-${id}`, userId: id, orgId: 'org', login: id, scopes: [] });
const [ADA, BOB, EVE] = [member('ada'), member('bob'), member('eve')];
const principal = (id: string) => ({ kind: 'member', id: `org/${id}` });

let now: number;
let known: KnownPullRequest | null;
let issueState: string | null;
let operations = 0;
const op = (): string => `operation-${++operations}`;

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const sources: ManagedBotItemSources = {
  ...defaultManagedBotItemsDeps().sources,
  issueState: async () => issueState,
  projectOfIssue: (id) => (id.startsWith('PAN-') ? 'overdeck' : 'site'),
  repositoriesOf: async (key) => (key === 'overdeck' ? [{ host: 'github.com', repository: 'acme/overdeck', forge: 'github' }] : []),
  pullRequest: () => known,
};
const layer = makeManagedBotItemsRouteLayer(commitmentsManagedBotItems(admission, { now: () => now, selfId: async () => HERE, sources }), { act: async () => ({ status: 500, body: {} }) });

async function call(credential: DashboardCredential | null, method: string, path: string, body: unknown = {}) {
  auth.credential = credential;
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/managed-bots${path}`, {
    method,
    headers: { 'x-overdeck-internal-token': 'pan-8190-test-token', 'Content-Type': 'application/json' },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const text = new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body);
  return { status: response.status, text, json: JSON.parse(text) as Record<string, any> };
}

const file = (credential: DashboardCredential, fields: Record<string, unknown> = {}) =>
  call(credential, 'POST', `/${OPS}/items`, { title: 'Send the report', project: 'overdeck', operationId: op(), ...fields });
const change = (credential: DashboardCredential, id: string, fields: Record<string, unknown>) =>
  call(credential, 'POST', `/items/${id}/change`, { operationId: op(), ...fields });
const read = (credential: DashboardCredential | null, id: string) => call(credential, 'GET', `/items/${id}`);
const ids = async (credential: DashboardCredential): Promise<string[]> => (await call(credential, 'GET', '/items')).json['items'].map(({ id }: { id: string }) => id);

/** A session of the bot behind its boundary, that works for `who`. */
async function session(who: DashboardCredential): Promise<{ bot: DashboardCredential; jobId: string }> {
  const { body } = await admission.request({ via: 'credential', credential: who }, OPS, { text: 'Help me', project: 'overdeck', operationId: op() });
  const jobId = (body as { job: { id: string } }).job.id;
  const runner = { kind: 'conversation', id: `mbot-${jobId}` } as const;
  authority.startManagedBotJob(jobId, runner, now);
  authority.confirmManagedBotBoundary(runner);
  return { bot: { kind: 'token', tokenId: 't', agentId: runner.id, agentKind: 'conversation', scopes: ['read:state', 'tell'] } as DashboardCredential, jobId };
}

beforeEach(() => {
  now = Date.parse('2026-12-31T12:00:00.000Z');
  known = { state: 'open', head: HEAD, checks: 'green' };
  issueState = 'in_review';
  closeOverdeckDatabase();
  for (const name of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, name), { force: true });
  insertManagedBot({
    id: OPS, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle: 'ops', name: 'Ops', purpose: '', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['overdeck', 'site'], skills: [],
  }, { id: op(), fingerprint: 'ops' }, now);
  for (const id of ['ada', 'bob', 'eve']) {
    authority.insertManagedBotGrant({ id: `mbg_${id}`, botId: OPS, principal: { kind: 'member', id: `org/${id}`, label: id }, rights: ['view', 'request', 'reply'], projects: ['overdeck'] }, null, now);
  }
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('commitments.ac1', () => {
  it('gives the same item for a repeated event after a restart, and a destination only its summary', async () => {
    const first = await file(ADA, { event: 'slack:Ev01', issue: 'PAN-12', pullRequest: { ref: '#7' } });
    expect(first).toMatchObject({ status: 201, json: { replayed: false, item: { state: 'planned', version: 1, owner: { id: 'org/ada' }, mine: true } } });
    const { id } = first.json['item'];

    closeOverdeckDatabase();
    const again = await file(ADA, { event: 'slack:Ev01', title: 'Another title' });
    expect(again).toMatchObject({ status: 200, json: { replayed: true, item: { id, title: 'Send the report' } } });
    expect(await ids(OWNER)).toEqual([id]);

    expect(await change(ADA, id, { action: 'share', principal: principal('bob'), summary: 'The report is on its way.', version: 1 })).toMatchObject({ status: 200 });
    closeOverdeckDatabase();
    const summary = { detail: 'summary', id, botId: OPS, botName: 'Ops', state: 'planned', summary: 'The report is on its way.', updatedAt: '2026-12-31T12:00:00.000Z' };
    expect((await read(BOB, id)).json).toEqual({ item: summary, history: [] });
    expect((await call(BOB, 'GET', '/items')).json).toEqual({ items: [summary] });
    expect((await change(BOB, id, { action: 'comment', text: 'Hello' })).status).toBe(403);

    // It is read with the access they have now, not with the one they had.
    authority.revokeManagedBotGrant('mbg_bob', now);
    expect((await read(BOB, id)).status).toBe(404);
    expect(await ids(BOB)).toEqual([]);
  });

  it('keeps the same event of two people apart', async () => {
    const [ada, bob] = [await file(ADA, { event: 'slack:Ev01' }), await file(BOB, { event: 'slack:Ev01' })];
    expect([ada.status, bob.status]).toEqual([201, 201]);
    expect(await ids(BOB)).toEqual([bob.json['item'].id]);
  });

  it('refuses a destination without an access of its own, and one a bot adds', async () => {
    const { id } = (await file(ADA)).json['item'];
    expect(await change(ADA, id, { action: 'share', principal: principal('mallory'), summary: 'All of it', version: 1 })).toMatchObject({ status: 409, json: { code: 'no-access' } });
    const { bot } = await session(ADA);
    const own = (await call(bot, 'POST', `/${OPS}/items`, { title: 'From the bot', operationId: op() })).json['item'];
    expect(own).toMatchObject({ owner: { id: 'org/ada' }, projectKey: 'overdeck' });
    expect((await change(bot, own.id, { action: 'share', principal: principal('bob'), summary: 'Leak', version: 1 })).status).toBe(403);
    expect((await read(ADA, own.id)).json['item']).toMatchObject({ version: 1, destinations: [] });
  });
});

describe('commitments.ac2', () => {
  it('lets one of two concurrent edits through and answers the other with one conflict', async () => {
    const { id } = (await file(ADA)).json['item'];
    const answers = await Promise.all([change(ADA, id, { action: 'edit', title: 'One', version: 1 }), change(OWNER, id, { action: 'edit', title: 'Two', version: 1 })]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(answers.find(({ status }) => status === 409)!.json).toMatchObject({ code: 'stale-version', version: 2 });
    const { item, history } = (await read(ADA, id)).json;
    expect(item).toMatchObject({ version: 2, title: answers.find(({ status }) => status === 200)!.json['item'].title });
    expect(history.map(({ action }: { action: string }) => action)).toEqual(['edit', 'create']);
  });

  it('answers a guessed id like one that does not exist', async () => {
    const { id } = (await file(ADA, { title: 'A private plan' })).json['item'];
    const none = `mbi_${'0'.repeat(32)}`;
    for (const stranger of [EVE, null]) {
      expect(await read(stranger, id)).toEqual(await read(stranger, none));
      const guess = { action: 'edit', title: 'Mine', version: 9, operationId: 'operation-guess' };
      expect(await change(stranger as DashboardCredential, id, guess)).toEqual(await change(stranger as DashboardCredential, none, guess));
    }
    expect((await read(EVE, id)).status).toBe(404);
    expect(await ids(EVE)).toEqual([]);
    const { bot } = await session(EVE);
    expect((await read(bot, id)).status).toBe(404);
    expect(await ids(bot)).toEqual([]);
  });

  it('answers a retried request once, and refuses its id for something else', async () => {
    const operationId = op();
    const first = await file(ADA, { operationId });
    expect(await file(ADA, { operationId })).toMatchObject({ status: 200, json: { replayed: true, item: { id: first.json['item'].id } } });
    expect(await file(ADA, { operationId, title: 'Another' })).toMatchObject({ status: 409, json: { code: 'operation-reused' } });
    // Somebody else with the same id learns nothing of the item behind it.
    expect((await file(BOB, { operationId })).text).not.toContain(first.json['item'].id);
  });
});

describe('links', () => {
  it('reads the state of an issue and a pull request from their own records, for the exact commit', async () => {
    const { id } = (await file(ADA, { issue: 'pan-12', pullRequest: { ref: 'https://github.com/acme/overdeck/pull/7' } })).json['item'];
    expect((await read(ADA, id)).json['item']).toMatchObject({ issue: { id: 'PAN-12', state: 'in_review' }, pullRequest: { head: HEAD, state: 'open', checks: 'green', superseded: false } });
    known = { state: 'merged', head: NEXT_HEAD, checks: 'green' };
    issueState = null;
    expect((await read(ADA, id)).json['item']).toMatchObject({
      state: 'planned', issue: { state: null }, pullRequest: { head: HEAD, currentHead: NEXT_HEAD, state: 'merged', checks: null, superseded: true },
    });
  });

  it('refuses what is not in the project of the item, and a pull request nobody knows the commit of', async () => {
    expect(await file(ADA, { issue: 'SITE-1' })).toMatchObject({ status: 409, json: { code: 'link-not-in-project' } });
    expect(await file(ADA, { pullRequest: { ref: 'acme/secret#7' } })).toMatchObject({ status: 409, json: { code: 'link-not-in-project' } });
    expect(await file(ADA, { project: 'site' })).toMatchObject({ status: 403, json: { code: 'project-not-allowed' } });
    known = null;
    expect(await file(ADA, { pullRequest: { ref: '#7' } })).toMatchObject({ status: 409, json: { code: 'unknown-head' } });
    expect((await file(ADA, { pullRequest: { ref: '#7', head: HEAD } })).status).toBe(201);
    expect((await ids(OWNER))).toHaveLength(1);
  });

  it('needs no issue, takes workers of its own person and evidence, and no text that looks like a credential', async () => {
    const { id } = (await file(ADA, { project: null })).json['item'];
    const { jobId } = await session(ADA);
    const { jobId: ofBob } = await session(BOB);
    expect(await change(ADA, id, { action: 'link', worker: ofBob, version: 1 })).toMatchObject({ status: 409, json: { code: 'unknown-worker' } });
    await change(ADA, id, { action: 'link', worker: jobId, version: 1 });
    await change(ADA, id, { action: 'link', evidence: 'https://ci.example/run/1', version: 2 });
    const token = ['ghp', 'A1b2C3d4'.repeat(5).slice(0, 36)].join('_');
    expect(await change(ADA, id, { action: 'comment', text: `Use ${token}` })).toMatchObject({ status: 400, json: { code: 'looks-like-a-credential' } });
    expect((await read(ADA, id)).json['item']).toMatchObject({ version: 3, issue: null, workers: [{ ref: jobId, status: 'running' }], evidence: ['https://ci.example/run/1'] });
  });

  it('links a chat thread only for the person who started its work, or the operator', async () => {
    const [channel, threadTs] = ['C0123456789', '1798718400.000100'];
    const key = slackRecordKey('T1', channel, threadTs)!;
    const store = new SlackThreadStore();
    await store.update(key, () => ({ ...emptyChatRecord({ key, installationId: 'T1', requester: 'U1' }, now), channel, threadTs }) as never, now);
    const record = await sources.thread('slack', key);
    expect(record && chatThreadRequester('slack', record)).toBe('slack/T1/U1');
    const thread = { door: 'slack', key };
    expect(await file(ADA, { thread })).toMatchObject({ status: 409, json: { code: 'unknown-thread' } });
    expect((await file(OWNER, { thread })).json['item']).toMatchObject({ thread });
    expect(await file(OWNER, { thread: { door: 'slack', key: slackRecordKey('T1', channel, '1798718400.000200') } })).toMatchObject({ status: 409, json: { code: 'unknown-thread' } });
  });
});

it('keeps its history: the database refuses to alter or delete a line', async () => {
  await file(ADA);
  const db = authority.managedBotAuthorityDatabase();
  expect(() => db.prepare("UPDATE managed_bot_item_history SET action = 'x'").run()).toThrow('append-only');
  expect(() => db.prepare('DELETE FROM managed_bot_item_history').run()).toThrow('append-only');
});
