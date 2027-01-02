/**
 * PAN-7892 WI-4: Jira at the approval gate, with the real gate, ledger, record store and mirror. One fake
 * stands for the Jira site, and the launcher is a fake, so no process or network is touched.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../../tests/helpers/overdeck-test-db.js';
import { testGate, type TestGate } from '../../../../../tests/helpers/test-approval-gate.js';
import { IssueNotFoundError } from '../../../../lib/tracker/interface.js';
import type { JiraCommentDetail } from '../../../../lib/tracker/jira.js';
import type { JiraTriggerTarget } from '../../../../lib/triggers/store.js';
import { foreignCommentStates } from '../../../../lib/overdeck/foreign-message-records.js';
import { WAITING_PER_WRITER } from '../approval-gate.js';
import {
  delegateJira, jiraDoor, JiraDelegationRuntime, type JiraDelegationDeps, type JiraDelegationTracker, type JiraReceipt, type JiraSite,
} from '../factory-jira.js';
import { IntegrationLedgerStore } from '../integration-ledger.js';
import { JiraDelegationStore, jiraDelegationKey } from '../jira-delegations.js';
import { startJiraMirror, type JiraMirror, type JiraMirrorTracker } from '../jira-mirror-service.js';

const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
const SITE = 'https://acme.atlassian.net';
const KEY = jiraDelegationKey(SITE, 'ACME-12');
const EDDY = { id: 'acc-eddy', name: 'Eddy' };
const MIA = { id: 'acc-mia', name: 'Mia' };
const WAITS = "Your message waits for Eddy's approval. No model has read it.";
const START = ['start', 'ACME-12', '--plan', 'auto'];

/** The issue ACME-12: its label, the comments of people, and the comments that Overdeck wrote. */
class FakeJira {
  readonly site = SITE;
  label: { readonly id: string; readonly by: typeof MIA } | null = null;
  readonly said = new Map<string, { readonly by: typeof MIA; text: string }>();
  readonly posted: string[] = [];

  private detail(id: string, by: typeof MIA, body: string): JiraCommentDetail {
    const at = new Date(NOW).toISOString();
    return { id, issueId: 'ACME-12', body, author: by.name, authorAssociation: 'MEMBER', createdAt: at, updatedAt: at, authorId: by.id, updateAuthorId: by.id } as JiraCommentDetail;
  }

  readonly tracker: JiraDelegationTracker & JiraMirrorTracker = {
    site: SITE,
    currentUser: () => Effect.succeed(EDDY),
    getDelegationIssue: () => Effect.succeed({
      key: 'ACME-12',
      labels: this.label === null ? [] : ['overdeck'],
      labelChanges: this.label === null ? [] : [{ historyId: this.label.id, actorId: this.label.by.id, actorName: this.label.by.name, createdAt: new Date(NOW).toISOString(), added: ['overdeck'] }],
    }),
    getCommentDetail: (_issue, id) => {
      const found = this.said.get(id);
      return found === undefined ? Effect.fail(new IssueNotFoundError({ id, tracker: 'jira' })) : Effect.succeed(this.detail(id, found.by, found.text));
    },
    addComment: (_issue, body) => Effect.succeed(this.detail(String(this.posted.push(body)), EDDY, body)),
    updateComment: (_issue, id, body) => {
      this.posted[Number(id) - 1] = body;
      return Effect.succeed(undefined);
    },
    findCommentBy: (_issue, _author, marker) => {
      const at = this.posted.findIndex((body) => body.includes(marker));
      return Effect.succeed(at < 0 ? null : this.detail(String(at + 1), EDDY, this.posted[at]!));
    },
  };
}

let dir: string;
let db: OverdeckTestDb;
let approval: TestGate;
let mirror: JiraMirror;
let unregister: () => void;
let jira: FakeJira;
let store: JiraDelegationStore;
let deps: JiraDelegationDeps;
let owner: { id: string | null; name: string | null };
let allowed: (typeof MIA)[];
let launch: ReturnType<typeof vi.fn<JiraDelegationDeps['launch']>>;
let message: ReturnType<typeof vi.fn<JiraDelegationDeps['messageAgent']>>;

const target = (): JiraTriggerTarget => ({ kind: 'jira', projectKey: 'web', startLabel: 'overdeck', allowedActors: allowed });
const siteNow = (): JiraSite => ({ target: target(), prefix: 'ACME', tracker: jira.tracker });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'jira-door-'));
  db = setupOverdeckTestDb();
  approval = testGate(() => NOW);
  jira = new FakeJira();
  store = new JiraDelegationStore(() => join(dir, 'delegations.json'));
  const ledger = new IntegrationLedgerStore(() => join(dir, 'ledger.json'));
  owner = EDDY;
  allowed = [EDDY, MIA];
  launch = vi.fn<JiraDelegationDeps['launch']>(async () => ({ completion: Promise.resolve() }));
  message = vi.fn<JiraDelegationDeps['messageAgent']>(async () => ({ delivered: true, queuedToMail: false }));
  let ids = 0;
  deps = {
    gate: approval.gate,
    owner: async () => owner,
    siteOf: async () => siteNow(),
    triggers: async () => [{ target: target() }] as Awaited<ReturnType<JiraDelegationDeps['triggers']>>,
    ledger: () => ledger,
    store: () => store,
    resolveProject: async () => ({ projectKey: 'web', projectPath: '/projects/web' }),
    issueLink: (issueId) => `https://overdeck.localhost/issues/${issueId}`,
    workAgentAction: async () => 'start',
    runningAgent: async () => 'agent-acme-12',
    pendingQuestions: async () => [],
    answerQuestion: async () => ({ body: {} }),
    messageAgent: message,
    launch,
    refresh: (key) => void mirror.reconcileNow(key),
    now: () => NOW,
    newId: () => `00000000-0000-4000-8000-${String((ids += 1)).padStart(12, '0')}`,
    log: () => undefined,
    runtime: new JiraDelegationRuntime(),
  };
  mirror = startJiraMirror({
    store, now: () => NOW, trackerFor: async () => jira.tracker, issueLink: deps.issueLink, derivedState: () => null,
    runningAgent: deps.runningAgent, pendingQuestions: deps.pendingQuestions, startInFlight: () => false, workStartNotice: () => null, log: () => undefined,
  });
  unregister = approval.gate.register(jiraDoor(deps));
});

afterEach(async () => {
  unregister();
  mirror.stop();
  teardownOverdeckTestDb(db);
  await rm(dir, { recursive: true, force: true });
});

async function settle(): Promise<void> {
  await approval.gate.idle();
  await deps.runtime.idle();
  await mirror.reconcileNow();
}

let ids = 500;
/** The automation rule tells of a label that `by` set. */
async function labelled(by = MIA): Promise<JiraReceipt> {
  jira.label = { id: String((ids += 1)), by };
  const receipt = await delegateJira(siteNow(), { event: 'label', issue: 'ACME-12', comment: null }, deps);
  await settle();
  return receipt;
}

async function commented(text: string, by = MIA): Promise<JiraReceipt> {
  const id = String((ids += 1));
  jira.said.set(id, { by, text });
  const receipt = await delegateJira(siteNow(), { event: 'comment', issue: 'ACME-12', comment: id }, deps);
  await settle();
  return receipt;
}

async function approve(as: Record<string, unknown> = {}) {
  const result = await approval.approve(as);
  await settle();
  return result;
}

it('keeps the start of a person on the list and says so in the status comment', async () => {
  await expect(labelled()).resolves.toMatchObject({ kind: 'done', outcome: 'waits' });
  await expect(commented('/overdeck start')).resolves.toMatchObject({ outcome: 'waits' });
  expect(launch).not.toHaveBeenCalled();
  expect(await approval.entries()).toMatchObject([
    { service: 'jira', writerId: 'acc-mia', writerName: 'Mia', placeLabel: 'ACME-12', text: 'Start ACME-12 (label overdeck).', target: { issueId: 'ACME-12', projectKey: 'web' }, fixedText: true },
    { text: 'Start ACME-12.', fixedText: true },
  ]);
  expect(jira.posted).toHaveLength(1);
  expect(jira.posted[0]).toContain(`**[Overdeck]** ACME-12:\n\n- Mia: ${WAITS}`);
});

it("starts the owner's at once", async () => {
  await expect(labelled(EDDY)).resolves.toMatchObject({ outcome: 'started' });
  expect(launch).toHaveBeenCalledExactlyOnceWith(START, expect.anything());
  expect(await approval.entries()).toEqual([]);
  expect(await store.get(KEY)).toMatchObject({ state: 'started', startedByOwner: true });
});

it("waits when the owner's id cannot be read", async () => {
  owner = { id: null, name: null };
  await expect(labelled(EDDY)).resolves.toMatchObject({ kind: 'done', outcome: 'waits' });
  expect(launch).not.toHaveBeenCalled();
  expect(jira.posted[0]).toContain("- Eddy: Your message waits for the owner's approval.");
});

it('lets a stop, a usage question and a message without a run through', async () => {
  await expect(commented('/overdeck')).resolves.toMatchObject({ outcome: 'usage' });
  await expect(commented('/overdeck use SQLite')).resolves.toMatchObject({ outcome: 'no_run' });
  await labelled(EDDY);
  await expect(commented('/overdeck stop')).resolves.toMatchObject({ outcome: 'stopping' });
  expect(launch).toHaveBeenLastCalledWith(['kill', 'ACME-12'], expect.anything());
  expect(await approval.entries()).toEqual([]);
  expect(message).not.toHaveBeenCalled();
});

it('marks a deleted comment withdrawn, and one that is no command any more', async () => {
  await commented('/overdeck start');
  jira.said.clear();
  expect((await approve()).body).toMatchObject({ code: 'withdrawn' });
  await commented('/overdeck start');
  jira.said.set(String(ids), { by: MIA, text: 'never mind' });
  expect((await approve()).body).toMatchObject({ code: 'withdrawn' });
  expect(launch).not.toHaveBeenCalled();
});

it('withdraws a label that was taken off, and starts one that was set again', async () => {
  await labelled();
  jira.label = null;
  expect((await approve()).body).toMatchObject({ code: 'withdrawn' });
  expect(launch).not.toHaveBeenCalled();
  expect(await approval.decided()).toMatchObject([{ status: 'withdrawn' }]);

  await labelled();
  jira.label = { id: '9000', by: MIA };
  expect((await approve()).status).toBe(200);
  expect(launch).toHaveBeenCalledExactlyOnceWith(START, expect.anything());
});

it('offers an edit for a reply, which has words of its own (PAN-8543)', async () => {
  await labelled(EDDY);
  await expect(commented('/overdeck use SQLite')).resolves.toMatchObject({ outcome: 'waits' });
  const [entry] = await approval.entries();
  expect(entry).toMatchObject({ text: 'use SQLite' });
  expect(entry).not.toHaveProperty('fixedText');
});

it('refuses an edited start', async () => {
  await labelled();
  expect((await approve({ text: 'Start ACME-12 with SQLite.' })).body).toMatchObject({ code: 'not-sent' });
  expect(launch).not.toHaveBeenCalled();
  expect(await approval.entries()).toMatchObject([{
    status: 'waiting', lastError: 'Not sent: A Jira start carries no text to the agent. Approve it unchanged, or decline it.',
  }]);
  expect(jira.posted[0]).toContain(WAITS);
});

it('goes on after the countdown, and says so to the agent and not to the writer (PAN-8246)', async () => {
  await labelled();
  expect((await approval.switchOn()).status).toBe(200);
  await settle();
  // It still waits, and nobody is told of the countdown (PAN-8484).
  expect(jira.posted[0]).toContain(`- Mia: ${WAITS}`);
  await approval.pass(29);
  expect(launch).not.toHaveBeenCalled();
  await approval.pass(1);
  await settle();
  expect(launch).toHaveBeenCalledOnce();
  expect(jira.posted[0]).toContain('is working on ACME-12');
  expect(jira.posted[0]).not.toMatch(/Mia/);

  await commented('/overdeck use SQLite');
  await approval.pass(60);
  await settle();
  expect(launch).toHaveBeenCalledOnce();
  expect(message).toHaveBeenCalledOnce();
  expect(message.mock.calls[0]![1]).toContain('Jira user acc-mia ("Mia"), let through automatically by a rule of the owner, who may not have read it, commented on the Jira issue ACME-12.');
  expect(message.mock.calls[0]![1]).not.toContain('approved by the owner');
});

it('sends the edited text of a message to the agent of a run', async () => {
  await labelled(EDDY);
  await expect(commented('/overdeck use SQLite')).resolves.toMatchObject({ outcome: 'waits' });
  expect(message).not.toHaveBeenCalled();
  expect(jira.posted[0]).toContain('is working on ACME-12');
  expect(jira.posted[0]).toContain(`- Mia: ${WAITS}`);
  expect((await approve({ text: 'stop' })).status).toBe(200);
  const [agentId, sent] = message.mock.calls[0]!;
  expect(agentId).toBe('agent-acme-12');
  expect(sent).toContain('Jira user acc-mia ("Mia"), approved by the owner of this Overdeck, commented on the Jira issue ACME-12.');
  expect(sent).toContain('\nstop\n');
  // Who joined later does not change whose run it is.
  expect(await store.get(KEY)).toMatchObject({ note: 'message_sent', startedByOwner: true });
});

it('declines for a writer who is not on the list any more, and sends nothing while Jira cannot be reached', async () => {
  await labelled();
  deps.siteOf = async () => ({ status: 503, body: {} });
  expect((await approve()).body).toMatchObject({ code: 'not-sent', error: expect.stringContaining('cannot reach the Jira site') });
  allowed = [EDDY];
  expect((await approve()).body).toMatchObject({ code: 'writer-removed' });
  expect(launch).not.toHaveBeenCalled();
  expect(jira.posted[0]).toContain('- Mia: Eddy declined your message.');
});

it('releases the claim when the entry cannot be stored', async () => {
  const admit = vi.spyOn(approval.gate, 'admit').mockRejectedValueOnce(new Error('disk full'));
  await expect(labelled()).resolves.toMatchObject({ kind: 'unavailable', reason: 'local_failure' });
  const again = () => delegateJira(siteNow(), { event: 'label', issue: 'ACME-12', comment: null }, deps);
  await expect(again()).resolves.toMatchObject({ outcome: 'waits' });
  await expect(again()).resolves.toEqual({ kind: 'duplicate' });
  expect(admit).toHaveBeenCalledTimes(2);
  await settle();
});

it('goes on in the same status comment after the approval', async () => {
  await labelled();
  const { runId } = (await store.get(KEY))!;
  expect((await approve()).status).toBe(200);
  expect(await store.get(KEY)).toMatchObject({ runId, state: 'started', note: 'starting', startedByOwner: false, statusCommentId: '1', runStartedAt: NOW });
  expect(jira.posted).toHaveLength(1);
  // Neither that it waited nor that it was approved or started (PAN-8484).
  expect(jira.posted[0]).not.toMatch(/Mia|waits|approved/);
});

it('says why an approved start did not start', async () => {
  await labelled();
  deps.workAgentAction = async () => 'blocked';
  expect((await approve()).body).toMatchObject({ nothingStarted: expect.stringContaining('The agent did not start.') });
  expect(jira.posted).toHaveLength(1);
  expect(jira.posted[0]).toContain('- Mia: The agent did not start.');
});

it('remembers the comment of a kept, a repeated and a refused message (PAN-7937)', async () => {
  const stateOf = (id: number) => foreignCommentStates([`jira:ACME-12:${id}`]).get(`jira:ACME-12:${id}`);
  const commentedAs = async (text: string, by = MIA): Promise<number> => {
    await commented(text, by);
    return ids;
  };
  // The owner, a fixed answer and a label leave nothing behind.
  const without = [await commentedAs('/overdeck start', EDDY), await commentedAs('/overdeck')];
  await labelled();
  without.push(ids);
  expect(await approval.entries()).toHaveLength(1);

  const kept = await commentedAs('/overdeck use SQLite');
  const repeated = await commentedAs('/overdeck use SQLite');
  for (let n = 2; n < WAITING_PER_WRITER; n += 1) await commented(`/overdeck step ${n}`);
  await expect(commented('/overdeck one more')).resolves.toMatchObject({ outcome: 'writer_limit' });
  expect([kept, repeated, ids].map(stateOf)).toEqual([{ kind: 'held' }, { kind: 'held' }, { kind: 'held' }]);

  without.push(await commentedAs('/overdeck stop'));
  expect(without.map(stateOf)).toEqual(without.map(() => undefined));
});
