/** PAN-8191 with PAN-8208: a worker for the work of a bot follows the rules of everybody's delegations. Real guard, log and `startWorker`, on a real overdeck.db. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DelegationTarget } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../../lib/activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/activity-logger.js')>()),
  emitActivityEntry: vi.fn(),
}));

import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../../../tests/helpers/overdeck-test-db.js';
import type { AgentState } from '../../../../../lib/agents/agent-state-read.js';
import { readWorkerFacts } from '../../../../../lib/agents/worker/facts.js';
import { startWorker, type StartWorkerDeps } from '../../../../../lib/agents/worker/start.js';
import { ledgerLog } from '../../../../../lib/fleet/log-ledger.js';
import { allowException, exceptionOf, MatchRefusedError } from '../../../../../lib/fleet/match-guard.js';
import { launchManagedBotWorker, type ManagedBotWorkerRequest } from '../work-launch.js';

const PHONE: DelegationTarget = {
  id: 'a2a/qa.example/phone', kind: 'a2a', hostId: 'host', hostLabel: 'host', name: 'phone', description: null, descriptionOrigin: null, revision: 1,
  tags: [{ tag: 'mobile-qa', origins: ['operator'] }], reachability: 'reachable', grant: 'granted', selectable: true, unavailable: null,
};
const worker = (...tags: string[]): DelegationTarget => ({ ...PHONE, id: 'here/role:worker', kind: 'role', name: 'role:worker', tags: tags.map((tag) => ({ tag, origins: ['operator'] })) });

const OPERATOR = { id: 'here', label: 'Ed', administers: true };

let db: OverdeckTestDb;
let targets: DelegationTarget[];
let started: { agentId: string; prompt: string }[];
/** Runs after the first match and before the launch. */
let meanwhile: () => void;

const startDeps = (): StartWorkerDeps => ({
  spawnRun: async (_issue, _role, { agentId, prompt }) => {
    started.push({ agentId, prompt: prompt! });
    return { model: 'small-model', harness: 'pi' } as AgentState;
  },
  resolveWorkspace: () => db.home, createItemWorktree: async () => db.home, worktreeBranch: async () => null,
  resolveWorkerModel: async ({ model }) => model, checkWorkerGateway: async () => {}, reserveBudget: async () => meanwhile(), releaseBudget: async () => {},
});

let tries = 0;
const launch = (fields: Partial<ManagedBotWorkerRequest> = {}) => launchManagedBotWorker({
  issueId: 'PAN-1', name: 'phone', brief: 'Check the sign-in page.', prompt: `Marker ${++tries}. Check the sign-in page.`, readOnly: true, capabilities: ['Mobile QA'],
  parentId: 'agent-pan-1', work: { id: 'mbw_1', task: 'phone' }, actorId: 'conv-mbot-1', confirm: async () => undefined, ...fields,
}, { targets: async () => targets, start: (options) => startWorker(options, startDeps()), selfId: async () => 'here' });
const only = () => {
  const all = ledgerLog.list();
  expect(all).toHaveLength(1);
  return all[0]!;
};

beforeEach(() => {
  db = setupOverdeckTestDb();
  mkdirSync(join(db.home, 'agents', 'agent-pan-1'), { recursive: true });
  writeFileSync(join(db.home, 'agents', 'agent-pan-1', 'state.json'), JSON.stringify({ id: 'agent-pan-1', issueId: 'PAN-1', workspace: db.home, role: 'work', model: 'big-model', status: 'running' }));
  [targets, started, tries, meanwhile] = [[worker('code', 'mobile-qa'), PHONE], [], 0, () => {}];
});
afterEach(() => teardownOverdeckTestDb(db));

describe('a worker for the work of a bot', () => {
  it('starts with the capabilities, under the agent of the issue, and leaves the decision and the bot in the log', async () => {
    const { status, body } = await launch();
    expect(status).toBe(200);
    const { id } = body as { id: string };
    expect(started).toEqual([{ agentId: id, prompt: expect.stringContaining('Marker 1.') }]);
    expect(await readWorkerFacts(id)).toMatchObject({ parentId: 'agent-pan-1', work: { id: 'mbw_1', task: 'phone' } });
    expect(only()).toMatchObject({
      state: 'running', route: 'local', workerId: id, issueId: 'PAN-1', parentId: 'agent-pan-1', caller: { id: 'conv-mbot-1' }, capabilities: ['mobile-qa', 'read-only'],
      selection: { match: { tags: ['mobile-qa'], target: { id: 'here/role:worker' }, missing: [], exception: null } },
    });
  });

  it('starts nobody when the worker lacks one, also when an external agent has it, and keeps one row for all tries', async () => {
    targets = [worker('code'), PHONE];
    for (let count = 0; count < 2; count += 1) expect(await launch()).toMatchObject({ status: 409, body: { code: 'capability-mismatch', missing: ['mobile-qa'] } });
    expect(started).toEqual([]);
    expect(only()).toMatchObject({ outcome: 'refused', attempts: 2, workerId: null, caller: { id: 'conv-mbot-1' }, selection: { match: { missing: ['mobile-qa'], target: null } } });
  });

  it('starts it without the capability only after the operator allowed this one job', async () => {
    targets = [worker('code')];
    await launch();
    const { id } = only();
    expect(exceptionOf(id)).toMatchObject({ state: 'not-allowed', missing: ['mobile-qa'] });
    allowException(OPERATOR, id, 'A look at the code is enough.');

    // Another task, another brief or another bot's work is another job.
    for (const other of [{ brief: 'Something else.' }, { work: { id: 'mbw_2', task: 'phone' } }, { repo: 'api' }]) expect((await launch(other)).status).toBe(409);
    expect((await launch()).status).toBe(200);
    expect(started).toHaveLength(1);
    expect(ledgerLog.list().find((row) => row.id === id)).toMatchObject({ state: 'running', selection: { match: { rule: 'operator-exception' } } });
    expect((await launch()).status).toBe(409);
  });

  it('asks again just before the launch', async () => {
    meanwhile = () => { targets = [worker('code')]; };
    expect(await launch()).toMatchObject({ status: 409, body: { code: 'capability-mismatch' } });
    [targets, meanwhile] = [[worker('mobile-qa')], () => {}];
    expect(await launch({ confirm: async () => { throw new MatchRefusedError('access-lost', 'The work was stopped.'); } })).toMatchObject({ status: 409, body: { code: 'access-lost' } });
    expect(started).toEqual([]);
    expect(only()).toMatchObject({ outcome: 'refused', reason: 'The work was stopped.' });
  });

  it('without capabilities is a plain worker with the same record, and a second try goes on with its row', async () => {
    targets = [];
    meanwhile = () => { throw new Error('no room'); };
    expect((await launch({ capabilities: undefined })).status).toBe(400);
    meanwhile = () => {};
    expect((await launch({ capabilities: undefined })).status).toBe(200);
    expect(only()).toMatchObject({ state: 'running', caller: { id: 'conv-mbot-1' }, parentId: 'agent-pan-1', summary: 'Check the sign-in page.', attempts: 2, selection: { rule: 'worker-role' } });
    expect(only().selection.match).toBeUndefined();
  });
});
