/** PAN-8199 WI-1: the starter jobs, on a real database and through the real services of a blank bot. GitHub, the servers and the playbook directory are fakes. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ManagedBotJob, ManagedBotJobCreated, ManagedBotJobPreview, ManagedBotJobUpdate, ManagedBotLibrary, ManagedBotMemory, ManagedBotRuleDetail, PlaybookPreview } from '@overdeck/contracts';

import type { LocalPullRequest } from '../../../../../lib/github-state/local-state.js';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8199-catalog-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8199-test-token');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));
for (const key of ['site', 'shop']) mkdirSync(join(TEST_HOME, key), { recursive: true });
writeFileSync(join(TEST_HOME, 'projects.yaml'), [
  'projects:', ...['site', 'shop'].flatMap((key) => [`  ${key}:`, `    name: ${key}`, `    path: ${join(TEST_HOME, key)}`, `    issue_prefix: ${key.toUpperCase()}`, `    github_repo: example/${key}`]),
].join('\n'));

const { STARTER_JOBS, starterJobsWithSkill } = await import('../../../../../lib/managed-bots/starter-jobs.js');
const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { validatePlaybooks } = await import('../../../../../lib/fleet/playbooks-validate.js');
const { listManagedBotToolGrants } = await import('../../../../../lib/overdeck/managed-bot-ability-records.js');
const { listManagedBotApps } = await import('../../../../../lib/overdeck/managed-bot-app-records.js');
const { getManagedBot, listManagedBots } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const { managedBotContext } = await import('../../../../../lib/overdeck/managed-bot-context.js');
const { managedBotJobOfSession } = await import('../../../../../lib/overdeck/managed-bot-runner.js');
const { makeManagedBotLibraryRouteLayer } = await import('../../../routes/managed-bots.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { getManagedBotLibraryRecord } = await import('../../../../../lib/overdeck/managed-bot-library-records.js');
const { defaultManagedBotRulesDeps, rulesManagedBotAutomation } = await import('../automation-rules.js');
const { defaultManagedBotDirectoryDeps, directoryManagedBotIdentity } = await import('../identity-directory.js');
const { defaultManagedBotIdentityDeps, profilesManagedBotIdentity } = await import('../identity-profiles.js');
const { catalogManagedBotLibrary } = await import('../library-catalog.js');
const { storageManagedBotMemory } = await import('../memory-storage.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const T0 = Date.parse('2026-12-31T09:00:00.000Z');
const MODEL = 'claude-sonnet-5-6';
const OWNER: DashboardCredential = { kind: 'root-session' };
const CLI: DashboardCredential = { kind: 'internal-token' };
const ADA: DashboardCredential = { kind: 'member', tokenId: 't-ada', userId: 'ada', orgId: 'org', login: 'ada', scopes: [] };
const AGENT = { kind: 'token', tokenId: 't', agentId: 'agent-site-1', agentKind: 'work', scopes: ['read:state', 'tell', 'admin'] } as unknown as DashboardCredential;
const PLAYBOOK: PlaybookPreview = {
  playbook: { id: 'starter-bug-investigation', title: 'x', revision: null, from: '' }, ready: false, inputs: [], problems: [],
  steps: [{ id: 'check', task: 'Check it.', requires: ['review'], uses: [], approval: false, agent: null, reason: 'No agent has review.', missing: ['review'] }],
};

let operations = 0;
const op = (): string => `operation-${++operations}`;
let jobs: readonly ManagedBotJob[];
let servers: Record<string, string>;
let pullRequests: LocalPullRequest[] | null;
let installed: string[];

const pullRequest = (number: number, fields: Partial<LocalPullRequest> = {}): LocalPullRequest => ({
  key: { host: 'github.com', repository: 'example/site', number }, state: 'open', isDraft: false, title: `Change ${number}`, headBranch: `b${number}`, fromFork: false, headSha: `${number}`.repeat(40).slice(0, 40), baseBranch: 'main', mergeable: true,
  reviewDecision: 'REVIEW_REQUIRED', reviewRequested: true, checks: 'green', author: 'ada', updatedAt: new Date(T0).toISOString(), mergedAt: null, closedAt: null, mergeCommitSha: null, version: 1, observedAt: T0, changedAt: T0, checkRows: [], checksRead: true, ...fields,
} as LocalPullRequest);
const answer = <T>(value: T) => ({ value, confirmedAt: T0, restored: false });

const admission = admissionManagedBotAuthority({ now: () => T0, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });
const selfId = async () => HERE;
const directory = directoryManagedBotIdentity({
  ...defaultManagedBotDirectoryDeps(), selfId, links: async () => [], listSignIns: async () => [],
  profiles: profilesManagedBotIdentity({
    ...defaultManagedBotIdentityDeps(), now: () => T0, self: async () => ({ environmentId: HERE, label: 'Desk' }), links: async () => [], localProjects: async () => ['shop', 'site'],
    defaultModel: () => MODEL, defaultHarness: () => 'claude-code', runtimeRefusal: async () => null,
  }),
});
const memory = storageManagedBotMemory(admission, { now: () => T0, selfId });
const rules = rulesManagedBotAutomation(admission, {
  ...defaultManagedBotRulesDeps(() => undefined, async () => 'stopped'), now: () => T0, selfId, timeZone: () => 'Europe/Berlin', rooms: () => undefined as never,
  sources: { projectOfIssue: () => 'site', repositoriesOf: async () => [] },
});
let broken: Partial<typeof rules> = {};
const library = () => catalogManagedBotLibrary(admission, { directory, memory, rules: { ...rules, ...broken } }, {
  now: () => T0, selfId, timeZone: () => 'Europe/Berlin', jobs, projects: async () => ['shop', 'site'],
  servers: async (projectKey) => ({ servers: servers[projectKey] ? [{ vendor: servers[projectKey], server: { url: `https://mcp.${servers[projectKey]}.com/mcp`, headers: {} } }] : [] }),
  installed: async (skills) => skills.filter((skill) => installed.includes(skill)),
  look: () => ({
    projectOfIssue: () => 'site', repositoriesOf: async (key) => [{ host: 'github.com', repository: `example/${key}`, forge: 'github' }], begunIssues: async () => [{ id: 'SITE-7', title: 'Old work', changedAt: '2026-12-01T00:00:00.000Z' }],
    gitHub: () => ({ openPullRequests: () => (pullRequests === null ? null : answer(pullRequests)), defaultBranch: () => answer({ sha: 'f'.repeat(40), checks: 'success' as const, name: 'main' }) }),
  }),
  usdPerAnswer: () => 0.25,
  playbook: async () => PLAYBOOK,
});

async function call<T = Record<string, any>>(credential: DashboardCredential | null, method: string, path: string, body: unknown = {}): Promise<{ status: number; json: T }> {
  auth.credential = credential;
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/managed-bots/${path}`, {
    method, headers: { 'x-overdeck-internal-token': 'pan-8199-test-token', 'Content-Type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  }));
  const app = HttpRouter.toHttpEffect(makeManagedBotLibraryRouteLayer(library()));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(app, (run) => Effect.provideService(run, HttpServerRequest.HttpServerRequest, request))));
  return { status: response.status, json: JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as T };
}
/** An answer to each question, as a person could give it. */
const answersOf = (job: ManagedBotJob): Record<string, string> => Object.fromEntries(job.questions.map(({ id, example }) => [id, example]));
async function make(id: string, choices: Record<string, unknown> = {}): Promise<ManagedBotJobCreated> {
  const job = jobs.find((known) => known.id === id)!;
  const { status, json } = await call<ManagedBotJobCreated>(OWNER, 'POST', `library/${id}/create`, { projects: ['site'], answers: answersOf(job), operationId: op(), ...choices });
  expect(status, JSON.stringify(json)).toBe(201);
  return json;
}
const notesOf = async (botId: string) => ((await memory.list(OWNER, botId)).body as ManagedBotMemory).notes;
const ruleOf = async (ruleId: string) => ((await rules.read(OWNER, ruleId)).body as ManagedBotRuleDetail).rule;
const look = (botId: string) => call<ManagedBotJobUpdate>(OWNER, 'POST', `${botId}/library`);

beforeEach(() => {
  [jobs, servers, pullRequests, installed, broken] = [STARTER_JOBS, {}, [], [], {}];
  closeOverdeckDatabase();
  for (const file of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, file), { force: true });
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('catalog.ac1', () => {
  it('has 24 jobs, each with everything that a person needs to choose it', () => {
    expect(STARTER_JOBS).toHaveLength(24);
    for (const field of ['id', 'title', 'purpose', 'example'] as const) expect(new Set(STARTER_JOBS.map((job) => job[field])).size, field).toBe(24);
    expect(STARTER_JOBS.map(({ id }) => id).sort()).toEqual([
      'backlog-cleanup', 'bug-intake', 'bug-investigation', 'ci-failures', 'daily-standup', 'dependency-updates', 'deploy-watch', 'docs-upkeep', 'email-digest', 'feedback-digest', 'github-issue-triage', 'incident-notes',
      'meeting-prep', 'on-call-handoff', 'project-briefing', 'pull-request-review', 'release-notes', 'release-readiness', 'replies-owed', 'security-check', 'spec-drafting', 'support-triage', 'unreviewed-work', 'workspace-cleanup',
    ]);
    for (const job of STARTER_JOBS) {
      expect(job, job.id).toMatchObject({ version: 1, kind: 'starter' });
      expect(job.id).toMatch(/^[a-z]+(-[a-z]+)*$/);
      expect([job.sources.length > 0, job.instructions.length > 2, job.questions.length > 0], job.id).toEqual([true, true, true]);
      expect(new Set(job.questions.map(({ id }) => id)).size, job.id).toBe(job.questions.length);
    }
  });

  it.each(STARTER_JOBS.map((job) => [job.id, job] as const))('%s: shows its sources and a first result, and is made with everything switched off', async (id, job) => {
    const { status, json: preview } = await call<ManagedBotJobPreview>(OWNER, 'POST', `library/${id}/preview`, { projects: ['site'], answers: answersOf(job) });
    expect(status, JSON.stringify(preview)).toBe(200);
    expect(preview).toMatchObject({ missing: [], problems: [], chosen: ['site'], bot: { handle: id, runtime: { harness: 'claude-code', model: MODEL } }, first: { example: job.example } });
    expect(preview.sources.map(({ reads }) => reads)).toEqual(job.sources.map(({ reads }) => reads));
    for (const source of preview.sources) {
      expect(source.says, id).not.toBe('');
      if (source.state !== 'ready') expect(source.fix, `${id}: ${source.name}`).toBeTruthy();
    }
    expect(preview.cost).toMatchObject({ usdPerRun: null, price: { input: expect.any(Number), output: expect.any(Number) } });
    expect(listManagedBots()).toEqual([]);

    const created = await make(id);
    expect(created.problems).toEqual([]);
    expect(created.bot).toMatchObject({ name: job.title, projects: ['site'], skills: [] });
    const rule = await ruleOf(created.ruleId!);
    expect(rule).toMatchObject({ state: 'draft', approvedVersion: null, nextFireAt: null, lastRun: null, destination: { kind: 'home' } });
    expect([listManagedBotToolGrants(created.bot.id), listManagedBotApps(created.bot.id)]).toEqual([[], []]);
    // What a session is told at its start is what the preview showed.
    expect((await managedBotContext(getManagedBot(created.bot.id)!, 'site', null)).text).toContain(preview.instructions);
  });

  it('shows what Overdeck finds in its own records, and says when it could not read them', async () => {
    pullRequests = [pullRequest(4, { title: 'Round after the sum' }), pullRequest(5, { isDraft: true })];
    const { json } = await call<ManagedBotJobPreview>(OWNER, 'POST', 'library/unreviewed-work/preview', { projects: ['site'] });
    expect(json.first).toMatchObject({ isPartial: false, evidence: [{ title: 'example/site#4 Round after the sum', says: 'It waits for a review.', url: 'https://github.com/example/site/pull/4' }] });
    pullRequests = null;
    expect((await call<ManagedBotJobPreview>(OWNER, 'POST', 'library/unreviewed-work/preview', { projects: ['site'] })).json.first).toMatchObject({ isPartial: true, evidence: [] });
  });

  it('says how often a job runs and what an answer has cost, and that nobody knows it for an event', async () => {
    await make('docs-upkeep');
    const cost = async (id: string) => (await call<ManagedBotJobPreview>(OWNER, 'POST', `library/${id}/preview`, { projects: ['site'] })).json.cost;
    expect(await cost('deploy-watch')).toMatchObject({ runsPerMonth: 360, usdPerRun: 0.25 });
    expect((await cost('docs-upkeep'))!.runsPerMonth).toBe(4);
    expect((await cost('ci-failures'))!.runsPerMonth).toBeNull();
  });

  it('has playbooks that the runner understands, and names the specialist that is missing', async () => {
    const texts = STARTER_JOBS.flatMap(({ id, playbook }) => (playbook === null ? [] : [{ id, playbook }]));
    expect(texts.map(({ id }) => id)).toEqual(['bug-investigation', 'dependency-updates', 'spec-drafting']);
    const target = { id: 'worker', name: 'Worker', tags: ['code', 'review', 'product'], closed: null };
    for (const { id, playbook } of texts) {
      const origin = { kind: 'operator' as const, file: '', projectKey: null, pack: null };
      const world = { targets: [target], writes: new Set<string>(), policy: { routes: [], problems: [] } };
      const { playbooks, problems } = validatePlaybooks([{ origin, text: playbook }], world as never);
      expect({ id, problems, valid: playbooks[0]?.valid }).toEqual({ id, problems: [], valid: true });
    }
    const { json } = await call<ManagedBotJobPreview>(OWNER, 'POST', 'library/bug-investigation/preview', { projects: ['site'] });
    expect(json.playbook).toMatchObject({ file: '~/.overdeck/context/playbooks/starter-bug-investigation.yaml', preview: { ready: false, steps: [{ agent: null, missing: ['review'], reason: 'No agent has review.' }] } });
  });
});

describe('catalog.ac2', () => {
  it('names exactly what is missing at a connector, for a new bot and for one that is there', async () => {
    const sources = async (id: string) => (await call<ManagedBotJobPreview>(OWNER, 'POST', `library/${id}/preview`, { projects: ['site'] })).json.sources;
    expect((await sources('email-digest'))[0]).toMatchObject({ name: 'Google: Read mail', state: 'missing', says: expect.stringContaining('No Google account is connected for "Read mail".'), fix: expect.stringContaining('connect Google under Accounts') });
    expect((await sources('pull-request-review'))[1]).toMatchObject({ name: 'GitHub or GitLab', state: 'missing', says: 'GitHub or GitLab is not connected for site. The bot needs an operation that reads pull requests and their changed lines.' });

    // Another project has it, which does not help this one.
    servers = { shop: 'github' };
    expect((await sources('pull-request-review'))[1]).toMatchObject({ state: 'missing' });
    servers = { site: 'github' };
    expect((await sources('pull-request-review'))[1]).toMatchObject({ state: 'ready', says: expect.stringContaining('can use nothing of it before you allow it') });

    const { bot } = await make('pull-request-review');
    expect((await look(bot.id)).json.sources[1]).toMatchObject({ state: 'missing', says: expect.stringContaining('may use none of its operations'), link: `/bots?bot=${bot.id}&view=memory` });
  });

  it('asks only for what is missing, and makes nothing without it', async () => {
    const preview = async (body: object) => (await call<ManagedBotJobPreview>(OWNER, 'POST', 'library/bug-intake/preview', body)).json;
    expect((await preview({})).missing).toEqual(['projects', 'people']);
    expect((await preview({ projects: ['site'], answers: { people: '@ada-example, grace-example' } }))).toMatchObject({ missing: [], rule: { when: 'When an issue is opened (GitHub), by ada-example or grace-example' } });
    const refused = await call(OWNER, 'POST', 'library/bug-intake/create', { projects: ['site'], operationId: op() });
    expect([refused.status, refused.json]).toMatchObject([400, { code: 'answers-missing', missing: ['people'] }]);

    const secret = ['gh', 'p_', 'a1B2'.repeat(9)].join('');
    const withSecret = { projects: ['site'], answers: { people: 'ada-example', need: `the key ${secret}` } };
    expect((await preview(withSecret)).problems).toMatchObject([{ field: 'answers' }]);
    const denied = await call(OWNER, 'POST', 'library/bug-intake/create', { ...withSecret, operationId: op() });
    expect([denied.status, denied.json['code'], JSON.stringify(denied.json).includes(secret)]).toEqual([400, 'looks-like-a-credential', false]);
    expect(listManagedBots()).toEqual([]);
  });

  it('makes one bot of one request, also after a crash in the middle, and a second bot of another one', async () => {
    const body = { projects: ['site'], operationId: op() };
    const first = await call<ManagedBotJobCreated>(OWNER, 'POST', 'library/docs-upkeep/create', body);
    // The row is written right after the bot, and says that this is not all until the end.
    getOverdeckDatabase().exec('DELETE FROM managed_bot_library');
    const second = await call<ManagedBotJobCreated>(OWNER, 'POST', 'library/docs-upkeep/create', body);
    expect([second.json.bot.id, second.json.ruleId]).toEqual([first.json.bot.id, first.json.ruleId]);
    expect(await call(OWNER, 'POST', 'library/docs-upkeep/create', body)).toMatchObject({ status: 200, json: { replayed: true, bot: { id: first.json.bot.id } } });
    expect(await call(OWNER, 'POST', 'library/docs-upkeep/create', { ...body, name: 'Other' })).toMatchObject({ status: 409, json: { code: 'operation-reused' } });
    expect((await make('docs-upkeep')).bot.handle).toBe('docs-upkeep-2');
    expect(listManagedBots()).toHaveLength(2);
  });

  it('knows the job of a bot from the start, also when Overdeck stops before its rule is saved', async () => {
    const body = { projects: ['site'], operationId: op() };
    broken = { save: async () => { throw new Error('stopped'); } };
    await expect(library().create(OWNER, 'docs-upkeep', body)).rejects.toThrow('stopped');
    const [bot] = listManagedBots();
    expect(getManagedBotLibraryRecord(bot!.id)).toMatchObject({ job: 'docs-upkeep', ruleId: null, problems: [expect.stringContaining('stopped before')] });
    broken = {};
    const again = await call<ManagedBotJobCreated>(OWNER, 'POST', 'library/docs-upkeep/create', body);
    expect([again.json.bot.id, again.json.problems, listManagedBots().length]).toEqual([bot!.id, [], 1]);
    expect(again.json.ruleId).not.toBeNull();
  });

  it('keeps what a person changed when the job has a new version, and gives the bot nothing more', async () => {
    const { bot, ruleId } = await make('docs-upkeep');
    const [note] = await notesOf(bot.id);
    await memory.change(OWNER, note!.id, { action: 'edit', text: 'My own way.', revision: note!.revision, operationId: op() });
    expect((await look(bot.id)).json).toMatchObject({ from: 1, to: 1, applied: false, asksFor: [] });

    const old = STARTER_JOBS.find(({ id }) => id === 'docs-upkeep')!;
    jobs = [{
      ...old, version: 2, purpose: 'A better purpose.', instructions: ['A new instruction.'], rule: { ...old.rule, task: 'A new task.', trigger: { kind: 'hourly' }, actions: ['items', 'tool.call', 'issue.start'] },
      sources: [...old.sources, { kind: 'google', access: 'mail.read', reads: 'your mail', required: true }], skills: ['clear-writing', 'release'],
    }];
    expect((await call<ManagedBotLibrary>(OWNER, 'GET', 'library')).json.bots).toMatchObject([{ botId: bot.id, version: 1, hasUpdate: true }]);
    const { json: shown } = await look(bot.id);
    expect(shown.parts.map(({ part, state }) => [part, state])).toEqual([['purpose', 'update'], ['instructions', 'kept'], ['rule', 'update']]);
    expect(shown.asksFor).toContain('Google: Read mail: your mail');

    expect(await call(OWNER, 'POST', `${bot.id}/library`, { digest: 'another', operationId: op() })).toMatchObject({ status: 409, json: { code: 'stale-version' } });
    expect(await call(CLI, 'POST', `${bot.id}/library`, { digest: shown.digest, operationId: op() })).toMatchObject({ status: 403 });
    expect(await call(OWNER, 'POST', `${bot.id}/library`, { digest: shown.digest, operationId: op() })).toMatchObject({ status: 200, json: { applied: true } });

    expect((await notesOf(bot.id)).map(({ text }) => text)).toEqual(['My own way.']);
    expect(getManagedBot(bot.id)).toMatchObject({ purpose: 'A better purpose.', projects: ['site'], skills: [] });
    const before = old.rule.actions;
    expect(await ruleOf(ruleId!)).toMatchObject({ task: 'A new task.', state: 'draft', actions: before, trigger: { kind: 'cron', cron: '0 9 * * 2' } });
    expect([listManagedBotToolGrants(bot.id), listManagedBotApps(bot.id)]).toEqual([[], []]);
    const after = (await look(bot.id)).json;
    expect([after.from, after.parts.map(({ state }) => state)]).toEqual([2, ['same', 'kept', 'same']]);
  });

  it('is for the operator, and only the operator in person makes a bot', async () => {
    for (const who of [ADA, AGENT, null]) {
      expect([(await call(who, 'GET', 'library')).status, (await call(who, 'POST', 'library/docs-upkeep/preview')).status, (await call(who, 'POST', 'library/docs-upkeep/create', { projects: ['site'], operationId: op() })).status]).toEqual([403, 403, 403]);
    }
    expect((await call(CLI, 'GET', 'library')).status).toBe(200);
    expect(await call(CLI, 'POST', 'library/docs-upkeep/create', { projects: ['site'], operationId: op() })).toMatchObject({ status: 403 });
    expect(await call(OWNER, 'POST', 'library/docs-upkeep/create', { projects: ['site'], operationId: op(), grants: ['mail'] })).toMatchObject({ status: 400 });
    expect(await call(OWNER, 'POST', 'library/no-such-job/preview')).toMatchObject({ status: 404, json: { code: 'unknown-job' } });
    expect(listManagedBots()).toEqual([]);
  });

  it('gives a skill only when the person chose it and this computer has it', async () => {
    const wanted = { projects: ['site'], skills: ['clear-writing'] };
    expect(await call(OWNER, 'POST', 'library/docs-upkeep/create', { ...wanted, operationId: op() })).toMatchObject({ status: 409, json: { code: 'skill-missing' } });
    installed = ['clear-writing'];
    expect((await make('docs-upkeep', wanted)).bot.skills).toEqual(['clear-writing']);
    expect(await call(OWNER, 'POST', 'library/docs-upkeep/create', { projects: ['site'], skills: ['release'], operationId: op() })).toMatchObject({ status: 400 });
    expect(starterJobsWithSkill('release')).toEqual(['Release readiness']);
  });
});
