/** PAN-8211 WI-2: the numbers, who may read them, and the race between a cancellation and the start. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Stream } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../dashboard/server/routes/dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../dashboard/server/routes/dashboard-auth.js')>()),
  resolveRequestCredential: () => auth.credential,
  rejectUnauthorizedDashboardRequest: () => null,
  rejectUnsafeDashboardMutationRequest: () => null,
}));
vi.mock('../../agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/liveness.js')>()),
  isAlive: vi.fn(async () => ({ alive: true })),
}));

import type { DelegationCancelAnswer, DelegationLogPage, DelegationLogRecord, DelegationLogSummary } from '@overdeck/contracts';
import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { agentDirectoryRouteLayer } from '../../../dashboard/server/routes/agent-directory.js';
import type { DashboardCredential } from '../../../dashboard/server/routes/dashboard-auth.js';
import type { AgentState } from '../../agents/agent-state-read.js';
import { reportsDir } from '../../agents/worker/ids.js';
import { startWorker, type StartWorkerDeps } from '../../agents/worker/start.js';
import { ledgerLog, type NewDelegation } from '../log-ledger.js';
import { admitQueue, claimNext, type QueueTarget, releaseQueue } from '../queue-admit.js';

const LOG = '/api/agent-directory/log';
const OPERATOR = { kind: 'root-session' } as DashboardCredential;
const agent = (agentId: string): DashboardCredential => ({ kind: 'token', tokenId: 't', scopes: ['operate'], agentId, agentKind: 'agent', role: 'work' });
const DAY = 86_400_000;

let db: OverdeckTestDb;
let workers = 0;
let clock = 0;

beforeEach(() => {
  db = setupOverdeckTestDb();
  workers = 0;
  // Ten seconds further each time: what the log read about running workers before is too old then.
  clock = Math.max(clock + 10_000, Date.now());
  vi.useFakeTimers({ now: clock, toFake: ['Date'] });
  auth.credential = OPERATOR;
});
afterEach(() => {
  vi.useRealTimers();
  teardownOverdeckTestDb(db);
});

async function call<T>(path: string, credential: DashboardCredential | null = OPERATOR, body?: unknown): Promise<{ status: number; headers: Record<string, string>; text: string; json: T }> {
  auth.credential = credential;
  const init = body === undefined ? {} : { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${LOG}${path}`, init));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(agentDirectoryRouteLayer), (app) =>
    Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  const content = response.body as unknown as { body?: Uint8Array; stream?: Stream.Stream<Uint8Array> };
  const text = content.stream
    ? await Effect.runPromise(Stream.mkString(Stream.decodeText(content.stream)))
    : new TextDecoder().decode(content.body);
  return { status: response.status, headers: { ...response.headers }, text, json: text.startsWith('{') && !content.stream ? JSON.parse(text) as T : null as T };
}

function ask(more: Partial<NewDelegation> = {}): string {
  return ledgerLog.open({
    direction: 'sent', route: 'local', parentId: 'agent-pan-1', caller: { kind: 'agent', id: 'agent-pan-1', label: 'work' }, callerModel: 'ql-reason-70b',
    projectKey: 'overdeck', issueId: 'PAN-1', target: { kind: 'local', id: 'default', label: 'default model' }, capabilities: [],
    selection: { kind: 'policy', rule: 'worker-role', ruleVersion: 1, override: null, candidates: [], routeRef: null }, task: `Task ${workers}.`, ...more,
  })!;
}

/** A delegation that started, with one model call of `cost` when it is given. */
function run(more: Partial<NewDelegation> = {}, status: 'done' | 'failed' | null = 'done', cost?: number, model = 'ql-swift-8b'): { id: string; workerId: string } {
  const id = ask(more);
  const workerId = `agent-pan-1-worker-${workers += 1}`;
  ledgerLog.admit(id, workerId);
  ledgerLog.launched(id, model, 'pi');
  if (cost !== undefined) {
    db.raw().prepare('INSERT INTO cost_events (ts, agent_id, model, input, output, cache_read, cache_write, cost, cost_basis) VALUES (?, ?, ?, 100000, 10000, 0, 0, ?, ?)')
      .run(Date.now(), workerId, model, cost, 'reported');
  }
  if (status) ledgerLog.reported(workerId, { seq: 1, at: new Date().toISOString(), status });
  return { id, workerId };
}

const later = (ms: number): void => { vi.setSystemTime(Date.now() + ms); };

describe('the numbers', () => {
  it('counts refusals apart from failures, says of how many, and compares known costs only', async () => {
    run({ capabilities: ['gpu', 'gpu'] }, 'done', 0.26);
    run({ capabilities: ['gpu', 'docker'] }, 'failed', 0.1);
    run({}, 'done'); // nobody recorded a cost
    run({}, null);
    ledgerLog.refuse(ask({ target: { kind: 'local', id: 'x', label: 'ql-swift-8b' }, capabilities: ['gpu'] }), 'busy', 'Busy.');
    const canceled = ledgerLog.get(ask({ target: { kind: 'local', id: 'x', label: 'ql-swift-8b' } }))!;
    ledgerLog.cancel(canceled.id, canceled.revision, null);
    // Another pair, whose caller has a model without a price.
    run({ caller: { kind: 'conversation', id: 'conv-a', label: 'conversation' }, callerModel: 'no-such-model' }, 'done', 0.5, 'other-model');

    const { json } = await call<DelegationLogSummary>('/summary');
    const [first, second] = json.pairs;
    expect(first).toMatchObject({
      caller: { kind: 'agent', label: 'work' }, target: { kind: 'local', label: 'ql-swift-8b' }, total: 6,
      outcomes: { completed: 2, refused: 1, failed: 1, canceled: 1, waiting: 0, open: 1 },
      refusals: { count: 1, of: 5 }, failures: { count: 1, of: 3 }, cost: { known: 2, of: 4 }, estimate: { known: 2 },
    });
    expect(first!.cost.usd).toBeCloseTo(0.36);
    // 100,000 tokens in at $8 and 10,000 out at $24 for each million, twice.
    expect(first!.estimate!.callerModelUsd).toBeCloseTo(2 * 1.04);
    expect(first!.estimate!.actualUsd).toBeCloseTo(0.36);
    expect(second).toMatchObject({ caller: { label: 'conversation' }, total: 1, refusals: { count: 0, of: 1 }, failures: { count: 0, of: 1 }, cost: { usd: 0.5, known: 1, of: 1 }, estimate: null });

    expect(json.capabilities.map(({ capability, total, refusals, failures }) => ({ capability, total, refusals, failures }))).toEqual([
      { capability: 'gpu', total: 3, refusals: { count: 1, of: 3 }, failures: { count: 1, of: 2 } },
      { capability: 'docker', total: 1, refusals: { count: 0, of: 1 }, failures: { count: 1, of: 1 } },
    ]);
    expect(json.overall.total).toBe(7);
    expect(json.truncated).toBe(false);
  });

  it('has no rate and no amount for a delegation that only waits', async () => {
    ask();
    const { json } = await call<DelegationLogSummary>('/summary');
    expect(json.overall).toMatchObject({ total: 1, refusals: { count: 0, of: 0 }, failures: { count: 0, of: 0 }, cost: { usd: null, known: 0, of: 0 }, estimate: null });
  });

  it('does not count a delegation that never started as a failure of what started', async () => {
    run({}, 'done');
    ask();
    later(3_600_000 + 10_000);
    const { json } = await call<DelegationLogSummary>('/summary');
    expect(json.overall).toMatchObject({ total: 2, outcomes: { completed: 1, failed: 1 }, failures: { count: 0, of: 1 } });
  });

  it('filters by time, project and person, and pages without a gap', async () => {
    const start = new Date().toISOString();
    const ids = [ask({ projectKey: 'one' })];
    later(1_000);
    ids.push(ask({ projectKey: 'two' }));
    later(1_000);
    ids.push(ask({ projectKey: 'two', caller: { kind: 'conversation', id: 'conv-a', label: 'conversation' } }));
    const list = async (query: string) => (await call<DelegationLogPage>(query)).json.records.map(({ id }) => ids.indexOf(id));
    expect(await list('')).toEqual([2, 1, 0]);
    expect(await list('?projectKey=two')).toEqual([2, 1]);
    expect(await list('?projectKey=two&callerId=agent-pan-1')).toEqual([1]);
    expect(await list(`?before=${encodeURIComponent(new Date(Date.parse(start) + 500).toISOString())}`)).toEqual([0]);
    expect(await list(`?from=${encodeURIComponent(new Date(Date.parse(start) + 1_500).toISOString())}`)).toEqual([2]);

    const first = (await call<DelegationLogPage>('?limit=2')).json;
    expect(await list(`?limit=2&cursor=${first.nextCursor}`)).toEqual([0]);
    // A page that is just full is the last one.
    expect((await call<DelegationLogPage>('?limit=3')).json.nextCursor).toBeNull();
    const { callers, projects } = (await call<DelegationLogSummary>('/summary?projectKey=one')).json;
    expect(callers.map(({ id }) => id)).toEqual(['agent-pan-1', 'conv-a']);
    expect(projects).toEqual(['one', 'two']);
    later(3_600_000 - 1_500);
    expect(await list('?windowHours=1')).toEqual([2, 1]);
    expect(await list('?windowHours=2')).toEqual([2, 1, 0]);
    for (const bad of ['?from=soon', '?limit=0', '?limit=201', '?limit=x', '?windowHours=0', '?windowHours=1.5', '?windowHours=1&from=2026-01-01T00:00:00Z']) expect((await call(bad)).status, bad).toBe(400);
  });

  it('takes the end of a worker from its report when the worker could not write to the log', async () => {
    const { id, workerId } = run({}, null);
    mkdirSync(reportsDir(workerId), { recursive: true });
    writeFileSync(join(reportsDir(workerId), '0001.json'), JSON.stringify({ seq: 1, at: new Date().toISOString(), status: 'done', body: 'Done.' }));
    expect((await call<DelegationLogPage>('')).json.records[0]).toMatchObject({ id, state: 'ended', outcome: 'completed' });
  });
});

describe('the line of a target (PAN-8212)', () => {
  const at = (name: string): QueueTarget => ({ key: `a2a:https://${name}.test/`, kind: 'a2a', label: name });
  const join = (workerId: string, target: QueueTarget, more: Partial<NewDelegation> = {}) => {
    const id = ask({ task: `Task of ${workerId}.`, ...more });
    admitQueue({ workerId, delegationId: id, target, request: {} });
    return id;
  };
  const OTHER = { caller: { kind: 'agent', id: 'agent-pan-2', label: 'work' }, parentId: 'agent-pan-2' };

  it('tells each caller their own place at that target, and nothing about the one before them', async () => {
    join('runs', at('phone'));
    const before = join('before', at('phone'), OTHER);
    const mine = join('mine', at('phone'));
    join('runs-elsewhere', at('desk'));
    const elsewhere = join('elsewhere', at('desk'));
    const { json, text } = await call<DelegationLogPage>('?state=queued', agent('agent-pan-1'));
    const places = Object.fromEntries(json.records.map(({ id, queue }) => [id, queue?.position]));
    expect(places).toMatchObject({ [mine]: 2, [elsewhere]: 1 });
    expect(json.records.find(({ id }) => id === mine)!.queue).toMatchObject({ target: 'phone', limit: 1, active: 1 });
    expect(text).not.toContain('Task of before.');
    expect((await call(`/${before}`, agent('agent-pan-1'))).status).toBe(404);
    expect((await call(`/${before}/cancel`, agent('agent-pan-1'), { revision: 1 })).status).toBe(404);

    releaseQueue('runs');
    claimNext(at('phone').key);
    expect((await call<{ record: DelegationLogRecord }>(`/${mine}`)).json.record.queue).toMatchObject({ position: 1, active: 1 });
    // Its turn has come, and it is not at work yet.
    expect((await call<{ record: DelegationLogRecord }>(`/${before}`)).json.record).toMatchObject({ state: 'queued', queue: null });
  });

  it('cancels one that waits once, and the next one moves up', async () => {
    join('runs', at('phone'));
    const first = join('first', at('phone'));
    const second = join('second', at('phone'));
    const { revision } = (await call<{ record: DelegationLogRecord }>(`/${first}`)).json.record;
    expect((await call(`/${first}/cancel`, OPERATOR, { revision })).status).toBe(200);
    expect((await call(`/${first}/cancel`, OPERATOR, { revision })).status).toBe(409);
    expect((await call<DelegationLogPage>('?state=queued')).json.records.map(({ id, queue }) => [id, queue?.position])).toContainEqual([second, 1]);
    expect((await call('?state=running')).status).toBe(400);
  });
});

describe('who may read', () => {
  const MACHINE = { kind: 'machine', tokenId: 'm', environmentId: 'env-desk', scopes: [], access: 'operator' } as const;

  it('gives everybody only their own delegations, in the page, the numbers and the export', async () => {
    const mine = run({}, 'done', 0.1).id;
    const theirs = run({ caller: { kind: 'agent', id: 'agent-pan-2', label: 'work' }, projectKey: 'secret-project', task: 'A private task.' }, 'done', 0.2).id;
    const received = run({ caller: { kind: 'machine', id: 'env-desk', label: 'desk' } }).id;

    const views: Array<[DashboardCredential, string[]]> = [
      [OPERATOR, [mine, theirs, received]],
      [agent('agent-pan-1'), [mine]],
      [{ ...MACHINE, actor: 'operator' } as unknown as DashboardCredential, [received]],
    ];
    for (const [credential, expected] of views) {
      const page = (await call<DelegationLogPage>('', credential)).json.records;
      expect(page.map(({ id }) => id).sort()).toEqual([...expected].sort());
      const file = await call('/export.jsonl', credential);
      expect(file.headers).toMatchObject({ 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
      expect(file.text.trimEnd().split('\n').map((line) => JSON.parse(line) as DelegationLogRecord)).toEqual(page);
      expect((await call<DelegationLogSummary>('/summary', credential)).json.overall.total).toBe(expected.length);
    }

    const own = (await call<DelegationLogSummary>('/summary', agent('agent-pan-1'))).json;
    expect(own.projects).toEqual(['overdeck']);
    expect(own.callers.map(({ id }) => id)).toEqual(['agent-pan-1']);
    // A filter for somebody else narrows the view to nothing; it never widens it.
    expect((await call<DelegationLogPage>('?callerId=agent-pan-2', agent('agent-pan-1'))).json.records).toEqual([]);
    expect((await call('/export.jsonl?callerId=agent-pan-2', agent('agent-pan-1'))).text).toBe('');
    expect((await call(`/${theirs}`, agent('agent-pan-1'))).status).toBe(404);
    expect((await call<{ record: DelegationLogRecord; text: null }>(`/${theirs}`)).json).toMatchObject({ record: { id: theirs }, text: null });
  });

  it('refuses everybody it does not know, without a word about the content', async () => {
    const { id } = run({ task: 'A private task.' });
    const strangers = [
      null,
      { kind: 'member', tokenId: 't', userId: '7', orgId: 'o', login: 'sam', scopes: [] },
      { kind: 'connector', tokenId: 't', clientId: 'c', connectorKey: 'k', scopes: ['operate'] },
      { kind: 'token', tokenId: 't', scopes: ['read:costs', 'operate', 'approve'] },
      { ...MACHINE, actor: { agentId: 'agent-pan-1' } },
    ] as Array<DashboardCredential | null>;
    for (const stranger of strangers) {
      for (const path of ['', '/summary', '/export.jsonl', `/${id}`]) {
        const { status, text } = await call(path, stranger);
        expect(status, `${stranger?.kind} ${path}`).toBe(403);
        expect(text).not.toContain('private task');
      }
      expect((await call(`/${id}/cancel`, stranger, { revision: 1 })).status).toBe(403);
    }
  });

  it('shows no delegation that is older than the log keeps', async () => {
    const { id } = run();
    later(31 * DAY);
    expect((await call('/export.jsonl?from=2000-01-01T00:00:00Z')).text).toBe('');
    expect((await call(`/${id}`)).status).toBe(404);
  });
});

describe('a cancellation against the start', () => {
  const start = (deps: StartWorkerDeps) => startWorker({ issueId: 'PAN-1', prompt: 'x', parentId: 'agent-pan-1', readOnly: true }, {
    resolveWorkspace: () => db.home, resolveWorkerModel: async () => 'ql-swift-8b', checkWorkerGateway: async () => {}, reserveBudget: async () => {}, releaseBudget: async () => {},
    spawnRun: async () => ({ model: 'ql-swift-8b', harness: 'pi' }) as AgentState, ...deps,
  });
  const only = () => ledgerLog.list()[0]!;

  it('wins before the admission: canceled, and nothing is launched', async () => {
    const spawnRun = vi.fn();
    let answer: { status: number; json: DelegationCancelAnswer } | undefined;
    const reserveBudget = async () => {
      const { id, revision } = only();
      expect((await call(`/${id}/cancel`, agent('agent-pan-2'), { revision })).status).toBe(404);
      expect((await call(`/${id}/cancel`, OPERATOR, {})).status).toBe(400);
      expect(await call(`/${id}/cancel`, OPERATOR, { revision: revision - 1 })).toMatchObject({ status: 409, json: { code: 'stale-revision', record: { state: 'queued' } } });
      answer = await call<DelegationCancelAnswer>(`/${id}/cancel`, agent('agent-pan-1'), { revision });
    };
    await expect(start({ spawnRun, reserveBudget })).rejects.toThrow('canceled before it started');
    expect(answer).toMatchObject({ status: 200, json: { code: 'canceled', record: { state: 'ended', outcome: 'canceled' } } });
    expect(spawnRun).not.toHaveBeenCalled();
    expect(only()).toMatchObject({ outcome: 'canceled', startedAt: null, decisions: [{ kind: 'canceled' }] });
  });

  it('loses after the admission: the answer says that the worker runs, and the worker goes on', async () => {
    let seen = 0;
    const reserveBudget = async () => { seen = only().revision; };
    const worker = await start({ reserveBudget });
    const { id } = only();
    expect(await call(`/${id}/cancel`, OPERATOR, { revision: seen })).toMatchObject({ status: 409, json: { code: 'already-running', record: { state: 'running', outcome: null, workerId: worker.id } } });
    ledgerLog.ended(worker.id, 'stopped');
    expect(await call(`/${id}/cancel`, OPERATOR, { revision: only().revision })).toMatchObject({ status: 409, json: { code: 'already-ended', record: { outcome: 'stopped' } } });
  });
});
