/** PAN-8212 WI-2: whose turn it is, and what happens when it never comes, against a real overdeck.db. */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
}));

import { eventually } from '../../../../tests/helpers/eventually.js';
import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { credentialNow } from '../../../dashboard/server/queue-grant.js';
import type { DashboardCredential } from '../../../dashboard/server/routes/dashboard-auth.js';
import { handleSelfWorkerStop } from '../../../dashboard/server/routes/self-workers.js';
import { handleWorkerStop } from '../../../dashboard/server/routes/workers.js';
import { queueChecks } from '../../../dashboard/server/services/queue-drain-service.js';
import type { PublicAccessTokenRecord } from '../../access-tokens.js';
import { workerDir } from '../../agents/worker/ids.js';
import { stillQueued } from '../../agents/worker/queued.js';
import { listWorkerReports, writeWorkerReport } from '../../agents/worker/report.js';
import { startWorker, type StartWorkerOptions } from '../../agents/worker/start.js';
import { removeClientAgent } from '../client-register.js';
import { sendClient, stopClientRun } from '../client-send.js';
import { ledgerLog, QUEUE_LOST_MS } from '../log-ledger.js';
import { openDelegation } from '../log-open.js';
import { queryLog } from '../log-query.js';
import { claimNext, LOCAL_WORKERS, queueDatabase, queueEntryOf, queueLimitOf, queueTicketOf, type QueueTarget, setQueueLimit } from '../queue-admit.js';
import { cancelWaiting, CONFIRM_MS, drainQueue, type QueueDrainDeps } from '../queue-drain.js';
import { asked, clientDeps, closeAgents, externalAgent, localWorkers, OPERATOR } from './queue-fixture.js';

const MINUTE = 60_000;
const AGENT: DashboardCredential = { kind: 'token', tokenId: 't', scopes: ['operate', 'read:state'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' };
const caller = { getAgentState: () => ({ workspace: '/w', issueId: 'PAN-1' }), getConversationByName: () => null };
const limitTo = (target: QueueTarget, limit: number | null, waitMinutes = 15) => setQueueLimit(OPERATOR, target, { limit, waitMinutes, revision: queueLimitOf(target).revision });
const reportsOf = async (id: string) => (await listWorkerReports(id)).map(({ status, body }) => `${status}: ${body}`);

let db: OverdeckTestDb;
let local: ReturnType<typeof localWorkers>;
/** Workers whose process is gone. */
let dead: Set<string>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  db = setupOverdeckTestDb();
  mkdirSync(join(db.home, 'agents'), { recursive: true });
  local = localWorkers(db.home);
  dead = new Set();
});
afterEach(async () => {
  await closeAgents();
  teardownOverdeckTestDb(db);
  vi.useRealTimers();
});

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const drainWith = (deps: Partial<QueueDrainDeps> = {}) => {
  const drain = drainQueue({
    mayStart: async () => null, parentGone: async () => false, worker: local.deps, releaseBudget: local.releaseBudget as never, endOf: async (id) => (dead.has(id) ? 'lost' : null), isProcessAlive: () => false, ...deps,
  });
  return async () => {
    await drain.pass();
    await drain.settled();
  };
};
/** One more worker, with its row in the log. */
async function ask(prompt: string, more: Partial<StartWorkerOptions> = {}) {
  const delegationId = await openDelegation({ issueId: 'PAN-1', parentId: null, task: prompt });
  const { id } = await startWorker({ issueId: 'PAN-1', prompt, parentId: null, readOnly: true, delegationId, ...more }, local.deps);
  return { id, delegationId: delegationId!, log: () => ledgerLog.get(delegationId!)! };
}
/** As the process that had the place would leave it. */
const leasedElsewhere = (id: string) => queueDatabase().prepare("UPDATE delegation_queue SET leased_by = '4242:gone' WHERE worker_id = ?").run(id);

describe('the turn', () => {
  it('comes in the order of the requests, and money is set aside once, just before the start', async () => {
    limitTo(LOCAL_WORKERS, 1);
    const jobs = [];
    for (const name of ['one', 'two', 'three', 'four']) jobs.push(await ask(name));
    const [one, two, three, four] = jobs as [typeof jobs[0], typeof jobs[0], typeof jobs[0], typeof jobs[0]];
    const look = drainWith();
    await look();
    expect(local.launched).toEqual([one.id]);

    await writeWorkerReport(one.id, { body: 'done' });
    await look();
    expect(local.launched).toEqual([one.id, two.id]);
    expect(two.log()).toMatchObject({ state: 'running', workerId: two.id, decisions: [{ kind: 'waiting' }, { kind: 'admitted' }] });
    expect(local.spawnRun.mock.calls[1]![2].prompt).toContain('two');

    // The clock of this computer can go back. The order cannot.
    later(-5 * MINUTE);
    limitTo(LOCAL_WORKERS, 3);
    await look();
    expect(local.launched).toEqual([one.id, two.id, three.id, four.id]);
    expect(local.reserveBudget.mock.calls.map(([{ id }]) => id)).toEqual(local.launched);
    expect(queueEntryOf(four.id)).toMatchObject({ state: 'active', request: null });
  });

  it('comes after work that could not say that it is over', async () => {
    limitTo(LOCAL_WORKERS, 1);
    const silent = await ask('silent');
    const next = await ask('next');
    const last = await ask('last');
    const look = drainWith();
    dead.add(silent.id);
    later(2 * MINUTE);
    await look();
    // One look is not enough.
    expect(local.launched).toEqual([silent.id]);
    later(CONFIRM_MS);
    await look();
    expect(local.launched).toEqual([silent.id, next.id]);
    // A worker in a sandbox writes the file and cannot write to the database.
    mkdirSync(join(workerDir(next.id), 'reports'), { recursive: true });
    writeFileSync(join(workerDir(next.id), 'reports', '0001.json'), JSON.stringify({ seq: 1, at: new Date().toISOString(), status: 'done', body: 'x' }));
    await look();
    expect(local.launched).toEqual([silent.id, next.id, last.id]);
  });

  it('of an external agent sends the brief once, after the agent is done with the one before', async () => {
    const { id: name, sent, finish } = await externalAgent();
    const { deps, reserveBudget } = clientDeps();
    const first = await sendClient(asked(name, 'first'), deps);
    const second = await sendClient(asked(name, 'second'), deps);
    const look = drainWith({ client: deps });
    await eventually(() => expect(sent).toEqual(['first']));
    await look();
    expect(sent).toEqual(['first']);
    finish(1);
    await first.done;
    await look();
    await look();
    await eventually(() => expect(sent).toEqual(['first', 'second']));
    expect(reserveBudget).toHaveBeenCalledTimes(2);
    await stopClientRun(second.id);
  });
});

describe('a cancellation against the turn', () => {
  it('wins while the job waits: it never starts, and whoever waits for it reads why', async () => {
    limitTo(LOCAL_WORKERS, 1);
    const first = await ask('first');
    const job = await ask('x');
    expect(await cancelWaiting(job.id)).toBe('canceled');
    expect(await cancelWaiting(job.id)).toBe('ended');
    await writeWorkerReport(first.id, { body: 'done' });
    await drainWith()();
    expect(local.launched).toEqual([first.id]);
    expect(job.log()).toMatchObject({ state: 'ended', outcome: 'canceled' });
    expect(await reportsOf(job.id)).toEqual(['failed: Canceled while it waited for the workers of this computer. Nothing was started or sent.']);
    expect(await stillQueued(job.id)).toBeNull();
  });

  it('wins until the launch is admitted, and gives the money back', async () => {
    limitTo(LOCAL_WORKERS, 1);
    const first = await ask('first');
    const job = await ask('x');
    await writeWorkerReport(first.id, { body: 'done' });
    local.reserveBudget.mockImplementationOnce(async () => { expect(await cancelWaiting(job.id)).toBe('canceled'); });
    await drainWith()();
    expect(local.launched).toEqual([first.id]);
    expect(local.releaseBudget.mock.calls).toEqual([[job.id]]);
    expect(job.log().outcome).toBe('canceled');
    expect(queueEntryOf(job.id)?.state).toBe('ended');
    expect(await reportsOf(job.id)).toEqual([expect.stringContaining('canceled before it started')]);
  });

  it('loses after the launch', async () => {
    limitTo(LOCAL_WORKERS, 1);
    const first = await ask('first');
    const job = await ask('x');
    await writeWorkerReport(first.id, { body: 'done' });
    await drainWith()();
    expect(await cancelWaiting(job.id)).toBe('started');
    expect(job.log().state).toBe('running');
  });

  it('comes from the log, from the parent and from the operator, and not from another agent', async () => {
    limitTo(LOCAL_WORKERS, 1);
    await ask('first');
    const [a, b, c] = [await ask('a'), await ask('b', { parentId: 'agent-pan-1' }), await ask('c')];
    const { revision } = a.log();
    expect(await queryLog.cancel({ callerId: 'agent-pan-9' }, a.delegationId, revision)).toBeNull();
    expect(await queryLog.cancel('all', a.delegationId, revision)).toMatchObject({ code: 'canceled' });
    expect(queueTicketOf(b.id)?.position).toBe(1);
    expect(await handleSelfWorkerStop({ ...AGENT, agentId: 'agent-pan-2' }, b.id, { caller: { ...caller, getAgentState: () => ({ workspace: '/w', issueId: 'PAN-2' }) } })).toMatchObject({ status: 404 });
    expect(await handleSelfWorkerStop(AGENT, b.id, { caller })).toEqual({ status: 200, body: { stopped: true } });
    const machine: DashboardCredential = { kind: 'machine', tokenId: 'm', environmentId: 'env-2', scopes: ['operate'], actor: { agentId: 'x' }, access: 'operate' } as never;
    expect((await handleWorkerStop(c.id, machine)).status).toBe(404);
    expect(queueTicketOf(c.id)?.position).toBe(1);
    expect((await handleWorkerStop(c.id, { kind: 'internal-token' })).status).toBe(200);
    for (const { id } of [a, b, c]) expect(await reportsOf(id)).toEqual([expect.stringMatching(/^failed: Canceled/)]);
  });
});

describe('the longest wait', () => {
  it('ends with the target and its limit, and the target never hears of the job', async () => {
    const { id: name, sent } = await externalAgent();
    const { deps, reserveBudget } = clientDeps();
    const first = await sendClient(asked(name, 'first'), deps);
    const delegationId = await openDelegation({ issueId: 'PAN-1', parentId: null, task: 'late', a2a: name });
    const late = await sendClient(asked(name, 'late', { delegationId }), deps);
    const look = drainWith({ client: deps });
    later(15 * MINUTE - 1);
    await look();
    expect(queueTicketOf(late.id)).toMatchObject({ position: 1 });
    later(1);
    await look();
    expect(await reportsOf(late.id)).toEqual([`failed: It waited 15 minutes for ${name}, which does 1 job at once, and no place became free. Nothing was started or sent.`]);
    expect(ledgerLog.get(delegationId!)).toMatchObject({ outcome: 'refused', decisions: [{ kind: 'waiting' }, { kind: 'refused', code: 'queue-timeout' }] });
    await stopClientRun(first.id);
    await look();
    expect(sent).toEqual(['first']);
    expect(reserveBudget).toHaveBeenCalledTimes(1);
  });

  it('is as long as the operator says, and the log does not call a job lost that still waits', async () => {
    limitTo(LOCAL_WORKERS, 1, 180);
    await ask('first');
    const job = await ask('x');
    later(QUEUE_LOST_MS + MINUTE);
    await queryLog.page('all', {}, { limit: 10 });
    expect(job.log().state).toBe('queued');
    expect(queueTicketOf(job.id)).toMatchObject({ position: 1 });
  });
});

describe('after a restart', () => {
  it('a start that the log never admitted keeps its position, and work that runs keeps its place', async () => {
    limitTo(LOCAL_WORKERS, 2);
    const runs = await ask('runs');
    const done = await ask('done');
    const [one, two] = [await ask('one'), await ask('two')];
    await writeWorkerReport(done.id, { body: 'done' });
    expect(claimNext(LOCAL_WORKERS.key)?.workerId).toBe(one.id);
    leasedElsewhere(one.id);
    await drainWith({ isProcessAlive: () => true })();
    // Its process is still there, so the start is its own.
    expect(local.launched).toEqual([runs.id, done.id]);

    const look = drainWith();
    await look();
    expect(local.launched).toEqual([runs.id, done.id, one.id]);
    expect(local.releaseBudget).toHaveBeenCalledWith(one.id);
    expect(queueTicketOf(two.id)).toMatchObject({ position: 1, active: 2 });
    await writeWorkerReport(runs.id, { body: 'done' });
    await look();
    expect(local.launched).toEqual([runs.id, done.id, one.id, two.id]);
  });

  it('a start that got as far as the launch is never made a second time', async () => {
    limitTo(LOCAL_WORKERS, 2);
    const [first, second] = [await ask('first'), await ask('second')];
    const [unsure, there] = [await ask('unsure'), await ask('there')];
    await writeWorkerReport(first.id, { body: 'done' });
    await writeWorkerReport(second.id, { body: 'done' });
    for (const { id, delegationId } of [unsure, there]) {
      expect(claimNext(LOCAL_WORKERS.key)?.workerId).toBe(id);
      expect(ledgerLog.admit(delegationId, id)).toBe(true);
      leasedElsewhere(id);
    }
    writeFileSync(join(workerDir(there.id), 'state.json'), '{}');
    await drainWith()();
    expect(local.launched).toEqual([first.id, second.id]);
    expect(await reportsOf(unsure.id)).toEqual([expect.stringMatching(/^failed: Overdeck stopped while it started this work.*not started again/)]);
    expect(queueEntryOf(there.id)?.state).toBe('active');
  });
});

describe('what is asked again', () => {
  it('a credential that was taken away blocks the start at once and ends the job ten seconds later', async () => {
    limitTo(LOCAL_WORKERS, 1);
    const first = await ask('first');
    const grant = { kind: 'token', tokenId: 't1', agentId: 'agent-pan-1', agentKind: 'agent' } as const;
    const [job, other] = [await ask('x', { recheck: { grant } }), await ask('y')];
    await writeWorkerReport(first.id, { body: 'done' });
    const token = { id: 't2', kind: 'token', agentId: 'agent-pan-1', agentKind: 'agent', scopes: ['operate'] } as unknown as PublicAccessTokenRecord;
    let active: PublicAccessTokenRecord[] = [{ ...token, scopes: ['read:state'] }];
    const look = drainWith(queueChecks({ confirmWork: async () => undefined, credential: (held) => credentialNow(held, 'operate', () => active), directory: {} as never }));
    await look();
    await look();
    expect(local.launched).toEqual([first.id]);
    expect(queueTicketOf(job.id)?.position).toBe(1);
    expect(local.reserveBudget).toHaveBeenCalledTimes(1);

    later(CONFIRM_MS);
    await look();
    expect(await reportsOf(job.id)).toEqual([expect.stringContaining('access of whoever asked was taken away')]);
    expect(job.log()).toMatchObject({ outcome: 'refused', decisions: [{ kind: 'waiting' }, { code: 'access-lost' }] });
    await look();
    expect(local.launched).toEqual([first.id, other.id]);

    // The same agent with a new token after a restart is the same one.
    active = [token];
    const back = await ask('z', { recheck: { grant } });
    await writeWorkerReport(other.id, { body: 'done' });
    await look();
    expect(local.launched).toContain(back.id);
  });

  it('a parent that ended, a target that is gone, and money that is not there end the job with their reason', async () => {
    limitTo(LOCAL_WORKERS, 1);
    const first = await ask('first');
    const [orphan, poor] = [await ask('orphan', { parentId: 'agent-pan-1' }), await ask('poor')];
    const look = drainWith({ parentGone: async () => true });
    await writeWorkerReport(first.id, { body: 'done' });
    await look();
    later(CONFIRM_MS);
    await look();
    expect(await reportsOf(orphan.id)).toEqual([expect.stringContaining('parent ended')]);
    local.reserveBudget.mockRejectedValueOnce(new Error('no budget left'));
    await look();
    expect(await reportsOf(poor.id)).toEqual(['failed: no budget left']);
    expect(local.launched).toEqual([first.id]);
    expect(queueEntryOf(poor.id)?.state).toBe('ended');

    const { id: name, sent } = await externalAgent();
    const { deps } = clientDeps();
    const runs = await sendClient(asked(name, 'runs'), deps);
    const waits = await sendClient(asked(name, 'waits'), deps);
    await eventually(() => expect(sent).toHaveLength(1));
    await stopClientRun(runs.id);
    await removeClientAgent(name);
    await drainWith({ client: deps })();
    expect(await reportsOf(waits.id)).toEqual([expect.stringMatching(/^failed: /)]);
    expect(sent).toEqual(['runs']);
  });

  it('the work of a bot is asked too, and a job whose folder is gone stops nobody', async () => {
    limitTo(LOCAL_WORKERS, 1);
    const first = await ask('first');
    const work = { id: 'w', task: 't' };
    const [bot, deleted, last] = [await ask('bot', { work, parentId: 'agent-pan-1' }), await ask('deleted'), await ask('last')];
    const confirmWork = vi.fn(async () => { throw Object.assign(new Error('the work was stopped'), { code: 'access-lost' }); });
    const look = drainWith({ ...queueChecks({ confirmWork, directory: {} as never }), parentGone: async () => true });
    await writeWorkerReport(first.id, { body: 'done' });
    await look();
    expect(confirmWork).toHaveBeenCalledWith(work);
    expect(await reportsOf(bot.id)).toEqual(['failed: the work was stopped']);
    await cancelWaiting(deleted.id);
    rmSync(workerDir(deleted.id), { recursive: true, force: true });
    await look();
    expect(local.launched).toEqual([first.id, last.id]);
  });
});
