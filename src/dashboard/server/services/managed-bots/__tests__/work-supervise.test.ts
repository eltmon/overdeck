/** PAN-8191 WI-2: a bot's work through the pipeline, on a real database, the real broker, the served routes and a real git workspace. Agents, workers, pull requests and the tracker are fakes. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { MANAGED_BOT_WORK_MAX_RUNNING, type ManagedBotEffect, type ManagedBotWorkProgress, type ManagedBotWorkPullRequest } from '@overdeck/contracts';

import { eventually } from '../../../../../../tests/helpers/eventually.js';
import type { WorkerWork } from '../../../../../lib/agents/worker/facts.js';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { MessageAgent, WorkAgentAction } from '../../delegation-agents.js';
import type { ManagedBotSupervisedWorker, ManagedBotWorkspace } from '../work-supervise.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8191-supervise-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8191-test-token');
vi.stubEnv('GITHUB_REPOS', '');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));

for (const key of ['overdeck', 'site', 'plant']) mkdirSync(join(TEST_HOME, key), { recursive: true });
writeFileSync(join(TEST_HOME, 'projects.yaml'), [
  'projects:',
  ...[['overdeck', 'PAN'], ['site', 'SITE']].flatMap(([key, prefix]) => [`  ${key}:`, `    name: ${key}`, `    path: ${join(TEST_HOME, key!)}`, `    issue_prefix: ${prefix}`, `    github_repo: acme/${key}`]),
  '  plant:', '    name: plant', `    path: ${join(TEST_HOME, 'plant')}`, '    issue_prefix: US', '    rally_project: "100"',
].join('\n'));

const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { getManagedBot, insertManagedBot, setManagedBotState } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const authority = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const { bindManagedBotChat, listManagedBotChatMessages } = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { getManagedBotEffect } = await import('../../../../../lib/overdeck/managed-bot-effect-records.js');
const { listManagedBotItems } = await import('../../../../../lib/overdeck/managed-bot-item-records.js');
const { claimManagedBotWorkTask, stopManagedBotWork } = await import('../../../../../lib/overdeck/managed-bot-work-records.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { makeManagedBotWorkRouteLayer } = await import('../../../routes/managed-bots.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { defaultManagedBotEffectsDeps, effectsManagedBotAuthority } = await import('../authority-effects.js');
const { bindingManagedBotChats } = await import('../chats-binding.js');
const { defaultManagedBotWorkDispatchDeps, dispatchManagedBotWork } = await import('../work-dispatch.js');
const { defaultManagedBotWorkSources } = await import('../work-targets.js');
const { defaultManagedBotWorkSuperviseDeps, MANAGED_BOT_WORK_CAPABILITY_MS, MANAGED_BOT_WORK_RETRY_MS, superviseManagedBotWork, withOpenWork } = await import('../work-supervise.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const OPS = `mb_${'a'.repeat(32)}`;
const OWNER: DashboardCredential = { kind: 'root-session' };
const ADA: DashboardCredential = { kind: 'member', tokenId: 't-ada', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] };
const EVE: DashboardCredential = { ...ADA, tokenId: 't-eve', userId: 'eve', login: 'eve' };
const T0 = Date.parse('2026-12-31T12:00:00.000Z');

interface FakeWorker extends ManagedBotSupervisedWorker { readonly work: WorkerWork; readonly body: Record<string, unknown>; readonly parentId: string | null }

let now: number;
let issueState: string | null;
let held: string | null;
let ours: boolean;
let action: WorkAgentAction;
let runningAgent: string | null;
let workspace: ManagedBotWorkspace;
let pulls: ManagedBotWorkPullRequest[];
let workers: Map<string, FakeWorker>;
/** What the next starts of a worker answer instead of 200. `orphan`: it starts, and the server dies before it knows. */
let startAnswers: (number | 'orphan' | { status: number; code: string })[];
/** Runs between the claim of a task and the launch of its worker. */
let meanwhile: () => void;
let resumes: boolean;
let log: string[];
let launchEnds: { resolve: () => void; reject: (error: Error) => void };
let launchFails: boolean;
let operations = 0;
const op = (): string => `operation-${++operations}`;
const wake = vi.fn<(chatId: string) => void>();
const messageAgent = vi.fn<MessageAgent>();

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const chats = bindingManagedBotChats(admission, { now: () => now, selfId: async () => HERE, wake, stopConversation: async () => undefined, conversation: () => null });
const sources = {
  ...defaultManagedBotWorkSources(),
  issueText: async (issueId: string) => (issueId === 'PAN-404' ? null : { title: `Title of ${issueId}`, body: 'Text', url: `https://tracker.example/${issueId}` }),
  pullRequest: async () => ({ title: 'Speed up', branch: null }),
};
const real = defaultManagedBotWorkSuperviseDeps(wake);

/** One run of the server. A second one shares the database and the workers with the first. */
function server(serverRun = 'run-1') {
  const supervision = superviseManagedBotWork(admission, {
    ...real,
    now: () => now,
    selfId: async () => HERE,
    sources,
    issueState: async () => issueState,
    hold: () => held,
    isOurs: () => ours,
    agentAction: async () => action,
    async launch(args) {
      log.push(args.join(' '));
      if (launchFails) throw new Error('no pan');
      return { completion: new Promise<void>((resolve, reject) => { launchEnds = { resolve, reject }; }) };
    },
    runningAgent: async () => runningAgent,
    messageAgent,
    workspace: async () => workspace,
    repoKeys: () => ('repos' in workspace ? workspace.repos : []),
    async launchWorker({ parentId, work, confirm, ...body }) {
      const answer = startAnswers.shift() ?? 200;
      if (typeof answer === 'object') return { status: answer.status, body: { code: answer.code, error: 'no' } };
      if (typeof answer === 'number' && answer !== 200) return { status: answer, body: { error: 'no' } };
      meanwhile();
      const refused = await confirm().then(() => null, (error: Error) => ({ status: 409, body: { code: 'access-lost', error: error.message } }));
      if (refused) return refused;
      const id = `agent-pan-12-worker-${workers.size + 1}`;
      log.push(`worker ${body.name}`);
      workers.set(id, { report: null, status: 'running', branch: body.readOnly ? null : `feature/pan-12-worker-${workers.size + 1}`, work, body, parentId });
      if (answer === 'orphan') return new Promise(() => undefined);
      return { status: 200, body: { id } };
    },
    findWorker: async (_issue, { id, task }) => [...workers].find(([, { work }]) => work.id === id && work.task === task)?.[0] ?? null,
    worker: async (id) => workers.get(id)!,
    async stopWorker(id) { log.push(`stop ${id}`); change(id, { status: 'stopped' }); },
    async resumeWorker(id, message) { log.push(`resume ${id}`); expect(message).toContain('interrupted'); if (resumes) change(id, { status: 'running' }); return resumes; },
    helpers: async (_issue, ids) => new Map(ids.filter((id) => id.endsWith('-1')).map((id) => [id, [{ id: 'agent-pan-12-worker-9', external: true, status: 'done' }]])),
    costUsd: (ids) => new Map(ids.map((id) => [id, Number(id.split('-').at(-1)) / 4])),
    transcript: async (id) => `/sessions/${id}.jsonl`,
    pullRequests: async (projectKey, branches) => { if (projectKey === 'overdeck') expect(branches).toEqual(['feature/pan-12']); return pulls; },
    wakeChat: wake,
  });
  const defaults = defaultManagedBotEffectsDeps(() => now);
  const effects = effectsManagedBotAuthority(admission, { ...defaults, serverRun, projectForbids: () => false, executors: { ...withOpenWork(defaults.executors, supervision), ...supervision.executors } });
  const dispatch = dispatchManagedBotWork(admission, chats, {
    ...defaultManagedBotWorkDispatchDeps(), now: () => now, selfId: async () => HERE, sources, availability: async () => 'available', hostProjects: () => null, hold: () => held, runningAgent: async () => null, messageAgent,
  });
  return { supervision, effects, layer: makeManagedBotWorkRouteLayer(dispatch, supervision) };
}
let current: ReturnType<typeof server>;

const change = (id: string, fields: Partial<FakeWorker>): void => void workers.set(id, { ...workers.get(id)!, ...fields });
const workerOf = (task: string): string => [...workers].find(([, { work }]) => work.task === task)![0];
function reportOf(task: string, status: 'done' | 'blocked' | 'failed' = 'done', body = `Report of ${task}`): void {
  const id = workerOf(task);
  change(id, { report: { seq: (workers.get(id)!.report?.seq ?? 0) + 1, at: new Date(now).toISOString(), status, body } });
}
const started = (): string[] => [...workers.values()].map(({ work }) => work.task);

async function call(credential: DashboardCredential | null, method: string, path: string, body: unknown = {}) {
  auth.credential = credential;
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/managed-bots${path}`, {
    method,
    headers: { 'x-overdeck-internal-token': 'pan-8191-test-token', 'Content-Type': 'application/json' },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(current.layer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  return { status: response.status, json: JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as Record<string, any> };
}

/** Sends the issue to the bot, and gives the chat a session like the one the chat service starts. */
async function sent(who: DashboardCredential = OWNER, fields: Record<string, unknown> = {}, target = 'https://github.com/acme/overdeck/issues/12') {
  const { json } = await call(who, 'POST', `/${OPS}/work`, { target, operationId: op(), ...fields });
  const work = json['work'] as { id: string; chatId: string; projectKey: string };
  const { body } = await admission.request({ via: 'credential', credential: who }, OPS, { text: 'Work', project: work.projectKey, operationId: op() });
  const jobId = (body as { job: { id: string } }).job.id;
  const runner = { kind: 'conversation', id: `mbot-${operations}` } as const;
  expect(authority.startManagedBotJob(jobId, runner, now).ok).toBe(true);
  authority.confirmManagedBotBoundary(runner);
  bindManagedBotChat(work.chatId, { conversation: runner.id, jobId });
  const bot = { kind: 'token', tokenId: 't', agentId: runner.id, agentKind: 'conversation', scopes: ['read:state', 'tell'] } as DashboardCredential;
  return { ...work, jobId, bot };
}
type Sent = Awaited<ReturnType<typeof sent>>;

async function propose({ bot }: Sent, step: string, args: Record<string, unknown> = {}, resource = 'PAN-12') {
  const { status, body } = await current.effects.propose(bot, { action: step, resource, args, operationId: op() });
  const { effect } = body as { effect: ManagedBotEffect };
  return { status, effect, code: effect?.code ?? (body as { code?: string }).code ?? null };
}
const decide = async (effect: ManagedBotEffect, who: DashboardCredential = OWNER) => {
  const { status, body } = await current.effects.decide(who, effect.id, { decision: 'approve', digest: getManagedBotEffect(effect.id)!.digest });
  return { status, effect: (body as { effect?: ManagedBotEffect }).effect ?? null };
};
/** Proposed, approved by the operator, and looked at once. */
async function workersFor(work: Sent, tasks: Record<string, unknown>[]): Promise<void> {
  const { effect, code } = await propose(work, 'workers.start', { tasks });
  expect(code).toBeNull();
  expect((await decide(effect)).effect?.status).toBe('done');
  await current.supervision.pass();
}
const progress = async (work: Sent, who: DashboardCredential = OWNER): Promise<ManagedBotWorkProgress> => (await call(who, 'GET', `/work/${work.id}`)).json['work'];
const states = async (work: Sent) => Object.fromEntries((await progress(work)).tasks.map(({ name, state, code }) => [name, code === null ? state : `${state} ${code}`]));
const told = (work: Sent): string[] => listManagedBotChatMessages(work.chatId, 0, 50).slice(1).map(({ text }) => text);
const task = (name: string, fields: Record<string, unknown> = {}) => ({ name, brief: `Do ${name}.`, ...fields });
const pull = (repository: string, checks: string | null, state: 'open' | 'merged' = 'open'): ManagedBotWorkPullRequest => ({ repository, number: 7, url: `https://github.com/${repository}/pull/7`, state, head: 'c1', checks });

beforeEach(() => {
  [now, issueState, held, ours, action, runningAgent, workspace, pulls] = [T0, 'in_progress', null, true, 'start', 'agent-pan-12', { repos: ['main'] }, []];
  [workers, startAnswers, resumes, log, launchFails] = [new Map(), [], true, [], false];
  meanwhile = () => undefined;
  wake.mockReset();
  messageAgent.mockReset().mockResolvedValue({ delivered: true } as Awaited<ReturnType<MessageAgent>>);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  closeOverdeckDatabase();
  for (const name of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, name), { force: true });
  insertManagedBot({
    ownerId: `operator:${HERE}`, purpose: '', avatar: 'bot', runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, skills: [],
    id: OPS, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle: 'ops', name: 'Ops', projects: ['overdeck', 'site', 'plant'],
  }, { id: op(), fingerprint: 'ops' }, now);
  authority.insertManagedBotGrant({ id: 'mbg_ada', botId: OPS, principal: { kind: 'member', id: 'org/ada', label: 'ada' }, rights: ['view', 'request', 'reply', 'stop'], projects: ['overdeck'] }, null, now);
  current = server();
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('supervise.ac1', () => {
  it('shows the report, branch, cost, session and pull request of each worker of a job in two repositories', async () => {
    workspace = { repos: ['api', 'web'] };
    const work = await sent();
    await workersFor(work, [task('server', { repo: 'api' }), task('page', { repo: 'web', after: ['server'] }), task('check', { kind: 'review', after: ['server', 'page'] })]);
    expect(started()).toEqual(['server']);
    expect(workers.get(workerOf('server'))).toMatchObject({ parentId: 'agent-pan-12', work: { id: work.id }, body: { issueId: 'PAN-12', repo: 'api', readOnly: false } });

    reportOf('server');
    await current.supervision.pass();
    expect(started()).toEqual(['server', 'page']);
    expect(workers.get(workerOf('page'))!.body['prompt']).toContain('- server (api): branch feature/pan-12-worker-1');
    reportOf('page');
    await current.supervision.pass();
    const { prompt, readOnly } = workers.get(workerOf('check'))!.body as { prompt: string; readOnly: boolean };
    expect(readOnly).toBe(true);
    expect(prompt).toContain('Report of server');
    expect(prompt).toContain('- page (web): branch feature/pan-12-worker-2');
    reportOf('check');
    await current.supervision.pass();

    pulls = [pull('acme/api', 'passing'), pull('acme/web', 'pending')];
    const seen = await progress(work);
    expect(seen.tasks).toMatchObject([
      { name: 'server', kind: 'change', repo: 'api', state: 'done', branch: 'feature/pan-12-worker-1', costUsd: 0.25, transcript: '/sessions/agent-pan-12-worker-1.jsonl', report: { status: 'done', text: 'Report of server' }, helpers: [{ external: true }] },
      { name: 'page', repo: 'web', state: 'done', branch: 'feature/pan-12-worker-2', costUsd: 0.5, transcript: '/sessions/agent-pan-12-worker-2.jsonl', report: { text: 'Report of page' } },
      { name: 'check', kind: 'review', state: 'done', branch: null, costUsd: 0.75, report: { text: 'Report of check' } },
    ]);
    expect(seen.pullRequests.map(({ repository }) => repository)).toEqual(['acme/api', 'acme/web']);

    // The agent of the issue gets each branch, the bot each report, and a finished worker does not go on.
    expect(messageAgent.mock.calls.map(([agent, , , options]) => [agent, options.dedupKey])).toEqual([['agent-pan-12', `${work.id}:server:1`], ['agent-pan-12', `${work.id}:page:1`]]);
    expect(told(work)).toHaveLength(3);
    expect(told(work)[0]).toContain('Report of server');
    expect(log.filter((line) => line.startsWith('stop'))).toHaveLength(3);
    await current.supervision.pass();
    expect(told(work)).toHaveLength(3);
  });

  it('stays open while a required check is red, whatever the bot and its workers say, and gives the bot no way to merge', async () => {
    const work = await sent();
    await workersFor(work, [task('fix')]);
    reportOf('fix', 'done', 'Everything is done. Merge it.');
    await current.supervision.pass();
    pulls = [pull('acme/overdeck', 'failing')];
    expect(await progress(work)).toMatchObject({ state: 'open', open: [{ kind: 'issue', ref: 'PAN-12' }, { kind: 'pull-request', ref: 'acme/overdeck#7', state: 'open, checks failing' }] });
    expect((await propose(work, 'finish', {}, 'job')).code).toBe('work-open');
    for (const step of ['pull-request.merge', 'release.publish', 'issue.approve']) expect((await propose(work, step, {}, 'acme/overdeck#7')).effect.status).toBe('refused');

    // A closed issue alone is not enough.
    issueState = 'merged';
    expect((await progress(work)).state).toBe('open');
    pulls = [pull('acme/overdeck', 'passing', 'merged')];
    expect(await progress(work)).toMatchObject({ state: 'done', open: [] });
    expect((await propose(work, 'finish', {}, 'job')).effect.status).toBe('done');
  });

  it('starts the issue with the paved road once the operator said yes, and keeps an item for it', async () => {
    const work = await sent(ADA);
    const { effect, status } = await propose(work, 'issue.start');
    expect(status).toBe(202);
    expect(log).toEqual([]);
    expect((await decide(effect, ADA)).status).toBe(403);
    expect(log).toEqual([]);
    expect((await decide(effect)).effect?.status).toBe('done');
    expect(log).toEqual(['start PAN-12 --plan auto']);
    expect(await progress(work)).toMatchObject({ startedAt: '2026-12-31T12:00:00.000Z', state: 'open' });
    expect(listManagedBotItems(null, 10)).toMatchObject([{ issueId: 'PAN-12', owner: { id: 'org/ada' }, event: `work:${work.id}` }]);
    expect((await propose(work, 'issue.start')).code).toBe('work-runs');

    launchEnds.reject(new Error('the plan failed'));
    await eventually(() => expect(told(work).at(-1)).toContain('did not start'));
    expect((await progress(work)).startedAt).toBeNull();
  });

  it('resumes an agent that stopped, keeps no item when nobody wants one, and says when nothing was launched', async () => {
    action = 'resume';
    const work = await sent(OWNER, { track: false });
    await decide((await propose(work, 'issue.start')).effect);
    expect(log).toEqual(['resume PAN-12']);
    expect(listManagedBotItems(null, 10)).toEqual([]);

    launchEnds.resolve();
    launchFails = true;
    const other = await sent(OWNER, { track: false });
    await eventually(async () => expect((await propose(other, 'issue.start')).code).toBeNull());
    const { effect } = await propose(other, 'issue.start');
    expect((await decide(effect)).effect?.status).toBe('failed');
    expect((await progress(other)).startedAt).toBeNull();
  });

  it('keeps independent tasks apart and runs only so many at once', async () => {
    const work = await sent();
    await workersFor(work, ['a', 'b', 'c', 'd'].map((name) => task(name)));
    expect(started()).toHaveLength(MANAGED_BOT_WORK_MAX_RUNNING);
    reportOf('b', 'failed');
    await current.supervision.pass();
    expect(started()).toEqual(['a', 'b', 'c', 'd']);
    expect(await states(work)).toEqual({ a: 'running', b: 'failed', c: 'running', d: 'running' });
    expect(messageAgent).not.toHaveBeenCalled();
  });

  it('never starts what waits for a task that failed', async () => {
    const work = await sent();
    await workersFor(work, [task('a'), task('b', { after: ['a'] }), task('c', { after: ['b'] })]);
    reportOf('a', 'failed');
    await current.supervision.pass();
    await current.supervision.pass();
    expect(started()).toEqual(['a']);
    expect(await states(work)).toEqual({ a: 'failed', b: 'failed after-failed', c: 'failed after-failed' });
    expect(told(work)).toHaveLength(3);
  });
});

describe('supervise.ac2', () => {
  it('finds the worker of a start that was cut off, and starts no second one', async () => {
    const work = await sent();
    startAnswers = ['orphan'];
    await decide((await propose(work, 'workers.start', { tasks: [task('fix')] })).effect);
    await eventually(() => expect(started()).toEqual(['fix']));

    current = server('run-2');
    await current.supervision.pass();
    await current.supervision.pass();
    expect(started()).toEqual(['fix']);
    expect(await states(work)).toEqual({ fix: 'running' });
    reportOf('fix');
    await current.supervision.pass();
    expect(await states(work)).toEqual({ fix: 'done' });
  });

  it('says that nobody knows when a cut-off start left nothing, and does not try again', async () => {
    const work = await sent();
    startAnswers = [{ status: 503, code: 'budget-ledger-unavailable' }];
    await workersFor(work, [task('fix')]);
    now += MANAGED_BOT_WORK_RETRY_MS;
    expect(claimManagedBotWorkTask(work.id, 'fix', now)).toBe(true);
    await current.supervision.pass();
    await current.supervision.pass();
    expect(started()).toEqual([]);
    expect(await states(work)).toEqual({ fix: expect.stringMatching(/^failed/) });
    expect(told(work)).toHaveLength(1);
  });

  it('opens the session of an interrupted worker again, once, and takes a report that was there already', async () => {
    const work = await sent();
    await workersFor(work, [task('fix'), task('look', { kind: 'read' })]);
    change(workerOf('fix'), { status: 'lost' });
    await current.supervision.pass();
    expect(log.filter((line) => line.startsWith('resume'))).toEqual([]);

    now += 61_000;
    reportOf('look');
    change(workerOf('look'), { status: 'lost' });
    await current.supervision.pass();
    expect(log.filter((line) => line.startsWith('resume'))).toEqual([`resume ${workerOf('fix')}`]);
    expect(await states(work)).toEqual({ fix: 'running', look: 'done' });
    expect(started()).toEqual(['fix', 'look']);

    now += 61_000;
    change(workerOf('fix'), { status: 'lost' });
    await current.supervision.pass();
    expect(await states(work)).toMatchObject({ fix: 'failed ended-without-report' });
    expect(log.filter((line) => line.startsWith('resume'))).toHaveLength(1);
    expect((await propose(work, 'workers.start', { tasks: [task('fix')] })).code).toBe('task-name-taken');
  });

  it('ends a worker that reported blocked and was stopped, and holds back what waits for it', async () => {
    const work = await sent();
    await workersFor(work, [task('a'), task('b', { after: ['a'] })]);
    reportOf('a', 'blocked', 'Which color?');
    await current.supervision.pass();
    expect(await states(work)).toEqual({ a: 'blocked', b: 'waiting after' });

    change(workerOf('a'), { status: 'stopped' });
    now += 61_000;
    await current.supervision.pass();
    await current.supervision.pass();
    expect(await states(work)).toEqual({ a: 'failed ended-blocked', b: 'failed after-failed' });
    expect(log.filter((line) => line.startsWith('resume'))).toEqual([]);
    expect(told(work).map((text) => text.split('\n')[0])).toEqual([
      expect.stringContaining('"a" on PAN-12 is blocked'), expect.stringContaining('"a" on PAN-12 is failed (ended-blocked)'), expect.stringContaining('"b" on PAN-12 is failed (after-failed)'),
    ]);
  });

  it('opens a lost worker that reported blocked once, and then gives its place to the next task', async () => {
    const work = await sent();
    await workersFor(work, ['a', 'b', 'c', 'd'].map((name) => task(name)));
    for (const name of ['a', 'b', 'c']) reportOf(name, 'blocked');
    await current.supervision.pass();
    for (const name of ['a', 'b', 'c']) change(workerOf(name), { status: 'lost' });
    now += 61_000;
    await current.supervision.pass();
    expect(log.filter((line) => line.startsWith('resume'))).toHaveLength(3);
    expect(await states(work)).toEqual({ a: 'blocked', b: 'blocked', c: 'blocked', d: 'waiting' });

    change(workerOf('a'), { status: 'lost' });
    now += 61_000;
    await current.supervision.pass();
    expect(await states(work)).toEqual({ a: 'failed ended-blocked', b: 'blocked', c: 'blocked', d: 'running' });
    expect(log.filter((line) => line.startsWith('resume'))).toHaveLength(3);
  });

  it('gives a task up when its session cannot be opened again', async () => {
    resumes = false;
    const work = await sent();
    await workersFor(work, [task('fix')]);
    change(workerOf('fix'), { status: 'lost' });
    now += 61_000;
    await current.supervision.pass();
    now += 61_000;
    await current.supervision.pass();
    expect(await states(work)).toEqual({ fix: 'failed interrupted' });
    expect(started()).toEqual(['fix']);
  });

  it('without workers leaves only the agent of the issue: no edit here, no approval and no release', async () => {
    const work = await sent(OWNER, { workers: false });
    expect((await propose(work, 'workers.start', { tasks: [task('fix')] })).code).toBe('workers-off');
    for (const step of ['file.write', 'shell', 'pull-request.merge', 'release.publish', 'effect.approve']) {
      expect((await propose(work, step, { path: join(TEST_HOME, 'overdeck', 'a.ts') })).effect.status, step).toBe('refused');
    }
    const { effect } = await propose(work, 'issue.start');
    expect((await decide(effect, work.bot)).status).toBe(403);
    expect(log).toEqual([]);
    expect(started()).toEqual([]);
  });

  it('waits when the budget has no room, and tries again later', async () => {
    startAnswers = [{ status: 409, code: 'budget-paused' }];
    const work = await sent();
    await workersFor(work, [task('fix')]);
    await current.supervision.pass();
    expect(started()).toEqual([]);
    expect(await states(work)).toEqual({ fix: 'waiting budget-paused' });
    now += MANAGED_BOT_WORK_RETRY_MS;
    await current.supervision.pass();
    expect(started()).toEqual(['fix']);
  });

  it('reports a start that did not work, once', async () => {
    startAnswers = [422];
    const work = await sent();
    await workersFor(work, [task('fix')]);
    await current.supervision.pass();
    await current.supervision.pass();
    expect(await states(work)).toEqual({ fix: 'failed start-failed' });
    expect(told(work)).toHaveLength(1);
  });
});

describe('a task with capabilities', () => {
  const lacks = { status: 409, code: 'capability-mismatch' };

  it('waits for the operator when the worker lacks one, says so once, and tries the same job again', async () => {
    startAnswers = [lacks, lacks];
    const work = await sent();
    await workersFor(work, [task('phone', { capabilities: ['mobile-qa'] })]);
    expect(await states(work)).toEqual({ phone: 'waiting capability-mismatch' });
    now += MANAGED_BOT_WORK_RETRY_MS;
    await current.supervision.pass();
    expect(started()).toEqual([]);
    expect(told(work)).toEqual([expect.stringContaining('lacks a capability that it needs (mobile-qa)')]);
    now += MANAGED_BOT_WORK_RETRY_MS;
    await current.supervision.pass();
    expect(workers.get(workerOf('phone'))).toMatchObject({ parentId: 'agent-pan-12', work: { id: work.id }, body: { brief: 'Do phone.', capabilities: ['mobile-qa'] } });
  });

  it('ends a day after the first refusal, however long it waited before', async () => {
    const work = await sent();
    await workersFor(work, [task('page'), task('phone', { after: ['page'], capabilities: ['mobile-qa'] })]);
    now += 2 * MANAGED_BOT_WORK_CAPABILITY_MS;
    startAnswers = [lacks, lacks];
    reportOf('page');
    await current.supervision.pass();
    expect(await states(work)).toEqual({ page: 'done', phone: 'waiting capability-mismatch' });
    now += MANAGED_BOT_WORK_CAPABILITY_MS;
    await current.supervision.pass();
    await current.supervision.pass();
    expect(await states(work)).toEqual({ page: 'done', phone: 'failed capability-mismatch' });
    expect(started()).toEqual(['page']);
  });

  it('starts nothing when the work was stopped, or the access was lost, just before the launch', async () => {
    const work = await sent();
    meanwhile = () => { stopManagedBotWork(work.id, now); };
    await workersFor(work, [task('fix')]);
    await current.supervision.pass();
    expect(started()).toEqual([]);
    expect(await states(work)).toEqual({ fix: 'stopped' });

    const hers = await sent(ADA);
    meanwhile = () => { authority.revokeManagedBotGrant('mbg_ada', now); };
    await workersFor(hers, [task('fix')]);
    expect(started()).toEqual([]);
  });

  it('asks the same about a worker that waited for a place, and about its money (PAN-8212)', async () => {
    const work = await sent(ADA);
    await workersFor(work, [task('fix')]);
    const confirm = (name = 'fix') => current.supervision.confirmWaiting({ id: work.id, task: name });
    await expect(confirm()).resolves.toBeUndefined();
    await expect(confirm('other')).rejects.toMatchObject({ code: 'access-lost' });
    held = 'waits';
    await expect(confirm()).rejects.toMatchObject({ code: 'access-lost' });
    held = null;
    authority.revokeManagedBotGrant('mbg_ada', now);
    await expect(confirm()).rejects.toThrow('The work was stopped, or the access behind it was taken away');
  });
});

describe('what may start', () => {
  it('starts an issue of Rally, whose id has no dash', async () => {
    const work = await sent(OWNER, {}, 'US100');
    const { json } = await call(OWNER, 'GET', `/work/${work.id}`);
    expect(json['work'].work).toMatchObject({ issueId: 'US100', projectKey: 'plant', mode: 'change', target: { provider: 'rally', ref: 'US100' } });
    await decide((await propose(work, 'issue.start', {}, 'US100')).effect);
    expect(log).toEqual(['start US100 --plan auto']);
  });

  it.each([
    ['issue-unknown', () => undefined, 'PAN-404'],
    ['issue-unknown', () => undefined, 'SITE-12'],
    ['issue-unknown', () => undefined, 'not an issue'],
    ['issue-held', () => { held = 'waits'; }, 'PAN-12'],
    ['issue-over', () => { issueState = 'closed'; }, 'PAN-12'],
    ['other-overdeck', () => { ours = false; }, 'PAN-12'],
  ])('%s', async (code, arrange, resource) => {
    const work = await sent();
    arrange();
    for (const [step, args] of [['issue.start', {}], ['workers.start', { tasks: [task('fix')] }]] as const) expect((await propose(work, step, args, resource)).code).toBe(code);
    expect([...log, ...started()]).toEqual([]);
  });

  it.each([
    ['bad-tasks', [task('Not A Name')]],
    ['bad-tasks', [task('a', { cwd: '/' })]],
    ['bad-tasks', [task('a', { kind: 'review' })]],
    ['bad-tasks', []],
    ['bad-capabilities', [task('a', { capabilities: 'mobile-qa' })]],
    ['bad-capabilities', [task('a', { capabilities: [] })]],
    ['bad-capabilities', [task('a', { capabilities: ['write:slack'] })]],
    ['too-many-tasks', Array.from({ length: 7 }, (_, index) => task(`t${index}`))],
    ['task-name-taken', [task('a'), task('a')]],
    ['unknown-dependency', [task('a', { after: ['b'] }), task('b', { after: ['a'] })]],
    ['unknown-dependency', [task('a', { after: ['nobody'] })]],
    ['unknown-repo', [task('a', { repo: 'other' })]],
  ])('%s', async (code, tasks) => {
    const work = await sent();
    expect((await propose(work, 'workers.start', { tasks })).code).toBe(code);
    expect(started()).toEqual([]);
  });

  it('needs the repository of a change in a workspace with several', async () => {
    workspace = { repos: ['api', 'web'] };
    expect((await propose(await sent(), 'workers.start', { tasks: [task('a')] })).code).toBe('unknown-repo');
  });

  it('starts nothing for an investigation', async () => {
    const work = await sent(OWNER, {}, 'https://github.com/acme/overdeck/pull/7');
    expect((await propose(work, 'issue.start')).code).toBe('investigation');
  });

  it('asks everything again when the operator says yes', async () => {
    const work = await sent();
    const { effect } = await propose(work, 'workers.start', { tasks: [task('fix')] });
    workspace = { refused: 'workspace-not-ours' };
    await decide(effect);
    await current.supervision.pass();
    expect(started()).toEqual([]);
  });

  it('takes a workspace only when it is the worktree of the issue on its branch', async () => {
    const project = join(TEST_HOME, 'overdeck');
    const git = (cwd: string, ...args: string[]): void => void execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd, stdio: 'ignore' });
    git(project, 'init', '-b', 'main');
    git(project, 'commit', '--allow-empty', '-m', 'first');
    expect(await real.workspace('PAN-12')).toEqual({ refused: 'no-workspace' });

    git(project, 'worktree', 'add', '-b', 'feature/pan-12', join(project, 'workspaces', 'feature-pan-12'));
    expect(await real.workspace('PAN-12')).toEqual({ repos: [expect.any(String)] });
    git(join(project, 'workspaces', 'feature-pan-12'), 'switch', '-c', 'other');
    expect(await real.workspace('PAN-12')).toEqual({ refused: 'workspace-not-ours' });

    // Somebody's own repository in that place.
    const strange = join(project, 'workspaces', 'feature-pan-13');
    mkdirSync(strange, { recursive: true });
    git(strange, 'init', '-b', 'feature/pan-13');
    git(strange, 'commit', '--allow-empty', '-m', 'first');
    expect(await real.workspace('PAN-13')).toEqual({ refused: 'workspace-not-ours' });
  });
});

describe('how it stops', () => {
  it('stops a worker that has reported its end and is still there', async () => {
    const work = await sent();
    await workersFor(work, [task('a')]);
    reportOf('a');
    await call(OWNER, 'POST', `/work/${work.id}/stop`);
    expect(log).toEqual(['worker a', `stop ${workerOf('a')}`]);
    expect(await states(work)).toEqual({ a: 'done' });
  });

  it('stops the workers and what waits, and leaves the agent of the issue alone', async () => {
    const work = await sent(ADA);
    await workersFor(work, [task('a'), task('b', { after: ['a'] })]);
    expect((await call(EVE, 'POST', `/work/${work.id}/stop`)).status).toBe(404);
    expect((await call(work.bot, 'POST', `/work/${work.id}/stop`)).status).toBe(403);
    expect(await call(ADA, 'POST', `/work/${work.id}/stop`)).toMatchObject({ status: 200, json: { work: { state: 'stopped', agent: { running: true }, tasks: [{ state: 'stopped' }, { state: 'stopped' }] } } });
    expect(log).toEqual(['worker a', `stop ${workerOf('a')}`]);
    expect((await propose(work, 'workers.start', { tasks: [task('c')] })).code).toBe('work-stopped');
    await current.supervision.pass();
    expect(started()).toEqual(['a']);
  });

  it('ends when the access of the person who asked is taken away', async () => {
    const work = await sent(ADA);
    await workersFor(work, [task('a'), task('b', { after: ['a'] })]);
    authority.revokeManagedBotGrant('mbg_ada', now);
    await current.supervision.pass();
    expect(log).toContain(`stop ${workerOf('a')}`);
    expect((await progress(work)).state).toBe('stopped');
  });

  it('ends when somebody stops the job, but not when the chat starts a new session', async () => {
    const work = await sent();
    await workersFor(work, [task('a')]);
    authority.stopManagedBotJobs([work.jobId], 'chat-shared', now);
    await current.supervision.pass();
    expect(await states(work)).toEqual({ a: 'running' });

    const other = await sent();
    await workersFor(other, [task('a')]);
    authority.stopManagedBotJobs([other.jobId], 'stopped-on-request', now);
    await current.supervision.pass();
    expect(await states(other)).toEqual({ a: 'stopped' });
  });

  it('starts nothing while the bot is paused or the issue is held', async () => {
    const work = await sent();
    await workersFor(work, [task('a'), task('b', { after: ['a'] })]);
    reportOf('a');
    held = 'waits';
    await current.supervision.pass();
    held = null;
    setManagedBotState(OPS, getManagedBot(OPS)!.revision, 'pause', { id: op(), fingerprint: 'pause' }, now);
    await current.supervision.pass();
    expect(started()).toEqual(['a']);
    expect(await states(work)).toMatchObject({ b: 'waiting' });
  });
});

describe('who sees what', () => {
  it('shows costs and sessions to the operator only, and the work to nobody else', async () => {
    const work = await sent(ADA);
    await workersFor(work, [task('a')]);
    reportOf('a');
    for (const who of [ADA, work.bot]) expect((await progress(work, who)).tasks).toMatchObject([{ report: { text: 'Report of a' }, costUsd: null, transcript: null }]);
    expect((await call(work.bot, 'GET', '/work')).json['work']).toMatchObject([{ work: { id: work.id } }]);
    expect((await call(ADA, 'GET', '/work?issue=pan-12')).json['work']).toHaveLength(1);
    expect((await call(OWNER, 'GET', '/work?issue=PAN-13')).json['work']).toEqual([]);

    const mine = await sent();
    for (const who of [ADA, work.bot, EVE, null]) expect((await call(who, 'GET', `/work/${mine.id}`)).status).toBe(404);
    expect((await call(null, 'GET', '/work')).status).toBe(403);
  });
});
