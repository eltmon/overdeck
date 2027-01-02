/** PAN-8211 WI-1: one row for each delegation, from the real doors, against a real overdeck.db. */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
}));

import type { ManagedBotPrincipal } from '@overdeck/contracts';
import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { handleA2aWorkerStart } from '../../../dashboard/server/routes/a2a-workers.js';
import type { DashboardCredential } from '../../../dashboard/server/routes/dashboard-auth.js';
import { type FleetWorkerDeps, fleetCaller, handleFleetWorker } from '../../../dashboard/server/routes/fleet-work.js';
import { handleWorkWorker, readJsonResponse } from '../../../dashboard/server/routes/machines-work.js';
import { handleSelfWorkerStart } from '../../../dashboard/server/routes/self-workers.js';
import type { FleetTarget } from '../../../dashboard/server/services/fleet-target.js';
import type { AgentState } from '../../agents/agent-state-read.js';
import { workerDir, workerFactsPath } from '../../agents/worker/ids.js';
import { mirrorRemoteReport, readRemoteStandIn, writeRemoteStandIn } from '../../agents/worker/remote-standin.js';
import { writeWorkerReport } from '../../agents/worker/report.js';
import { startWorker, type StartWorkerDeps } from '../../agents/worker/start.js';
import type { MachineLink } from '../../anywhere/link-store.js';
import { clearConfigCache, getGlobalConfigPath } from '../../config-yaml.js';
import { DELEGATE_TOOLS } from '../../mcp/tools-delegate.js';
import type { McpToolContext } from '../../mcp/tool.js';
import { invalidatePlanUsageConfig } from '../../plan-usage/config.js';
import { recordAnswer } from '../log-open.js';
import { ledgerLog, NO_CONFIG_MS, type NewDelegation, QUEUE_LOST_MS, RETRY_JOIN_MS, SUMMARY_MAX } from '../log-ledger.js';

/** Built at run time: a literal would look like a leaked key to a push scan. */
const SECRET = ['sk', 'ant', 'x'.repeat(30)].join('-');
const DAY = 86_400_000;
const AGENT: DashboardCredential = { kind: 'token', tokenId: 't', scopes: ['operate', 'read:state'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' };
const caller = { getAgentState: () => ({ workspace: '/w', issueId: 'PAN-1' }), getConversationByName: () => null };
const DESK = { id: 'link-desk', environmentId: 'env-desk', label: 'desk', revokedAt: null } as MachineLink;

const ASKED: NewDelegation = {
  direction: 'sent', route: 'local', parentId: null, caller: { kind: 'operator', id: 'operator', label: 'operator' }, callerModel: null, projectKey: null, issueId: 'PAN-1',
  target: { kind: 'local', id: 'm', label: 'm' }, capabilities: [], selection: { kind: 'policy', rule: 'worker-role', ruleVersion: 1, override: null, candidates: [], routeRef: null }, task: 'x',
};

let db: OverdeckTestDb;

function configure(yaml: string): void {
  mkdirSync(join(getGlobalConfigPath(), '..'), { recursive: true });
  writeFileSync(getGlobalConfigPath(), yaml);
  clearConfigCache();
}

beforeEach(() => {
  db = setupOverdeckTestDb();
  configure('{}\n');
  mkdirSync(join(db.home, 'agents', 'agent-pan-1'), { recursive: true });
  writeFileSync(join(db.home, 'agents', 'agent-pan-1', 'state.json'), JSON.stringify({ id: 'agent-pan-1', issueId: 'PAN-1', workspace: db.home, role: 'work', model: 'big-model', status: 'running' }));
});
afterEach(() => {
  vi.useRealTimers();
  configure('{}\n');
  invalidatePlanUsageConfig();
  teardownOverdeckTestDb(db);
});

const workerDeps = (more: StartWorkerDeps = {}): StartWorkerDeps => ({
  spawnRun: async () => ({ model: 'small-model', harness: 'pi' }) as AgentState,
  resolveWorkspace: () => db.home,
  createItemWorktree: async () => db.home,
  worktreeBranch: async () => null,
  resolveWorkerModel: async ({ model }) => model,
  checkWorkerGateway: async () => {},
  reserveBudget: async () => {},
  releaseBudget: async () => {},
  ...more,
});

function fleetDeps(target: FleetTarget, more: Partial<FleetWorkerDeps> = {}): FleetWorkerDeps {
  return {
    resolveTarget: async () => target,
    projectOrigin: () => null,
    thisLabel: async () => 'laptop',
    createLocal: vi.fn(),
    fetchPeer: vi.fn(async () => ({ status: 200, json: { id: 'agent-pan-1-worker-9' } })),
    refreshLinked: vi.fn(),
    issueOrigin: async () => ({ gitOrigin: 'github.com/eltmon/overdeck', projectKey: 'overdeck' }),
    startLocal: (options) => startWorker(options, workerDeps()),
    allocate: async () => {
      mkdirSync(workerDir('agent-pan-1-worker-2'), { recursive: true });
      return 'agent-pan-1-worker-2';
    },
    writeStandIn: writeRemoteStandIn,
    dropStandIn: async () => {},
    follow: () => {},
    now: () => new Date(),
    ...more,
  };
}
const HERE: FleetTarget = { ok: true, self: true, environmentId: 'env-here', label: 'laptop', reason: null };
const THERE: FleetTarget = { ok: true, self: false, link: DESK, environmentId: 'env-desk', label: 'desk', reason: 'Auto', rejections: [{ environmentId: 'env-here', label: 'laptop', reason: 'no gpu' }] };

/** `delegate_task` as an agent calls it, down to the launch. */
async function delegate(args: Record<string, unknown>, deps: FleetWorkerDeps = fleetDeps(HERE)) {
  const api = {
    request: async (_method: string, _path: string, body: unknown) => {
      const { status, body: json } = await handleSelfWorkerStart(AGENT, body, { caller, startFleetWorker: (request, fleet) => handleFleetWorker(request, fleet, deps) });
      return { status, json };
    },
  };
  return DELEGATE_TOOLS.find(({ name }) => name === 'delegate_task')!.run(args, { api } as unknown as McpToolContext);
}
const only = () => {
  const records = ledgerLog.list();
  expect(records).toHaveLength(1);
  return records[0]!;
};

describe('who asked', () => {
  const FORGED = {
    stranger: { kind: 'operator', id: 'operator', label: 'operator' }, actorId: 'agent-pan-2', startedBy: { environmentId: 'env-desk', parentId: null },
    parentId: 'agent-pan-2', askedBy: 'agent-pan-2', delegationId: null, issueId: 'PAN-2',
  };

  it('comes from the token, whatever the body of the self door says', async () => {
    for (const stranger of [FORGED.stranger, { kind: {}, id: 'x', label: 'x' }]) {
      const task = `Forge ${JSON.stringify(stranger)}`;
      const { status } = await handleSelfWorkerStart(AGENT, { ...FORGED, stranger, task }, { caller, startFleetWorker: (request, fleet) => handleFleetWorker(request, fleet, fleetDeps(HERE)) });
      expect(status).toBe(200);
      expect(ledgerLog.list().find(({ summary }) => summary === task)).toMatchObject({ direction: 'sent', parentId: 'agent-pan-1', issueId: 'PAN-1', caller: { kind: 'agent', id: 'agent-pan-1', label: 'work' } });
    }
    expect(ledgerLog.list({ callerId: 'agent-pan-1' })).toHaveLength(2);
  });

  it('comes from the token at the fleet door too, also for a conversation', async () => {
    const ask = async (credential: DashboardCredential, body: Record<string, unknown>) => {
      await handleFleetWorker({ ...FORGED, issueId: 'PAN-1', prompt: 'Forge.', ...body }, fleetCaller(credential, undefined)!, fleetDeps(HERE));
      return ledgerLog.list()[0]!.caller;
    };
    expect(await ask(AGENT, {})).toEqual({ kind: 'agent', id: 'agent-pan-1', label: 'work' });
    vi.useFakeTimers({ now: Date.now() + 1_000, toFake: ['Date'] });
    expect(await ask({ ...AGENT, agentId: 'notes', agentKind: 'conversation' }, { parentId: undefined })).toMatchObject({ id: 'conv-notes' });
  });
});

describe('one row for one delegation', () => {
  it('a local worker from delegate_task, whose report comes twice', async () => {
    await delegate({ task: 'Fix the   tests.', readOnly: true });
    expect(only()).toMatchObject({
      direction: 'sent', route: 'local', state: 'running', outcome: null, parentId: 'agent-pan-1', issueId: 'PAN-1', workerId: 'agent-pan-1-worker-1',
      caller: { kind: 'agent', id: 'agent-pan-1', label: 'work' }, callerModel: 'big-model', target: { kind: 'local', id: 'pi/small-model', label: 'small-model' }, targetModel: 'small-model',
      capabilities: ['read-only'], selection: { kind: 'policy', rule: 'worker-role', ruleVersion: 2, override: null, candidates: [{ id: 'env-here', label: 'laptop', reason: null }] },
      summary: 'Fix the tests.', hasText: false, attempts: 1, decisions: [{ kind: 'admitted' }],
    });

    await writeWorkerReport('agent-pan-1-worker-1', { body: 'Which one?', status: 'blocked' });
    expect(only()).toMatchObject({ state: 'ended', outcome: 'needs-input' });
    await writeWorkerReport('agent-pan-1-worker-1', { body: 'Done.' });
    const ended = only();
    expect(ended).toMatchObject({ outcome: 'completed', durationMs: expect.any(Number) });
    ledgerLog.reported('agent-pan-1-worker-1', { seq: 2, at: new Date().toISOString(), status: 'failed' });
    ledgerLog.ended('agent-pan-1-worker-1', 'stopped');
    expect(only()).toEqual(ended);
  });

  it('a worker on another machine, whose report and end are both mirrored twice', async () => {
    await handleFleetWorker({ machine: 'auto', needs: ['gpu'], issueId: 'PAN-1', prompt: 'Train it.', parentId: 'agent-pan-1' }, { actor: 'operator' }, fleetDeps(THERE));
    const id = 'agent-pan-1-worker-2';
    expect(only()).toMatchObject({
      route: 'machine', state: 'running', workerId: id, target: { kind: 'machine', id: 'env-desk', label: 'desk' }, capabilities: ['gpu'],
      selection: { kind: 'matched', rule: 'auto-placement', candidates: [{ id: 'env-desk', label: 'desk', reason: null }, { id: 'env-here', label: 'laptop', reason: 'no gpu' }] },
    });
    const report = { seq: 1, at: new Date().toISOString(), status: 'done', body: 'Trained.' } as const;
    await mirrorRemoteReport(id, report);
    await mirrorRemoteReport(id, report);
    const standIn = (await readRemoteStandIn(id))!;
    await writeRemoteStandIn(id, { ...standIn, state: 'exited' });
    await writeRemoteStandIn(id, { ...standIn, state: 'exited' });
    expect(only()).toMatchObject({ state: 'ended', outcome: 'completed', usage: { tokens: null, costUsd: null, basis: 'unknown', callerModelUsd: null } });
  });

  it('work that a linked machine asks for is received, and its refusal too', async () => {
    const machine = { kind: 'machine', environmentId: 'env-desk', actor: 'operator' } as unknown as DashboardCredential;
    const door = { thisLabel: async () => 'laptop', projectKeyForIssue: async () => 'overdeck', antigravitySignInRefusal: async () => null, start: (options: Parameters<typeof startWorker>[0]) => startWorker(options, workerDeps()) };
    const body = { gitOrigin: 'github.com/eltmon/overdeck', issueId: 'PAN-1', prompt: 'Help.', parentId: 'agent-pan-7' };
    const refused = await handleWorkWorker(machine, body, { ...door, listProjects: async () => [] });
    expect(readJsonResponse(refused).status).toBe(404);
    expect(only()).toMatchObject({ direction: 'received', state: 'ended', outcome: 'refused', parentId: 'agent-pan-7', caller: { kind: 'machine', id: 'env-desk' }, decisions: [{ kind: 'refused', code: 'project-missing' }] });
  });

  it('a request that a machine of somebody else keeps for its owner waits, and claims no end (PAN-8542)', async () => {
    const message = "Your message waits for ed's approval. No model has read it.";
    const body = { waiting: true, id: 'w1', message, code: 'waits-for-approval', error: message };
    const answer = await handleFleetWorker({ machine: 'auto', issueId: 'PAN-1', prompt: 'Train it.', parentId: 'agent-pan-1' }, { actor: 'operator' },
      fleetDeps(THERE, { fetchPeer: vi.fn(async () => ({ status: 202, json: body })) }));
    expect(readJsonResponse(answer)).toMatchObject({ status: 202, body });
    expect(only()).toMatchObject({
      state: 'ended', outcome: 'waits-for-owner', reason: message, workerId: null, startedAt: null, endedAt: null, durationMs: null,
      decisions: [{ kind: 'admitted' }, { kind: 'waiting', code: 'waits-for-approval', reason: message }],
    });
  });

  it('a refused request stays, with a reason without secrets, and the same request later goes on with the row', async () => {
    const refuse = fleetDeps(HERE, { startLocal: (options) => startWorker(options, workerDeps({ reserveBudget: async () => { throw new Error(`no room, key ${SECRET}`); } })) });
    await delegate({ task: 'Fix it.', model: 'claude-sonnet-5-5' }, refuse);
    const refused = only();
    expect(refused).toMatchObject({ state: 'ended', outcome: 'refused', reason: 'no room, key [REDACTED_API_KEY]', workerId: null, startedAt: null, durationMs: null, selection: { kind: 'override', override: 'model=claude-sonnet-5-5' } });

    await delegate({ task: 'Fix it.', model: 'claude-sonnet-5-5' });
    expect(only()).toMatchObject({ id: refused.id, state: 'running', outcome: null, reason: null, attempts: 2, decisions: [{ kind: 'refused' }, { kind: 'admitted' }] });
    // While that one runs, the same words are a second piece of work.
    await delegate({ task: 'Fix it.', model: 'claude-sonnet-5-5' });
    expect(ledgerLog.list()).toHaveLength(2);
  });

  it('a retry forgets where the last try went, and keeps what was answered there', async () => {
    const ask = (deps: FleetWorkerDeps) => handleFleetWorker({ machine: 'auto', issueId: 'PAN-1', prompt: 'Train it.', parentId: 'agent-pan-1' }, { actor: 'operator' }, deps);
    await ask(fleetDeps(THERE, { fetchPeer: vi.fn(async () => ({ status: 409, json: { code: 'project-missing', error: 'No such project.' } })) }));
    const rejected = only();
    expect(rejected).toMatchObject({ route: 'machine', state: 'ended', outcome: 'rejected', target: { kind: 'machine' }, decisions: [{ kind: 'admitted' }, { kind: 'refused', reason: rejected.reason }] });
    await ask(fleetDeps(HERE));
    expect(only()).toMatchObject({
      id: rejected.id, attempts: 2, route: 'local', reason: null, target: { kind: 'local', id: 'pi/small-model', label: 'small-model' },
      decisions: [{ kind: 'admitted' }, { kind: 'refused', reason: rejected.reason }, { kind: 'admitted' }],
    });
  });

  it('a worker that asked something and then ends is no longer waiting', async () => {
    await delegate({ task: 'Fix it.' });
    await writeWorkerReport('agent-pan-1-worker-1', { body: 'Which one?', status: 'blocked' });
    const report = { seq: 1, at: new Date().toISOString(), status: 'blocked' } as const;
    vi.useFakeTimers({ now: Date.now() + 61_000 });
    await ledgerLog.settle(async () => ({ report, end: null }), 60_000);
    expect(only()).toMatchObject({ state: 'ended', outcome: 'needs-input' });
    await ledgerLog.settle(async () => ({ report, end: 'lost' }), 60_000);
    expect(only()).toMatchObject({ outcome: 'lost' });
  });

  it('the same request long after a refusal is a new delegation', () => {
    vi.useFakeTimers();
    const again = () => ledgerLog.open(ASKED);
    const first = again();
    ledgerLog.refuse(first, 'busy', 'Busy.');
    // The hour counts from the last refusal, not from the first request.
    vi.advanceTimersByTime(RETRY_JOIN_MS - 1);
    expect(again()).toBe(first);
    ledgerLog.refuse(first, 'busy', 'Busy.');
    vi.advanceTimersByTime(RETRY_JOIN_MS - 1);
    expect(again()).toBe(first);
    ledgerLog.refuse(first, 'busy', 'Busy.');
    vi.advanceTimersByTime(RETRY_JOIN_MS + 1);
    expect(again()).not.toBe(first);
  });

  it('names the person whom the external agent door refuses, not the operator', async () => {
    const principal: ManagedBotPrincipal = { kind: 'member', id: 'org/7', label: 'sam' };
    const send = vi.fn();
    const answer = await handleA2aWorkerStart(null, { a2a: 'acme.research', prompt: 'Look it up.', issueId: 'PAN-1' }, {
      identify: async () => ({ principal, installation: 'org', source: 'team', own: null, parentJobId: 'job' }), send, requireIssue: () => {}, parentExists: () => false,
    });
    expect(answer.status).toBe(403);
    expect(send).not.toHaveBeenCalled();
    expect(only()).toMatchObject({ route: 'a2a', outcome: 'refused', caller: principal, target: { kind: 'a2a', id: 'acme.research' }, decisions: [{ kind: 'refused', code: 'no-grant' }] });
  });

  it('a delegation canceled before its start launches nothing', async () => {
    const spawnRun = vi.fn();
    const reserveBudget = async () => {
      const { id, revision } = only();
      expect(ledgerLog.cancel(id, revision, 'agent-pan-2')).toEqual({ kind: 'unknown' });
      expect(ledgerLog.cancel(id, revision + 1, 'agent-pan-1').kind).toBe('stale');
      expect(ledgerLog.cancel(id, revision, 'agent-pan-1').kind).toBe('canceled');
    };
    await expect(startWorker({ issueId: 'PAN-1', prompt: 'x', parentId: 'agent-pan-1', readOnly: true }, workerDeps({ spawnRun, reserveBudget }))).rejects.toThrow('canceled before it started');
    expect(spawnRun).not.toHaveBeenCalled();
    expect(only()).toMatchObject({ state: 'ended', outcome: 'canceled', startedAt: null });
  });

  it('a cancellation holds also when the log cannot write at the start', async () => {
    const spawnRun = vi.fn();
    const reserveBudget = async () => {
      const { id, revision } = only();
      ledgerLog.cancel(id, revision, null);
      db.raw().exec("CREATE TRIGGER locked BEFORE UPDATE ON delegation_log BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    };
    await expect(startWorker({ issueId: 'PAN-1', prompt: 'x', parentId: 'agent-pan-1', readOnly: true }, workerDeps({ spawnRun, reserveBudget }))).rejects.toThrow('canceled before it started');
    expect(spawnRun).not.toHaveBeenCalled();
  });

  it('a start that took more than an hour still counts', async () => {
    const reserveBudget = async () => {
      vi.useFakeTimers({ now: Date.now() + QUEUE_LOST_MS + 1, toFake: ['Date'] });
      await ledgerLog.settle(async () => ({ report: null, end: null }), 60_000);
      expect(only()).toMatchObject({ state: 'ended', outcome: 'lost' });
    };
    await startWorker({ issueId: 'PAN-1', prompt: 'x', parentId: 'agent-pan-1', readOnly: true }, workerDeps({ reserveBudget }));
    expect(only()).toMatchObject({ state: 'running', outcome: null, endedAt: null });
  });

  it('a worker that runs is not failed because its facts could not be written', async () => {
    const spawnRun: StartWorkerDeps['spawnRun'] = async (_issue, _role, { agentId }) => {
      // A folder in the place of the file.
      rmSync(workerFactsPath(agentId!), { force: true });
      mkdirSync(join(workerFactsPath(agentId!), 'x'), { recursive: true });
      return { model: 'small-model', harness: 'pi' } as AgentState;
    };
    const start = (delegationId?: string | null) => startWorker({ issueId: 'PAN-1', prompt: 'x', parentId: 'agent-pan-1', readOnly: true, delegationId }, workerDeps({ spawnRun }));
    await expect(start()).rejects.toMatchObject({ workerId: 'agent-pan-1-worker-1' });
    expect(only()).toMatchObject({ state: 'running', outcome: null });

    // The same at a door of the dashboard, whether it throws or answers with the error.
    for (const answers of [false, true]) {
      const id = ledgerLog.open(ASKED);
      const door = () => (answers ? start(id).then(() => ({ status: 200, body: {} }), () => ({ status: 500, body: { error: 'No.' } })) : start(id).then(() => ({ status: 200, body: {} })));
      await recordAnswer(id, door, (answer) => answer).catch(() => {});
      expect(ledgerLog.get(id!)).toMatchObject({ state: 'running', outcome: null });
    }
  });

  it('a worker that reported a failure and then its success, both without access to the log, is done', async () => {
    await delegate({ task: 'Fix it.' });
    const at = new Date().toISOString();
    await ledgerLog.settle(async () => ({ report: { seq: 1, at, status: 'failed' }, end: null }), 60_000);
    expect(only()).toMatchObject({ outcome: 'failed' });
    await ledgerLog.settle(async () => ({ report: { seq: 2, at, status: 'done' }, end: null }), 60_000);
    expect(only()).toMatchObject({ outcome: 'completed' });
  });

  it('a worker that ends without a report is lost, and only once', async () => {
    await delegate({ task: 'Fix it.' });
    vi.useFakeTimers({ now: Date.now() + 61_000 });
    await ledgerLog.settle(async () => ({ report: null, end: null }), 60_000);
    expect(only().state).toBe('running');
    await ledgerLog.settle(async () => ({ report: null, end: 'lost' }), 60_000);
    expect(only()).toMatchObject({ state: 'ended', outcome: 'lost' });
  });
});

describe('what is known and what is kept', () => {
  const spend = (cost: number | null, basis: string | null, tokens = 1_000) => db.raw()
    .prepare('INSERT INTO cost_events (ts, agent_id, model, input, output, cache_read, cache_write, cost, cost_basis) VALUES (?, ?, ?, ?, 10, 0, 0, ?, ?)')
    .run(Date.now() + 1, 'agent-pan-1-worker-1', 'small-model', tokens, cost, basis);

  it('says nothing about a cost that nobody knows', async () => {
    await delegate({ task: 'Fix it.' });
    expect(only().usage).toEqual({ tokens: null, costUsd: null, basis: 'unknown', callerModelUsd: null });
    spend(0.5, 'reported');
    expect(only().usage).toEqual({ tokens: { input: 1_000, output: 10, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.5, basis: 'reported', callerModelUsd: null });
    spend(0.25, null);
    expect(only().usage).toMatchObject({ costUsd: 0.75, basis: 'estimated' });
    spend(0, 'unknown');
    expect(only().usage).toMatchObject({ tokens: { input: 3_000 }, costUsd: null, basis: 'unknown', callerModelUsd: null });
  });

  it('knows that a free model costs nothing', async () => {
    await delegate({ task: 'Fix it.' });
    spend(0, null);
    expect(only().usage.costUsd).toBeNull();
    db.raw().prepare("UPDATE cost_events SET model = 'glm-4.7-flash'").run();
    expect(only().usage).toMatchObject({ costUsd: 0, basis: 'estimated' });
  });

  it('estimates only with a price that is right', async () => {
    await delegate({ task: 'Fix it.' });
    spend(0.5, 'reported', 90_000);
    const on = (model: string) => { db.raw().prepare('UPDATE delegation_log SET caller_model = ?').run(model); return only().usage.callerModelUsd; };
    expect(on('ql-reason-70b')).toBeCloseTo(0.72, 2);
    // The same name at a user's own gateway may cost anything.
    expect(on('custom:acme/ql-reason-70b')).toBeNull();
    expect(on('claude-haiku-5-5')).toBeCloseTo(0.009, 3);
    // Two short calls are not one long one. A long one has other prices.
    spend(0.5, 'reported', 90_000);
    expect(on('claude-haiku-5-5')).toBeCloseTo(0.018, 3);
    spend(0.5, 'reported', 150_000);
    expect(on('claude-haiku-5-5')).toBeNull();

    // A cache price of 0 that the user set is a price; one that the table does not know is none.
    db.raw().prepare('UPDATE cost_events SET cache_read = 1000').run();
    expect(on('minimax-m2.7')).toBeNull();
    // The prices are read from the home of this test.
    writeFileSync(join(db.home, 'config.yaml'), 'usage:\n  model_prices:\n    minimax-m2.7:\n      input: 1\n      output: 1\n      cache_read: 0\n');
    invalidatePlanUsageConfig();
    expect(on('minimax-m2.7')).toBeCloseTo(0.33, 2);
  });

  it('keeps no secret, neither in the summary nor in the full text', async () => {
    // The key starts inside the summary and ends after it.
    const task = `${'a'.repeat(SUMMARY_MAX - 12)} ${SECRET} and then more`;
    await delegate({ task });
    const short = only();
    expect(short.hasText).toBe(false);
    expect(ledgerLog.textOf(short.id)).toBeNull();

    configure('delegation_log:\n  full_text: true\n');
    await delegate({ task });
    const full = ledgerLog.list().find(({ id }) => id !== short.id)!;
    expect(full.hasText).toBe(true);
    expect(ledgerLog.textOf(full.id)).toBe(`${'a'.repeat(SUMMARY_MAX - 12)} [REDACTED_API_KEY] and then more`);
    expect(JSON.stringify(db.raw().prepare('SELECT * FROM delegation_log').all())).not.toContain('sk-ant');
    expect(JSON.stringify([...ledgerLog.pages()])).not.toContain('sk-ant');
  });

  it('forgets a record and its text after the time the operator set', async () => {
    const texts = () => db.raw().prepare('SELECT delegation_id FROM delegation_log_text').all().length;
    configure('delegation_log:\n  full_text: true\n  retention_days: 2\n');
    await delegate({ task: 'Old.' });
    const old = only();
    expect([...ledgerLog.pages({ callerId: 'agent-pan-1' })]).toEqual([[old]]);

    vi.useFakeTimers({ now: Date.now() + 2 * DAY + 1_000 });
    expect(texts()).toBe(1);
    expect(ledgerLog.list({ fromMs: 0 })).toEqual([]);
    expect([...ledgerLog.pages()]).toEqual([]);
    expect(ledgerLog.get(old.id)).toBeNull();
    expect(ledgerLog.textOf(old.id)).toBeNull();

    await delegate({ task: 'New.' });
    expect(texts()).toBe(1);
    expect(only().summary).toBe('New.');
    configure('{}\n');
    await delegate({ task: 'Newer.' });
    expect(texts()).toBe(0);
  });

  it('deletes nothing while nobody knows what the user chose to keep', async () => {
    const kept = () => [db.raw().prepare('SELECT id FROM delegation_log').all().length, db.raw().prepare('SELECT delegation_id FROM delegation_log_text').all().length];
    const settle = () => ledgerLog.settle(async () => ({ report: null, end: null }), 60_000);
    const good = 'delegation_log:\n  full_text: true\n  retention_days: 90\n';
    configure(good);
    await delegate({ task: 'Old.' });
    vi.useFakeTimers({ now: Date.now() + 60 * DAY, toFake: ['Date'] });
    await settle();
    expect(kept()).toEqual([1, 1]);

    // An error in another section, a bad value, no mapping, and a file that is written just now.
    for (const [n, broken] of [`${good}models: [\n`, 'delegation_log:\n  retention_days: soon\n', 'oops', ''].entries()) {
      configure(broken);
      await settle();
      if (n === 0) expect(ledgerLog.open(ASKED)).not.toBeNull();
      expect(kept(), broken).toEqual([2, 1]);
    }
    rmSync(getGlobalConfigPath());
    clearConfigCache();
    await settle();
    expect(kept()).toEqual([2, 1]);

    configure(good);
    await settle();
    expect(kept()).toEqual([2, 1]);
    // Without a file for longer, the defaults are what the user has.
    rmSync(getGlobalConfigPath());
    clearConfigCache();
    await settle();
    vi.setSystemTime(Date.now() + NO_CONFIG_MS);
    await settle();
    expect(kept()).toEqual([1, 0]);
  });

  it('refuses a retention that is no number of days', () => {
    for (const days of ['0', '366', 'soon']) {
      configure(`delegation_log:\n  retention_days: ${days}\n`);
      expect(() => ledgerLog.list(), days).toThrow('delegation_log.retention_days');
    }
  });
});
