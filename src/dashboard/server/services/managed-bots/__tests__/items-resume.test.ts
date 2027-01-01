/** PAN-8190 WI-2: an item that waits, asks, changes hands and ends, through the served routes and on a real database. Credentials, GitHub, the tracker and agents are fakes. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NeedsYouNotification } from '../../../../../lib/push/types.js';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { KnownPullRequest, ManagedBotItemSources } from '../items-commitments.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8190-resume-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8190-test-token');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));

const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { getAgentQuestion, insertAgentQuestion } = await import('../../../../../lib/overdeck/agent-question-records.js');
const { getManagedBot, insertManagedBot, setManagedBotState } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const authority = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const chats = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { getManagedBotEffect } = await import('../../../../../lib/overdeck/managed-bot-effect-records.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { makeManagedBotItemsRouteLayer } = await import('../../../routes/managed-bots.js');
const { makeAgentQuestionService } = await import('../../agent-questions.js');
const { managedBotNeedsYouRows } = await import('../../needs-you-feed.js');
const { startNeedsYouPushService, stopNeedsYouPushService } = await import('../../needs-you-push-service.js');
const { createPushHistory } = await import('../../../../../lib/push/push-history.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { defaultManagedBotEffectsDeps, effectsManagedBotAuthority } = await import('../authority-effects.js');
const { commitmentsManagedBotItems, defaultManagedBotItemsDeps } = await import('../items-commitments.js');
const { resumeManagedBotItems } = await import('../items-resume.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const [OPS, DOCS] = [`mb_${'a'.repeat(32)}`, `mb_${'b'.repeat(32)}`];
const [HEAD, NEXT_HEAD] = ['a'.repeat(40), 'b'.repeat(40)];
const DAY = 86_400_000;

const OWNER: DashboardCredential = { kind: 'root-session' };
const CLI: DashboardCredential = { kind: 'internal-token' };
const member = (id: string): DashboardCredential => ({ kind: 'member', tokenId: `t-${id}`, userId: id, orgId: 'org', login: id, scopes: [] });
const [ADA, EVE] = [member('ada'), member('eve')];

let now: number;
let known: KnownPullRequest | null;
let workers: Record<string, 'running' | 'ended' | 'unknown'>;
let woken: string[];
let delivered: string[];
let askerEnded: boolean;
let operations = 0;
const op = (): string => `operation-${++operations}`;

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const effectsDeps = defaultManagedBotEffectsDeps(() => now);
const merges: string[] = [];
const effects = effectsManagedBotAuthority(admission, {
  ...effectsDeps, projectForbids: () => false,
  executors: { ...effectsDeps.executors, 'pull-request.merge': { current: async () => HEAD, run: async (effect) => { merges.push(effect.resource); return true; } } },
});
/** A step that needs the consent of the operator. */
async function proposeMerge(bot: DashboardCredential): Promise<string> {
  const { status, body } = await effects.propose(bot, { action: 'pull-request.merge', resource: 'acme/overdeck#7', revision: HEAD, operationId: op() });
  expect(status).toBe(202);
  return (body as { effect: { id: string } }).effect.id;
}
const sources: ManagedBotItemSources = {
  ...defaultManagedBotItemsDeps().sources,
  issueState: async () => 'working',
  projectOfIssue: () => 'overdeck',
  repositoriesOf: async () => [{ host: 'github.com', repository: 'acme/overdeck', forge: 'github' }],
  pullRequest: () => known,
  worker: async (ref) => workers[ref] ?? null,
};
const questions = makeAgentQuestionService({
  now: () => now, newId: () => 'q-00000000', isAgent: () => true,
  asker: async () => ({ issueId: null, label: 'Ops', ended: askerEnded }),
  deliver: async (_asker, message) => { delivered.push(message); return { ok: true, receipt: null }; },
  landed: async () => false,
  routes: { forList: () => async () => ({ wakes: false, issueId: null, flywheel: false }), send: async () => null },
});
const itemsDeps = { now: () => now, selfId: async () => HERE, sources };
const items = commitmentsManagedBotItems(admission, itemsDeps);
/** A new one each time, as after a restart. */
const driver = () => resumeManagedBotItems(admission, items, {
  ...itemsDeps, wakeChat: (chatId) => { woken.push(chatId); }, answerQuestion: (credential, id, body) => questions.answer(credential, id, body), changed: () => undefined,
});
const layer = makeManagedBotItemsRouteLayer(items, driver());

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
  return { status: response.status, json: JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as Record<string, any> };
}

const file = async (credential: DashboardCredential, fields: Record<string, unknown> = {}, bot = OPS): Promise<string> =>
  (await call(credential, 'POST', `/${bot}/items`, { title: 'Send the report', operationId: op(), ...(credential.kind === 'token' ? {} : { project: 'overdeck' }), ...fields })).json['item'].id;
const read = (credential: DashboardCredential, id: string) => call(credential, 'GET', `/items/${id}`);
const itemOf = async (credential: DashboardCredential, id: string) => (await read(credential, id)).json['item'];
const versionOf = async (id: string): Promise<number> => (await itemOf(OWNER, id)).version;
const move = async (credential: DashboardCredential, id: string, action: string, fields: Record<string, unknown> = {}) =>
  call(credential, 'POST', `/items/${id}/state`, { action, operationId: op(), ...(action === 'answer' || action === 'reply' ? {} : { version: await versionOf(id) }), ...fields });
const change = async (credential: DashboardCredential, id: string, fields: Record<string, unknown>) =>
  call(credential, 'POST', `/items/${id}/change`, { operationId: op(), version: await versionOf(id), ...fields });

/** What the bots were told, with the bot and whose chat it was in. */
const told = () => {
  // Makes the tables of the chats, when no chat was opened yet.
  chats.listManagedBotChatsWithWork();
  return authority.managedBotAuthorityDatabase()
    .prepare('SELECT c.bot_id AS bot, c.owner_id AS owner, c.id AS chat, m.text FROM managed_bot_chat_messages m JOIN managed_bot_chats c ON c.id = m.chat_id ORDER BY m.seq')
    .all<{ bot: string; owner: string; chat: string; text: string }>();
};

/** A session of the bot behind its boundary that works for `who`, in the chat when one is named. */
async function session(who: DashboardCredential, bot = OPS, chatId?: string): Promise<{ bot: DashboardCredential; jobId: string; name: string }> {
  const { body } = await admission.request({ via: 'credential', credential: who }, bot, { text: 'Help me', project: 'overdeck', operationId: op() });
  const jobId = (body as { job: { id: string } }).job.id;
  const runner = { kind: 'conversation', id: `mbot-${jobId.slice(4)}` } as const;
  authority.startManagedBotJob(jobId, runner, now);
  authority.confirmManagedBotBoundary(runner);
  if (chatId) chats.bindManagedBotChat(chatId, { conversation: runner.id, jobId });
  return { bot: { kind: 'token', tokenId: 't', agentId: runner.id, agentKind: 'conversation', scopes: ['read:state', 'tell'] } as DashboardCredential, jobId, name: runner.id };
}

const ASK = { title: 'Which day?', context: 'The report can go out on two days.', choices: [{ label: 'Monday', effect: 'It goes out on Monday.' }, { label: 'Friday', effect: 'It goes out on Friday.' }], allowFreeAnswer: false };

function grant(id: string, bot: string, projects = ['overdeck']): void {
  authority.insertManagedBotGrant({ id: `mbg_${id}_${bot.slice(3, 4)}`, botId: bot, principal: { kind: 'member', id: `org/${id}`, label: id }, rights: ['view', 'request', 'reply'], projects }, null, now);
}

beforeEach(() => {
  now = Date.parse('2026-12-31T12:00:00.000Z');
  known = { state: 'open', head: HEAD, checks: 'pending' };
  [workers, woken, delivered, askerEnded] = [{}, [], [], false];
  closeOverdeckDatabase();
  for (const name of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, name), { force: true });
  for (const [id, name] of [[OPS, 'Ops'], [DOCS, 'Docs']] as const) {
    insertManagedBot({
      id, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle: name.toLowerCase(), name, purpose: '', avatar: 'bot',
      runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['overdeck'], skills: [],
    }, { id: op(), fingerprint: name }, now);
  }
  for (const id of ['ada', 'eve']) grant(id, OPS);
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('resume.ac1', () => {
  it('keeps the question open when the agent that asked ends, and resumes once with the matching answer', async () => {
    const { bot, jobId, name } = await session(ADA);
    const id = await file(bot);
    expect(await move(bot, id, 'ask', { ask: ASK })).toMatchObject({ status: 200, json: { item: { state: 'needs-you', decision: { kind: 'question', title: 'Which day?', yours: false } } } });
    const question = (await itemOf(OWNER, id)).decision.id as string;
    expect(getAgentQuestion(question)).toMatchObject({ askerKind: 'conversation', askerId: name, status: 'open' });

    askerEnded = true;
    authority.stopManagedBotJobs([jobId], 'stopped', now);
    closeOverdeckDatabase();
    await driver().pass();
    expect(await itemOf(OWNER, id)).toMatchObject({ state: 'needs-you', decision: { id: question, yours: true } });
    expect((await questions.list(OWNER)).body['questions']).toMatchObject([{ id: question, status: 'open', askerEnded: false }]);

    // Nobody but the operator in person, not another question, and only one of its choices.
    for (const who of [ADA, CLI, bot]) expect([403, 404]).toContain((await move(who, id, 'answer', { question, answer: 'Friday' })).status);
    expect(await move(OWNER, id, 'answer', { question: 'q-ffffffff', answer: 'Friday' })).toMatchObject({ status: 409, json: { code: 'other-question' } });
    expect(await move(OWNER, id, 'answer', { question, answer: 'Sunday' })).toMatchObject({ status: 400, json: { code: 'bad-answer' } });
    expect(getAgentQuestion(question)!.status).toBe('open');
    expect(told()).toEqual([]);

    const both = await Promise.all([move(OWNER, id, 'answer', { question, answer: 'Friday' }), questions.answer(OWNER, question, { answer: 'Monday' })]);
    expect(both.map(({ status }) => status).sort()).toEqual([200, 409]);
    const answer = getAgentQuestion(question)!.answer!;
    await driver().pass();
    expect(told()).toMatchObject([{ bot: OPS, owner: 'org/ada', text: expect.stringContaining(`A: ${answer}`) }]);
    expect(delivered).toEqual([]);
    expect(await itemOf(ADA, id)).toMatchObject({ state: 'working', decision: null });

    // A retry of the same answer is no second one; another answer comes too late.
    expect(await move(OWNER, id, 'answer', { question, answer })).toMatchObject({ status: 200, json: { replayed: true } });
    expect((await move(OWNER, id, 'answer', { question, answer: answer === 'Friday' ? 'Monday' : 'Friday' })).status).toBe(409);
    await driver().pass();
    expect(told()).toHaveLength(1);
  });

  it('takes the answer from the card of the question as well, and clears it for every page', async () => {
    const { bot } = await session(ADA);
    const id = await file(bot);
    await move(bot, id, 'ask', { ask: ASK });
    const question = (await itemOf(OWNER, id)).decision.id as string;
    expect((await questions.answer(OWNER, question, { answer: 'Monday' })).status).toBe(200);
    expect((await questions.list(OWNER)).body).toMatchObject({ questions: [], endedIds: [question] });
    await driver().pass();
    expect(await itemOf(ADA, id)).toMatchObject({ state: 'working' });
    expect(told()).toHaveLength(1);
  });

  it('leaves the answer to a worker with the worker while that one runs, and gives it to the bot when it has ended', async () => {
    const id = await file(OWNER);
    workers['agent-pan-1'] = 'running';
    await change(OWNER, id, { action: 'link', worker: 'agent-pan-1' });
    for (const [question, ended] of [['q-11111111', false], ['q-22222222', true]] as const) {
      insertAgentQuestion({ ...ASK, id: question, askerKind: 'agent', askerId: 'agent-pan-1', issueId: null, recommended: null, careful: false, link: null, createdAtMs: now });
      expect((await move(OWNER, id, 'ask', { question })).status).toBe(200);
      askerEnded = ended;
      expect((await move(OWNER, id, 'answer', { question, answer: 'Friday' })).json['item']).toMatchObject({ state: 'working' });
      // The same answer again, because its first receipt was lost.
      expect(await move(OWNER, id, 'answer', { question, answer: 'Friday' })).toMatchObject({ status: 200, json: { replayed: true } });
      expect((await move(OWNER, id, 'answer', { question, answer: 'Monday' })).status).toBe(409);
    }
    expect(delivered).toHaveLength(1);
    expect(told().map(({ text }) => text.includes('Friday'))).toEqual([true, true]);
  });

  it('tells the bot again what it could not be told, after a restart and once', async () => {
    const id = await file(ADA);
    authority.revokeManagedBotGrant('mbg_ada_a', now);
    await move(OWNER, id, 'reply', { text: 'Use the new template' });
    expect(told()).toEqual([]);
    expect(await itemOf(OWNER, id)).toMatchObject({ undelivered: 'no-access' });
    grant('ada2', OPS);
    authority.insertManagedBotGrant({ id: 'mbg_again', botId: OPS, principal: { kind: 'member', id: 'org/ada', label: 'ada' }, rights: ['view', 'request'], projects: null }, null, now);
    closeOverdeckDatabase();
    await Promise.all([driver().pass(), driver().pass()]);
    expect(told()).toMatchObject([{ owner: 'org/ada', text: expect.stringContaining('> Use the new template') }]);
    // Both looks may point at the chat; the message in it is one.
    expect(new Set(woken).size).toBe(1);
    expect(await itemOf(ADA, id)).toMatchObject({ undelivered: null });
  });
});

describe('resume.ac2', () => {
  it('gives an item to another bot with all it holds, wakes only that bot, and gives it no new right', async () => {
    const id = await file(ADA, { issue: 'PAN-12', pullRequest: { ref: '#7' } });
    await change(ADA, id, { action: 'link', evidence: 'https://ci.example/run/1' });
    await call(ADA, 'POST', `/items/${id}/change`, { action: 'comment', text: 'Half done', operationId: op() });
    expect(await move(ADA, id, 'assign', { to: { kind: 'bot', id: DOCS } })).toMatchObject({ status: 409, json: { code: 'cannot-assign' } });
    grant('ada', DOCS);
    const before = await itemOf(ADA, id);
    expect((await move(ADA, id, 'assign', { to: { kind: 'bot', id: DOCS }, reason: 'It is about docs' })).status).toBe(200);
    const after = await itemOf(ADA, id);
    expect(after).toMatchObject({ assignee: { kind: 'bot', id: DOCS, name: 'Docs' }, state: 'working' });
    for (const key of ['issue', 'pullRequest', 'evidence', 'owner', 'destinations']) expect(after[key]).toEqual(before[key]);
    expect((await read(ADA, id)).json['history'].map(({ text }: { text: string | null }) => text)).toContain('Half done');

    await driver().pass();
    expect(told()).toMatchObject([{ bot: DOCS, owner: 'org/ada', text: expect.stringContaining('https://ci.example/run/1') }]);
    expect(woken).toEqual([told()[0]!.chat]);

    const target = await session(ADA, DOCS, woken[0]!);
    expect((await read(target.bot, id)).status).toBe(200);
    expect(admission.rightsAt((await admission.identify({ via: 'credential', credential: target.bot }))!, DOCS)).not.toContain('approve');
    const step = await proposeMerge(target.bot);
    expect((await effects.decide(target.bot, step, { decision: 'approve', digest: getManagedBotEffect(step)!.digest })).status).toBe(403);
    expect([getManagedBotEffect(step)!.status, merges]).toEqual(['waiting', []]);
    const { bot: old } = await session(ADA, OPS);
    expect((await read(old, id)).status).toBe(404);
    expect((await move(target.bot, id, 'assign', { to: { kind: 'bot', id: OPS } })).status).toBe(403);
  });

  it('does not let a superseded check close work, or anything that is still going on', async () => {
    const { bot, jobId } = await session(ADA);
    workers[jobId] = 'running';
    const id = await file(bot, { pullRequest: { ref: '#7' } });
    known = { state: 'open', head: NEXT_HEAD, checks: 'green' };
    const refused = await move(bot, id, 'done', { text: 'All green' });
    expect(refused).toMatchObject({ status: 409, json: { code: 'live-dependency', dependencies: [{ kind: 'pull-request', ref: 'acme/overdeck#7', state: 'superseded by another commit' }] } });
    known = { state: 'merged', head: NEXT_HEAD, checks: 'green' };
    expect((await move(bot, id, 'done')).status).toBe(409);
    // The bot cannot drop the link instead, and only the operator in person can override.
    expect(await change(bot, id, { action: 'edit', pullRequest: null })).toMatchObject({ status: 403, json: { code: 'link-stays' } });
    for (const who of [bot, ADA, CLI]) expect((await move(who, id, 'done', { override: 'I say so' })).status).toBe(403);
    expect((await itemOf(ADA, id)).state).toBe('planned');

    expect((await change(bot, id, { action: 'edit', pullRequest: { ref: '#7', head: NEXT_HEAD } })).status).toBe(200);
    expect(await move(bot, id, 'done')).toMatchObject({ status: 200, json: { item: { state: 'done', dependencies: [] } } });
    expect(await move(ADA, id, 'start')).toMatchObject({ status: 409, json: { code: 'item-closed' } });
  });

  it('keeps the reason of the operator who closes an item early', async () => {
    const id = await file(ADA, { issue: 'PAN-12' });
    expect((await move(ADA, id, 'done')).status).toBe(409);
    expect((await move(OWNER, id, 'done', { override: 'The customer took it back' })).json['item'].state).toBe('done');
    expect((await read(OWNER, id)).json['history'][0]).toMatchObject({ action: 'done-anyway', text: 'The customer took it back (not over: PAN-12, working)' });
  });
});

describe('waiting', () => {
  it('needs a reason and a source, and looks after three days when nothing was heard', async () => {
    const { bot } = await session(ADA);
    const id = await file(bot);
    expect((await move(bot, id, 'wait', { on: { kind: 'other' } })).status).toBe(400);
    expect((await move(bot, id, 'wait', { reason: 'A mail' })).status).toBe(400);
    const waits = await move(bot, id, 'wait', { reason: 'The customer answers by mail', on: { kind: 'other' } });
    expect(waits.json['item']).toMatchObject({ state: 'waiting', wait: { reason: 'The customer answers by mail', checkAt: new Date(now + 3 * DAY).toISOString() } });
    now += 3 * DAY - 1;
    await driver().pass();
    expect(told()).toEqual([]);
    now += 1;
    await Promise.all([driver().pass(), driver().pass()]);
    expect(told()).toMatchObject([{ owner: 'org/ada', text: expect.stringContaining('> The customer answers by mail') }]);
    expect(await itemOf(ADA, id)).toMatchObject({ state: 'working', wait: null });
  });

  it('wakes with the checks of the exact commit, and says so when they are for another one', async () => {
    const id = await file(ADA, { pullRequest: { ref: '#7' } });
    await move(ADA, id, 'wait', { reason: 'CI', on: { kind: 'pull-request' } });
    await driver().pass();
    expect((await itemOf(ADA, id)).state).toBe('waiting');
    known = { state: 'open', head: HEAD, checks: 'red' };
    await driver().pass();
    expect(told().at(-1)!.text).toContain(`are red for commit ${HEAD}`);
    // Red already when it starts to wait again: only news counts.
    await move(ADA, id, 'wait', { reason: 'CI again', on: { kind: 'pull-request' } });
    await driver().pass();
    expect((await itemOf(ADA, id)).state).toBe('waiting');
    // They run again and fail again. That is news, and looking at them in between is no change of the item.
    const { version } = await itemOf(ADA, id);
    known = { state: 'open', head: HEAD, checks: 'pending' };
    await driver().pass();
    expect(await itemOf(ADA, id)).toMatchObject({ state: 'waiting', version });
    known = { state: 'open', head: HEAD, checks: 'red' };
    await driver().pass();
    expect(told()).toHaveLength(2);
    await move(ADA, id, 'wait', { reason: 'CI once more', on: { kind: 'pull-request' } });
    known = { state: 'open', head: NEXT_HEAD, checks: 'green' };
    await driver().pass();
    expect(told()).toHaveLength(3);
    expect(told().at(-1)!.text).toContain(`say nothing about ${HEAD}`);
    expect(await move(ADA, id, 'wait', { reason: 'CI', on: { kind: 'pull-request' } })).toMatchObject({ status: 409, json: { code: 'already-over' } });
  });

  it('goes on when the operator has decided about the step it waits for, whatever the decision is', async () => {
    const { bot } = await session(OWNER);
    const effect = await proposeMerge(bot);
    const id = await file(bot);
    expect((await move(bot, id, 'ask', { effect })).json['item'].decision).toMatchObject({ kind: 'consent', id: effect, action: 'pull-request.merge' });
    await driver().pass();
    expect(told()).toEqual([]);
    expect((await effects.decide(OWNER, effect, { decision: 'deny', digest: getManagedBotEffect(effect)!.digest })).status).toBe(200);
    await driver().pass();
    expect(told().at(-1)!.text).toContain('"denied"');
  });
});

it('answers a repeated request with what it did, also when the same thing would be refused now', async () => {
  const id = await file(ADA, { pullRequest: { ref: '#7' } });
  const wait = { reason: 'CI', on: { kind: 'pull-request' }, checkAt: new Date(now + 60_000).toISOString(), version: 1, operationId: op() };
  expect((await move(ADA, id, 'wait', wait)).status).toBe(200);
  known = { state: 'merged', head: HEAD, checks: 'green' };
  now += DAY;
  expect(await move(ADA, id, 'wait', wait)).toMatchObject({ status: 200, json: { replayed: true } });
  expect(await move(ADA, id, 'wait', { ...wait, reason: 'Another one' })).toMatchObject({ status: 409, json: { code: 'operation-reused' } });
});

it('keeps the operation ids of Overdeck for Overdeck', async () => {
  const { bot } = await session(ADA);
  const id = await file(bot);
  await move(bot, id, 'ask', { ask: ASK });
  const question = (await itemOf(OWNER, id)).decision.id as string;
  for (const [operationId, status] of [[`answer:${question}`, 400], [`wake:${id}:2`, 400], [`answer_${question}`, 200]] as const) {
    expect((await change(bot, id, { action: 'comment', text: 'Friday', operationId, version: undefined })).status).toBe(status);
  }
  expect(await move(OWNER, id, 'answer', { question, answer: 'Friday' })).toMatchObject({ status: 200, json: { replayed: false, item: { state: 'working' } } });
});

it('hands an item to the operator, and shows it as one thing that needs them', async () => {
  const { bot } = await session(ADA);
  const id = await file(bot, { title: 'A private plan' });
  expect((await move(bot, id, 'assign', { reason: 'I cannot sign in' })).status).toBe(400);
  expect((await move(bot, id, 'assign', { to: { kind: 'operator' }, reason: 'I cannot sign in' })).json['item']).toBeNull();
  const rows = managedBotNeedsYouRows(now);
  expect(rows).toMatchObject([{ message: 'One item of Ops needs you. See the Bots page.', link: `/bots?view=items&item=${id}` }]);
  expect(JSON.stringify(rows)).not.toContain('private plan');
  expect(told()).toEqual([]);
  await move(OWNER, id, 'assign', { to: { kind: 'bot', id: OPS }, reason: 'Signed in' });
  expect(managedBotNeedsYouRows(now)).toEqual([]);
  expect(told()).toMatchObject([{ bot: OPS, owner: 'org/ada' }]);
});

it('tells the bot nothing in a chat others read, and shows a session there no items', async () => {
  const { chat } = chats.openManagedBotChat({
    id: 'mbc_shared', botId: OPS, hostId: HERE, hostIsLocal: true, kind: 'side', threadKey: 'chat:shared', owner: { kind: 'member', id: 'org/ada', label: 'ada' },
    installation: 'org', source: 'team', title: 'Plan', projectKey: 'overdeck', runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' },
  }, now);
  const id = await file(ADA, { chat: chat.id });
  const alone = await session(ADA, OPS, chat.id);
  expect((await read(alone.bot, id)).status).toBe(200);
  chats.inviteToManagedBotChat(chat.id, { kind: 'member', id: 'org/eve', label: 'eve' }, now);
  expect((await read(alone.bot, id)).status).toBe(404);
  await move(ADA, id, 'reply', { text: 'The price is 100' });
  expect(told()).toMatchObject([{ owner: 'org/ada', text: expect.stringContaining('The price is 100') }]);
  expect(told()[0]!.chat).not.toBe(chat.id);
  expect(chats.listManagedBotChatMembers(told()[0]!.chat)).toHaveLength(1);
  expect((await read(EVE, id)).status).toBe(404);

  // Somebody was let into the chat about the item as well. What comes later is not for them either, and the bot can go on.
  const [first] = told();
  chats.inviteToManagedBotChat(first!.chat, { kind: 'member', id: 'org/eve', label: 'eve' }, now);
  await move(ADA, id, 'reply', { text: 'Now it is 200' });
  const last = told().at(-1)!;
  expect(last).toMatchObject({ owner: 'org/ada', text: expect.stringContaining('Now it is 200') });
  expect([chat.id, first!.chat]).not.toContain(last.chat);
  expect(chats.listManagedBotChatMembers(last.chat)).toHaveLength(1);
  const next = await session(ADA, OPS, last.chat);
  expect((await read(next.bot, id)).status).toBe(200);
  // The same private chat again, and no new one for each message.
  await move(ADA, id, 'reply', { text: 'Or 300' });
  expect(told().at(-1)!.chat).toBe(last.chat);
});

it('cancels an item without touching its pull request, and tells the bot to stop', async () => {
  const { bot } = await session(ADA);
  const id = await file(bot, { pullRequest: { ref: '#7' } });
  await move(bot, id, 'ask', { ask: ASK });
  const question = (await itemOf(OWNER, id)).decision.id as string;
  expect((await move(bot, id, 'cancel')).status).toBe(403);
  expect((await move(ADA, id, 'cancel', { text: 'Not needed' })).json['item']).toMatchObject({ state: 'canceled', pullRequest: { state: 'open' } });
  expect(getAgentQuestion(question)!.status).toBe('resolved');
  expect(told().at(-1)!.text).toContain('Stop working on it');
});

it('stops only new items when the operator switches them off: steps, chats and items go on', async () => {
  const { chat } = chats.openManagedBotChat({
    id: 'mbc_one', botId: OPS, hostId: HERE, hostIsLocal: true, kind: 'side', threadKey: 'chat:one', owner: { kind: 'operator', id: HERE, label: 'Operator' },
    installation: 'local', source: 'dashboard', title: 'Plan', projectKey: 'overdeck', runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' },
  }, now);
  const { bot } = await session(OWNER, OPS, chat.id);
  const id = await file(bot);
  const effect = await proposeMerge(bot);
  await move(bot, id, 'ask', { effect });
  const switchTo = (action: 'items-off' | 'items-on') => setManagedBotState(OPS, getManagedBot(OPS)!.revision, action, { id: op(), fingerprint: action }, now);
  expect(switchTo('items-off')).toMatchObject({ kind: 'saved', bot: { itemsOff: true, status: 'active' } });

  expect(await call(bot, 'POST', '/me/items', { title: 'Another one', operationId: op() })).toMatchObject({ status: 409, json: { code: 'items-off' } });
  expect(await itemOf(OWNER, id)).toMatchObject({ state: 'needs-you', decision: { kind: 'consent', id: effect } });
  expect((await admission.overview(OWNER)).body).toMatchObject({ waiting: [{ chatId: chat.id, effect: { id: effect, status: 'waiting' } }] });
  expect(chats.getManagedBotChat(chat.id)).toMatchObject({ closedAtMs: null });

  expect(switchTo('items-on')).toMatchObject({ kind: 'saved' });
  expect(getManagedBot(OPS)!.itemsOff).toBeUndefined();
  expect((await call(bot, 'POST', '/me/items', { title: 'Another one', operationId: op() })).status).toBe(201);
});

it('notifies the phone once for a step, a question and a handed item, each at its exact place, and names nothing of them (PAN-8200)', async () => {
  const sent: NeedsYouNotification[] = [];
  const { bot } = await session(ADA);
  const step = await proposeMerge(bot);
  const asked = await file(bot, { title: 'A private plan' });
  await move(bot, asked, 'ask', { ask: ASK });
  const question = (await itemOf(OWNER, asked)).decision.id as string;
  const handed = await file(bot, { title: 'Another private plan' });
  await move(bot, handed, 'assign', { to: { kind: 'operator' }, reason: 'I cannot sign in' });
  const history = createPushHistory({ dir: join(TEST_HOME, 'push') });
  await history.ready();
  vi.useFakeTimers();
  try {
    startNeedsYouPushService({
      readConversationFeed: async () => ({ body: [] }), store: { subscribe: () => () => undefined }, history, now: () => now, isPaused: () => false,
      providers: [{ name: 'fake', hasTargets: async () => true, send: async (n) => { sent.push(n); return [{ target: 'fake:1', ok: true }]; } }],
    });
    await vi.advanceTimersByTimeAsync(15_000);
  } finally {
    stopNeedsYouPushService();
    vi.useRealTimers();
  }
  expect(Object.fromEntries(sent.map(({ tag, url }) => [tag, url]))).toEqual({
    [`bot:${step}`]: `/m/bots?view=approvals&step=${step}`,
    [`bot:${question}`]: `/m/bots?view=items&item=${asked}`,
    [`bot:${handed}`]: `/m/bots?view=items&item=${handed}`,
  });
  expect(sent).toHaveLength(3);
  expect(sent.map(({ category }) => category).sort()).toEqual(['permission', 'question', 'question']);
  // Somebody else may see the locked phone. It offers no button either.
  expect(JSON.stringify(sent)).not.toMatch(/Ops|private|Which day|pull-request|acme|approve"/);
});
