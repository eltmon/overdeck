/** PAN-8212 WI-1: one line for each target, whoever asks and through whichever door, against a real overdeck.db. */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
}));

import { eventually } from '../../../../tests/helpers/eventually.js';
import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import type { DashboardCredential } from '../../../dashboard/server/routes/dashboard-auth.js';
import { handleSelfWorkerGet, handleSelfWorkerStart } from '../../../dashboard/server/routes/self-workers.js';
import { handleFleetWorker } from '../../../dashboard/server/routes/fleet-work.js';
import { startWorkerFromBody } from '../../../dashboard/server/routes/workers.js';
import { launchManagedBotWorker } from '../../../dashboard/server/services/managed-bots/work-launch.js';
import { workerDir } from '../../agents/worker/ids.js';
import { stillQueued } from '../../agents/worker/queued.js';
import { writeWorkerReport } from '../../agents/worker/report.js';
import { startWorker, type StartWorkerOptions } from '../../agents/worker/start.js';
import { sendClient, stopClientRun } from '../client-send.js';
import { ledgerLog } from '../log-ledger.js';
import { openDelegation } from '../log-open.js';
import { a2aQueueTarget, admitQueue, claimNext, LOCAL_WORKERS, type QueueLimitError, queueEntryOf, queueLimitOf, queueTicketOf, type QueueTarget, setQueueLimit, ticketText } from '../queue-admit.js';
import { asked, clientDeps, closeAgents, externalAgent, localWorkers, OPERATOR } from './queue-fixture.js';

const AGENT: DashboardCredential = { kind: 'token', tokenId: 't', scopes: ['operate', 'read:state'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' };
const caller = { getAgentState: () => ({ workspace: '/w', issueId: 'PAN-1' }), getConversationByName: () => null };
const THERE: QueueTarget = { key: 'a2a:https://there.test/work', kind: 'a2a', label: 'there.test' };
const waitsFor = (workerId: string, target: QueueTarget) => admitQueue({ workerId, delegationId: null, target, request: { task: workerId } });
const limitTo = (target: QueueTarget, limit: number | null, waitMinutes = 15) => setQueueLimit(OPERATOR, target, { limit, waitMinutes, revision: queueLimitOf(target).revision });

let db: OverdeckTestDb;
beforeEach(() => {
  db = setupOverdeckTestDb();
  mkdirSync(join(db.home, 'agents', 'agent-pan-1'), { recursive: true });
  writeFileSync(join(db.home, 'agents', 'agent-pan-1', 'state.json'), JSON.stringify({ id: 'agent-pan-1', issueId: 'PAN-1', workspace: db.home, role: 'work', model: 'm', status: 'running' }));
});
afterEach(async () => {
  await closeAgents();
  teardownOverdeckTestDb(db);
});

describe('an external agent', () => {
  it('does one of several jobs that come at once, and another agent starts beside it', async () => {
    const { id: name, alias, sent } = await externalAgent({ alias: true });
    const { id: other } = await externalAgent();
    const { deps, reserveBudget } = clientDeps();
    const answers = await Promise.all([
      sendClient(asked(name, 'one'), deps),
      // Another name of the same address, another issue and another caller.
      sendClient(asked(alias!, 'two', { issueId: 'KRUX-7', caller: { kind: 'agent', id: 'agent:x', source: 'agent' } }), deps),
      sendClient(asked(other, 'elsewhere'), deps),
    ]);
    const waiting = answers.filter(({ queue }) => queue);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.queue).toMatchObject({ limit: 1, active: 1, position: 1 });
    expect(reserveBudget).toHaveBeenCalledTimes(2);
    expect(existsSync(join(workerDir(waiting[0]!.id), 'remote.json'))).toBe(false);
    expect(await stillQueued(waiting[0]!.id)).toMatchObject({ id: waiting[0]!.id });
    await eventually(() => expect(sent).toHaveLength(1));
    for (const { id, queue } of answers) if (!queue) expect(await stopClientRun(id)).toBe(true);
    // The place is free once the agent has stopped.
    expect(claimNext(queueEntryOf(waiting[0]!.id)!.target.key)).toMatchObject({ workerId: waiting[0]!.id, state: 'leased' });
  });

  it('is the same one under every name, and another tenant of it is not', () => {
    const at = (id: string, endpoint: string, tenant?: string) => a2aQueueTarget({ id, endpoint, ...(tenant ? { tenant } : {}) }).key;
    expect(at('a', 'https://Agents.test/work/')).toBe(at('b', 'https://agents.test/work'));
    expect(at('a', 'https://agents.test/work', 'one')).not.toBe(at('a', 'https://agents.test/work', 'two'));
  });
});

describe('workers of this computer', () => {
  it('start beside each other until the operator sets a limit', async () => {
    const { deps, launched } = localWorkers(db.home);
    for (let count = 0; count < 5; count += 1) expect(await startWorker({ issueId: 'PAN-1', prompt: 'x', parentId: null, readOnly: true }, deps)).not.toHaveProperty('queue');
    expect(launched).toHaveLength(5);
    // A limit that comes later knows what runs.
    limitTo(LOCAL_WORKERS, 5);
    expect(await startWorker({ issueId: 'PAN-1', prompt: 'x', parentId: null, readOnly: true }, deps)).toMatchObject({ cwd: null, queue: { limit: 5, active: 5, position: 1 } });
  });

  it('stand in one line, whichever door they came through', async () => {
    limitTo(LOCAL_WORKERS, 1);
    const { deps, launched, reserveBudget } = localWorkers(db.home);
    const start = (options: StartWorkerOptions) => startWorker(options, deps);
    const body = { issueId: 'PAN-1', prompt: 'x', readOnly: true };

    const cli = await start({ ...body, parentId: null });
    const route = await startWorkerFromBody(body, start, 'agent-pan-1');
    const tool = await handleSelfWorkerStart(AGENT, { task: 'x', readOnly: true }, {
      caller, startFleetWorker: (raw, fleet) => handleFleetWorker(raw, fleet, {
        issueOrigin: async () => null, resolveTarget: async () => ({ ok: true, self: true, environmentId: 'me', label: 'here', reason: null, link: null }), startLocal: start,
      } as unknown as Parameters<typeof handleFleetWorker>[2]),
    });
    const bot = await launchManagedBotWorker({
      issueId: 'PAN-1', name: 'n', brief: 'x', prompt: 'x', readOnly: true, parentId: 'agent-pan-1', work: { id: 'w', task: 't' }, actorId: null, confirm: async () => undefined,
    }, { start: (options) => startWorker(options, deps) });

    expect(cli).not.toHaveProperty('queue');
    expect(route.body).toMatchObject({ cwd: null, queue: { position: 1 } });
    expect(tool.body).toMatchObject({ workerId: 'agent-pan-1-worker-3', queue: { position: 2 }, next: { tool: 'task_wait' } });
    expect(bot.body).toMatchObject({ queue: { position: 3 } });
    expect(launched).toEqual([cli.id]);
    expect(reserveBudget).toHaveBeenCalledTimes(1);

    // Who waits reads its own place, and nobody's brief.
    const entry = await handleSelfWorkerGet(AGENT, 'agent-pan-1-worker-3', { caller, reservationOf: () => null });
    expect(entry.body).toMatchObject({ state: 'waiting', queue: { limit: 1, active: 1, position: 2 } });
    await writeWorkerReport(cli.id, { body: 'done' });
    expect(claimNext(LOCAL_WORKERS.key)?.workerId).toBe('agent-pan-1-worker-2');
  });

  it('is refused for a wrong request before it waits, and a start that fails gives its place back', async () => {
    limitTo(LOCAL_WORKERS, 1);
    const { deps, spawnRun } = localWorkers(db.home);
    await expect(startWorker({ issueId: 'PAN-1', prompt: ' ', parentId: null }, deps)).rejects.toThrow('empty');
    spawnRun.mockRejectedValueOnce(new Error('no binary'));
    await expect(startWorker({ issueId: 'PAN-1', prompt: 'x', parentId: null, readOnly: true }, deps)).rejects.toThrow('no binary');
    expect(await startWorker({ issueId: 'PAN-1', prompt: 'x', parentId: null, readOnly: true }, deps)).not.toHaveProperty('queue');
  });

  it('of a step that waits for them itself start above the limit, and count', async () => {
    limitTo(LOCAL_WORKERS, 1);
    const { deps, launched } = localWorkers(db.home);
    for (let count = 0; count < 3; count += 1) await startWorker({ issueId: 'PAN-1', prompt: 'x', parentId: null, readOnly: true, mustStart: true }, deps);
    expect(launched).toHaveLength(3);
    expect(await startWorker({ issueId: 'PAN-1', prompt: 'x', parentId: null, readOnly: true }, deps)).toMatchObject({ queue: { active: 3, limit: 1 } });
  });
});

describe('the line', () => {
  it('holds no money while ten jobs wait, lets them go in order when the limit goes up, and ends nothing when it goes down', async () => {
    const { id: name } = await externalAgent();
    const { deps, reserveBudget } = clientDeps();
    const first = await sendClient(asked(name, 'first'), deps);
    const waiting: string[] = [];
    for (let count = 0; count < 10; count += 1) waiting.push((await sendClient(asked(name, `job ${count}`), deps)).id);
    expect(reserveBudget.mock.calls.map(([{ id }]) => id)).toEqual([first.id]);

    const { target } = queueEntryOf(first.id)!;
    limitTo(target, 4);
    const claimed = [claimNext(target.key), claimNext(target.key), claimNext(target.key)].map((entry) => entry?.workerId);
    expect(claimed).toEqual(waiting.slice(0, 3));
    expect(claimNext(target.key)).toBeNull();
    expect(queueTicketOf(waiting[3]!)).toMatchObject({ position: 1, active: 4, limit: 4 });

    limitTo(target, 1);
    expect([first.id, ...claimed].map((id) => queueEntryOf(id!)?.state)).toEqual(['active', 'leased', 'leased', 'leased']);
    expect(claimNext(target.key)).toBeNull();
    await stopClientRun(first.id);
  });

  it('keeps the brief only until the work starts, and the log says why it waits', async () => {
    const delegationId = await openDelegation({ issueId: 'PAN-1', parentId: null, task: 'x' });
    waitsFor('agent-pan-1-worker-1', THERE);
    const ticket = admitQueue({ workerId: 'agent-pan-1-worker-2', delegationId, target: THERE, request: { task: 'the brief' } });
    expect(ticket).toMatchObject({ state: 'waiting' });
    expect(ledgerLog.get(delegationId!)).toMatchObject({ state: 'queued', decisions: [{ kind: 'waiting', code: 'target-busy', reason: '1 of 1 at work at there.test, position 1' }] });
    expect(queueEntryOf('agent-pan-1-worker-2')?.request).toEqual({ task: 'the brief' });
    expect(queueEntryOf('agent-pan-1-worker-1')?.request).toBeNull();
    expect(ticketText(queueTicketOf('agent-pan-1-worker-2')!)).toMatch(/^waits for there\.test: 1 of 1 place is taken, position 1 in the line, until 20/);
  });

  it('takes a limit only from the operator in person, a whole number, and from the newest state', () => {
    const set = (editor: typeof OPERATOR | null, values: Partial<Record<'limit' | 'waitMinutes' | 'revision', unknown>>) => () =>
      setQueueLimit(editor, THERE, { limit: 2, waitMinutes: 15, revision: 0, ...values });
    const code = (value: QueueLimitError['code']) => expect.objectContaining({ code: value });
    expect(set(null, {})).toThrow(code('not-allowed'));
    expect(set({ ...OPERATOR, administers: false }, {})).toThrow(code('not-allowed'));
    for (const limit of [0, -1, 1.5, '2', 101, undefined]) expect(set(OPERATOR, { limit })).toThrow(code('invalid-limit'));
    for (const waitMinutes of [0, 1_441, null]) expect(set(OPERATOR, { waitMinutes })).toThrow(code('invalid-wait'));
    expect(queueLimitOf(THERE)).toEqual({ limit: 1, waitMinutes: 15, revision: 0, isSet: false });
    expect(set(OPERATOR, {})()).toEqual({ limit: 2, waitMinutes: 15, revision: 1, isSet: true });
    expect(set(OPERATOR, {})).toThrow(expect.objectContaining({ code: 'stale-revision', revision: 1 }));
    expect(set(OPERATOR, { limit: null, revision: 1 })()).toMatchObject({ limit: 1, isSet: false });
    expect(queueLimitOf(LOCAL_WORKERS).limit).toBeNull();
  });
});
