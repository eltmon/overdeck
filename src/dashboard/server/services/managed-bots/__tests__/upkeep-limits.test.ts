/** PAN-8193 WI-1: the budget of a bot, on a real database with the real drivers of its chats, rules and workers. Agents are fakes, and receipts are written as the cost hook writes them. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ManagedBotBudget, ManagedBotLimits, ManagedBotWorkProgress } from '@overdeck/contracts';

import type { WorkerWork } from '../../../../../lib/agents/worker/facts.js';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { RelayMessage } from '../../delegation-conversations.js';
import type { ManagedBotSupervisedWorker } from '../work-supervise.js';
import type { ManagedBotTurn } from '../upkeep-limits.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8193-limits-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8193-test-token');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));
mkdirSync(join(TEST_HOME, 'overdeck'), { recursive: true });
writeFileSync(join(TEST_HOME, 'projects.yaml'), ['projects:', '  overdeck:', '    name: overdeck', `    path: ${join(TEST_HOME, 'overdeck')}`, '    issue_prefix: PAN', '    github_repo: acme/overdeck'].join('\n'));

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { insertCostEventsTx } = await import('../../../../../lib/overdeck/cost-batch.js');
const { insertManagedBot } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const authority = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const { bindManagedBotChat, getManagedBotChat, getManagedBotChatMessage, insertManagedBotChatMessage, openManagedBotChat } = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { fireManagedBotRule, getManagedBotRule, listManagedBotRuleRuns } = await import('../../../../../lib/overdeck/managed-bot-automation-records.js');
const { insertManagedBotHandoff } = await import('../../../../../lib/overdeck/managed-bot-handoff-records.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const conversations = await import('../../../../../lib/overdeck/conversations.js');
const { beginStartAttempt, claimKeptMessages, finishStart } = await import('../../../../../lib/overdeck/kept-start.js');
const { makeManagedBotLimitsRouteLayer } = await import('../../../routes/managed-bots.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { defaultManagedBotEffectsDeps, effectsManagedBotAuthority } = await import('../authority-effects.js');
const { rulesManagedBotAutomation } = await import('../automation-rules.js');
const { runManagedBotAutomation } = await import('../automation-runs.js');
const { defaultManagedBotResumeDeps, resumeManagedBotChats } = await import('../chats-resume.js');
const { bindingManagedBotChats, defaultManagedBotChatsDeps } = await import('../chats-binding.js');
const { defaultManagedBotWorkDispatchDeps, dispatchManagedBotWork } = await import('../work-dispatch.js');
const { defaultManagedBotWorkSources } = await import('../work-targets.js');
const { defaultManagedBotWorkSuperviseDeps, superviseManagedBotWork } = await import('../work-supervise.js');
const { gateManagedBotSpend, limitsManagedBotUpkeep, managedBotBudgetPeriod, managedBotCosts, MANAGED_BOT_RECEIPT_GRACE_MS } = await import('../upkeep-limits.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const THERE = '22222222-2222-4222-8222-222222222222';
const T0 = Date.parse('2026-12-31T12:00:00.000Z');
const HOUR = 3_600_000;
const OPS = `mb_${'a'.repeat(32)}`;
const FAR = `mb_${'b'.repeat(32)}`;
const MODEL = 'claude-sonnet-5-6';
const OWNER: DashboardCredential = { kind: 'root-session' };
const ADA: DashboardCredential = { kind: 'member', tokenId: 't-ada', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] };
const ADA_PRINCIPAL = { kind: 'member', id: 'org/ada', label: 'ada' } as const;
const BUDGET: ManagedBotBudget = { dailyUsd: 3, monthlyUsd: 10, turnUsd: 1, maxRunning: null, timeZone: 'UTC' };

let now: number;
let operations = 0;
const op = (): string => `operation-${++operations}`;

const gateDeps = { isPriced: (model: string) => model === MODEL, isMetered: (harness: string) => harness === 'claude-code', usualUsd: () => null };
const gate = gateManagedBotSpend(gateDeps);
const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const limits = limitsManagedBotUpkeep(admission, { now: () => now, selfId: async () => HERE, gate, usualUsd: () => null });
const layer = HttpRouter.toHttpEffect(makeManagedBotLimitsRouteLayer(limits));

async function call(credential: DashboardCredential | null, method: string, body: unknown = {}, bot = OPS) {
  auth.credential = credential;
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/managed-bots/${bot}/limits`, {
    method, headers: { 'x-overdeck-internal-token': 'pan-8193-test-token', 'Content-Type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(layer, (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  return { status: response.status, json: JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as Record<string, any> };
}
const view = async (bot = OPS): Promise<ManagedBotLimits> => (await call(OWNER, 'GET', {}, bot)).json as ManagedBotLimits;
async function setBudget(budget: Partial<ManagedBotBudget> = {}, bot = OPS): Promise<void> {
  const { status, json } = await call(OWNER, 'POST', { budget: { ...BUDGET, ...budget }, revision: (await view(bot)).revision, operationId: op() }, bot);
  expect(status, JSON.stringify(json)).toBe(200);
}

let receipts = 0;
/** One call of a provider, as the hook writes it. The same id again is a replay. */
function receipt(agentId: string, cost: number, { id = `req-${++receipts}`, at = now, costBasis = null as string | null } = {}): boolean {
  return insertCostEventsTx(getOverdeckDatabase(), [{
    ts: new Date(at), issueId: null, agentId, sessionId: null, sessionType: null, provider: 'anthropic', model: MODEL, input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost, requestId: id, sourceFile: null, costBasis,
  }], { maxRows: 1, budgetMs: 1_000, now: () => 0 }).inserted[0]!;
}

const turn = (key: string, fields: Partial<ManagedBotTurn> = {}): ManagedBotTurn => ({
  key, botId: OPS, hostId: HERE, kind: 'worker', jobId: 'mbj_1', requester: ADA_PRINCIPAL, installation: 'org', source: 'dashboard', model: MODEL, harness: 'claude-code', isLocal: true, unattended: true,
  chatId: null, subject: key, attempt: 1, ...fields,
});
const spend = await import('../../../../../lib/overdeck/managed-bot-spend-records.js');
/** A turn that ran in a session of its own. */
function ran(key: string, cost: number | null, fields: Partial<ManagedBotTurn> = {}): string {
  const admitted = gate.admit(turn(key, fields), now);
  if (!admitted.ok) throw new Error(admitted.code);
  spend.bindManagedBotSpend(admitted.spendId, { agentId: `agent-${key}`, jobId: null });
  if (cost !== null) receipt(`agent-${key}`, cost);
  spend.closeManagedBotSpend(admitted.spendId, { unused: false }, now);
  return admitted.spendId;
}

// The chats.

interface FakeAgent { alive: boolean; rows: RelayMessage[]; turnEnded: boolean }
let agents: Map<string, FakeAgent>;
/** When the account of the agents is refilled. */
let limitedUntil: number | null;
let log: string[];
const agentOf = (name: string): FakeAgent => {
  if (!agents.has(name)) agents.set(name, { alive: false, rows: [], turnEnded: true });
  return agents.get(name)!;
};
const typed = (name: string, role: string, text: string): void => {
  agentOf(name).rows.push({ role, text, createdAt: new Date(now).toISOString() });
  agentOf(name).turnEnded = role === 'assistant';
};
const effects = effectsManagedBotAuthority(admission, { ...defaultManagedBotEffectsDeps(() => now), projectForbids: () => false });
const stopConversation = async (name: string) => {
  log.push(`stop ${name}`);
  agentOf(name).alive = false;
  conversations.markConversationEnded(name);
};
const driver = () => resumeManagedBotChats(admission, effects, {
  ...defaultManagedBotResumeDeps(), now: () => now, selfId: async () => HERE, workingDirectory: async () => TEST_HOME, launchConversation: () => undefined,
  isAlive: async ({ name }) => agentOf(name).alive,
  resume: async (name) => {
    agentOf(name).alive = true;
    conversations.markConversationActive(name);
    return { status: 200, body: null };
  },
  message: async (name, text) => {
    log.push(`send ${name}`);
    typed(name, 'user', text);
    return { status: 200, body: { ok: true } };
  },
  stopConversation, hasTranscript: async () => true, limitedUntil: async () => limitedUntil, canRun: () => true, isDraining: () => false, limits: gate,
  evidence: async ({ name }, mark) => (agentOf(name).rows.some(({ role, text }) => role === 'user' && text.includes(mark)) ? 'delivered' : 'absent'),
  readers: {
    activity: async (name) => ({ kind: 'read', isWorking: !agentOf(name).turnEnded, turnEnded: agentOf(name).turnEnded, lastMessageId: String(agentOf(name).rows.length) }),
    recentMessages: async (name) => agentOf(name).rows,
  },
  toHost: async () => 'away',
});
let resume: ReturnType<typeof driver>;
const chats = bindingManagedBotChats(admission, { ...defaultManagedBotChatsDeps(() => undefined), now: () => now, selfId: async () => HERE, stopConversation });
const openChat = async (who: DashboardCredential, body: Record<string, unknown> = { kind: 'home' }, bot = OPS): Promise<string> => ((await chats.open(who, bot, body)).body as any).chat.id;
const send = async (who: DashboardCredential, chat: string, text = 'How is the build?'): Promise<string> => ((await chats.send(who, chat, { text, operationId: op() })).body as any).message.id;
const statusOf = (id: string): string => [getManagedBotChatMessage(id)!.status, getManagedBotChatMessage(id)!.code].filter(Boolean).join(' ');
const sessionOf = (chat: string): string => getManagedBotChat(chat)!.conversation!;
async function look(times = 1): Promise<void> {
  for (let i = 0; i < times; i++) {
    now += 61_000;
    await resume.pass();
  }
}
/** What the start driver does for the first message of a session. */
function launch(chat: string): string {
  const name = sessionOf(chat);
  const token = beginStartAttempt(name)!;
  typed(name, 'user', claimKeptMessages(name, token)[0]!.text);
  agentOf(name).alive = true;
  finishStart(name, token);
  return conversations.getConversationByName(name)!.tmuxSession;
}

// The workers.

interface FakeWorker extends ManagedBotSupervisedWorker { readonly work: WorkerWork }
let workers: Map<string, FakeWorker>;
let afterConfirm: () => void;
const sources = { ...defaultManagedBotWorkSources(), issueText: async (id: string) => ({ title: `Title of ${id}`, body: 'Text', url: `https://tracker.example/${id}` }) };
const supervision = superviseManagedBotWork(admission, {
  ...defaultManagedBotWorkSuperviseDeps(() => undefined), now: () => now, selfId: async () => HERE, sources, issueState: async () => 'in_progress', hold: () => null, isOurs: () => true, agentAction: async () => 'start',
  runningAgent: async () => null, workspace: async () => ({ repos: ['main'] }), repoKeys: () => ['main'], limits: gate, workerRuntime: async (_issue, { model }) => ({ harness: 'claude-code', model: model ?? MODEL }),
  async launchWorker({ work, confirm }) {
    const refused = await confirm().then(() => null, (error: Error & { code?: string }) => ({ status: 409, body: { code: error.code } }));
    if (refused) return refused;
    afterConfirm();
    const id = `agent-pan-12-worker-${workers.size + 1}`;
    workers.set(id, { report: null, status: 'running', branch: null, work });
    return { status: 200, body: { id } };
  },
  findWorker: async () => null, worker: async (id) => workers.get(id)!,
  async stopWorker(id) { log.push(`stop ${id}`); if (workers.has(id)) workers.set(id, { ...workers.get(id)!, status: 'stopped' }); },
  resumeWorker: async () => false, helpers: async (_issue, ids) => new Map(ids.map((id) => [id, [{ id: `${id}-helper`, external: false, status: null }]])), transcript: async () => null, pullRequests: async () => [],
});
const workEffects = effectsManagedBotAuthority(admission, { ...defaultManagedBotEffectsDeps(() => now), projectForbids: () => false, executors: supervision.executors });
const dispatch = dispatchManagedBotWork(admission, chats, {
  ...defaultManagedBotWorkDispatchDeps(), now: () => now, selfId: async () => HERE, sources, availability: async () => 'available', hostProjects: () => null, hold: () => null, runningAgent: async () => null, messageAgent: vi.fn(),
});
async function workFor(who: DashboardCredential, tasks: readonly Record<string, unknown>[]) {
  const { body } = await dispatch.dispatch(who, OPS, { target: 'https://github.com/acme/overdeck/issues/12', operationId: op() });
  const work = (body as { work: { id: string; chatId: string } }).work;
  const asked = await admission.request({ via: 'credential', credential: who }, OPS, { text: 'Work', project: 'overdeck', operationId: op() });
  const jobId = (asked.body as { job: { id: string } }).job.id;
  const runner = { kind: 'conversation', id: `mbot-${operations}` } as const;
  authority.startManagedBotJob(jobId, runner, now);
  authority.confirmManagedBotBoundary(runner);
  bindManagedBotChat(work.chatId, { conversation: runner.id, jobId });
  const bot: DashboardCredential = { kind: 'token', tokenId: 't', agentId: runner.id, agentKind: 'conversation', scopes: ['read:state', 'tell'] } as DashboardCredential;
  const propose = async (action: string, args: unknown) => {
    const proposed = (await workEffects.propose(bot, { action, resource: 'PAN-12', args, operationId: op() })).body as { effect?: { id: string; digest: string; code: string | null }; code?: string };
    return proposed.effect ?? { id: '', digest: '', code: proposed.code ?? null };
  };
  if (tasks.length > 0) {
    const { id } = await propose('workers.start', { tasks });
    const { getManagedBotEffect } = await import('../../../../../lib/overdeck/managed-bot-effect-records.js');
    const decided = await workEffects.decide(OWNER, id, { decision: 'approve', digest: getManagedBotEffect(id)!.digest });
    expect((decided.body as { effect: { status: string } }).effect.status).toBe('done');
    await supervision.pass();
  }
  return { id: work.id, bot, propose };
}
const tasksOf = async (id: string) => ((await supervision.read(OWNER, id)).body as { work: ManagedBotWorkProgress }).work.tasks.map(({ name, state, code }) => [name, state, code].filter(Boolean).join(' '));

// The rules.

const ruleSources = { projectOfIssue: () => 'overdeck', repositoriesOf: async () => [], issueState: async () => 'working', pullRequest: () => null };
const rules = rulesManagedBotAutomation(admission, { now: () => now, selfId: async () => HERE, sources: ruleSources, usdPerRun: () => null, timeZone: () => 'UTC', wake: () => undefined, stopMessage: async () => 'too-late', rooms: () => null } as Parameters<typeof rulesManagedBotAutomation>[1]);
const runs = runManagedBotAutomation({ now: () => now, selfId: async () => HERE, sources: ruleSources as never, wakeChat: () => undefined, wakeDelivery: () => undefined, limits: gate });
async function liveRule(): Promise<string> {
  const { status, body } = await rules.save(OWNER, OPS, { name: 'Report', trigger: { kind: 'interval', minutes: 60 }, task: 'Write what changed.', project: null, destination: { kind: 'new' }, operationId: op() });
  expect(status, JSON.stringify(body)).toBe(201);
  const { rule, preview } = body as { rule: { id: string; version: number }; preview: { digest: string } };
  const enabled = await rules.change(OWNER, rule.id, { action: 'enable', version: rule.version, digest: preview.digest, operationId: op() });
  expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
  return rule.id;
}

beforeEach(() => {
  [now, agents, limitedUntil, log, workers, afterConfirm] = [T0, new Map(), null, [], new Map(), () => undefined];
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  closeOverdeckDatabase();
  for (const file of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, file), { force: true });
  for (const [id, hostId, name] of [[OPS, HERE, 'Ops'], [FAR, THERE, 'Far']] as const) {
    insertManagedBot({
      id, ownerId: `operator:${HERE}`, hostId, hostLabel: hostId === HERE ? 'Desk' : 'Laptop', hostIsLocal: hostId === HERE, handle: name.toLowerCase(), name, purpose: '', avatar: 'bot',
      runtime: { harness: 'claude-code', model: MODEL, effort: 'high' }, projects: ['overdeck'], skills: [],
    }, { id: op(), fingerprint: name }, T0);
  }
  authority.insertManagedBotGrant({ id: 'mbg_ada', botId: OPS, principal: ADA_PRINCIPAL, rights: ['view', 'request', 'reply', 'stop'], projects: null }, null, now);
  resume = driver();
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(TEST_HOME, { recursive: true, force: true });
});
vi.mock('../../../../../lib/overdeck/managed-bot-authority-records.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../lib/overdeck/managed-bot-authority-records.js')>();
  return {
    ...actual,
    startManagedBotJob: (...args: Parameters<typeof actual.startManagedBotJob>) => {
      const access = actual.startManagedBotJob(...args);
      if (access.ok) actual.confirmManagedBotBoundary(args[1]);
      return access;
    },
  };
});

describe('limits.ac1', () => {
  it('gives the last allowance to one of two launches, and the same try never takes it twice', async () => {
    await setBudget({ dailyUsd: 3 });
    ran('before', 1.5);
    now += MANAGED_BOT_RECEIPT_GRACE_MS;
    // $1.50 is left, and each turn needs $1. The second launch comes from another driver of the same server.
    const first = gate.admit(turn('a'), now);
    const second = gateManagedBotSpend(gateDeps).admit(turn('b'), now);
    expect([first.ok, second]).toMatchObject([true, { ok: false, code: 'budget-reached', resetsAtMs: Date.parse('2027-01-01T00:00:00.000Z') }]);
    expect(gate.admit(turn('a'), now)).toEqual(first);
    expect(await view()).toMatchObject({ running: 1, day: { settledUsd: 1.5, heldUsd: 1, leftUsd: 0.5, limitUsd: 3 } });
  });

  it('starts one of two workers that are ready at the same moment, and the other one once the first has cost less', async () => {
    await setBudget({ dailyUsd: 1.5 });
    const work = await workFor(ADA, [{ name: 'a', brief: 'Do a.' }, { name: 'b', brief: 'Do b.' }]);
    expect(await tasksOf(work.id)).toEqual(['a running', 'b waiting budget-reached']);

    receipt('agent-pan-12-worker-1', 0.2);
    receipt('agent-pan-12-worker-1-helper', 0.1);
    workers.set('agent-pan-12-worker-1', { ...workers.get('agent-pan-12-worker-1')!, report: { seq: 1, at: '', status: 'done', body: 'Done' } as never });
    await supervision.pass();
    now += MANAGED_BOT_RECEIPT_GRACE_MS;
    await supervision.pass();
    expect(await tasksOf(work.id)).toEqual(['a done', 'b running']);
    // The worker and the helper it started are one line, under the job and the person of the work.
    expect((await view()).recent).toMatchObject([{ kind: 'worker', actualUsd: null, endedAt: null }, { kind: 'worker', requester: { id: 'org/ada' }, actualUsd: expect.closeTo(0.3), hostId: HERE }]);
  });

  it('gives the allowance to nobody else when it is taken between the look and the launch', async () => {
    await setBudget({ dailyUsd: 1 });
    afterConfirm = () => expect(gate.admit(turn('late'), now)).toMatchObject({ ok: false, code: 'budget-reached' });
    const work = await workFor(OWNER, [{ name: 'a', brief: 'Do a.' }]);
    expect(await tasksOf(work.id)).toEqual(['a running']);
  });

  it('counts a replayed receipt once, and a late one for the turn it belongs to', async () => {
    const chat = await openChat(ADA);
    const first = await send(ADA, chat);
    await look();
    const agent = launch(chat);
    await look();
    expect(receipt(agent, 0.4, { id: 'req-same' })).toBe(true);
    expect(receipt(agent, 0.4, { id: 'req-same' })).toBe(false);
    const inFirst = now;
    typed(sessionOf(chat), 'assistant', 'It is green.');
    await look(2);
    expect(statusOf(first)).toBe('answered');
    expect((await view()).recent).toMatchObject([{ kind: 'chat', actualUsd: 0.4, requester: { id: 'org/ada' }, jobId: getManagedBotChat(chat)!.jobId }]);

    await send(ADA, chat, 'And now?');
    await look(2);
    receipt(agent, 0.05);
    receipt(agent, 0.1, { at: inFirst });
    expect((await view()).recent.map(({ actualUsd }) => actualUsd)).toEqual([0.05, 0.5]);
    expect((await view()).month.settledUsd).toBeCloseTo(0.55);
    expect(managedBotCosts(now)).toMatchObject({
      settledUsd: expect.closeTo(0.55), by: { bot: [{ label: 'Ops', turns: 2 }], requester: [{ label: 'ada' }], host: [{ label: 'Desk' }], kind: [{ key: 'chat' }], job: [{ key: getManagedBotChat(chat)!.jobId }], source: [{ turns: 2 }] },
    });
  });

  it('shows an estimate without a receipt, or without a price, apart from what was settled, and keeps it against the ceiling', async () => {
    await setBudget({ dailyUsd: 3 });
    ran('silent', null);
    expect((await view()).day).toMatchObject({ heldUsd: 1, unknownTurns: 0 });
    now += MANAGED_BOT_RECEIPT_GRACE_MS;
    ran('unpriced', null);
    receipt('agent-unpriced', 0, { costBasis: 'unknown' });
    now += MANAGED_BOT_RECEIPT_GRACE_MS;
    expect(await view()).toMatchObject({ day: { settledUsd: 0, heldUsd: 0, unknownUsd: 2, unknownTurns: 2, leftUsd: 1 }, recent: [{ actualUsd: null, estimateUsd: 1 }, { actualUsd: null, estimateUsd: 1 }] });
    // Its receipt comes the next hour: now somebody knows.
    receipt('agent-silent', 0.25, { at: T0 + 1 });
    expect((await view()).day).toMatchObject({ settledUsd: 0.25, unknownTurns: 1, leftUsd: 1.75 });
  });
});

describe('limits.ac2', () => {
  it('holds new messages at the limit, says why with the estimate and the amount, and goes on after the reset', async () => {
    await setBudget({ dailyUsd: 2 });
    ran('before', 1.25);
    now += MANAGED_BOT_RECEIPT_GRACE_MS;
    const chat = await openChat(ADA);
    const message = await send(ADA, chat);
    await look(2);
    expect(statusOf(message)).toBe('waiting budget-reached');
    expect(sessionOf(chat)).toBeNull();
    expect(await view()).toMatchObject({
      pause: { code: 'budget-reached', until: '2027-01-01T00:00:00.000Z', reason: 'The budget of this day is $2.00: $1.25 spent. That leaves $0.75, and a turn needs $1.00.' },
      recent: [{ estimateUsd: 1, actualUsd: 1.25 }],
    });

    now = Date.parse('2027-01-01T00:00:01.000Z');
    await look();
    expect(statusOf(message)).toBe('sending');
    expect(await view()).toMatchObject({ pause: null, day: { settledUsd: 0, heldUsd: 1 }, month: { settledUsd: 0 } });
  });

  it('does not start after the reset what nobody may ask for any more', async () => {
    await setBudget({ dailyUsd: 2 });
    ran('before', 2);
    now += MANAGED_BOT_RECEIPT_GRACE_MS;
    const ruleId = await liveRule();
    const chat = await openChat(ADA);
    const message = await send(ADA, chat);
    const work = await workFor(ADA, [{ name: 'a', brief: 'Do a.' }]);
    // A run of the rule whose message is in its chat already.
    const rule = getManagedBotRule(ruleId)!;
    const own = openManagedBotChat({ id: `mbc_${'1'.repeat(32)}`, botId: OPS, hostId: HERE, hostIsLocal: true, kind: 'side', threadKey: 'rule', owner: rule.owner, installation: rule.installation, source: rule.source, title: 'Report', projectKey: null, runtime: { harness: 'claude-code', model: MODEL, effort: 'high' } }, now).chat;
    fireManagedBotRule(rule, now + 30 * HOUR, [{ id: 'mbrun_1', occurrence: 'at:1', cause: 'schedule', dueAtMs: now }], now);
    const ofRule = `mbm_${'2'.repeat(32)}`;
    insertManagedBotChatMessage({ id: ofRule, chat: own, author: null, text: 'Write what changed.', files: [], title: 'Report' }, { id: 'mbrun_1', fingerprint: 'mbrun_1' }, now);
    const { moveManagedBotRuleRun } = await import('../../../../../lib/overdeck/managed-bot-automation-records.js');
    moveManagedBotRuleRun('mbrun_1', ['due'], { state: 'claimed' }, now);
    moveManagedBotRuleRun('mbrun_1', ['claimed'], { state: 'admitted', message: { chatId: own.id, id: ofRule, room: null } }, now);
    await look();
    await supervision.pass();
    expect([statusOf(message), statusOf(ofRule), await tasksOf(work.id)]).toEqual(['waiting budget-reached', 'waiting budget-reached', ['a waiting budget-reached']]);

    authority.revokeManagedBotGrant('mbg_ada', now);
    expect((await rules.change(OWNER, ruleId, { action: 'pause', version: getManagedBotRule(ruleId)!.version, operationId: op() })).status).toBe(200);
    now = Date.parse('2027-01-01T00:00:01.000Z');
    await look(3);
    await supervision.pass();
    await supervision.pass();
    expect(statusOf(message)).toMatch(/^failed /);
    expect(statusOf(ofRule)).toBe('cancelled rule-changed');
    expect(await tasksOf(work.id)).toEqual(['a stopped']);
    expect([log.filter((line) => line.startsWith('send')), workers.size]).toEqual([[], 0]);
  });

  it('holds a run of a rule, and gives it up when the budget does not come back within a day', async () => {
    await setBudget({ dailyUsd: null, monthlyUsd: 2 });
    now = Date.parse('2027-01-05T12:00:00.000Z');
    ran('before', 2);
    const ruleId = await liveRule();
    now += HOUR;
    await runs.pass();
    expect(listManagedBotRuleRuns(ruleId, 5)).toMatchObject([{ state: 'due', code: 'budget-reached', messageId: null }]);
    now += 25 * HOUR;
    await runs.pass();
    expect(listManagedBotRuleRuns(ruleId, 5).at(-1)).toMatchObject({ state: 'skipped', code: 'budget-reached' });
    expect((await view()).pause?.reason).toContain('The budget of this month is $2.00');
  });

  it('lets a turn that needs more have what is left, and stops it when nothing is', async () => {
    await setBudget({ dailyUsd: 2.5 });
    const chat = await openChat(ADA);
    const message = await send(ADA, chat);
    await look();
    const agent = launch(chat);
    await look();
    receipt(agent, 1.2);
    await look();
    expect(statusOf(message)).toBe('running');
    expect((await view()).day).toMatchObject({ settledUsd: 1.2, heldUsd: expect.closeTo(1), leftUsd: expect.closeTo(0.3) });
    receipt(agent, 1.4);
    await look();
    expect(statusOf(message)).toBe('failed budget-stopped');
    expect(log.filter((line) => line.startsWith('stop'))).toEqual([`stop ${sessionOf(chat)}`]);
    await look();
    expect((await view()).recent).toMatchObject([{ code: 'budget-stopped', estimateUsd: 1, actualUsd: expect.closeTo(2.6) }]);
  });

  it('stops a turn at the ceiling that came with the request of another bot, also without a budget (PAN-8198)', async () => {
    const chat = await openChat(ADA);
    const handoff = {
      id: `mbh_${'1'.repeat(32)}`, direction: 'in', correlationId: `mbh_${'1'.repeat(32)}`, peerHost: HERE, kind: 'question', from: null, to: `${HERE}/${OPS}`, chain: [], origin: { hostId: HERE, botId: null, label: 'ada' },
      actor: { kind: 'member', id: 'org/ada', label: 'ada' }, projectKey: null, skills: null, maxUsd: 1, text: 'Heron?', files: [], roomId: null, postId: null, jobId: null, chatId: chat, messageId: null,
      status: 'acknowledged', code: null, nextAtMs: null,
    } as const;
    insertManagedBotHandoff(handoff, { id: 'operation-of-handoff', fingerprint: '1' }, now);
    const message = await send(ADA, chat);
    await look();
    const agent = launch(chat);
    await look();
    receipt(agent, 0.9);
    await look();
    expect(statusOf(message)).toBe('running');
    receipt(agent, 0.2);
    await look();
    expect(statusOf(message)).toBe('failed budget-stopped');
  });

  it('counts every turn of one request toward its ceiling, and starts no other one when nothing is left (PAN-8198)', async () => {
    const chat = await openChat(ADA);
    insertManagedBotHandoff({
      id: `mbh_${'2'.repeat(32)}`, direction: 'in', correlationId: `mbh_${'2'.repeat(32)}`, peerHost: HERE, kind: 'question', from: null, to: `${HERE}/${OPS}`, chain: [], origin: { hostId: HERE, botId: null, label: 'ada' },
      actor: ADA_PRINCIPAL, projectKey: null, skills: null, maxUsd: 1, text: 'Heron?', files: [], roomId: null, postId: null, jobId: null, chatId: chat, messageId: null, status: 'acknowledged', code: null, nextAtMs: null,
    }, { id: 'operation-of-handoff', fingerprint: '1' }, now);
    // What `tell` writes when another bot has answered.
    const notice = (id: string): string => {
      insertManagedBotChatMessage({ id, chat: getManagedBotChat(chat)!, author: null, text: 'Docs has answered.', files: [], title: 'Ops' }, { id: `handoff:${id}`, fingerprint: id }, now);
      return id;
    };
    const first = await send(ADA, chat);
    await look();
    const agent = launch(chat);
    await look();
    receipt(agent, 0.9);
    typed(sessionOf(chat), 'assistant', 'I asked Docs.');
    await look(2);
    expect(statusOf(first)).toBe('answered');

    const second = notice('mbm_second');
    await look(2);
    receipt(agent, 0.05);
    await look();
    expect(statusOf(second)).toBe('running');
    receipt(agent, 0.1);
    await look();
    expect(statusOf(second)).toBe('failed budget-stopped');
    log = [];
    const third = notice('mbm_third');
    await look();
    expect([statusOf(third), log]).toEqual(['failed budget-stopped', []]);
  });

  it('stops a worker that has used up what there is, together with the helper it started', async () => {
    await setBudget({ dailyUsd: 1 });
    const work = await workFor(OWNER, [{ name: 'a', brief: 'Do a.' }]);
    receipt('agent-pan-12-worker-1', 0.6);
    await supervision.pass();
    expect(log).toEqual([]);
    receipt('agent-pan-12-worker-1-helper', 0.6);
    await supervision.pass();
    expect(log).toEqual(['stop agent-pan-12-worker-1', 'stop agent-pan-12-worker-1-helper']);
    await supervision.pass();
    expect(await tasksOf(work.id)).toEqual(['a failed budget-stopped']);
    expect((await work.propose('issue.start', {})).code).toBe('budget-reached');
  });

  it('runs only so many turns at once', async () => {
    await setBudget({ dailyUsd: null, monthlyUsd: null, turnUsd: null, maxRunning: 1 });
    const first = gate.admit(turn('a'), now);
    expect(gate.admit(turn('b'), now)).toMatchObject({ ok: false, code: 'budget-busy', resetsAtMs: null });
    spend.closeManagedBotSpend((first as { spendId: string }).spendId, { unused: true }, now);
    expect(gate.admit(turn('b'), now).ok).toBe(true);
  });

  it('starts nothing by itself where it cannot keep to a ceiling, and still answers a person', async () => {
    await setBudget();
    await setBudget({}, FAR);
    expect(gate.admit(turn('x', { model: 'somebody/unpriced' }), now)).toMatchObject({ ok: false, code: 'budget-not-enforceable' });
    expect(gate.admit(turn('x', { harness: 'codex' }), now)).toMatchObject({ ok: false, code: 'budget-not-enforceable' });
    expect(gate.admit(turn('x', { model: 'somebody/unpriced', unattended: false }), now).ok).toBe(true);
    expect((await view(FAR)).pause).toMatchObject({ code: 'budget-not-enforceable', until: null });
    // Without a ceiling there is nothing to keep to.
    await setBudget({ dailyUsd: null, monthlyUsd: null, turnUsd: null }, FAR);
    expect((await view(FAR)).pause).toBeNull();
  });

  it('keeps the estimate of a turn that the limit of the account cut off', async () => {
    await setBudget();
    const chat = await openChat(OWNER);
    const message = await send(OWNER, chat);
    await look();
    launch(chat);
    await look();
    expect(statusOf(message)).toBe('running');
    typed(sessionOf(chat), 'assistant', 'You have reached your limit.');
    limitedUntil = now + 3_600_000;
    await look();
    expect(statusOf(message)).toBe('waiting quota');
    await look();
    now += MANAGED_BOT_RECEIPT_GRACE_MS;
    expect((await view()).day).toMatchObject({ settledUsd: 0, heldUsd: 0, unknownUsd: 1, unknownTurns: 1, leftUsd: 2 });
  });

  it('sets nothing aside for a message that never left', async () => {
    await setBudget({}, FAR);
    const chat = await openChat(OWNER, { kind: 'home' }, FAR);
    const message = await send(OWNER, chat);
    await look();
    expect(statusOf(message)).toBe('waiting host-offline');
    expect(await view(FAR)).toMatchObject({ running: 0, day: { heldUsd: 0, unknownUsd: 0, leftUsd: 3 } });
  });

  it('lets only the operator in person change a budget, on the version they looked at, and once per operation', async () => {
    const change = { budget: BUDGET, revision: 0, operationId: op() };
    const bot = (await workFor(OWNER, [])).bot;
    for (const who of [ADA, bot, { kind: 'internal-token' } as DashboardCredential]) expect(await call(who, 'POST', change)).toMatchObject({ status: 403, json: { code: 'operator-in-person' } });
    for (const who of [ADA, bot]) expect((await call(who, 'GET')).status).toBe(403);
    expect(await call(OWNER, 'POST', change)).toMatchObject({ status: 200, json: { revision: 1, replayed: false, budget: BUDGET } });
    expect(await call(OWNER, 'POST', change)).toMatchObject({ status: 200, json: { revision: 1, replayed: true } });
    expect(await call(OWNER, 'POST', { ...change, budget: { ...BUDGET, dailyUsd: 5 } })).toMatchObject({ status: 409, json: { code: 'operation-reused' } });
    expect(await call(OWNER, 'POST', { ...change, operationId: op() })).toMatchObject({ status: 409, json: { code: 'stale-revision', revision: 1 } });
    for (const budget of [{ dailyUsd: -1 }, { turnUsd: null }, { turnUsd: 4 }, { maxRunning: 0 }, { timeZone: 'Mars/Base' }, { account: 'other' }]) {
      expect(await call(OWNER, 'POST', { budget: { ...BUDGET, ...budget }, revision: 1, operationId: op() })).toMatchObject({ status: 400, json: { code: 'invalid-budget' } });
    }
  });

  it('begins a day and a month on the clock of the bot, also when a clock changes', () => {
    const at = (iso: string) => Date.parse(iso);
    expect(managedBotBudgetPeriod('day', 'Europe/Berlin', at('2027-03-28T10:00:00Z'))).toEqual({ fromMs: at('2027-03-27T23:00:00Z'), untilMs: at('2027-03-28T22:00:00Z') });
    expect(managedBotBudgetPeriod('month', 'America/New_York', at('2027-04-01T03:59:00Z'))).toEqual({ fromMs: at('2027-03-01T05:00:00Z'), untilMs: at('2027-04-01T04:00:00Z') });
    expect(managedBotBudgetPeriod('day', 'UTC', at('2027-01-01T00:00:00Z')).fromMs).toBe(at('2027-01-01T00:00:00Z'));
  });
});
