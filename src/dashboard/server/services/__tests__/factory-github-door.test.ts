/**
 * PAN-7892 WI-3: GitHub at the approval gate, with the real gate, ledger, record store and mirror. GitHub's
 * answers and the launcher are fakes, so no process or network is touched.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../../tests/helpers/overdeck-test-db.js';
import { testGate, type TestGate } from '../../../../../tests/helpers/test-approval-gate.js';
import type { GitHubIssueRequest } from '../../../../lib/github-issue-comments.js';
import { foreignCommentStates, foreignWordsOn } from '../../../../lib/overdeck/foreign-message-records.js';
import { WAITING_PER_WRITER } from '../approval-gate.js';
import { delegateGitHub, githubDoor, GitHubDelegationRuntime, idle, type GitHubDelegationDeps, type GitHubDelivery, type GitHubReceipt } from '../factory-github.js';
import { GitHubDelegationStore } from '../github-delegations.js';
import { startGitHubMirror, type GitHubMirror } from '../github-mirror-service.js';
import { IntegrationLedgerStore } from '../integration-ledger.js';

const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
const KEY = '9001:acme/web#42';
const EDDY = { id: 1, login: 'eddy', type: 'User' };
const MIA = { id: 2, login: 'mia', type: 'User' };
const WAITS = "Your message waits for Eddy's approval. No model has read it.";
const START = ['start', 'WEB-42', '--plan', 'auto'];

type Body = Record<string, unknown>;

let dir: string;
let db: OverdeckTestDb;
let approval: TestGate;
let mirror: GitHubMirror;
let unregister: () => void;
let deps: GitHubDelegationDeps;
let store: GitHubDelegationStore;
let ledger: IntegrationLedgerStore;
/** What GitHub has now. */
let words: string | null;
let issue: GitHubIssueRequest | null;
let owner: { id: string | null; name: string | null };
let permission: 'write' | 'read';
let launchFails: boolean;
let comments: Map<number, string>;
let launch: ReturnType<typeof vi.fn<GitHubDelegationDeps['launch']>>;
let message: ReturnType<typeof vi.fn<GitHubDelegationDeps['messageAgent']>>;
let commentId = 100;
/** What the reactions were told (PAN-8485). */
let marks: unknown[][];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'github-door-'));
  db = setupOverdeckTestDb();
  approval = testGate(() => NOW);
  store = new GitHubDelegationStore(() => join(dir, 'delegations.json'));
  ledger = new IntegrationLedgerStore(() => join(dir, 'ledger.json'));
  words = null;
  issue = { body: '', state: 'open', assignees: [] };
  owner = { id: '1', name: 'Eddy' };
  permission = 'write';
  launchFails = false;
  marks = [];
  comments = new Map();
  launch = vi.fn<GitHubDelegationDeps['launch']>(async () => {
    if (launchFails) throw new Error('no launcher');
    return { completion: Promise.resolve() };
  });
  message = vi.fn<GitHubDelegationDeps['messageAgent']>(async () => ({ delivered: true, queuedToMail: false }));
  let ids = 0;
  const runtime = new GitHubDelegationRuntime();
  const botLogin = async () => 'overdeck-agent[bot]';
  deps = {
    config: async () => ({ repositories: ['acme/web'], assignee: 'acme-overdeck' }),
    botLogin,
    appId: () => '77',
    installationOf: async () => '9001',
    permissionOf: async () => permission,
    gate: approval.gate,
    owner: async () => owner,
    readComment: async () => (words === null ? null : { body: words }),
    readIssue: async () => issue,
    ledger: () => ledger,
    store: () => store,
    reactions: { seen: (target) => { marks.push(['seen', target]); }, startsWhen: (target, sign) => { marks.push([sign.kind, target]); }, startFailed: () => undefined },
    projects: {
      repos: () => [{ owner: 'acme', repo: 'web', prefix: 'WEB' }],
      trackerOf: () => 'github',
      repoOf: (issueId) => ({ owner: 'acme', repo: 'web', number: Number(issueId.split('-')[1]) }),
      projectOf: () => ({ projectKey: 'web', projectPath: '/projects/web' }),
      missingHome: () => null,
      hasJiraProject: () => false,
    },
    workAgentAction: async () => 'start',
    runningAgent: async () => 'agent-web-42',
    pendingQuestions: async () => [],
    answerQuestion: async () => ({ body: {} }),
    messageAgent: message,
    launch,
    refresh: (key) => void mirror.reconcileNow(key),
    now: () => NOW,
    newId: () => `00000000-0000-4000-8000-${String((ids += 1)).padStart(12, '0')}`,
    log: () => undefined,
    runtime,
  };
  mirror = startGitHubMirror({
    store, botLogin, now: () => NOW, repositories: async () => ['acme/web'], dashboardUrl: 'https://overdeck.localhost',
    runningAgent: deps.runningAgent, pendingQuestions: deps.pendingQuestions, derivedState: () => null,
    startInFlight: () => false, workStartNotice: () => null, log: () => undefined,
    find: async (_owner, _repo, _number, marker) => [...comments].find(([, body]) => body.startsWith(marker))?.[0] ?? null,
    create: async (_owner, _repo, _number, body) => {
      comments.set(comments.size + 1, body);
      return comments.size;
    },
    edit: async (_owner, _repo, id, body) => { comments.set(id, body); },
  });
  unregister = approval.gate.register(githubDoor(deps));
});

afterEach(async () => {
  unregister();
  mirror.stop();
  vi.restoreAllMocks();
  teardownOverdeckTestDb(db);
  await rm(dir, { recursive: true, force: true });
});

function body(top: Body, sender: Body, state = 'open'): Body {
  return {
    action: 'created', installation: { id: 9001 }, repository: { full_name: 'acme/web', private: false }, sender,
    issue: { id: 7001, number: 42, state, html_url: 'https://github.com/acme/web/issues/42', updated_at: '2026-12-29T12:00:00Z', user: sender, body: '' },
    ...top,
  };
}

function comment(text: string, sender: Body = MIA, state?: string): Body {
  words = text;
  commentId += 1;
  return body({ comment: { id: commentId, user: sender, body: text, created_at: '2026-12-29T12:00:00Z' } }, sender, state);
}

const assigned = (sender: Body = MIA): Body => body({ action: 'assigned', assignee: { login: 'acme-overdeck' } }, sender);

async function settle(): Promise<void> {
  await approval.gate.idle();
  await idle(deps.runtime);
  await mirror.reconcileNow();
}

async function send(payload: Body): Promise<GitHubReceipt> {
  const delivery = { event: 'comment' in payload ? 'issue_comment' : 'issues', body: JSON.stringify(payload), payload: payload as GitHubDelivery['payload'], verified: true } as const;
  const receipt = await delegateGitHub(delivery, deps);
  await settle();
  return receipt;
}

async function approve(as: Body = {}) {
  const result = await approval.approve(as);
  await settle();
  return result;
}

it('keeps a delegation of a person with write access and says so in the status comment', async () => {
  await expect(send(comment('@overdeck-agent use SQLite'))).resolves.toMatchObject({ kind: 'done', outcome: 'waits' });
  expect(launch).not.toHaveBeenCalled();
  expect(message).not.toHaveBeenCalled();
  expect(await approval.entries()).toMatchObject([{
    service: 'github', writerId: '2', writerName: 'mia', placeLabel: 'acme/web#42', text: 'use SQLite', target: { issueId: 'WEB-42', projectKey: 'web' },
  }]);
  expect(comments.size).toBe(1);
  expect(comments.get(1)).toContain(`- mia: ${WAITS}`);

  // An assignment has no words of its own.
  await send(assigned());
  expect((await approval.entries()).map(({ text }) => text)).toEqual(['use SQLite', 'Start WEB-42 (assigned to @acme-overdeck).']);
  expect(comments.size).toBe(1);
});

it('marks a comment that waits, and looks for its agent after the yes (PAN-8485)', async () => {
  await send(comment('@overdeck-agent use SQLite'));
  const target = { provider: 'github', installationId: '9001', place: 'acme/web', eventId: `comment:${commentId}` };
  expect(marks).toEqual([['seen', target]]);
  await approve();
  expect(launch).toHaveBeenCalledOnce();
  // The module keeps the first sign of a message.
  expect(marks.slice(1)).toEqual([['agent', target], ['message', target]]);
});

it("starts the owner's at once", async () => {
  await expect(send(comment('@overdeck-agent use SQLite', EDDY))).resolves.toMatchObject({ outcome: 'started' });
  expect(launch).toHaveBeenCalledExactlyOnceWith(START, expect.anything());
  expect(message).toHaveBeenCalledExactlyOnceWith('agent-web-42', expect.stringContaining('A person commented on the GitHub issue of WEB-42.'), 'github-reply', expect.anything());
  expect(await approval.entries()).toEqual([]);
  expect(await store.get(KEY)).toMatchObject({ state: 'started', startedByOwner: true });
});

it('lets a stop through', async () => {
  await send(comment('@overdeck-agent', EDDY));
  await expect(send(comment('@overdeck-agent stop'))).resolves.toMatchObject({ outcome: 'stopping' });
  expect(launch).toHaveBeenLastCalledWith(['kill', 'WEB-42'], expect.anything());
  expect(await approval.entries()).toEqual([]);
});

it("waits when the owner's id cannot be read", async () => {
  owner = { id: null, name: null };
  await expect(send(comment('@overdeck-agent', EDDY))).resolves.toMatchObject({ kind: 'done', outcome: 'waits' });
  expect(launch).not.toHaveBeenCalled();
  expect(comments.get(1)).toContain("- eddy: Your message waits for the owner's approval.");
});

it.each([
  ['a deleted comment', () => { words = null; }],
  ['a comment without its mention', () => { words = 'never mind'; }],
])('marks %s withdrawn', async (_name, change) => {
  await send(comment('@overdeck-agent use SQLite'));
  change();
  expect((await approve()).body).toMatchObject({ code: 'withdrawn' });
  expect(launch).not.toHaveBeenCalled();
  expect(await approval.decided()).toMatchObject([{ status: 'withdrawn' }]);
});

it('marks an assignment that was taken back withdrawn, and starts one that was not', async () => {
  await send(assigned());
  issue = { body: '', state: 'open', assignees: ['ACME-Overdeck'] };
  expect((await approve()).status).toBe(200);
  expect(launch).toHaveBeenCalledExactlyOnceWith(START, expect.anything());
  // The sentence of the card is not the writer's, so the agent does not get it.
  expect(message).not.toHaveBeenCalled();

  await send({ ...assigned(), issue: { ...(assigned()['issue'] as Body), updated_at: '2026-12-29T13:00:00Z' } });
  issue = { ...issue, assignees: [] };
  expect((await approve()).body).toMatchObject({ code: 'withdrawn' });
  expect(launch).toHaveBeenCalledOnce();
});

it('lets the owner read a changed comment again, and declines for a writer without access', async () => {
  await send(comment('@overdeck-agent use SQLite'));
  words = '@overdeck-agent use Postgres';
  expect((await approve()).body).toMatchObject({ code: 'changed' });
  expect(await approval.entries()).toMatchObject([{ text: 'use Postgres' }]);
  permission = 'read';
  expect((await approve()).body).toMatchObject({ code: 'writer-removed' });
  expect(launch).not.toHaveBeenCalled();
  expect(comments.get(1)).toContain('- mia: Eddy declined your message.');
});

it('starts nothing for an issue that was closed meanwhile', async () => {
  await send(comment('@overdeck-agent use SQLite'));
  issue = { body: '', state: 'closed', assignees: [] };
  const closed = 'This issue is closed, so nothing was started. Reopen it first.';
  expect((await approve()).body).toMatchObject({ status: 'sent', nothingStarted: closed });
  expect(launch).not.toHaveBeenCalled();
  expect(comments.size).toBe(1);
  expect(comments.get(1)).toContain(`- mia: ${closed}`);
  expect(comments.get(1)).not.toContain('waits');
});

it('keeps nothing for a closed issue, and says so at once', async () => {
  await expect(send(comment('@overdeck-agent use SQLite', MIA, 'closed'))).resolves.toMatchObject({ kind: 'failed', outcome: 'issue_closed' });
  expect(await approval.entries()).toEqual([]);
  expect(comments.get(1)).toContain('this issue is closed');
});

it('goes on after the countdown, and says so to the writer and to the agent (PAN-8246)', async () => {
  await send(comment('@overdeck-agent use SQLite'));
  expect((await approval.switchOn()).status).toBe(200);
  await settle();
  expect(comments.get(1)).toContain('- mia: Your message goes on in 30 seconds unless Eddy stops it. No model has read it.');
  await approval.pass(29);
  expect(launch).not.toHaveBeenCalled();
  await approval.pass(31);
  await settle();
  expect(launch).toHaveBeenCalledExactlyOnceWith(START, expect.anything());
  expect(message).toHaveBeenCalledOnce();
  const [, sent] = message.mock.calls[0]!;
  expect(sent).toContain('GitHub user 2 ("mia"), let through automatically by a rule of the owner, who may not have read it, commented on the GitHub issue of WEB-42.');
  expect(sent).not.toContain('approved by the owner');
  expect(comments.get(1)).toContain('- mia: Your message went on automatically. Overdeck works on it now.');
});

it('sends the edited text', async () => {
  await send(comment('@overdeck-agent use SQLite'));
  // Never read for a command again: this one starts.
  expect((await approve({ text: 'stop' })).status).toBe(200);
  expect(launch).toHaveBeenCalledExactlyOnceWith(START, expect.anything());
  const [, sent] = message.mock.calls[0]!;
  expect(sent).toContain('GitHub user 2 ("mia"), approved by the owner of this Overdeck, commented on the GitHub issue of WEB-42.');
  expect(sent).toContain('\nstop\n');
  expect(sent).not.toContain('SQLite');

  await send(assigned());
  issue = { body: '', state: 'open', assignees: ['acme-overdeck'] };
  await approve({ text: 'Only the backend.' });
  expect(message.mock.calls[1]![1]).toContain('\nOnly the backend.\n');
});

it('releases the claim when the entry cannot be stored', async () => {
  const payload = comment('@overdeck-agent use SQLite');
  deps = { ...deps, gate: { admit: async () => { throw new Error('disk full'); } } };
  await expect(send(payload)).resolves.toMatchObject({ kind: 'unavailable', reason: 'local_failure' });
  deps = { ...deps, gate: approval.gate };
  await expect(send(payload)).resolves.toMatchObject({ outcome: 'waits' });
  await expect(send(payload)).resolves.toEqual({ kind: 'duplicate' });
});

it('goes on in the same status comment after the approval', async () => {
  await send(comment('@overdeck-agent use SQLite'));
  const { runId } = (await store.get(KEY))!;
  expect((await approve()).status).toBe(200);
  expect(await store.get(KEY)).toMatchObject({ runId, state: 'started', startedByOwner: false, statusCommentId: 1 });
  expect(comments.size).toBe(1);
  // The note of the run and the line of the gate, and neither erases the other.
  expect(comments.get(1)).toContain('**Overdeck** is working on WEB-42');
  expect(comments.get(1)).toContain('- Last request (mia): sent to the agent.');
  expect(comments.get(1)).toContain('- mia: Eddy approved your message. Overdeck works on it now.');
  expect(comments.get(1)).not.toContain('waits');
});

it('says in the same comment that an approved start failed, and leaves the comment of an ended run alone', async () => {
  await send(comment('@overdeck-agent use SQLite'));
  launchFails = true;
  expect((await approve()).body).toMatchObject({ nothingStarted: expect.stringContaining('The agent did not start.') });
  expect(comments.size).toBe(1);
  expect(comments.get(1)).toContain('- mia: The agent did not start.');

  await store.update(KEY, (run) => ({ ...run!, state: 'finished', gateLines: [] }), NOW);
  await send(comment('@overdeck-agent once more'));
  expect(comments.size).toBe(2);
  expect(comments.get(1)).not.toContain('waits');
  expect(comments.get(2)).toContain(`- mia: ${WAITS}`);
});

describe('the comment of a message (PAN-7937)', () => {
  const stateOf = (id: number) => foreignCommentStates([`github:${id}`]).get(`github:${id}`);

  it('remembers the comment of a kept, a repeated and a refused message', async () => {
    await send(comment('@overdeck-agent use SQLite'));
    const kept = commentId;
    await send(comment('@overdeck-agent use SQLite'));
    const repeated = commentId;
    for (let n = 1; n < WAITING_PER_WRITER; n += 1) await send(comment(`@overdeck-agent step ${n}`));
    await expect(send(comment('@overdeck-agent one more'))).resolves.toMatchObject({ outcome: 'writer_limit' });
    const refused = commentId;
    for (const id of [kept, repeated, refused]) expect(stateOf(id)).toEqual({ kind: 'held' });

    words = '@overdeck-agent use SQLite';
    expect((await approve({ text: 'use Postgres' })).status).toBe(200);
    for (const id of [kept, repeated]) expect(stateOf(id)).toEqual({ kind: 'approved', text: 'use Postgres' });
    expect(stateOf(refused)).toEqual({ kind: 'held' });
  });

  it('remembers nothing of the owner, of a stop, of a fixed answer and of an assignment', async () => {
    await send(comment('@overdeck-agent use SQLite', EDDY));
    const own = commentId;
    await send(comment('@overdeck-agent stop'));
    const stop = commentId;
    await send(comment('@overdeck-agent use SQLite', MIA, 'closed'));
    const closed = commentId;
    await send(assigned());
    expect(await approval.entries()).toHaveLength(1);
    expect(foreignCommentStates([own, stop, closed].map((id) => `github:${id}`)).size).toBe(0);
    expect(foreignWordsOn('WEB-42', null)).toBe('none');
  });
});
