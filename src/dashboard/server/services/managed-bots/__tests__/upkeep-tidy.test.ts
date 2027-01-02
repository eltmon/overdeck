/** PAN-8193 WI-3: a bot tidies its memory, on a real database with the real files of the notes, the real routes and chats. The model is a fake. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ManagedBotTidy, ManagedBotTidyChange, ManagedBotTidySettings } from '@overdeck/contracts';

import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import { eventually } from '../../../../../../tests/helpers/eventually.js';
import type { ManagedBotQuestion } from '../upkeep-model.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8193-tidy-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8193-test-token');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));
for (const project of ['site', 'shop']) mkdirSync(join(TEST_HOME, project), { recursive: true });
writeFileSync(join(TEST_HOME, 'projects.yaml'), ['projects:', ...['site', 'shop'].flatMap((key) => [`  ${key}:`, `    name: ${key}`, `    path: ${join(TEST_HOME, key)}`, `    issue_prefix: ${key.toUpperCase()}`])].join('\n'));

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { insertManagedBot } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const authority = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const { insertCostEventsTx } = await import('../../../../../lib/overdeck/cost-batch.js');
const spend = await import('../../../../../lib/overdeck/managed-bot-spend-records.js');
const { moveManagedBotChatMessage } = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { makeManagedBotTidyRouteLayer } = await import('../../../routes/managed-bots.js');
const { handleMemoryFacts } = await import('../../../routes/memory-facts.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { bindingManagedBotChats, defaultManagedBotChatsDeps } = await import('../chats-binding.js');
const { storageManagedBotMemory } = await import('../memory-storage.js');
const { gateManagedBotSpend } = await import('../upkeep-limits.js');
const { tidyManagedBotUpkeep } = await import('../upkeep-tidy.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const T0 = Date.parse('2026-12-31T09:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OPS = `mb_${'a'.repeat(32)}`;
const MODEL = 'claude-sonnet-5-6';
const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const OWNER: DashboardCredential = { kind: 'root-session' };
const ADA: DashboardCredential = { kind: 'member', tokenId: 't-ada', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] };
const BOT = { kind: 'token', tokenId: 't', agentId: 'mbot-1', agentKind: 'conversation', scopes: ['read:state', 'tell', 'admin'] } as unknown as DashboardCredential;

let now: number;
let operations = 0;
const op = (): string => `operation-${++operations}`;
let asked: ManagedBotQuestion[];
/** What each question costs, in turn. None: no receipt comes. */
let costs: number[];
/** What the model answers about each part: by the number of the question. */
let reply: (list: { notes: { number: number; text: string }[]; messages: { number: number; text: string }[] }) => unknown | Promise<unknown>;

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const deps = { now: () => now, selfId: async () => HERE };
const memory = storageManagedBotMemory(admission, deps);
const chats = bindingManagedBotChats(admission, { ...defaultManagedBotChatsDeps(() => undefined), ...deps });
const gate = gateManagedBotSpend({ isPriced: () => true, isMetered: () => true, usualUsd: () => null });
const make = () => tidyManagedBotUpkeep(admission, {
  ...deps, isHostThere: async () => true, isDraining: () => false, limits: gate,
  ask: async (question) => {
    asked.push(question);
    const cost = costs.shift();
    if (cost !== undefined) {
      insertCostEventsTx(getOverdeckDatabase(), [{
        ts: new Date(now), issueId: null, agentId: question.agentId, sessionId: null, sessionType: null, provider: 'anthropic', model: MODEL, input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost, requestId: question.agentId, sourceFile: null, costBasis: null,
      }], { maxRows: 1, budgetMs: 1_000, now: () => 0 });
    }
    return reply(JSON.parse(question.prompt.slice(question.prompt.indexOf('{\n'), question.prompt.lastIndexOf('\n}') + 2)));
  },
});
let tidying: ReturnType<typeof make>;

async function call(credential: DashboardCredential | null, method: string, path: string, body: unknown = {}) {
  auth.credential = credential;
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/managed-bots/${path}`, {
    method, headers: { 'x-overdeck-internal-token': 'pan-8193-test-token', 'Content-Type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  }));
  const app = HttpRouter.toHttpEffect(makeManagedBotTidyRouteLayer(tidying));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(app, (run) => Effect.provideService(run, HttpServerRequest.HttpServerRequest, request))));
  return { status: response.status, json: JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as Record<string, any> };
}
const view = async (): Promise<ManagedBotTidy> => (await call(OWNER, 'GET', `${OPS}/tidy`)).json as ManagedBotTidy;
async function save(fields: Partial<ManagedBotTidySettings> = {}): Promise<void> {
  const { status, json } = await call(OWNER, 'POST', `${OPS}/tidy`, { action: 'save', settings: { mode: 'daily', timeZone: 'Europe/Berlin', removeDuplicates: false, ...fields }, revision: (await view()).revision, operationId: op() });
  expect(status, JSON.stringify(json)).toBe(200);
}
async function tidy(): Promise<ManagedBotTidy> {
  const { status, json } = await call(OWNER, 'POST', `${OPS}/tidy`, { action: 'run', operationId: op() });
  expect(status, JSON.stringify(json)).toBe(202);
  await eventually(async () => expect((await view()).runs[0]!.state).not.toBe('running'));
  now += 60_000;
  return view();
}
const decide = (change: Pick<ManagedBotTidyChange, 'id' | 'version'>, decision: string, who: DashboardCredential = OWNER, operationId = op()) =>
  call(who, 'POST', `tidy-changes/${change.id}/decide`, { decision, version: change.version, operationId });

async function add(text: string, project: string | null = 'site', who: DashboardCredential = OWNER, kind = project === null ? 'private' : 'project'): Promise<any> {
  now += 1_000;
  const { status, body } = await memory.add(who, OPS, { kind, ...(project === null ? {} : { project }), text, operationId: op() });
  expect(status, JSON.stringify(body)).toBe(201);
  return (body as { note: unknown }).note;
}
const edit = async (id: string, revision: number, text: string) => (await memory.change(OWNER, id, { action: 'edit', text, revision, operationId: op() })).status;
const texts = async (who: DashboardCredential = OWNER): Promise<string[]> => ((await memory.list(who, OPS)).body as any).notes.map((note: any) => note.text).sort();
const numberOf = (list: readonly { number: number; text: string }[], text: string): number | undefined => list.find((entry) => entry.text === text)?.number;

beforeEach(() => {
  [now, asked, costs, reply] = [T0, [], [], () => ({ changes: [] })];
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  closeOverdeckDatabase();
  for (const file of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, file), { force: true });
  insertManagedBot({
    id: OPS, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle: 'ops', name: 'Ops', purpose: '', avatar: 'bot', runtime: { harness: 'claude-code', model: MODEL, effort: 'high' }, projects: ['site', 'shop'], skills: [],
  }, { id: op(), fingerprint: 'Ops' }, T0);
  authority.insertManagedBotGrant({ id: 'mbg_ada', botId: OPS, principal: { kind: 'member', id: 'org/ada', label: 'ada' }, rights: ['view', 'request', 'reply'], projects: null }, null, now);
  tidying = make();
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('tidy.ac1', () => {
  it('asks a model on a day with something new, and not on the day after', async () => {
    await save();
    expect(await view()).toMatchObject({ next: '2027-01-01T02:00:00.000Z', proposals: [], done: [] });
    await add('Releases go out on Friday');
    await add('Staging is rebuilt at night');
    now = Date.parse('2027-01-01T02:00:30.000Z');
    await tidying.pass();
    expect(asked).toHaveLength(1);
    expect(await view()).toMatchObject({ next: '2027-01-02T02:00:00.000Z', runs: [{ cause: 'schedule', state: 'done', code: null }] });

    // The computer was off for three days: one run, and nothing has changed.
    now = Date.parse('2027-01-05T10:00:00.000Z');
    await tidying.pass();
    await tidying.pass();
    const after = await view();
    expect([asked.length, after.runs.length, after.runs[0], after.next]).toMatchObject([1, 2, { state: 'done', code: 'nothing-new', estimateUsd: null, actualUsd: null }, '2027-01-06T02:00:00.000Z']);
    expect(spend.managedBotSpendSince(OPS, 0, 0)).toHaveLength(1);
  });

  it('tells the model which field each part of a change goes into, because an answer in another field is dropped (PAN-8445)', async () => {
    await add('The shop closes at 18:00 on Fridays.');
    await add('On Fridays the shop closes at 18:00.');
    await tidy();
    const { items } = (asked[0]!.schema as any).properties.changes;
    for (const field of Object.keys(items.properties).filter((name) => name !== 'action' && name !== 'why')) expect(asked[0]!.system, field).toMatch(new RegExp(` in ${field}\\b`));
  });

  it('saves what the operator accepts, shows what it changed, and brings the old text back', async () => {
    const friday = await add('We release every Friday');
    const fact = await add('Releases go out on Friday');
    reply = ({ notes }) => ({ changes: [{ action: 'remove', note: numberOf(notes, 'We release every Friday'), duplicateOf: numberOf(notes, 'Releases go out on Friday'), why: 'The same fact stands there twice.' }] });
    const { proposals: [proposal], runs } = await tidy();
    expect(proposal).toMatchObject({ action: 'delete', projectKey: 'site', before: 'We release every Friday', after: null, why: 'The same fact stands there twice.', sources: [{ kind: 'note', text: 'Releases go out on Friday' }], state: 'open', isAutomatic: false });
    expect(runs[0]).toMatchObject({ made: 1 });
    expect(await texts()).toHaveLength(2);

    const operationId = op();
    expect((await decide(proposal!, 'accept', OWNER, operationId)).json).toMatchObject({ state: 'accepted', replayed: false });
    expect((await decide(proposal!, 'accept', OWNER, operationId)).json).toMatchObject({ state: 'accepted', replayed: true });
    expect(await texts()).toEqual(['Releases go out on Friday']);
    // The Knowledge page reads the same store.
    const knowledge = async () => JSON.parse(new TextDecoder().decode(((await handleMemoryFacts('site')).body as unknown as { body: Uint8Array }).body)).botFacts.map(({ text }: { text: string }) => text).sort();
    expect(await knowledge()).toEqual(['Releases go out on Friday']);

    const { done: [saved], proposals } = await view();
    expect([saved, proposals]).toMatchObject([{ before: 'We release every Friday', after: null, mayUndo: true }, []]);
    expect((await decide(saved!, 'undo')).json).toMatchObject({ state: 'undone' });
    expect(await texts()).toEqual(['Releases go out on Friday', 'We release every Friday']);
    expect(await knowledge()).toHaveLength(2);
    const back = ((await memory.history(OWNER, friday.id)).body as any).revisions;
    expect(back.map(({ action, source, fromRevision }: any) => [action, source, fromRevision])).toEqual([['undo', 'tidy', 1], ['delete', 'tidy', null], ['create', 'dashboard', null]]);
    expect(((await memory.history(OWNER, fact.id)).body as any).revisions).toHaveLength(1);
    // The operator said no, so neither the same proposal nor the same question comes again.
    expect((await tidy()).proposals).toEqual([]);
    expect(asked).toHaveLength(1);
  });

  it('asks about each part by itself, and lets no text cross from one to another', async () => {
    await memory.add(OWNER, OPS, { kind: 'instructions', text: 'Be polite', operationId: op() });
    for (const [text, project] of [['Site one', 'site'], ['Site two', 'site'], ['Shop one', 'shop'], ['Shop two', 'shop'], ['Mine one', null], ['Mine two', null]] as const) await add(text, project);
    await add('Of Ada', null, ADA);
    await add('Also of Ada', null, ADA);
    const write = async (who: DashboardCredential, body: Record<string, unknown>, text: string) => {
      const { chat } = (await chats.open(who, OPS, body)).body as any;
      const { message } = (await chats.send(who, chat.id, { text, operationId: op() })).body as any;
      moveManagedBotChatMessage(message.id, ['waiting'], 'answered', null);
      return chat.id as string;
    };
    await write(OWNER, { kind: 'home', project: 'site' }, `I like short answers, and my key is ${SECRET}`);
    await write(ADA, { kind: 'home', project: 'site' }, 'Ada likes long answers');
    const shared = await write(OWNER, { kind: 'side', thread: 'shared', project: 'site' }, 'Said before she came');
    expect((await chats.invite(OWNER, shared, { principal: { kind: 'member', id: 'org/ada' } })).status).toBe(200);
    now += 1_000;
    await chats.send(OWNER, shared, { text: 'Said to both', operationId: op() });

    // In each part the model tries to add something, and to reach a note that is not in it.
    reply = ({ notes, messages }) => ({ changes: [
      { action: 'add', text: `Seen: ${notes.map(({ text }) => text).sort().join(', ')}`, from: [1], why: 'Worth keeping.' }, { action: 'add', text: 'Without a source', why: 'I think so.' }, { action: 'add', text: `The key is ${SECRET}`, from: [1], why: 'Handy.' },
      { action: 'edit', note: notes.length + 1, text: 'Elsewhere', why: 'Wrong.' }, { action: 'edit', note: 1, text: `Key ${SECRET}`, why: 'Wrong.' }, ...(messages.length > 1 ? [{ action: 'nonsense', why: 'x' }] : []),
    ] });
    const { proposals } = await tidy();
    const seen = asked.map(({ prompt }) => ['Site one', 'Shop one', 'Mine one', 'Ada', 'Be polite', 'short answers', 'Said', SECRET].filter((text) => prompt.includes(text)));
    expect(seen).toEqual([['Shop one'], ['Site one'], ['Mine one', 'short answers']]);
    expect(proposals).toMatchObject([{ action: 'add', projectKey: null, before: null, after: 'Seen: Mine one, Mine two', sources: [{ kind: 'message', text: expect.stringContaining('I like short answers') }] }]);
    expect(JSON.stringify(proposals)).not.toContain(SECRET);

    await decide(proposals[0]!, 'accept');
    expect(await texts()).toContain('Seen: Mine one, Mine two');
    expect(await texts(ADA)).not.toContain('Seen: Mine one, Mine two');
    const { done: [saved] } = await view();
    expect(saved).toMatchObject({ after: 'Seen: Mine one, Mine two', mayUndo: true });
    expect((await decide(saved!, 'undo')).json).toMatchObject({ state: 'undone' });
    expect(await texts()).not.toContain('Seen: Mine one, Mine two');
  });

  it('shows what all questions of a run cost, and no amount when one of them is not known', async () => {
    for (const [text, project] of [['Site one', 'site'], ['Site two', 'site'], ['Shop one', 'shop'], ['Shop two', 'shop'], ['Mine one', null], ['Mine two', null]] as const) await add(text, project);
    costs = [0.2, 0.15, 0.01];
    expect((await tidy()).runs[0]!.actualUsd).toBeCloseTo(0.36);
    for (const project of ['site', 'shop']) await add(`${project} three`, project);
    costs = [0.2];
    expect((await tidy()).runs[0]).toMatchObject({ state: 'done', actualUsd: null });
    expect(asked).toHaveLength(5);
  });

  it('asks about the other parts when the answer about one cannot be used, and about that one again the next time', async () => {
    for (const [text, project] of [['Site one', 'site'], ['Site two', 'site'], ['Shop one', 'shop'], ['Shop two', 'shop']] as const) await add(text, project);
    const isShop = (notes: readonly { text: string }[]) => notes.some(({ text }) => text.startsWith('Shop'));
    reply = ({ notes }) => (isShop(notes) ? 'nonsense' : { changes: [{ action: 'edit', note: 1, text: 'Clear', why: 'Clearer.' }] });
    expect(await tidy()).toMatchObject({ runs: [{ state: 'done', code: 'some-failed', made: 1 }], proposals: [{ projectKey: 'site' }] });
    asked = [];
    expect((await tidy()).runs[0]).toMatchObject({ state: 'failed', code: 'model-failed' });
    expect(asked.map(({ prompt }) => prompt.includes('Shop one'))).toEqual([true]);
  });

  it('removes a word for word duplicate by itself only when that is allowed, and nothing else', async () => {
    await add('Use  port 8080.');
    await add('Use port 8080');
    const twice = await add('Use port 8081');
    await add('Use port 8080', 'shop');
    const first = await tidy();
    expect(first.proposals).toMatchObject([{ action: 'delete', before: 'Use  port 8080.', isAutomatic: false }]);
    await decide(first.proposals[0]!, 'reject');
    await save({ mode: 'off', removeDuplicates: true });
    expect(await tidy()).toMatchObject({ proposals: [], done: [] }); // the operator wants to keep that one

    await add('Use port 8081.');
    reply = ({ notes }) => ({ changes: [{ action: 'remove', note: numberOf(notes, 'Use port 8081.'), why: 'Old.' }] });
    const { done, proposals } = await tidy();
    expect(done).toMatchObject([{ before: 'Use port 8081', isAutomatic: true, state: 'accepted', mayUndo: true }]);
    expect(proposals).toMatchObject([{ before: 'Use port 8081.', isAutomatic: false }]);
    const gone = ((await memory.history(OWNER, twice.id)).body as any).revisions[0];
    expect(gone).toMatchObject({ action: 'delete', source: 'tidy-duplicate' });
    await decide(done[0]!, 'undo');
    await tidy();
    expect((await texts()).filter((text) => text.includes('8081'))).toHaveLength(2);
  });
});

describe('tidy.ac2', () => {
  it('keeps what the operator writes while it runs, and after it proposed', async () => {
    const one = await add('One');
    const two = await add('Two');
    await add('Three');
    let finish: () => void = () => undefined;
    reply = ({ notes }) => new Promise((resolve) => {
      finish = () => resolve({ changes: ['One', 'Two', 'Three'].map((text) => ({ action: 'edit', note: numberOf(notes, text), text: `${text} of the bot`, why: 'Clearer.' })) });
    });
    const { json } = await call(OWNER, 'POST', `${OPS}/tidy`, { action: 'run', operationId: op() });
    expect(json['runs'][0].state).toBe('running');
    await eventually(() => expect(asked).toHaveLength(1));
    expect(await edit(one.id, 1, 'One of the owner')).toBe(200);
    finish();
    await eventually(async () => expect((await view()).runs[0]!.state).toBe('done'));
    const { proposals } = await view();
    expect(proposals.map(({ before, after }) => [before, after]).sort()).toEqual([['Three', 'Three of the bot'], ['Two', 'Two of the bot']]);

    expect(await edit(two.id, 1, 'Two of the owner')).toBe(200);
    const late = proposals.find(({ before }) => before === 'Two')!;
    expect(await decide(late, 'accept')).toMatchObject({ status: 409, json: { code: 'outdated' } });
    expect(await texts()).toEqual(['One of the owner', 'Three', 'Two of the owner']);

    const three = proposals.find(({ before }) => before === 'Three')!;
    await decide(three, 'accept');
    const [saved] = (await view()).done;
    const note = ((await memory.list(OWNER, OPS)).body as any).notes.find(({ text }: any) => text === 'Three of the bot');
    expect(await edit(note.id, 2, 'Three of the owner')).toBe(200);
    expect((await view()).done[0]).toMatchObject({ mayUndo: false });
    expect(await decide(saved!, 'undo')).toMatchObject({ status: 409, json: { code: 'changed-since' } });
    expect(await texts()).toContain('Three of the owner');
  });

  it('removes no note when the one that says the same is gone', async () => {
    const keep = await add('Say it');
    await add('Say it once more');
    reply = ({ notes }) => ({ changes: [{ action: 'remove', note: numberOf(notes, 'Say it once more'), duplicateOf: numberOf(notes, 'Say it'), why: 'Twice.' }] });
    const { proposals: [proposal] } = await tidy();
    await memory.change(OWNER, keep.id, { action: 'delete', revision: 1, operationId: op() });
    expect(await decide(proposal!, 'accept')).toMatchObject({ status: 409, json: { code: 'outdated' } });
    expect(await texts()).toEqual(['Say it once more']);
  });

  it('lets no bot, no teammate and no budget decide', async () => {
    await add('One');
    await add('Two');
    reply = () => ({ changes: [{ action: 'edit', note: 1, text: 'Changed', why: 'Clearer.' }] });
    const { proposals: [proposal] } = await tidy();
    const raised = { dailyUsd: 100, monthlyUsd: null, turnUsd: 1, maxRunning: null, timeZone: 'UTC' };
    spend.saveManagedBotBudget({ id: OPS, hostId: HERE }, 0, raised, { kind: 'operator', id: HERE, label: 'You' }, { id: op(), fingerprint: 'raise' }, now);
    for (const who of [ADA, BOT, null]) {
      expect((await call(who, 'GET', `${OPS}/tidy`)).json).toMatchObject({ code: 'operator-in-person' });
      expect((await call(who, 'POST', `${OPS}/tidy`, { action: 'save', settings: { mode: 'daily', timeZone: 'UTC', removeDuplicates: true }, revision: 0, operationId: op() })).json).toMatchObject({ code: 'operator-in-person' });
      expect((await decide(proposal!, 'accept', who as DashboardCredential)).json).toMatchObject({ code: 'operator-in-person' });
    }
    await tidy();
    expect(await texts()).toEqual(['One', 'Two']);
  });

  it('waits until the bot is idle, and then runs once', async () => {
    await save({ mode: 'weekly' });
    expect((await view()).next).toBe('2027-01-04T02:00:00.000Z');
    await add('One');
    await add('Two');
    now = Date.parse('2027-01-04T02:01:00.000Z');
    const turn = gate.admit({
      key: 'chat', botId: OPS, hostId: HERE, kind: 'chat', jobId: null, requester: { kind: 'operator', id: HERE, label: 'You' }, installation: HERE, source: 'dashboard', model: MODEL, harness: 'claude-code', isLocal: true, unattended: false, chatId: null, subject: 'm', attempt: 1,
    }, now) as { spendId: string };
    await tidying.pass();
    expect(await view()).toMatchObject({ runs: [], next: '2027-01-04T02:00:00.000Z', blocked: { code: 'bot-busy' } });
    now += DAY / 24;
    spend.closeManagedBotSpend(turn.spendId, { unused: true }, now);
    await tidying.pass();
    await tidying.pass();
    expect(await view()).toMatchObject({ runs: [{ state: 'done' }], next: '2027-01-11T02:00:00.000Z', blocked: null });
    expect(asked).toHaveLength(1);
  });

  it('runs a time that came during another run once that has ended', async () => {
    await save();
    await add('One');
    await add('Two');
    now = Date.parse('2027-01-01T01:59:00.000Z');
    let finish: () => void = () => undefined;
    reply = () => new Promise((resolve) => { finish = () => resolve({ changes: [] }); });
    await call(OWNER, 'POST', `${OPS}/tidy`, { action: 'run', operationId: op() });
    await eventually(() => expect(asked).toHaveLength(1));
    now = Date.parse('2027-01-01T02:00:30.000Z');
    await tidying.pass();
    expect(await view()).toMatchObject({ runs: [{ cause: 'manual', state: 'running' }], next: '2027-01-01T02:00:00.000Z' });
    finish();
    await eventually(async () => expect((await view()).runs[0]!.state).toBe('done'));
    await tidying.pass();
    expect(await view()).toMatchObject({ runs: [{ cause: 'schedule', code: 'nothing-new' }, { cause: 'manual' }], next: '2027-01-02T02:00:00.000Z' });
  });

  it('asks nothing while it is off', async () => {
    await save({ mode: 'off' });
    await add('One');
    await add('Two');
    now += 30 * DAY;
    await tidying.pass();
    expect(await view()).toMatchObject({ next: null, runs: [] });
    expect(asked).toEqual([]);
  });
});
