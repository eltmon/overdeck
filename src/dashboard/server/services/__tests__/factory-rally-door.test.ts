/**
 * PAN-7892 WI-5: Rally at the approval gate, through the real service with the real gate, ledger and run
 * store. The Rally feed and the launcher are fakes, so no process or network is touched.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../../tests/helpers/overdeck-test-db.js';
import { testGate, type TestGate } from '../../../../../tests/helpers/test-approval-gate.js';
import { foreignCommentStates, foreignWordsOn, getForeignMessage, insertForeignMessage } from '../../../../lib/overdeck/foreign-message-records.js';
import type { RallyPost } from '../../../../lib/tracker/rally-discussion.js';
import { WAITING_PER_WRITER } from '../approval-gate.js';
import { RallyPortError, type RallyPort } from '../factory-rally.js';
import { resetGateOwnersForTests } from '../gate-owners.js';
import { IntegrationLedgerStore } from '../integration-ledger.js';
import { startRallyDelegation, type RallyDelegationService, type RallyServiceDeps } from '../rally-delegation-service.js';
import { RallyDelegationStore } from '../rally-delegations.js';

const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
const REF = '/hierarchicalrequirement/123';
const OWNER = '501';
const MIA = '502';
const WAITS = 'Your message waits for the owner&#39;s approval. No model has read it.';
const START = ['start', 'US100', '--plan', 'auto'];

let dir: string;
let db: OverdeckTestDb;
let approval: TestGate;
let service: RallyDelegationService;
let feed: RallyPost[];
let replies: string[];
let currentUser: ReturnType<typeof vi.fn<RallyPort['currentUser']>>;
let settings: { delegation: boolean; allowedUsers: string[] };
let action: 'start' | 'blocked';
let within: () => Promise<boolean>;
let launch: ReturnType<typeof vi.fn<(args: readonly string[]) => Promise<{ completion: Promise<void> }>>>;
let logs: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'rally-door-'));
  db = setupOverdeckTestDb();
  approval = testGate(() => NOW);
  feed = [];
  replies = [];
  logs = [];
  currentUser = vi.fn<RallyPort['currentUser']>(async () => OWNER);
  settings = { delegation: true, allowedUsers: [OWNER, MIA] };
  action = 'start';
  within = async () => true;
  // The command runs on, so the agent is not there yet when the next request comes.
  launch = vi.fn(async () => ({ completion: new Promise<void>(() => undefined) }));
  const store = new RallyDelegationStore(() => join(dir, 'rally.json'));
  await store.setCursor({ workspaceId: '12345', floor: NOW - 3_600_000, at: NOW - 60_000 });
  const port: RallyPort = {
    listPosts: async () => feed.splice(0),
    resolveArtifact: async () => ({ ok: true, artifact: { objectId: '123', formattedId: 'US100', ref: REF, projectId: '67890', url: 'https://rally.example/123' } }),
    projectWithin: () => within(),
    authorIsServerSet: async () => true,
    currentUser,
    addPost: async (_ref, html) => String(990_000 + replies.push(html)),
  };
  service = startRallyDelegation({
    ledger: new IntegrationLedgerStore(() => join(dir, 'ledger.json')),
    gate: approval.gate,
    store,
    settings: async () => settings,
    rallyConfig: () => ({ apiKey: 'simulated', workspace: '/workspace/12345' }),
    port: () => port,
    derivedState: () => null,
    handler: {
      resolveProject: () => ({ projectKey: 'web', projectName: 'Web', projectPath: '/projects/web', rallyProject: '/project/67890' }),
      missingHome: () => null,
      trackerOf: () => 'rally',
      pipelineReady: () => true,
      workAgentAction: async () => action,
      launch,
      issueUrl: (id) => `https://overdeck.example/issues/${id}`,
    },
    now: () => NOW,
    log: (line) => logs.push(line),
  } satisfies RallyServiceDeps);
});

afterEach(async () => {
  service.stop();
  resetGateOwnersForTests();
  teardownOverdeckTestDb(db);
  await rm(dir, { recursive: true, force: true });
});

let ids = 900;
async function post(userId = MIA): Promise<void> {
  feed.push({ id: String((ids += 1)), text: '@overdeck start', createdAt: NOW - 30_000, userId, artifactRef: REF });
  await service.tick();
  await approval.gate.idle();
}

it('answers that the request waits and starts nothing', async () => {
  await post();
  expect(launch).not.toHaveBeenCalled();
  expect(replies).toEqual([WAITS]);
  expect(await approval.entries()).toMatchObject([
    { service: 'rally', writerId: MIA, writerName: null, placeLabel: 'US100', text: 'Start US100.', target: { issueId: 'US100', projectKey: 'web' } },
  ]);
});

it("starts the owner's at once", async () => {
  await post(OWNER);
  expect(launch).toHaveBeenCalledExactlyOnceWith(START, expect.anything());
  expect(await approval.entries()).toEqual([]);
  expect(replies).toEqual([expect.stringContaining('Overdeck started US100 in Web.')]);
});

it('waits when Rally does not say whose key it is', async () => {
  currentUser.mockRejectedValueOnce(new RallyPortError('unavailable')).mockResolvedValueOnce(null);
  await post(OWNER);
  await post(OWNER);
  expect(launch).not.toHaveBeenCalled();
  expect(await approval.entries()).toMatchObject([{ writerId: OWNER, repeats: 2 }]);
  expect(replies).toEqual([WAITS, WAITS]);
});

it('starts once when an approval and a tick meet', async () => {
  await post();
  feed.push({ id: String((ids += 1)), text: '@overdeck start', createdAt: NOW - 20_000, userId: OWNER, artifactRef: REF });
  const [approved] = await Promise.all([approval.approve(), service.tick()]);
  expect(approved.status).toBe(200);
  expect(launch).toHaveBeenCalledOnce();
  expect(logs.filter((line) => /started|attached/.test(line)).map((line) => line.split(' ').at(-1)).sort()).toEqual(['attached', 'started']);
});

it('posts one answer per outcome', async () => {
  await post();
  expect((await approval.approve()).status).toBe(200);
  expect(launch).toHaveBeenCalledOnce();
  expect(replies).toEqual([WAITS, 'The owner approved your message. Overdeck works on it now.']);

  await post();
  await approval.decline('Not <now>');
  expect(replies.slice(2)).toEqual([WAITS, 'The owner declined your message. They wrote: &quot;Not &lt;now&gt;&quot;']);
});

it('goes on after the countdown, and starts once (PAN-8246)', async () => {
  await post();
  expect((await approval.switchOn()).status).toBe(200);
  await approval.pass(29);
  expect(launch).not.toHaveBeenCalled();
  await approval.pass(31);
  expect(launch).toHaveBeenCalledExactlyOnceWith(START, expect.anything());
  expect(replies).toEqual([
    WAITS, 'Your message goes on in 30 seconds unless the owner stops it. No model has read it.', 'Your message went on automatically. Overdeck works on it now.',
  ]);
});

it('tells the writer and the owner why an approved request started nothing', async () => {
  await post();
  action = 'blocked';
  const reason = 'Overdeck did not start US100, because its agent needs attention first. Open US100 in Overdeck';
  expect((await approval.approve()).body).toMatchObject({ status: 'sent', nothingStarted: reason });
  expect(replies).toEqual([WAITS, reason]);
  expect(launch).not.toHaveBeenCalled();
});

it('keeps the request when Rally is off or unreachable, or when its text was edited', async () => {
  await post();
  expect((await approval.approve({ text: 'Start US100 with SQLite.' })).body).toMatchObject({ code: 'not-sent', error: expect.stringContaining('carries no text') });
  within = async () => { throw new RallyPortError('unavailable'); };
  expect((await approval.approve()).body).toMatchObject({ code: 'not-sent', error: 'Not sent: Rally is unavailable' });
  settings = { ...settings, delegation: false };
  expect((await approval.approve()).body).toMatchObject({ code: 'not-sent', error: expect.stringContaining('Rally delegation is off') });
  expect(replies).toEqual([WAITS]);
  expect(await approval.entries()).toMatchObject([{ status: 'waiting' }]);
});

it('declines for a writer who is not on the list any more, and reads a post again when it could not be stored', async () => {
  vi.spyOn(approval.gate, 'admit').mockRejectedValueOnce(new Error('disk full'));
  await post();
  expect(await approval.entries()).toEqual([]);
  feed.push({ id: String(ids), text: '@overdeck start', createdAt: NOW - 30_000, userId: MIA, artifactRef: REF });
  await service.tick();
  await approval.gate.idle();
  expect(await approval.entries()).toHaveLength(1);

  settings = { ...settings, allowedUsers: [OWNER] };
  expect((await approval.approve()).body).toMatchObject({ code: 'writer-removed' });
  expect(launch).not.toHaveBeenCalled();
});

it('remembers the comment of a kept, a repeated and a refused message (PAN-7937)', async () => {
  const stateOf = (id: number) => foreignCommentStates([`rally:${id}`]).get(`rally:${id}`);
  await post(OWNER);
  const own = ids;
  await post();
  const kept = ids;
  await post();
  const repeated = ids;
  expect([own, kept, repeated].map(stateOf)).toEqual([undefined, { kind: 'held' }, { kind: 'held' }]);

  const [entry] = await approval.entries();
  await approval.decline();
  const { id, eventKey, ...first } = getForeignMessage(entry!.id)!;
  for (let n = 1; n <= WAITING_PER_WRITER; n += 1) insertForeignMessage({ ...first, id: `${id}-${n}`, eventKey: `${eventKey}-${n}`, threadKey: `other ${n}` });
  await post();
  expect(logs.at(-1)).toContain('writer_limit');
  expect([kept, ids].map(stateOf)).toEqual([{ kind: 'held' }, { kind: 'held' }]);
  expect(foreignWordsOn('US100', null)).toBe('held');
});
