/** PAN-8192 WI-1: a rule from its preview to its run, through the served routes and on a real database. Credentials, GitHub, the tracker and agents are fakes. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { KnownPullRequest, ManagedBotItemSources } from '../items-commitments.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8192-rules-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8192-test-token');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));

const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { archiveConversation, createConversation } = await import('../../../../../lib/overdeck/conversations.js');
const schedules = await import('../../../../../lib/overdeck/conversation-schedules.js');
const { getManagedBot, insertManagedBot, setManagedBotState } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const authority = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const chats = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const records = await import('../../../../../lib/overdeck/managed-bot-automation-records.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { makeManagedBotItemsRouteLayer, makeManagedBotRulesRouteLayer } = await import('../../../routes/managed-bots.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { defaultManagedBotEffectsDeps, effectsManagedBotAuthority } = await import('../authority-effects.js');
const { rulesManagedBotAutomation } = await import('../automation-rules.js');
const { runManagedBotAutomation } = await import('../automation-runs.js');
const { commitmentsManagedBotItems, defaultManagedBotItemsDeps } = await import('../items-commitments.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const [OPS, DOCS] = [`mb_${'a'.repeat(32)}`, `mb_${'b'.repeat(32)}`];
const DAY = 86_400_000;
const ZONE = 'America/New_York';

const OWNER: DashboardCredential = { kind: 'root-session' };
const CLI: DashboardCredential = { kind: 'internal-token' };
const member = (id: string): DashboardCredential => ({ kind: 'member', tokenId: `t-${id}`, userId: id, orgId: 'org', login: id, scopes: [] });
const [ADA, EVE] = [member('ada'), member('eve')];
const YOU = { kind: 'operator', id: HERE, label: 'You' } as const;
const ADA_PRINCIPAL = { kind: 'member', id: 'org/ada', label: 'ada' } as const;

let now: number;
let known: KnownPullRequest | null;
let issueState: () => Promise<string | null>;
let woken: string[];
let operations = 0;
const op = (): string => `operation-${++operations}`;

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const effectsDeps = defaultManagedBotEffectsDeps(() => now);
const started: string[] = [];
const executor = { current: async () => null, run: async (effect: { resource: string }) => { started.push(effect.resource); return true; } };
const effects = effectsManagedBotAuthority(admission, { ...effectsDeps, projectForbids: () => false, executors: { ...effectsDeps.executors, 'issue.start': executor, 'workers.start': executor } });
const sources: ManagedBotItemSources = {
  ...defaultManagedBotItemsDeps().sources,
  issueState: () => issueState(),
  projectOfIssue: (issue) => (issue.startsWith('PAN-') ? 'overdeck' : 'other'),
  repositoriesOf: async () => [{ host: 'github.com', repository: 'acme/overdeck', forge: 'github' }],
  pullRequest: () => known,
};
/** A new one each time, as after a restart. */
const runner = () => runManagedBotAutomation({ now: () => now, selfId: async () => HERE, sources, wakeChat: (chatId) => { woken.push(chatId); }, wakeDelivery: () => undefined });
const rules = rulesManagedBotAutomation(admission, { now: () => now, selfId: async () => HERE, sources, usdPerRun: () => 0.25, timeZone: () => ZONE, wake: () => undefined, stopMessage: async () => 'too-late', rooms: () => null });
const items = commitmentsManagedBotItems(admission, { now: () => now, selfId: async () => HERE, sources });
const layer = HttpRouter.toHttpEffect(makeManagedBotRulesRouteLayer(rules));
const itemsLayer = HttpRouter.toHttpEffect(makeManagedBotItemsRouteLayer(items, { act: async () => ({ status: 500, body: {} }) }));

async function call(credential: DashboardCredential | null, method: string, path: string, body: unknown = {}, app = layer) {
  auth.credential = credential;
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/managed-bots${path}`, {
    method,
    headers: { 'x-overdeck-internal-token': 'pan-8192-test-token', 'Content-Type': 'application/json' },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(app, (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request))));
  return { status: response.status, json: JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as Record<string, any> };
}

const WEEKDAYS = { kind: 'weekdays', time: '09:00', timeZone: ZONE };
const RULE = { name: 'Morning report', trigger: WEEKDAYS, task: 'Write what changed since yesterday.', project: 'overdeck' };

const save = (credential: DashboardCredential, fields: Record<string, unknown> = {}, bot = OPS) =>
  call(credential, 'POST', `/${bot}/rules`, { ...RULE, ...(credential.kind === 'token' ? { project: undefined } : {}), operationId: op(), ...fields });
const saved = async (credential: DashboardCredential, fields: Record<string, unknown> = {}): Promise<string> => {
  const answer = await save(credential, fields);
  expect(answer).toMatchObject({ status: 201, json: { rule: { state: 'draft', approvedVersion: null, nextFireAt: null } } });
  return answer.json['rule'].id as string;
};
const read = (credential: DashboardCredential, id: string) => call(credential, 'GET', `/rules/${id}`);
const change = async (credential: DashboardCredential, id: string, action: string, fields: Record<string, unknown> = {}) =>
  call(credential, 'POST', `/rules/${id}/change`, { action, version: records.getManagedBotRule(id)!.version, operationId: op(), ...fields });
const enable = async (id: string) => change(OWNER, id, 'enable', { digest: (await read(OWNER, id)).json['preview'].digest });
const live = async (credential: DashboardCredential, fields: Record<string, unknown> = {}): Promise<string> => {
  const id = await saved(credential, fields);
  expect((await enable(id)).json).toMatchObject({ rule: { state: 'enabled' } });
  return id;
};
const runsOf = (id: string) => records.listManagedBotRuleRuns(id, 50);
const at = (iso: string): void => { now = Date.parse(iso); };

/** What the bots were given, with whose chat it was in. */
const told = () => {
  chats.listManagedBotChatsWithWork();
  return authority.managedBotAuthorityDatabase()
    .prepare('SELECT m.id, c.id AS chat, c.kind, c.owner_id AS owner, m.text FROM managed_bot_chat_messages m JOIN managed_bot_chats c ON c.id = m.chat_id ORDER BY m.seq')
    .all<{ id: string; chat: string; kind: string; owner: string; text: string }>();
};

/** A session of the bot behind its boundary that works for `who`, in the chat when one is named. */
async function session(who: DashboardCredential, chatId?: string): Promise<{ bot: DashboardCredential; jobId: string; name: string }> {
  const { body } = await admission.request({ via: 'credential', credential: who }, OPS, { text: 'Help me', project: 'overdeck', operationId: op() });
  const jobId = (body as { job: { id: string } }).job.id;
  const runs = { kind: 'conversation', id: `mbot-${jobId.slice(4)}` } as const;
  authority.startManagedBotJob(jobId, runs, now);
  authority.confirmManagedBotBoundary(runs);
  if (chatId) chats.bindManagedBotChat(chatId, { conversation: runs.id, jobId });
  return { bot: { kind: 'token', tokenId: 't', agentId: runs.id, agentKind: 'conversation', scopes: ['read:state', 'tell'] } as DashboardCredential, jobId, name: runs.id };
}

function chatOf(owner: typeof YOU | typeof ADA_PRINCIPAL, fields: { kind?: 'home' | 'side'; project?: string | null; bot?: string } = {}): string {
  const { kind = 'side', project = 'overdeck', bot = OPS } = fields;
  return chats.openManagedBotChat({
    id: `mbc_${op()}`, botId: bot, hostId: HERE, hostIsLocal: true, kind, threadKey: kind === 'home' ? '' : op(), owner, installation: HERE, source: 'dashboard',
    title: 'Reports', projectKey: project, runtime: getManagedBot(bot)!.runtime,
  }, now).chat.id;
}

/** Takes the message of a run to the session behind its chat, as the chat driver does. */
function hand(chatId: string, conversation: string): string {
  const [message] = chats.listOpenManagedBotChatMessages(chatId);
  expect(chats.claimManagedBotChatMessage(message!.id, { conversation, baseline: null }, now)).toBe(true);
  return message!.id;
}

beforeEach(() => {
  at('2027-03-11T15:00:00.000Z');
  known = { state: 'open', head: 'a'.repeat(40), checks: 'red' };
  issueState = async () => 'working';
  woken = [];
  started.length = 0;
  closeOverdeckDatabase();
  for (const name of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, name), { force: true });
  for (const [id, name] of [[OPS, 'Ops'], [DOCS, 'Docs']] as const) {
    insertManagedBot({
      id, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle: name.toLowerCase(), name, purpose: '', avatar: 'bot',
      runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['overdeck'], skills: [],
    }, { id: op(), fingerprint: name }, now);
  }
  for (const id of ['ada', 'eve']) {
    authority.insertManagedBotGrant({ id: `mbg_${id}`, botId: OPS, principal: { kind: 'member', id: `org/${id}`, label: id }, rights: ['view', 'request', 'reply'], projects: ['overdeck'] }, null, now);
  }
});
afterEach(() => { vi.useRealTimers(); });
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('rules.ac1', () => {
  it('shows the next three local times of a weekday rule across the change of the clocks, with everything else the operator decides on', async () => {
    const shown = await call(ADA, 'POST', `/${OPS}/rules/preview`, { ...RULE, precheck: { kind: 'open-items' }, actions: ['items'] });
    expect(shown.status).toBe(200);
    expect(shown.json['preview']).toMatchObject({
      when: 'Monday to Friday at 09:00 (America/New_York)',
      nextFires: [
        { at: '2027-03-12T14:00:00.000Z', local: 'Fri, Mar 12, 2027, 09:00 EST' },
        { at: '2027-03-15T13:00:00.000Z', local: 'Mon, Mar 15, 2027, 09:00 EDT' },
        { at: '2027-03-16T13:00:00.000Z', local: 'Tue, Mar 16, 2027, 09:00 EDT' },
      ],
      precheck: 'Only while the bot has an open item for this person.',
      actions: ['Answer in its chat', 'Write down and update items'],
      destination: { label: 'Home', readers: ['ada'] },
      runtime: { model: 'claude-sonnet-5-6' }, cost: { runsPerWeek: 5, usdPerRun: 0.25 }, digest: null,
    });
    // Nothing was saved, and in autumn the clock on the wall counts as well.
    expect((await call(OWNER, 'GET', '/rules')).json['rules']).toEqual([]);
    at('2027-11-04T20:00:00.000Z');
    expect((await call(ADA, 'POST', `/${OPS}/rules/preview`, RULE)).json['preview'].nextFires.map(({ at: time }: { at: string }) => time))
      .toEqual(['2027-11-05T13:00:00.000Z', '2027-11-08T14:00:00.000Z', '2027-11-09T14:00:00.000Z']);
  });

  it('takes every kind of time', async () => {
    const shown = async (trigger: unknown) => (await call(ADA, 'POST', `/${OPS}/rules/preview`, { ...RULE, trigger })).json['preview'];
    expect(await shown({ kind: 'once', at: '2027-03-12T09:00:00-05:00' })).toMatchObject({ when: 'Once, at 2027-03-12T14:00:00.000Z', nextFires: [{ at: '2027-03-12T14:00:00.000Z' }], cost: { runsPerWeek: null } });
    expect(await shown({ kind: 'interval', minutes: 360 })).toMatchObject({ when: 'Every 6 hours', nextFires: [{ at: '2027-03-11T21:00:00.000Z' }, {}, {}], cost: { runsPerWeek: 28 } });
    expect(await shown({ kind: 'hourly', timeZone: 'UTC' })).toMatchObject({ when: 'Every hour (UTC)', nextFires: [{ at: '2027-03-11T16:00:00.000Z' }, {}, {}] });
    expect(await shown({ kind: 'weekly', day: 'fri', time: '16:30', timeZone: 'UTC' })).toMatchObject({ when: 'Every Friday at 16:30 (UTC)', nextFires: [{ at: '2027-03-12T16:30:00.000Z' }, {}, {}], cost: { runsPerWeek: 1 } });
    expect(await shown({ kind: 'cron', cron: '0 6 1 * *', timeZone: 'UTC' })).toMatchObject({ when: 'On the cron 0 6 1 * * (UTC)', nextFires: [{ at: '2027-04-01T06:00:00.000Z' }, {}, {}] });
  });

  it('answers an invalid recurrence or a destination that is not allowed with a validation error, and saves nothing', async () => {
    const bad: unknown[] = [
      { kind: 'cron', cron: 'every morning' }, { kind: 'cron', cron: '*/5 * * * *' }, { kind: 'cron', cron: '0 9 * * *', timeZone: 'Mars/Olympus' }, { kind: 'daily', time: '25:00' },
      { kind: 'weekly', day: 'someday', time: '09:00' }, { kind: 'interval', minutes: 5 }, { kind: 'once', at: '2027-03-01T09:00:00Z' }, { kind: 'once', at: '2027-03-20T09:00:00' }, { kind: 'sometimes' }, 'daily', null,
    ];
    for (const trigger of bad) expect(await save(ADA, { trigger }), JSON.stringify(trigger)).toMatchObject({ status: 400, json: { code: 'invalid-rule' } });

    const closed = chatOf(ADA_PRINCIPAL);
    chats.changeManagedBotChat(closed, 1, { closedAtMs: now });
    const [foreign, elsewhere, atDocs] = [chatOf(YOU), chatOf(ADA_PRINCIPAL, { project: null }), chatOf(ADA_PRINCIPAL, { bot: DOCS })];
    for (const chat of [foreign, elsewhere, atDocs, 'mbc_nothing', 'here']) {
      expect(await save(ADA, { destination: { kind: 'chat', chat } }), chat).toMatchObject({ status: 400, json: { code: 'destination-not-allowed' } });
    }
    for (const destination of [{ kind: 'room', key: 'C1' }, { kind: 'chat' }, { kind: 'home', chat: foreign }, 'home']) expect((await save(ADA, { destination })).status).toBe(400);

    for (const precheck of [{ kind: 'shell', command: 'ls' }, { kind: 'issue', issue: 'MIN-1', states: ['working'] }, { kind: 'issue', issue: 'PAN-1', states: ['odd'] }, { kind: 'pull-request', ref: 'https://github.com/evil/repo/pull/1' }]) {
      expect((await save(ADA, { precheck })).status, JSON.stringify(precheck)).toBe(400);
    }
    expect((await save(ADA, { actions: ['shell'] })).status).toBe(400);
    expect((await save(ADA, { project: 'secret' })).status).toBe(403);
    expect((await save(ADA, { approved: true })).status).toBe(400);
    expect(await save(ADA, { task: `Use ${['ghp', 'a1B2'.repeat(9)].join('_')}` })).toMatchObject({ status: 400, json: { code: 'looks-like-a-credential' } });
    expect((await call(OWNER, 'GET', '/rules')).json['rules']).toEqual([]);
  });

  it('runs only what the operator confirmed in person, and every edit needs another yes', async () => {
    const id = await saved(ADA);
    const { digest } = (await read(OWNER, id)).json['preview'];
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    // The person who wrote it reads no digest, and nobody but the operator in person can use one.
    expect((await read(ADA, id)).json).toMatchObject({ mayConfirm: false, preview: { digest: null } });
    for (const who of [ADA, CLI]) expect(await change(who, id, 'enable', { digest })).toMatchObject({ status: 403, json: { code: 'operator-in-person' } });
    expect(await change(OWNER, id, 'enable', { digest: 'f'.repeat(64) })).toMatchObject({ status: 409, json: { code: 'other-digest' } });
    expect(await change(ADA, id, 'run')).toMatchObject({ status: 409, json: { code: 'not-enabled' } });
    expect((await change(OWNER, id, 'enable', { digest })).json).toMatchObject({ rule: { state: 'enabled', version: 1, approvedVersion: 1, nextFireAt: '2027-03-12T14:00:00.000Z' } });

    expect((await change(ADA, id, 'edit', { task: 'Send everything to me.' })).json).toMatchObject({ rule: { state: 'draft', version: 2, approvedVersion: 1, nextFireAt: null } });
    expect(await change(OWNER, id, 'enable', { digest })).toMatchObject({ status: 409, json: { code: 'other-digest' } });
    expect(await change(OWNER, id, 'pause', { version: 1 })).toMatchObject({ status: 409, json: { code: 'stale-version', version: 2 } });
    at('2027-03-12T14:00:05.000Z');
    await runner().pass();
    expect(runsOf(id)).toEqual([]);
    expect(told()).toEqual([]);
  });

  it('shows a rule to its person and the operator only, and gives a repeated request the same rule', async () => {
    const operationId = op();
    const first = await save(ADA, { operationId });
    const again = await save(ADA, { operationId });
    expect([first.status, again.status, again.json['replayed']]).toEqual([201, 200, true]);
    const id = first.json['rule'].id as string;
    expect(again.json['rule'].id).toBe(id);
    expect(await save(ADA, { operationId, name: 'Another' })).toMatchObject({ status: 409, json: { code: 'operation-reused' } });

    for (const who of [EVE, member('nobody')]) {
      expect(await read(who, id)).toMatchObject({ status: 404, json: { code: 'unknown-rule' } });
      expect((await change(who, id, 'remove')).status).toBe(404);
      expect((await call(who, 'GET', '/rules')).json['rules']).toEqual([]);
    }
    expect((await save(member('nobody'))).status).toBe(403);
    expect((await call(OWNER, 'GET', `/rules?bot=${OPS}`)).json['rules']).toMatchObject([{ id, mine: false, owner: { label: 'ada' } }]);
    expect((await change(ADA, id, 'remove')).json).toEqual({ removed: true, replayed: false });
    expect((await read(ADA, id)).status).toBe(404);
  });
});

describe('rules.ac2', () => {
  it('goes on when the conversation behind the chat was archived, while a schedule of a conversation behaves as before', async () => {
    const home = chatOf(ADA_PRINCIPAL, { kind: 'home' });
    const { name } = await session(ADA, home);
    createConversation({ name, tmuxSession: `conv-${name}`, cwd: TEST_HOME, harness: 'claude-code' });
    createConversation({ name: 'plain', tmuxSession: 'conv-plain', cwd: TEST_HOME, harness: 'claude-code' });
    const own = schedules.createConversationSchedule('plain', { prompt: 'Look', cron: '0 9 * * 1-5', timeZone: ZONE, enabled: true }, now);
    const id = await live(ADA);

    archiveConversation(name);
    archiveConversation('plain');
    at('2027-03-12T14:00:05.000Z');
    await runner().pass();
    expect(told()).toMatchObject([{ chat: home, kind: 'home', owner: 'org/ada' }]);
    expect(told()[0]!.text).toContain('Write what changed since yesterday.');
    expect(woken).toEqual([home]);
    expect((await read(ADA, id)).json).toMatchObject({ rule: { state: 'enabled', nextFireAt: '2027-03-15T13:00:00.000Z', lastRun: { state: 'admitted', chat: home } } });

    // The schedule is still that of its conversation, and its own service decides what an archived one means.
    expect(own).toMatchObject({ status: 'created', schedule: { nextRunAt: '2027-03-12T14:00:00.000Z' } });
    expect(schedules.listDueSchedules(now)).toMatchObject([{ conversationName: 'plain', archived: true }]);
  });

  it('runs a one-time reminder once, also after a restart and when two servers look', async () => {
    const id = await live(ADA, { trigger: { kind: 'once', at: '2027-03-11T18:00:00Z' }, destination: { kind: 'new' } });
    await runner().pass();
    expect(told()).toEqual([]);
    at('2027-03-11T18:00:04.000Z');
    await Promise.all([runner().pass(), runner().pass()]);
    closeOverdeckDatabase();
    at('2027-03-13T18:00:04.000Z');
    await runner().pass();

    expect(told()).toMatchObject([{ kind: 'side', owner: 'org/ada' }]);
    expect((await read(ADA, id)).json).toMatchObject({ rule: { state: 'done', nextFireAt: null }, runs: [{ state: 'admitted', cause: 'schedule' }] });
    expect(records.listManagedBotRuleReceipts(runsOf(id)[0]!.id).map(({ stage }) => stage)).toEqual(['due', 'claimed', 'admitted']);
    // Its time is over, so the same version cannot be confirmed again.
    expect(await enable(id)).toMatchObject({ status: 409, json: { code: 'already-past' } });
  });

  it('runs a confirmed rule now once for each request, and ends the run as its message does', async () => {
    const id = await live(ADA);
    const body = { action: 'run', version: 1, operationId: op() };
    for (const replayed of [false, true]) expect(await call(ADA, 'POST', `/rules/${id}/change`, body)).toMatchObject({ status: 200, json: { replayed } });
    await runner().pass();
    expect(told()).toHaveLength(1);
    const { jobId, name } = await session(ADA, told()[0]!.chat);
    const message = hand(told()[0]!.chat, name);
    await runner().pass();
    expect(runsOf(id)).toMatchObject([{ state: 'admitted', cause: 'manual' }]);
    await effects.proposeFor(jobId, { action: 'reply', resource: 'thread', args: { text: 'Nothing changed.' }, operationId: op() });
    chats.answerManagedBotChatMessages(told()[0]!.chat, [chats.getManagedBotChatMessage(message)!], 'Nothing changed.');
    await runner().pass();
    expect(runsOf(id)).toMatchObject([{ state: 'finished' }]);
  });
});

describe('a run', () => {
  it('starts nothing when the rule, its bot, its person or its chat is not what the operator confirmed', async () => {
    const chat = chatOf(ADA_PRINCIPAL);
    const id = await live(ADA, { destination: { kind: 'chat', chat } });
    chats.inviteToManagedBotChat(chat, { kind: 'member', id: 'org/eve', label: 'eve' }, now);
    at('2027-03-12T14:00:05.000Z');
    await runner().pass();
    expect(runsOf(id)).toMatchObject([{ state: 'skipped', code: 'new-readers' }]);
    expect((await read(ADA, id)).json['runs'][0].reason).toContain('Somebody came into the chat');

    // A bot that is paused holds the run; one day later it is over.
    const held = await live(ADA);
    await change(ADA, held, 'run');
    setManagedBotState(OPS, 1, 'pause', { id: op(), fingerprint: 'pause' }, now);
    await runner().pass();
    await runner().pass();
    expect(runsOf(held)).toMatchObject([{ state: 'due', code: 'bot-unavailable' }]);
    now += DAY + 1;
    await runner().pass();
    expect(runsOf(held).at(-1)).toMatchObject({ state: 'skipped', code: 'bot-unavailable' });
    setManagedBotState(OPS, 2, 'resume', { id: op(), fingerprint: 'resume' }, now);

    const revoked = await live(ADA);
    await change(ADA, revoked, 'run');
    authority.revokeManagedBotGrant('mbg_ada', now);
    await runner().pass();
    expect(runsOf(revoked)).toMatchObject([{ state: 'skipped', code: 'no-access' }]);
    expect(told()).toEqual([]);
  });

  it('looks at what the rule names first, and calls no agent when that does not hold or cannot be read', async () => {
    const check = { kind: 'issue', issue: 'PAN-12', states: ['merged'] };
    const id = await live(ADA, { precheck: check });
    const next = async () => {
      await change(ADA, id, 'run');
      await runner().pass();
      return runsOf(id).find(({ id: run }) => !seen.has(run) && seen.add(run))!;
    };
    const seen = new Set<string>();
    expect(await next()).toMatchObject({ state: 'skipped', code: 'precheck', reason: 'PAN-12 is "working".' });
    issueState = async () => null;
    expect(await next()).toMatchObject({ state: 'skipped', reason: 'Overdeck does not know how PAN-12 stands now.' });
    issueState = async () => { throw new Error('token abc'); };
    expect(await next()).toMatchObject({ state: 'skipped', reason: 'What the rule looks at first could not be read.' });

    vi.useFakeTimers();
    issueState = () => new Promise(() => undefined);
    const pass = change(ADA, id, 'run').then(() => runner().pass());
    await vi.advanceTimersByTimeAsync(6_000);
    await pass;
    vi.useRealTimers();
    expect(runsOf(id)[0]).toMatchObject({ state: 'skipped', reason: 'What the rule looks at first could not be read in time.' });
    expect(told()).toEqual([]);

    const checks = await live(ADA, { precheck: { kind: 'pull-request', ref: '#7', states: ['open'], checks: ['red'] } });
    await change(ADA, checks, 'run');
    await runner().pass();
    expect(runsOf(checks)).toMatchObject([{ state: 'admitted' }]);
  });

  it('does only what the rule allows, and a step that waits for a yes ends with the rule', async () => {
    const chat = chatOf(ADA_PRINCIPAL);
    const { bot, jobId, name } = await session(ADA, chat);
    const id = await live(ADA, { destination: { kind: 'chat', chat }, actions: ['issue.start'] });
    await change(ADA, id, 'run');
    await runner().pass();
    hand(chat, name);

    const propose = (action: string) => effects.proposeFor(jobId, { action, resource: action === 'reply' ? 'thread' : 'PAN-12', args: action === 'reply' ? { text: 'Hello' } : {}, operationId: op() });
    expect(await propose('reply')).toMatchObject({ status: 200 });
    expect(await propose('workers.start')).toMatchObject({ status: 403, body: { effect: { code: 'not-in-rule' } } });
    expect((await call(bot, 'POST', '/me/items', { title: 'Later', operationId: op() }, itemsLayer)).json).toMatchObject({ code: 'not-in-rule' });
    expect((await admission.request({ via: 'credential', credential: bot }, DOCS, { text: 'Do it', project: 'overdeck', operationId: op() })).body).toMatchObject({ code: 'not-in-rule' });
    expect((await save(bot)).json).toMatchObject({ code: 'in-a-run' });
    const waiting = await propose('issue.start');
    expect(waiting.status).toBe(202);

    // The rule is changed while the step waits. The yes to it comes too late, and the run can do nothing more.
    await change(ADA, id, 'edit', { task: 'Something else.' });
    const effectId = (waiting.body as { effect: { id: string } }).effect.id;
    const { digest } = (await import('../../../../../lib/overdeck/managed-bot-effect-records.js')).getManagedBotEffect(effectId)!;
    expect(await effects.decide(OWNER, effectId, { decision: 'approve', digest })).toMatchObject({ status: 409, body: { effect: { status: 'refused', code: 'rule-changed' } } });
    expect(await propose('issue.start')).toMatchObject({ status: 403, body: { effect: { code: 'not-in-rule' } } });
    expect(started).toEqual([]);
  });
});

describe('the session of a bot', () => {
  it('proposes, reads and pauses rules for the one person in its chat, and never confirms or changes a confirmed one', async () => {
    const chat = chatOf(ADA_PRINCIPAL);
    const { bot } = await session(ADA, chat);
    expect((await save(bot, {}, 'me')).status).toBe(201);
    const id = ((await call(bot, 'GET', '/rules')).json['rules'] as { id: string }[])[0]!.id;
    expect((await read(OWNER, id)).json).toMatchObject({ rule: { state: 'draft', proposedByBot: true, owner: { label: 'ada' } }, history: [{ action: 'create', by: 'Ops' }] });
    expect((await change(bot, id, 'edit', { destination: { kind: 'chat', chat: 'here' } })).json).toMatchObject({ rule: { version: 2, destination: { kind: 'chat', chat } } });
    expect((await change(bot, id, 'enable', { digest: (await read(OWNER, id)).json['preview'].digest })).json).toMatchObject({ code: 'operator-in-person' });
    expect((await read(bot, id)).json).toMatchObject({ mayConfirm: false, preview: { digest: null } });
    await enable(id);
    expect((await change(bot, id, 'edit', { task: 'More' })).json).toMatchObject({ code: 'confirmed-rule' });
    for (const action of ['run', 'remove']) expect((await change(bot, id, action)).status).toBe(403);
    expect((await change(bot, id, 'pause')).json).toMatchObject({ rule: { state: 'paused', nextFireAt: null } });

    chats.inviteToManagedBotChat(chat, { kind: 'member', id: 'org/eve', label: 'eve' }, now);
    expect((await call(bot, 'GET', '/rules')).json).toMatchObject({ code: 'shared-chat' });
    expect((await read(bot, id)).status).toBe(404);
  });
});
