/** PAN-8199 WI-2: the five specialists, made from their jobs on a real database. The backlog, GitHub and the agents are seeded. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { MANAGED_BOT_SPECIALISTS, type ManagedBotEffect, type ManagedBotJobPreview, type ManagedBotSpecialistFinding, type ManagedBotSpecialistId, type ManagedBotSpecialistReport } from '@overdeck/contracts';

import type { LocalPullRequest } from '../../../../../lib/github-state/local-state.js';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { MessageAgent } from '../../delegation-agents.js';
import type { ManagedBotEffectExecutor } from '../authority-effects.js';
import type { ManagedBotBacklog, ManagedBotSpecialistDeps } from '../library-specialists.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8199-specialists-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8199-test-token');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));
for (const key of ['site', 'shop', 'secret']) mkdirSync(join(TEST_HOME, key), { recursive: true });
writeFileSync(join(TEST_HOME, 'projects.yaml'), [
  'projects:', ...['site', 'shop', 'secret'].flatMap((key) => [`  ${key}:`, `    name: ${key}`, `    path: ${join(TEST_HOME, key)}`, `    issue_prefix: ${key.toUpperCase()}`, `    github_repo: example/${key}`]),
].join('\n'));

const { SPECIALIST_JOBS } = await import('../../../../../lib/managed-bots/specialist-jobs.js');
const { STARTER_JOBS } = await import('../../../../../lib/managed-bots/starter-jobs.js');
const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const authority = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const { listManagedBotToolGrants } = await import('../../../../../lib/overdeck/managed-bot-ability-records.js');
const { listManagedBotChatMessages } = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { getManagedBotEffect, listWaitingManagedBotEffects } = await import('../../../../../lib/overdeck/managed-bot-effect-records.js');
const { insertManagedBotItem, listManagedBotItems } = await import('../../../../../lib/overdeck/managed-bot-item-records.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { makeManagedBotLibraryRouteLayer, makeManagedBotSpecialistsRouteLayer } = await import('../../../routes/managed-bots.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { defaultManagedBotEffectsDeps, effectsManagedBotAuthority } = await import('../authority-effects.js');
const { defaultManagedBotRulesDeps, rulesManagedBotAutomation } = await import('../automation-rules.js');
const { bindingManagedBotChats } = await import('../chats-binding.js');
const { defaultManagedBotDirectoryDeps, directoryManagedBotIdentity } = await import('../identity-directory.js');
const { defaultManagedBotIdentityDeps, profilesManagedBotIdentity } = await import('../identity-profiles.js');
const { catalogManagedBotLibrary, defaultManagedBotLibraryDeps } = await import('../library-catalog.js');
const { releasedWorkOnly, reportManagedBotSpecialist, specialistsManagedBotLibrary } = await import('../library-specialists.js');
const { storageManagedBotMemory } = await import('../memory-storage.js');
const { defaultManagedBotWorkDispatchDeps, dispatchManagedBotWork } = await import('../work-dispatch.js');
const { defaultManagedBotWorkSources } = await import('../work-targets.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const T0 = Date.parse('2026-12-31T09:00:00.000Z');
const OWNER: DashboardCredential = { kind: 'root-session' };
const CLI: DashboardCredential = { kind: 'internal-token' };
const ADA: DashboardCredential = { kind: 'member', tokenId: 't-ada', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] };

let operations = 0;
const op = (): string => `operation-${++operations}`;
let labels: Record<string, string[]>;
let planned: string[];
let pullRequests: Record<string, LocalPullRequest[]>;
let finished: LocalPullRequest[];
let mainChecks: 'success' | 'failure';
let runningAgent: string | null;
let waiting: Awaited<ReturnType<ManagedBotSpecialistDeps['waiting']>>;
let unreadable: string[];
const messageAgent = vi.fn<MessageAgent>();

const pullRequest = (repository: string, number: number, fields: Partial<LocalPullRequest> = {}): LocalPullRequest => ({
  key: { host: 'github.com', repository, number }, state: 'open', isDraft: false, title: `Change ${number}`, headBranch: `b${number}`, fromFork: false, headSha: `${number}`.repeat(40).slice(0, 40), baseBranch: 'main', mergeable: true,
  reviewRequested: false, checks: 'green', author: 'ada', updatedAt: new Date(T0).toISOString(), mergedAt: null, closedAt: null, mergeCommitSha: null, version: 1, observedAt: T0, changedAt: T0, checkRows: [], checksRead: true, ...fields,
} as LocalPullRequest);
const answer = <T>(value: T) => ({ value, confirmedAt: T0, restored: false });
const RED = { checks: 'red', checkRows: [{ name: 'test', conclusion: 'FAILURE' }] } as Partial<LocalPullRequest>;

/** The issues SITE-1 to SITE-5 in this order. The label lookups and the rules are the real ones. */
const backlogOf = (projectKey: string): ManagedBotBacklog | null => (projectKey !== 'site' || unreadable.includes(projectKey) ? null : {
  doc: {
    nodes: [1, 2, 3, 4, 5].map((number) => ({ issue: `SITE-${number}`, rank: number, size: 'S', gate: 'auto' })) as unknown as ManagedBotBacklog['doc']['nodes'],
    edges: [{ from: 'SITE-1', to: 'SITE-2', type: 'unblocks', confidence: 1, source: 'operator' }] as unknown as ManagedBotBacklog['doc']['edges'], zones: [],
  },
  lk: { labels: (id) => labels[id] ?? [], isPlanned: (id) => planned.includes(id), isInPipeline: () => false, workspaceIssues: [] },
  allReleased: false, inBook: new Set(),
});

const deps: ManagedBotSpecialistDeps = {
  now: () => T0, backlog: async (key) => backlogOf(key), titleOf: async (id) => `Title of ${id}`, runningAgent: async () => runningAgent, waiting: async () => waiting,
  look: () => ({
    projectOfIssue: (id) => id.split('-')[0]!.toLowerCase(), repositoriesOf: async (key) => [{ host: 'github.com', repository: `example/${key}`, forge: 'github' }], begunIssues: async () => [],
    gitHub: () => ({
      openPullRequests: (repository) => (unreadable.includes(repository) ? null : answer(pullRequests[repository] ?? [])),
      finishedPullRequests: () => answer(finished), defaultBranch: () => answer({ sha: 'f'.repeat(40), checks: mainChecks, name: 'main' }),
    }),
  }),
  lastTag: async () => ({ name: 'v3.1', atMs: T0 - 5 * 86_400_000 }),
};

const selfId = async () => HERE;
const admission = admissionManagedBotAuthority({ now: () => T0, selfId, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const directory = directoryManagedBotIdentity({
  ...defaultManagedBotDirectoryDeps(), selfId, links: async () => [], listSignIns: async () => [],
  profiles: profilesManagedBotIdentity({
    ...defaultManagedBotIdentityDeps(), now: () => T0, self: async () => ({ environmentId: HERE, label: 'Desk' }), links: async () => [], localProjects: async () => ['secret', 'shop', 'site'],
    defaultModel: () => 'claude-sonnet-5-6', defaultHarness: () => 'claude-code', runtimeRefusal: async () => null,
  }),
});
const rules = rulesManagedBotAutomation(admission, {
  ...defaultManagedBotRulesDeps(() => undefined, async () => 'stopped'), now: () => T0, selfId, timeZone: () => 'Europe/Berlin', rooms: () => undefined as never, sources: { projectOfIssue: () => 'site', repositoriesOf: async () => [] },
});
const library = catalogManagedBotLibrary(admission, { directory, memory: storageManagedBotMemory(admission, { now: () => T0, selfId }), rules }, {
  ...defaultManagedBotLibraryDeps(), now: () => T0, selfId, projects: async () => ['secret', 'shop', 'site'], servers: async () => ({ servers: [] }),
  report: (job, projects) => reportManagedBotSpecialist(deps).view(job, { bot: { id: '', projects }, isOperator: true }),
});
const chats = bindingManagedBotChats(admission, { now: () => T0, selfId, wake: () => undefined, stopConversation: async () => undefined, conversation: () => null });
const work = dispatchManagedBotWork(admission, chats, {
  ...defaultManagedBotWorkDispatchDeps(), now: () => T0, selfId, availability: async () => 'available', hostProjects: () => null, hold: () => null, runningAgent: async () => runningAgent, messageAgent,
  sources: {
    ...defaultManagedBotWorkSources(), issueText: async (id) => ({ title: `Title of ${id}`, body: 'Text', url: null }), pullRequest: async () => ({ title: 'Round after the sum', branch: 'feature/site-7' }),
    repositoriesOf: async (key) => [{ host: 'github.com', repository: `example/${key}`, forge: 'github' }],
  },
});
const specialists = specialistsManagedBotLibrary(admission, work, deps);
const started: string[] = [];
const starter: ManagedBotEffectExecutor = { refuse: () => null, current: async () => null, run: async ({ resource }) => { started.push(resource); return true; } };
const defaults = defaultManagedBotEffectsDeps(() => T0);
const effects = effectsManagedBotAuthority(admission, { ...defaults, executors: { ...defaults.executors, ...releasedWorkOnly({ 'issue.start': starter }, deps) } });

async function call<T = Record<string, any>>(credential: DashboardCredential | null, method: string, path: string, body: unknown = {}): Promise<{ status: number; json: T }> {
  auth.credential = credential;
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/managed-bots/${path}`, {
    method, headers: { 'x-overdeck-internal-token': 'pan-8199-test-token', 'Content-Type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  }));
  const layer = path.startsWith('library') ? makeManagedBotLibraryRouteLayer(library) : makeManagedBotSpecialistsRouteLayer(specialists);
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(layer), (run) => Effect.provideService(run, HttpServerRequest.HttpServerRequest, request))));
  return { status: response.status, json: JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as T };
}
async function make(job: string, projects: string[] = ['site']): Promise<string> {
  const { status, json } = await call(OWNER, 'POST', `library/${job}/create`, { projects, operationId: op() });
  expect(status, JSON.stringify(json)).toBe(201);
  expect(json['problems']).toEqual([]);
  return json['bot'].id as string;
}
async function read(botId: string, who: DashboardCredential = OWNER): Promise<ManagedBotSpecialistReport> {
  const { status, json } = await call<ManagedBotSpecialistReport>(who, 'GET', `${botId}/specialist`);
  expect(status, JSON.stringify(json)).toBe(200);
  return json;
}
const titles = (report: ManagedBotSpecialistReport) => Object.fromEntries(report.sections.map(({ title, findings }) => [title, findings.map((finding) => finding.title)]));
const all = (report: ManagedBotSpecialistReport): ManagedBotSpecialistFinding[] => report.sections.flatMap(({ findings }) => findings);
const send = (who: DashboardCredential, botId: string, { id, digest }: Pick<ManagedBotSpecialistFinding, 'id' | 'digest'>, operationId = op()) => call(who, 'POST', `${botId}/specialist`, { finding: id, digest, operationId });
/** The session of the bot, for work that `who` asked for. */
async function session(botId: string, who: DashboardCredential = OWNER, project: string | null = 'site'): Promise<DashboardCredential> {
  const { body } = await admission.request({ via: 'credential', credential: who }, botId, { text: 'Work', project, operationId: op() });
  const runner = { kind: 'conversation', id: `mbot-${++operations}` } as const;
  expect(authority.startManagedBotJob((body as { job: { id: string } }).job.id, runner, T0).ok).toBe(true);
  authority.confirmManagedBotBoundary(runner);
  return { kind: 'token', tokenId: 't', agentId: runner.id, agentKind: 'conversation', scopes: ['read:state', 'tell'] } as unknown as DashboardCredential;
}
async function propose(bot: DashboardCredential, action: string, resource: string) {
  const { body } = await effects.propose(bot, { action, resource, args: {}, operationId: op() });
  return (body as { effect: ManagedBotEffect }).effect;
}
const grant = (botId: string, projects: string[]): void =>
  void authority.insertManagedBotGrant({ id: `mbg_${op()}`, botId, principal: { kind: 'member', id: 'org/ada', label: 'ada' }, rights: ['view', 'request', 'reply', 'stop'], projects }, null, T0);

beforeEach(() => {
  labels = { 'SITE-1': ['ready', 'released'], 'SITE-2': ['ready', 'released'], 'SITE-3': ['ready'], 'SITE-4': ['ready'], 'SITE-5': ['ready', 'objection'] };
  [planned, finished, mainChecks, runningAgent, waiting, unreadable] = [['SITE-1', 'SITE-2', 'SITE-3'], [], 'success', null, [], []];
  pullRequests = {};
  started.length = 0;
  messageAgent.mockReset().mockResolvedValue({ delivered: true } as Awaited<ReturnType<MessageAgent>>);
  closeOverdeckDatabase();
  for (const file of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, file), { force: true });
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('specialists.ac1', () => {
  it('has five jobs beside the 24, which all begin without a right or a connected service', async () => {
    expect(SPECIALIST_JOBS.map(({ id }) => id)).toEqual([...MANAGED_BOT_SPECIALISTS]);
    expect(SPECIALIST_JOBS.every(({ kind }) => kind === 'specialist')).toBe(true);
    const starters = new Set(STARTER_JOBS.map(({ id }) => id));
    expect(SPECIALIST_JOBS.filter(({ id }) => starters.has(id))).toEqual([]);
    for (const { id, sources } of SPECIALIST_JOBS) {
      expect(sources.filter(({ required }) => required).map(({ kind }) => kind), id).toEqual(['records']);
      const botId = await make(id);
      expect((await rules.list(OWNER, new URLSearchParams({ bot: botId }))).body, id).toMatchObject({ rules: [{ state: 'draft' }] });
      expect(listManagedBotToolGrants(botId)).toEqual([]);
    }
  });

  it('shows real evidence before the bot is made', async () => {
    const { json } = await call<ManagedBotJobPreview>(OWNER, 'POST', 'library/flywheel/preview', { projects: ['site'] });
    expect(json.first).toMatchObject({ isPartial: false, evidence: [{ title: 'SITE-1 Title of SITE-1', says: 'It is released and waits for nothing.', url: '/issues/SITE-1' }, { title: 'SITE-2 Title of SITE-2' }, { title: 'SITE-3 Title of SITE-3' }] });
  });

  it('Flywheel: says what can start, and leaves alone what is not released', async () => {
    const botId = await make('flywheel');
    const report = await read(botId);
    expect(report.headline).toBe('1 released issue can start now.');
    expect(titles(report)).toEqual({ 'Can start': ['SITE-1 Title of SITE-1'], 'Released, and waits for something': ['SITE-2 Title of SITE-2'], 'Not released': ['SITE-3 Title of SITE-3'] });
    expect(all(report).map(({ url, send: label }) => [url, label])).toEqual([['/issues/SITE-1', 'Ask the bot to start it'], ['/issues/SITE-2', null], ['/issues/SITE-3', null]]);
    expect(all(report)[1]!.says).toContain('SITE-1 must land first');

    // The list only shows it. The broker is what holds it.
    const bot = await session(botId);
    expect(await propose(bot, 'issue.start', 'SITE-3')).toMatchObject({ status: 'refused', code: 'not-released' });
    const step = await propose(bot, 'issue.start', 'SITE-1');
    expect(step.status).toBe('waiting');
    // Taken back between the question and the yes.
    labels['SITE-1'] = ['ready'];
    const { digest } = getManagedBotEffect(step.id)!;
    const decided = await effects.decide(OWNER, step.id, { decision: 'approve', digest });
    expect(JSON.stringify(decided.body)).toContain('not-released');
    expect(started).toEqual([]);
    unreadable = ['site'];
    expect((await propose(bot, 'issue.start', 'SITE-2')).code).toBe('not-released');

    // The rule belongs to this job. Another bot asks the operator, as before.
    unreadable = [];
    expect((await propose(await session(await make('product-manager')), 'issue.start', 'SITE-3')).status).toBe('waiting');
  });

  it('CI Doctor: joins the agent that works on the issue already, once', async () => {
    mainChecks = 'failure';
    pullRequests = { 'example/site': [pullRequest('example/site', 7, { ...RED, title: 'Round after the sum', headBranch: 'feature/site-7' }), pullRequest('example/site', 8)] };
    runningAgent = 'agent-site-7';
    const botId = await make('ci-doctor');
    const report = await read(botId);
    expect(report).toMatchObject({ headline: 'Checks fail in 2 places.', unread: [] });
    const [main, pull] = all(report);
    expect(main).toMatchObject({ title: 'The checks of main in example/site fail', url: `https://github.com/example/site/commit/${'f'.repeat(40)}`, send: null });
    expect(pull).toMatchObject({ title: 'example/site#7 Round after the sum', url: 'https://github.com/example/site/pull/7', send: 'Tell the agent of SITE-7' });
    expect(pull!.says).toBe('Failed: test at commit 7777777. An agent works on SITE-7 already, so what you send goes to it.');

    const operationId = op();
    const sent = await send(OWNER, botId, pull!, operationId);
    expect([sent.status, sent.json['work']]).toMatchObject([202, { route: 'agent', agentId: 'agent-site-7', issueId: 'SITE-7', chatId: null }]);
    expect((await send(OWNER, botId, pull!, operationId)).json).toMatchObject({ replayed: true });
    expect(messageAgent).toHaveBeenCalledTimes(1);
    expect(started).toEqual([]);

    // A branch of a fork can have any name.
    pullRequests['example/site']![0] = { ...pullRequests['example/site']![0]!, fromFork: true };
    expect(all(await read(botId))[1]!.says).toBe('Failed: test at commit 7777777.');
  });

  it('CI Doctor and Chief of Staff: checks that were never read are not checks that pass (PAN-8445)', async () => {
    pullRequests = { 'example/site': [pullRequest('example/site', 7, { checksRead: false })] };
    expect(await read(await make('ci-doctor'))).toMatchObject({ headline: 'No failed check is known, but not everything could be read.', unread: ['the checks of some repositories'] });
    expect(await read(await make('chief-of-staff'))).toMatchObject({ unread: ['some records of site'] });
    pullRequests = { 'example/site': [pullRequest('example/site', 7, { checks: 'pending' })] };
    expect(await read(await make('ci-doctor'))).toMatchObject({ headline: 'No check fails.', unread: [] });
  });

  it('CI Doctor: takes it itself when nobody works there, and refuses what has changed since', async () => {
    pullRequests = { 'example/site': [pullRequest('example/site', 7, { ...RED, headBranch: 'feature/site-7' })] };
    const botId = await make('ci-doctor');
    const [finding] = all(await read(botId));
    expect(await send(OWNER, botId, { ...finding!, digest: 'another' })).toMatchObject({ status: 409, json: { code: 'stale-version' } });
    const sent = await send(CLI, botId, finding!);
    expect(sent.json['work']).toMatchObject({ route: 'chat' });
    expect(listManagedBotChatMessages(sent.json['work'].chatId, 0, 5)[0]!.text).toContain('The checks fail here.');
    pullRequests = {};
    expect(await send(OWNER, botId, finding!)).toMatchObject({ status: 409, json: { code: 'stale-version' } });
    expect(await read(botId)).toMatchObject({ headline: 'No check fails.' });
  });

  it('Release Manager: says what is open, and drafts the notes from what was merged since the tag', async () => {
    mainChecks = 'failure';
    const merged = (number: number, title: string, days: number, baseBranch = 'main') => pullRequest('example/site', number, { state: 'merged', title, baseBranch, mergedAt: new Date(T0 - days * 86_400_000).toISOString() });
    finished = [merged(1, 'chore: raise a tool', 1), merged(2, 'fix(invoice): round after the sum', 2), merged(3, 'feat: export as a table', 3), merged(4, 'feat: old thing', 9), merged(5, 'feat: elsewhere', 1, 'next')];
    const botId = await make('release-manager');
    const report = await read(botId);
    expect(report).toMatchObject({ headline: 'Not ready: 1 point is open.', unread: [] });
    expect(titles(report)).toEqual({ 'Open before a release': ['The checks of main in example/site fail'], 'Draft of the notes': ['export as a table', 'round after the sum', 'raise a tool'] });
    expect(all(report)[1]).toMatchObject({ says: 'New, merged since v3.1.', url: 'https://github.com/example/site/pull/3' });
    mainChecks = 'success';
    expect((await read(botId)).headline).toBe('The checks pass. You decide about the release.');
    // GitHub tells only the latest ones, so the report says that older ones can be missing.
    finished = finished.slice(0, 3);
    expect(await read(botId)).toMatchObject({ headline: 'Not known: some of it could not be read.', unread: ['older merged changes of example/site'] });
  });

  it('Product Manager and Chief of Staff: show what needs somebody, with links', async () => {
    const product = await read(await make('product-manager'));
    expect(titles(product)).toEqual({ 'Needs a specification': ['SITE-4 Title of SITE-4'], 'Held by an objection': ['SITE-5 Title of SITE-5'] });

    pullRequests = { 'example/shop': [pullRequest('example/shop', 3, { reviewDecision: 'REVIEW_REQUIRED' })] };
    waiting = [{ issueId: 'SITE-9', projectKey: null, title: 'SITE-9: agent-site-9', says: 'Its agent waits for your answer.', url: '/issues/SITE-9' }, { issueId: null, projectKey: null, title: 'No project', says: 'x', url: '/conv/x' }];
    const briefing = await read(await make('chief-of-staff', ['site', 'shop']));
    expect(briefing.headline).toBe('1 thing waits for you. 1 of 2 projects need somebody.');
    expect(titles(briefing)).toEqual({ 'Waits for you': ['SITE-9: agent-site-9'], site: [], shop: ['example/shop#3 Change 3'] });
  });

  it('says what it could not read instead of good news', async () => {
    unreadable = ['site', 'example/site'];
    expect(await read(await make('flywheel'))).toMatchObject({ headline: 'Nothing that could be read can start now.', unread: ['the backlog of site'] });
    expect(await read(await make('ci-doctor'))).toMatchObject({ headline: 'No failed check is known, but not everything could be read.', unread: ['the checks of some repositories'] });
  });
});

describe('specialists.ac2', () => {
  it('Release Manager cannot tag, publish or deploy, whoever asks and however', async () => {
    const botId = await make('release-manager');
    grant(botId, ['site']);
    for (const who of [OWNER, ADA]) {
      const bot = await session(botId, who);
      for (const action of ['release', 'deploy', 'git.push', 'git.tag', 'release.publish', 'shell']) expect((await propose(bot, action, 'v3.2')).status, action).toBe('refused');
    }
    expect((await read(botId)).sections.flatMap(({ findings }) => findings).every((finding) => finding.send === null)).toBe(true);
    expect(listWaitingManagedBotEffects(T0)).toEqual([]);
  });

  it('Product Manager drafts in a chat, and files and starts nothing', async () => {
    const botId = await make('product-manager');
    const [finding] = all(await read(botId));
    expect(finding!.send).toBe('Ask for a draft');
    const { status, json } = await send(OWNER, botId, finding!);
    expect([status, json['work']]).toMatchObject([202, { route: 'chat', issueId: 'SITE-4', workers: false, track: false }]);
    const [message] = listManagedBotChatMessages(json['work'].chatId, 0, 5);
    expect(message!.text).toContain('Write a draft of one in this chat. File nothing and start nothing.');
    expect([started, listManagedBotItems(null, 5)]).toEqual([[], []]);
    expect((await propose(await session(botId), 'issue.create', 'site')).status).toBe('refused');
  });

  it('Chief of Staff shows a teammate only their projects, and nothing of the operator', async () => {
    const botId = await make('chief-of-staff', ['site', 'shop', 'secret']);
    grant(botId, ['site']);
    for (const key of ['site', 'shop', 'secret']) pullRequests[`example/${key}`] = [pullRequest(`example/${key}`, 3, { ...RED, title: `Change in ${key}` })];
    waiting = [{ issueId: 'SITE-9', projectKey: null, title: 'SITE-9: agent-site-9', says: 'x', url: '/issues/SITE-9' }];
    const owner = { kind: 'operator', id: HERE, label: 'You' } as const;
    insertManagedBotItem({
      id: 'mbi_1', botId, hostId: HERE, hostIsLocal: true, title: 'Private plan', urgent: false, dueAtMs: T0 - 1, issueId: null, pullRequest: null, projectKey: 'site', chatId: null, jobId: null, thread: null, event: null, owner,
      installation: HERE, source: 'dashboard',
    }, { principal: owner, botId: null }, { id: op(), fingerprint: 'x' }, T0);
    expect(JSON.stringify(await read(botId))).toContain('Private plan');
    const theirs = await read(botId, ADA);
    expect(theirs.projects).toEqual(['site']);
    expect(titles(theirs)).toEqual({ site: ['example/site#3 Change in site'] });
    for (const hidden of ['shop', 'secret', 'SITE-9', 'Private plan']) expect(JSON.stringify(theirs)).not.toContain(hidden);

    // The session of the bot reads for whoever it works for.
    const own = await call<ManagedBotSpecialistReport>(await session(botId, ADA), 'GET', 'specialist');
    expect([own.status, own.json.projects]).toEqual([200, ['site']]);
    const across = await call<ManagedBotSpecialistReport>(await session(botId, OWNER, null), 'GET', 'specialist');
    expect(across.json.projects).toEqual(['secret', 'shop', 'site']);
    // Nobody knows who reads this one, because it has no chat.
    expect(titles(across.json)).not.toHaveProperty('Waits for you');
  });

  it('lets a teammate ask, and gives nobody else a report', async () => {
    pullRequests = { 'example/site': [pullRequest('example/site', 7, { ...RED, headBranch: 'feature/site-7' })] };
    const botId = await make('ci-doctor');
    const [finding] = all(await read(botId));
    expect((await call(ADA, 'GET', `${botId}/specialist`)).status).toBe(403);
    expect((await send(ADA, botId, finding!)).status).toBe(403);
    grant(botId, ['site']);
    runningAgent = 'agent-site-7';
    const [now] = all(await read(botId, ADA));
    expect(await send(ADA, botId, now!)).toMatchObject({ status: 409, json: { code: 'work-runs' } });
    expect(messageAgent).not.toHaveBeenCalled();
    const bot = await session(botId);
    expect((await send(bot, botId, now!)).status).toBe(403);
    expect((await call(OWNER, 'GET', 'specialist')).status).toBe(403);
    expect((await call(null, 'GET', `${botId}/specialist`)).status).toBe(403);
    expect(await call(OWNER, 'GET', `${await make('docs-upkeep')}/specialist`)).toMatchObject({ status: 404, json: { code: 'not-a-specialist' } });
    expect(await call(OWNER, 'POST', `${botId}/specialist`, { finding: now!.id, digest: now!.digest, operationId: op(), approve: true })).toMatchObject({ status: 400 });
  });

  it.each([...MANAGED_BOT_SPECIALISTS])('%s: gives its session the report with read_specialist_report', async (job: ManagedBotSpecialistId) => {
    const { status, json } = await call<ManagedBotSpecialistReport>(await session(await make(job)), 'GET', 'specialist');
    expect([status, json.specialist]).toEqual([200, job]);
    expect(SPECIALIST_JOBS.find(({ id }) => id === job)!.instructions[0]).toContain('read_specialist_report');
  });
});
