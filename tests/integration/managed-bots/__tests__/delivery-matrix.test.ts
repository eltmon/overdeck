/**
 * PAN-8185 WI-1: the parity matrix against the product as it is, and what makes it fail. Then the two doors beside managed bots that must
 * stay as they were: the tasks of an outside client, and the schedules of conversations. The services, routes and database are real. The
 * outside client, the conversation and the Mac are stand-ins.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { canRunManagedBot, MANAGED_BOT_APP_KINDS, MANAGED_BOT_IMPORT_SOURCES, MANAGED_BOT_ROUTE_PROVIDERS, MANAGED_BOT_SPECIALISTS, type ManagedBotRuntime } from '@overdeck/contracts';

import type { SignInView } from '../../../../src/lib/mcp/oauth-service.js';
import type { DashboardCredential } from '../../../../src/dashboard/server/routes/dashboard-auth.js';
import recorded from '../delivery-evidence.json' with { type: 'json' };
import { type LiveEvidence, managedBotMatrixPage, type ManagedBotEvidence, type ManagedBotMatrixInput, type ManagedBotProduct, matrixManagedBotDelivery } from '../delivery-matrix.js';
import { type CapabilityHost, JOB_ACCOUNTS, LIVE_CHECKS, MANAGED_BOT_CAPABILITIES, MANAGED_BOT_ISSUES, type ManagedBotCapability, REFERENCE, REFERENCE_TEMPLATES } from '../delivery-matrix-rows.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8185-matrix-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8185-test-token');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../../src/dashboard/server/routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));

const ROOT = join(import.meta.dirname, '../../../..');
const { STARTER_JOBS } = await import('../../../../src/lib/managed-bots/starter-jobs.js');
const { SPECIALIST_JOBS } = await import('../../../../src/lib/managed-bots/specialist-jobs.js');
const { resolveSendFile } = await import('../../../../src/lib/bot-tasks/files.js');
const { closeOverdeckDatabase } = await import('../../../../src/lib/overdeck/infra.js');
const { createConversation } = await import('../../../../src/lib/overdeck/conversations.js');
const { claimScheduleRun, createConversationSchedule, listConversationSchedules, listDueSchedules, recordScheduleRunOutcome } = await import('../../../../src/lib/overdeck/conversation-schedules.js');
const { nextRunAfter } = await import('../../../../src/lib/overdeck/conversation-schedule-recurrence.js');
const { getManagedBotRule, listManagedBotRuleRuns } = await import('../../../../src/lib/overdeck/managed-bot-automation-records.js');
const { insertManagedBot, listManagedBots } = await import('../../../../src/lib/overdeck/managed-bot-records.js');
const { managedBotJobOfSession } = await import('../../../../src/lib/overdeck/managed-bot-runner.js');
const { ROUTE_SCOPES } = await import('../../../../src/dashboard/server/route-scopes.js');
const { makeBotTaskFileRouteLayer } = await import('../../../../src/dashboard/server/routes/bot-task-file.js');
const { makeBotTasksRouteLayer } = await import('../../../../src/dashboard/server/routes/bot-tasks.js');
const { createBotTaskService } = await import('../../../../src/dashboard/server/services/bot-tasks.js');
const { runScheduleSweepOnce } = await import('../../../../src/dashboard/server/services/conversation-schedule-service.js');
const { admissionManagedBotAuthority } = await import('../../../../src/dashboard/server/services/managed-bots/authority-admission.js');
const { rulesManagedBotAutomation } = await import('../../../../src/dashboard/server/services/managed-bots/automation-rules.js');
const { runManagedBotAutomation } = await import('../../../../src/dashboard/server/services/managed-bots/automation-runs.js');
const { defaultManagedBotDirectoryDeps, directoryManagedBotIdentity } = await import('../../../../src/dashboard/server/services/managed-bots/identity-directory.js');
const { MessengerHostError } = await import('../../../../src/dashboard/server/services/managed-bots/messengers-door.js');
const { messagesManagedBotLocalchat } = await import('../../../../src/dashboard/server/services/managed-bots/localchat-messages.js');

const evidence = recorded as ManagedBotEvidence;
const HERE = '11111111-1111-4111-8111-111111111111';
const OPS = `mb_${'a'.repeat(32)}`;
const CLIENT = `odc_${'c'.repeat(32)}`;
const OWNER: DashboardCredential = { kind: 'root-session' };
const OUTSIDE = { kind: 'token', tokenId: 't-client', scopes: ['read:state', 'tell'], oauthClientId: CLIENT } as unknown as DashboardCredential;
const HARNESSES: readonly ManagedBotRuntime['harness'][] = ['claude-code', 'pi', 'ohmypi', 'codex', 'acp', 'kimi-code', 'opencode', 'muse', 'prime-agent', 'grok', 'antigravity'];

let now = Date.parse('2027-01-04T08:00:00.000Z');
let operations = 0;
const op = (): string => `operation-${++operations}`;

beforeEach(() => {
  now = Date.parse('2027-01-04T08:00:00.000Z');
  closeOverdeckDatabase();
  for (const file of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, file), { force: true });
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

// ---- the product as it is ----

/** Whether Messages refuses this system right away. What a Mac says after that is a matter of its own tests. */
async function hasMessages(platform: NodeJS.Platform): Promise<boolean> {
  const messages = messagesManagedBotLocalchat({ platform, home: TEST_HOME, run: async () => ({ code: 0, stdout: 'ok\nACCOUNT-1\n' }) as never, pairedMacs: async () => [], log: () => undefined });
  return messages.inspect('consent:self').then(() => true, (error: unknown) => !(error instanceof MessengerHostError));
}

let product: ManagedBotProduct;
beforeAll(async () => {
  const messagesOn: Readonly<Record<string, boolean>> = { linux: await hasMessages('linux'), macos: await hasMessages('darwin'), windows: await hasMessages('win32') };
  product = {
    agents: HARNESSES.filter(canRunManagedBot),
    catalogs: {
      jobs: STARTER_JOBS.map(({ id }) => id), specialists: SPECIALIST_JOBS.map(({ id }) => id), channels: MANAGED_BOT_ROUTE_PROVIDERS,
      imports: Object.keys(MANAGED_BOT_IMPORT_SOURCES), apps: MANAGED_BOT_APP_KINDS,
    },
    supports({ product: entry, linkedDoor }, host) {
      if (host === 'linked') return ROUTE_SCOPES.some(({ method, path }) => method === 'POST' && path === linkedDoor);
      if (entry?.id === 'imessage') return messagesOn[host]!;
      // The sandbox that holds an agent to its boundary exists on these two (docs/WINDOWS.md).
      return host === 'linux' || host === 'macos';
    },
  };
});

const anchorOf = (heading: string): string => heading.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replaceAll(' ', '-');
function hasPage(link: string): boolean {
  const [path, anchor] = link.split('#') as [string, string];
  return existsSync(join(ROOT, path)) && readFileSync(join(ROOT, path), 'utf8').split('\n').some((line) => /^#{1,6} /.test(line) && anchorOf(line.replace(/^#+ /, '')) === anchor);
}

const matrix = (changes: Partial<ManagedBotMatrixInput> = {}) => matrixManagedBotDelivery({ product, evidence, hasPage, hasProof: (path) => existsSync(join(ROOT, path)), ...changes });
const without = (key: string): ManagedBotCapability[] => MANAGED_BOT_CAPABILITIES.filter((capability) => capability.key !== key);
const withChange = (key: string, change: Partial<ManagedBotCapability>): ManagedBotCapability[] => MANAGED_BOT_CAPABILITIES.map((capability) => (capability.key === key ? { ...capability, ...change } : capability));
const withCatalog = (catalog: keyof ManagedBotProduct['catalogs'], change: (ids: readonly string[]) => readonly string[]): ManagedBotProduct =>
  ({ ...product, catalogs: { ...product.catalogs, [catalog]: change(product.catalogs[catalog]) } });
const NOTHING_TRIED: Partial<ManagedBotMatrixInput> = { evidence: { ...evidence, live: [] } };
const problemsOf = (changes: Partial<ManagedBotMatrixInput>): string[] => matrix(changes).problems.map(({ code, about }) => `${code} ${about}`);
const rowOf = (key: string, changes: Partial<ManagedBotMatrixInput> = {}) => matrix(changes).rows.find((row) => row.key === key)!;

describe('matrix.ac1', () => {
  it('has every issue with evidence, and no required behavior is missing', () => {
    const { isParity, problems, issues, rows } = matrix();
    expect(problems).toEqual([]);
    expect(isParity).toBe(true);
    expect(issues.map(({ issue }) => issue)).toEqual(Object.keys(MANAGED_BOT_ISSUES));
    for (const { issue, rows: own } of issues) expect(own.some(({ fixture }) => fixture === 'passed'), issue).toBe(true);
    for (const row of rows.filter(({ unsupported }) => unsupported === undefined)) {
      expect(row.verify.length, row.key).toBeGreaterThan(0);
      expect(row.proofs.length, row.key).toBeGreaterThan(0);
    }
    expect(new Set(rows.map(({ key }) => key)).size).toBe(rows.length);
  });

  it('knows the 24 templates of the reference and the five specialists', () => {
    expect([REFERENCE.version, Object.keys(REFERENCE_TEMPLATES).length, new Set(Object.values(REFERENCE_TEMPLATES)).size]).toEqual(['1.4.328', 24, 24]);
    expect(product.catalogs.specialists).toEqual([...MANAGED_BOT_SPECIALISTS]);
    for (const id of [...product.catalogs.jobs.map((job) => `job.${job}`), ...MANAGED_BOT_SPECIALISTS.map((job) => `specialist.${job}`)]) expect(rowOf(id, NOTHING_TRIED).standing, id).toBe('fixture-only');
  });

  it('asks for the account that a job requires', () => {
    const accounts = STARTER_JOBS.flatMap(({ id, sources }) => sources.flatMap(({ kind, required }) => (required && kind === 'google' ? [[id, 'google']] : required && kind === 'vendor' ? [[id, 'mcp-vendor']] : [])));
    expect(Object.fromEntries(accounts)).toEqual(JOB_ACCOUNTS);
    expect(accounts).toHaveLength(Object.keys(JOB_ACCOUNTS).length);
    for (const { id } of STARTER_JOBS) expect(rowOf(`job.${id}`).live, id).toEqual(['claude-code', ...(JOB_ACCOUNTS[id] ? [JOB_ACCOUNTS[id]] : [])]);
  });

  it('is published as a page', async () => {
    // After a change: `npx vitest run <this file> -u`.
    await expect(managedBotMatrixPage(matrix(), evidence)).toMatchFileSnapshot('../../../../docs/managed-bots/parity.md');
  });

  it.each(Object.entries(REFERENCE_TEMPLATES))('fails without the template "%s"', (_title, id) => {
    expect(problemsOf({ product: withCatalog('jobs', (ids) => ids.filter((job) => job !== id)) })).toEqual([`missing-from-product jobs.${id}`]);
    expect(problemsOf({ capabilities: without(`job.${id}`) })).toContain(`missing-behavior template.${id}`);
  });

  it('fails when a host is promised that the product does not have', () => {
    const on = (key: string, hosts: readonly CapabilityHost[]) => problemsOf({ capabilities: withChange(key, { hosts }) });
    expect(on('channel.imessage', ['macos'])).toEqual([]);
    expect(on('channel.imessage', ['macos', 'linux'])).toEqual(['unsupported-host channel.imessage']);
    expect(on('chats.home', ['linux', 'windows'])).toEqual(['unsupported-host chats.home']);
    // Nothing lets a linked computer make a rule here.
    expect(on('rules.time', ['linux', 'linked'])).toEqual(['unsupported-host rules.time']);
    expect(on('rules.time', [])).toEqual(['unsupported-host rules.time']);
    expect(problemsOf({ capabilities: withChange('chats.home', { agents: ['claude-code', 'codex'] }) })).toEqual(['unsupported-agent chats.home']);
  });

  it('fails for a behavior that is missing, and for a change that no page tells of', () => {
    expect(problemsOf({ capabilities: without('work.send') })).toEqual(expect.arrayContaining(['missing-behavior send-tasks', 'unknown-prerequisite work.isolated']));
    expect(problemsOf({ product: withCatalog('channels', (ids) => [...ids, 'matrix']) })).toEqual(['undocumented-change channels.matrix']);
    expect(problemsOf({ product: { ...product, agents: [...product.agents, 'codex'] } })).toEqual(['undocumented-change agents.codex']);
    const page = 'configuration/bots.mdx#who-may-ask-it-and-who-approves';
    expect(hasPage(page)).toBe(true);
    expect(problemsOf({ hasPage: (link) => link !== page && hasPage(link) })).toEqual(['undocumented-difference who-approves']);
    expect(problemsOf({ hasPage: (link) => !link.startsWith('docs/managed-bots/delivery.md') && hasPage(link) })).toContain('undocumented-difference bots.switch-off');
  });

  it('fails when a test is gone, failed or was not run, and blocks what needs it', () => {
    const [proof] = MANAGED_BOT_CAPABILITIES.find(({ key }) => key === 'upkeep.limits')!.proofs as [string];
    const blocked = { 'upkeep.limits': 'unproved', 'upkeep.look': 'blocked', 'upkeep.tidy': 'blocked', 'rooms.posts': 'blocked', 'channel.slack': 'fixture-only' };
    const failed = { ...evidence, fixtures: { ...evidence.fixtures, [proof]: { passed: 10, failed: 1 } } };
    const notRun = { ...evidence, fixtures: Object.fromEntries(Object.entries(evidence.fixtures).filter(([path]) => path !== proof)) };
    for (const changes of [{ evidence: failed }, { evidence: notRun }, { hasProof: (path: string) => path !== proof }]) {
      const { rows, isParity, problems } = matrix(changes);
      expect(isParity).toBe(false);
      expect(problems).toContainEqual({ code: 'unproved', about: 'upkeep.limits', says: `No passed result: ${proof}` });
      expect(Object.fromEntries(Object.keys(blocked).map((key) => [key, rows.find((row) => row.key === key)!.standing]))).toEqual(blocked);
    }
    expect(rowOf('upkeep.limits', { evidence: failed }).fixture).toBe('failed');
    // An issue whose only capability does not work has nothing to show.
    const playbook = evidence.fixtures['src/lib/fleet/__tests__/owner-assign.test.ts']!;
    expect(problemsOf({ evidence: { ...evidence, fixtures: { ...evidence.fixtures, 'src/lib/fleet/__tests__/owner-assign.test.ts': { ...playbook, failed: 1 } } } })).toContain('issue-without-evidence PAN-8213');
  });
});

describe('matrix.ac2', () => {
  const SLACK: LiveEvidence = { check: 'slack', capabilities: ['channel.slack'], result: 'passed', host: 'Linux 7.0', at: '2027-01-02T10:00:00.000Z', operations: ['asked in a thread', 'got the answer there'], evidence: 'docs/managed-bots/evidence/slack.png' };

  it('calls a service that only a stand-in answered unverified, and says what is open', () => {
    const { rows, open } = matrix(NOTHING_TRIED);
    expect(rows.filter(({ standing }) => standing === 'live-verified')).toEqual([]);
    for (const { key, live, open: own, standing } of rows.filter(({ product: entry }) => entry?.catalog === 'channels' || entry?.catalog === 'apps')) expect([standing, own], key).toEqual(['fixture-only', live]);
    expect(open.map(({ check }) => check)).toEqual(Object.keys(LIVE_CHECKS));
  });

  it('calls it verified only for what was really tried', () => {
    const tried = { evidence: { ...evidence, live: [SLACK] } };
    expect(rowOf('channel.slack', tried)).toMatchObject({ standing: 'live-verified', open: [], evidence: [SLACK] });
    expect(rowOf('channel.google-chat', tried).standing).toBe('fixture-only');
    // Two checks, and one of them is open.
    expect(rowOf('chats.home', { evidence: { ...evidence, live: [{ ...SLACK, check: 'claude-code', capabilities: ['chats.home'] }] } })).toMatchObject({ standing: 'fixture-only', open: ['linked-computers'] });
    // A test that fails is not made good by a person who saw it work.
    const proof = rowOf('channel.slack').proofs[0]!;
    expect(rowOf('channel.slack', { evidence: { ...evidence, fixtures: { ...evidence.fixtures, [proof]: { passed: 0, failed: 1 } }, live: [SLACK] } }).standing).toBe('unproved');
  });

  const CLAUDE: LiveEvidence = { ...SLACK, check: 'claude-code', capabilities: ['memory.shared'], evidence: '.pan/uat/trial.md' };
  const withLive = (...live: LiveEvidence[]): Partial<ManagedBotMatrixInput> => ({ evidence: { ...evidence, live } });

  it('counts evidence only for the rows it names', () => {
    expect(rowOf('memory.shared', withLive(CLAUDE))).toMatchObject({ standing: 'live-verified', open: [] });
    expect(rowOf('rules.time', withLive(CLAUDE))).toMatchObject({ standing: 'fixture-only', open: ['claude-code'], evidence: [] });
    // A job that needs an account is not verified because its bot answered in a chat.
    expect(rowOf('job.email-digest', withLive({ ...CLAUDE, capabilities: ['job.email-digest'] }))).toMatchObject({ standing: 'fixture-only', open: ['google'] });
  });

  it('shows a failed result with its ticket, and the newest one wins', () => {
    const failed: LiveEvidence = { ...CLAUDE, result: 'failed', ticket: '#8460' };
    const tried = matrix(withLive(failed));
    expect(tried.problems).toEqual([]);
    expect(tried.rows.find(({ key }) => key === 'memory.shared')).toMatchObject({ standing: 'live-failed', open: ['claude-code'] });
    const page = managedBotMatrixPage(tried, { ...evidence, live: [failed] });
    expect(page).toContain('| Failed live |');
    expect(page).toContain('| Failed: [#8460](https://github.com/eltmon/overdeck/issues/8460) |');
    expect(page).toContain('1 failed when they were tried live');
    // The order in the file does not matter.
    const later: LiveEvidence = { ...CLAUDE, at: '2027-01-03T10:00:00.000Z' };
    for (const live of [[failed, later], [later, failed]]) expect(rowOf('memory.shared', withLive(...live))).toMatchObject({ standing: 'live-verified', evidence: [later] });
    expect(rowOf('memory.shared', withLive(CLAUDE, { ...failed, at: later.at })).standing).toBe('live-failed');
  });

  it('says that nothing was tried without an entry', () => {
    expect(managedBotMatrixPage(matrix(NOTHING_TRIED), { ...evidence, live: [] })).toContain('## What was tried live\n\nNobody has tried anything live yet.');
  });

  it('does not count evidence that says too little or too much', () => {
    const secret = ['xo', 'xb-', '1234567890-abcdefghijklmnop'].join('');
    for (const bad of [{ host: ' ' }, { operations: [] }, { at: 'yesterday' }, { evidence: '' }, { check: 'pager' }, { operations: ['ada@example.com asked'] }, { evidence: `the token ${secret}` },
      { capabilities: [] }, { capabilities: undefined }, { capabilities: ['channel.slack', 'channel.pager'] }, { capabilities: ['channel.slack', 'channel.linear'] },
      { result: undefined }, { result: 'maybe' }, { result: 'failed' }, { result: 'failed', ticket: '8460' }, { result: 'failed', ticket: 'https://example.com/8460' }]) {
      const tried = matrix({ evidence: { ...evidence, live: [{ ...SLACK, ...bad } as LiveEvidence] } });
      expect(tried.problems.map(({ code }) => code), JSON.stringify(bad)).toEqual(['bad-live-evidence']);
      expect(JSON.stringify(tried.problems)).not.toContain(secret);
      expect(tried.rows.find(({ key }) => key === 'channel.slack')!.standing).toBe('fixture-only');
    }
  });

  it('counts a check on the phone or the Mac of a person only when its owner agreed', () => {
    const push: LiveEvidence = { ...SLACK, check: 'push', capabilities: ['surfaces.notify'] };
    expect(matrix({ evidence: { ...evidence, live: [push] } }).problems.map(({ code, about }) => `${code} ${about}`)).toEqual(['bad-live-evidence push']);
    expect(rowOf('surfaces.notify', { evidence: { ...evidence, live: [push] } }).standing).toBe('fixture-only');
    expect(rowOf('surfaces.notify', { evidence: { ...evidence, live: [{ ...push, ownerAgreed: true }] } }).standing).toBe('live-verified');
  });
});

// ---- the doors beside managed bots ----

const PROFILE = { id: OPS, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle: 'ops', name: 'Ops', purpose: '', avatar: 'bot', runtime: { harness: 'claude-code', model: 'claude-haiku-5-5', effort: 'high' }, projects: [], skills: [] } as const;
const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: managedBotJobOfSession, messageOrigin: () => null });

describe('matrix.ac2: a connected client', () => {
  const SIGN_IN = { clientId: CLIENT, clientName: 'Outside helper', level: 'message', createdAt: '2027-01-01T00:00:00.000Z', lastUsedAt: null } as unknown as SignInView;
  const directory = directoryManagedBotIdentity({ ...defaultManagedBotDirectoryDeps(), selfId: async () => HERE, links: async () => [], listSignIns: async () => [SIGN_IN] });
  const tasks = createBotTaskService({
    now: () => now, listSignIns: async () => [SIGN_IN], publicBase: () => 'https://desk.example', overdeckHome: () => TEST_HOME, emitActivity: () => undefined,
    getAgentState: () => null, getConversationByName: () => null, getConversationByAgentId: () => null, resolveFile: resolveSendFile, machineLabel: async () => 'Desk',
    pendingInputKinds: async () => [], sendConversationMessage: async () => ({ status: 202, body: {} }), messageAgent: async () => ({ delivered: true, queuedToMail: false }),
  });
  const layers = { tasks: HttpRouter.toHttpEffect(makeBotTasksRouteLayer(tasks)), file: HttpRouter.toHttpEffect(makeBotTaskFileRouteLayer(tasks)) };

  async function call(credential: DashboardCredential | null, method: string, url: string, body?: unknown, door: keyof typeof layers = 'tasks') {
    auth.credential = credential;
    const request = HttpServerRequest.fromWeb(new Request(new URL(url, 'https://desk.example'), {
      method, headers: { 'x-overdeck-internal-token': 'pan-8185-test-token', 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(layers[door], (run) => Effect.flatMap(Effect.provideService(run, HttpServerRequest.HttpServerRequest, request), (answer) =>
      Effect.promise(async () => ({ status: answer.status, bytes: Buffer.from(await HttpServerResponse.toWeb(answer).arrayBuffer()) }))))));
    return { ...response, json: () => JSON.parse(response.bytes.toString('utf8')) as Record<string, any> };
  }

  it('gets its file, sends one report of a limited size, and is no managed bot by that', async () => {
    insertManagedBot(PROFILE, { id: 'seed-ops', fingerprint: 'ops' }, now);
    const folder = mkdtempSync(join(tmpdir(), 'pan-8185-files-'));
    const file = join(folder, 'notes.txt');
    writeFileSync(file, 'Three changes landed.');
    try {
      const sent = await call(OWNER, 'POST', '/api/bot-tasks', { bot: CLIENT, text: 'Post these notes.', files: [file] });
      expect(sent.status, sent.bytes.toString()).toBe(201);
      const { id } = sent.json()['task'] as { id: string };

      expect((await call(OUTSIDE, 'GET', '/api/bot-tasks/inbox')).json()['tasks'].map((task: { id: string }) => task.id)).toEqual([id]);
      const claimed = await call(OUTSIDE, 'POST', `/api/bot-tasks/${id}/claim`, {});
      const { url } = claimed.json()['task'].files[0] as { url: string };
      expect((await call(null, 'GET', url, undefined, 'file')).bytes.toString()).toBe('Three changes landed.');

      const report = (body: object) => call(OUTSIDE, 'POST', `/api/bot-tasks/${id}/report`, body);
      expect(await report({ status: 'done', text: 'x'.repeat(32_001) })).toMatchObject({ status: 400 });
      expect((await report({ status: 'done', text: 'Posted.', links: ['https://example.com/post/1'] })).status).toBe(200);
      expect((await report({ status: 'done', text: 'Posted again.' })).status).toBe(409);
      expect((await call(null, 'GET', url, undefined, 'file')).status).toBe(404);
      expect((await call(OWNER, 'GET', `/api/bot-tasks/${id}`)).json()['task']).toMatchObject({ status: 'done', report: { text: 'Posted.', links: ['https://example.com/post/1'] } });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }

    // It is listed as what it is, makes and changes nothing, and may not ask the managed bot.
    expect(listManagedBots().map((bot) => bot.id)).toEqual([OPS]);
    const { bots, mayManage } = (await directory.list(OUTSIDE)).body as { bots: { id: string; kind: string }[]; mayManage: boolean };
    expect([bots.map(({ id, kind }) => [id, kind]), mayManage]).toEqual([[[OPS, 'managed'], [CLIENT, 'connected']], false]);
    expect(await directory.create(OUTSIDE, { bot: { name: 'Mine', hostId: HERE }, operationId: op() })).toMatchObject({ status: 403, body: { code: 'operator-only' } });
    expect(await admission.request({ via: 'credential', credential: OUTSIDE }, OPS, { text: 'Merge it.', operationId: op() })).toMatchObject({ status: 403 });
    // And a managed bot is no inbox for such a task.
    expect((await call(OWNER, 'POST', '/api/bot-tasks', { bot: 'Ops', text: 'Post these notes.' })).json()).toMatchObject({ code: 'managed-bot-no-inbox' });
  });
});

describe('matrix.ac2: the schedules of conversations', () => {
  it('stay apart from the rules of bots, and each fires once', async () => {
    insertManagedBot(PROFILE, { id: 'seed-ops', fingerprint: 'ops' }, now);
    mkdirSync(join(TEST_HOME, 'work'), { recursive: true });
    createConversation({ name: 'daily-chat', tmuxSession: 'conv-daily-chat', cwd: join(TEST_HOME, 'work'), title: 'Daily chat' });
    expect(createConversationSchedule('daily-chat', { prompt: 'Sum up the day.', cron: '0 9 * * *', timeZone: 'UTC', enabled: true }, now).status).toBe('created');

    const ports = { now: () => now, selfId: async () => HERE, sources: { projectOfIssue: () => null, repositoriesOf: async () => [], issueState: async () => null, pullRequest: () => null } };
    const rules = rulesManagedBotAutomation(admission, { ...ports, usdPerRun: () => null, timeZone: () => 'UTC', wake: () => undefined, stopMessage: async () => 'too-late', rooms: () => null });
    const draft = await rules.save(OWNER, OPS, { name: 'Morning', trigger: { kind: 'daily', time: '09:00' }, task: 'Write what changed.', project: null, operationId: op() });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const { rule, preview } = draft.body as { rule: { id: string }; preview: { digest: string } };
    expect((await rules.change(OWNER, rule.id, { action: 'enable', digest: preview.digest, version: getManagedBotRule(rule.id)!.version, operationId: op() })).status).toBe(200);

    const fired: string[] = [];
    const beat = vi.fn(async () => { throw new Error('one of the others failed'); });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sweep = () => runScheduleSweepOnce({
      beats: () => [beat], now: () => now, listDue: listDueSchedules, claim: claimScheduleRun, record: recordScheduleRunOutcome, nextRunAfter, clearTriage: () => true, onChanged: () => undefined,
      fire: async ({ conversationName, prompt }) => { fired.push(`${conversationName}: ${prompt}`); return { ok: true, conversationName }; },
    });
    now = Date.parse('2027-01-04T09:00:30.000Z');
    expect([await sweep(), await sweep()]).toEqual([{ fired: 1, failed: 0, skipped: 0 }, { fired: 0, failed: 0, skipped: 0 }]);
    expect([fired, beat.mock.calls.length]).toEqual([['daily-chat: Sum up the day.'], 2]);
    expect(listConversationSchedules('daily-chat')).toMatchObject([{ lastRunStatus: 'delivered', nextRunAt: '2027-01-05T09:00:00.000Z' }]);
    // The sweep left the rule alone. Its own driver gives it to the bot, once.
    expect(listManagedBotRuleRuns(rule.id, 5)).toEqual([]);
    const driver = () => runManagedBotAutomation({ ...ports, wakeChat: () => undefined, wakeDelivery: () => undefined }).pass();
    await driver();
    await driver();
    expect(listManagedBotRuleRuns(rule.id, 5).map(({ state }) => state)).toEqual(['admitted']);
    expect(fired).toHaveLength(1);
  });
});
