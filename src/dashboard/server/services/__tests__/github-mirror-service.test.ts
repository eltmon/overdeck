import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DerivedIssueState } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PendingQuestion } from '../../../../lib/agent-enrichment.js';
import { currentGitHubEvent } from '../../../../lib/github-quota/event.js';
import { GitHubIssueApiError } from '../../../../lib/github-issue-comments.js';
import { GitHubDelegationStore, type GitHubDelegationRecord } from '../github-delegations.js';
import { QUESTION_OVERDUE_MS, WAITS_FOR_OPERATOR } from '../question-places.js';
import { startGitHubMirror, TICK_MS, type GitHubMirror, type GitHubMirrorDeps } from '../github-mirror-service.js';
import { resetDataModeForTests, setDataModeState } from '../../../../lib/network/data-mode.js';
import { networkCall } from '../../../../lib/network/network-call.js';
import { MAX_WAIT_MS, resetBreakersForTests } from '../../../../lib/network/breaker.js';
import { ADDRESS, HEADING_AND_TEXT } from './fixtures/line-break-answers.js';

const key = '9001:acme/web#42';
const issueId = 'WEB-42';
const pr = { url: 'https://github.com/acme/web/pull/57', number: 57, reviewState: 'approved', checks: 'green', mergeable: true } as const;
const question = { question: 'Which @team? token: private', header: '', multiSelect: false, options: [{ label: 'SQLite', description: '' }] };

let directory: string;
let store: GitHubDelegationStore;
let mirror: GitHubMirror;
let state: DerivedIssueState['state'];
let questions: PendingQuestion[];
let repositories: string[];
let showsQuestions: boolean;
const comments = new Map<number, string>();
const create = vi.fn(async (_owner: string, _repo: string, _number: number, body: string) => {
  const id = comments.size + 1;
  comments.set(id, body);
  return id;
});
const edit = vi.fn(async (_owner: string, _repo: string, id: number, body: string) => { comments.set(id, body); });
const find = vi.fn(async (_owner: string, _repo: string, _number: number, marker: string) =>
  [...comments].find(([, body]) => body.startsWith(marker))?.[0] ?? null);

function start(dashboardUrl = 'https://overdeck.localhost') {
  return startGitHubMirror({
    store, dashboardUrl, create, edit, find, repositories: async () => repositories,
    botLogin: async () => 'overdeck-agent[bot]', runningAgent: async () => 'agent-web-42',
    pendingQuestions: async () => questions, showsQuestions: () => showsQuestions, derivedState: () => ({ issueId, state, pr }), log: vi.fn(),
    startInFlight: () => false, workStartNotice: () => null,
  });
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  directory = await mkdtemp(join(tmpdir(), 'github-mirror-'));
  store = new GitHubDelegationStore(() => join(directory, 'runs.json'));
  const run: GitHubDelegationRecord = {
    key, installationId: '9001', repository: 'acme/web', number: 42, isPrivate: false, issueId, projectKey: 'web',
    runId: 'run-1', state: 'started', note: 'message_sent', requestedBy: 'alice', statusCommentId: null,
    statusHash: null, statusDirty: true, question: null, postedKeys: [], lastState: null, startedByOwner: true, createdAt: Date.now(), updatedAt: Date.now(),
  };
  await store.update(key, () => run, Date.now());
  state = 'working';
  repositories = ['acme/web'];
  questions = [];
  showsQuestions = true;
  comments.clear();
  mirror = start();
});

afterEach(async () => {
  mirror.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});

describe('GitHub mirror', () => {
  it('searches and writes the comment of each run as work of its ticket (PAN-7796)', async () => {
    const other = { ...(await store.get(key))!, key: '9001:acme/web#43', number: 43, runId: 'run-43' };
    await store.update(other.key, () => other, Date.now());
    const subjects: Array<string | null> = [];
    const note = () => { const event = currentGitHubEvent(); subjects.push(event && `${event.kind} ${event.subject}`); };
    find.mockImplementationOnce(async () => { note(); return null; }).mockImplementationOnce(async () => { note(); return null; });
    create.mockImplementationOnce(async () => { note(); return 1; }).mockImplementationOnce(async () => { note(); return 2; });
    // The pass of the timer: no request is around it.
    await mirror.reconcileNow();
    expect(subjects).toEqual(['issue-write acme/web#42', 'issue-write acme/web#42', 'issue-write acme/web#43', 'issue-write acme/web#43']);
  });

  it('edits one status, sends one result, and ends on merge', async () => {
    await mirror.reconcileNow(key);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    await mirror.reconcileNow();
    expect(find).toHaveBeenCalledTimes(1);
    expect(edit).not.toHaveBeenCalled();
    for (state of ['in-review', 'ready', 'merged'] as const) await mirror.reconcileNow();
    expect(create).toHaveBeenCalledTimes(2);
    expect(edit).toHaveBeenCalledTimes(3);
    expect(comments.get(1)).toContain('WEB-42: merged.');
    expect(comments.get(2)).toContain('@alice WEB-42 is ready: [#57](' + pr.url + ')');
    expect(await store.pending()).toEqual([]);
  });

  it('says that the agent waits or did not start, then starting, then working (PAN-7729)', async () => {
    let agent: string | null = null;
    let inFlight = false;
    let withPr = false;
    const workStartNotice = vi.fn<NonNullable<GitHubMirrorDeps['workStartNotice']>>(() => 'waiting');
    mirror.stop();
    mirror = startGitHubMirror({
      store, dashboardUrl: 'https://overdeck.localhost', create, edit, find, repositories: async () => repositories,
      botLogin: async () => 'overdeck-agent[bot]',
      runningAgent: async () => agent, pendingQuestions: async () => [],
      derivedState: () => ({ issueId, state, ...(withPr ? { pr } : {}) }), log: vi.fn(),
      startInFlight: () => inFlight, workStartNotice,
    });

    await mirror.reconcileNow();
    expect(comments.get(1)).toContain('Overdeck tries again by itself. Mention `@overdeck-agent` in a new comment to start it now.');
    workStartNotice.mockReturnValue('not-started');
    await mirror.reconcileNow();
    expect(comments.get(1)!.split('\n').slice(0, 4)).toEqual([
      '<!-- overdeck:status:run-1 -->',
      '**Overdeck** WEB-42: The agent did not start after planning.',
      '',
      '- Mention `@overdeck-agent` in a new comment to try again. The Overdeck dashboard shows why it did not start.',
    ]);
    expect(comments.get(1)).not.toContain('Last request');
    expect(comments.get(1)).not.toContain('working');
    expect(workStartNotice).toHaveBeenCalledWith(issueId);

    workStartNotice.mockReturnValue('held');
    await mirror.reconcileNow();
    expect(comments.get(1)).toContain('Automatic starts are paused in Overdeck.');

    inFlight = true;
    await mirror.reconcileNow();
    expect(comments.get(1)).toContain('is working on WEB-42: starting.');

    inFlight = false;
    agent = 'agent-web-42';
    await mirror.reconcileNow();
    expect(comments.get(1)).toContain('is working on WEB-42: working.');
    expect(comments.size).toBe(1);

    agent = null;
    withPr = true;
    workStartNotice.mockClear();
    await mirror.reconcileNow();
    expect(comments.get(1)).toContain('is working on WEB-42: working.');
    expect(workStartNotice).not.toHaveBeenCalled();
  });

  it('ignores an old merge and finishes a subsequent close without a result', async () => {
    state = 'merged';
    await mirror.reconcileNow();
    await mirror.reconcileNow();
    expect(comments.get(1)).toContain('starting.');
    state = 'working';
    await mirror.reconcileNow();
    state = 'closed';
    await mirror.reconcileNow();
    expect(comments.size).toBe(1);
    expect(comments.get(1)).toContain('closed without a merge');
    expect((await store.get(key))?.state).toBe('finished');
  });

  it('finds the marker when the first write after create failed', async () => {
    vi.spyOn(store, 'update').mockRejectedValueOnce(new Error('disk full'));
    await Promise.all([mirror.reconcileNow(), mirror.reconcileNow()]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(find).toHaveBeenCalledTimes(2);
    expect((await store.get(key))?.statusCommentId).toBe(1);
  });

  it('hides a private dashboard host on a public repository and stops when disabled', async () => {
    await mirror.reconcileNow();
    expect(comments.get(1)).toContain('https://overdeck.localhost/issues/WEB-42');
    mirror.stop();
    mirror = start('https://internal.example.com');
    await mirror.reconcileNow();
    expect(comments.get(1)).not.toContain('internal.example.com');
    expect(comments.get(1)).toContain('Open this issue in the Overdeck dashboard.');
    repositories = [];
    state = 'ready';
    await mirror.reconcileNow();
    expect(comments.size).toBe(1);
  });

  it.each([['operator-decision:x', 1], ['deft-menu:y', 1], ['q1', 2]] as const)('keeps %s with %i prompts in Overdeck', async (toolId, count) => {
    questions = [{ toolId, timestamp: new Date().toISOString(), questions: Array(count).fill(question) }];
    await vi.advanceTimersByTimeAsync(QUESTION_OVERDUE_MS);
    await mirror.reconcileNow();
    expect(comments.size).toBe(1);
    expect(comments.get(1)).toContain(WAITS_FOR_OPERATOR);
  });

  it('posts a redacted question once and remembers the answer target', async () => {
    questions = [{ toolId: 'q1', timestamp: '', questions: [question] }];
    await mirror.reconcileNow();
    await mirror.reconcileNow();
    expect(comments.size).toBe(2);
    expect(comments.get(1)).toContain('1. SQLite');
    expect(comments.get(1)).not.toMatch(/@team|private/);
    expect(await store.get(key)).toMatchObject({ question: { toolId: 'q1', postedAt: Date.now() }, postedKeys: ['q:q1'] });
  });

  // GitHub shows a newline in a comment as a break, so the comment needs no mark of its own.
  it.each([HEADING_AND_TEXT, ADDRESS])('keeps each line of a question that starts with "%s" (PAN-8221)', async (...lines) => {
    questions = [{ toolId: 'q1', timestamp: '', questions: [{ ...question, question: lines.join('\n') }] }];
    await mirror.reconcileNow();
    expect(comments.get(1)).toContain(`\n${lines.map((line) => `> ${line}`).join('\n')}\n`);
  });

  it('shows a writer\'s run only that a decision waits, also with the setting on', async () => {
    await store.update(key, (run) => ({ ...run!, startedByOwner: false, gateLines: [{ writer: 'alice', text: 'The owner declined your message.', at: 1 }] }), Date.now());
    questions = [{ toolId: 'q1', timestamp: new Date().toISOString(), questions: [question] }];
    await vi.advanceTimersByTimeAsync(QUESTION_OVERDUE_MS);
    await mirror.reconcileNow();
    expect(comments.size).toBe(1);
    const status = comments.get(1)!;
    expect(status).toContain(`- ${WAITS_FOR_OPERATOR}`);
    expect(status).not.toContain('Waiting for an answer');
    expect(status).toContain('\n- alice: The owner declined your message.');
    expect(status).not.toContain('Last request');
    expect((await store.get(key))!.question).toBeNull();
  });

  it('says nothing of a question for 4 hours, then one sentence until it is answered (PAN-8481)', async () => {
    showsQuestions = false;
    questions = [{ toolId: 'q1', timestamp: new Date().toISOString(), questions: [question] }];
    await mirror.reconcileNow();
    const quiet = comments.get(1)!;
    await vi.advanceTimersByTimeAsync(QUESTION_OVERDUE_MS - 60_000);
    await mirror.reconcileNow();
    expect(comments.get(1)).toBe(quiet);
    expect(quiet).not.toMatch(/SQLite|answer|waits/);
    await vi.advanceTimersByTimeAsync(60_000);
    await mirror.reconcileNow();
    expect(comments.get(1)!.split('\n').filter((line) => !quiet.split('\n').includes(line))).toEqual([`- ${WAITS_FOR_OPERATOR}`]);
    questions = [];
    await mirror.reconcileNow();
    expect(comments.get(1)).toBe(quiet);
    expect([comments.size, (await store.get(key))!.question]).toEqual([1, null]);
  });

  it('keeps a question from before the update open for a reply (PAN-8481)', async () => {
    questions = [{ toolId: 'q1', timestamp: new Date().toISOString(), questions: [question] }];
    await mirror.reconcileNow();
    showsQuestions = false;
    await vi.advanceTimersByTimeAsync(QUESTION_OVERDUE_MS);
    await mirror.reconcileNow();
    expect(comments.get(2)).toContain('- Waiting for an answer to the question below.');
    expect(comments.get(2)).not.toContain(WAITS_FOR_OPERATOR);
    expect((await store.get(key))!.question).toMatchObject({ toolId: 'q1' });
  });

  it.each([
    ['starting', null], ['resuming', null], ['already_running', null], ['message_sent', null], ['answer_sent', null],
    ['message_saved', '- Last request (alice): the agent could not take the message now, so it is saved in the Overdeck dashboard.'],
    ['message_failed', '- Last request (alice): the message did not reach the agent. Open the Overdeck dashboard.'],
  ] as const)('shows the last request only when somebody has to know it: %s (PAN-8484)', async (note, line) => {
    await store.update(key, (run) => ({ ...run!, note, statusDirty: true }), Date.now());
    await mirror.reconcileNow();
    expect(comments.get(1)).toContain('**Overdeck** is working on WEB-42');
    expect(comments.get(1)!.split('\n').find((text) => text.includes('Last request')) ?? null).toBe(line);
  });

  it('shows the lines of the approval gate, and not the note of somebody who has one', async () => {
    const gateLines = [{ writer: 'alice', text: 'Declined. They wrote: "ask\n@bob"', at: 1 }];
    await store.update(key, (run) => ({ ...run!, state: 'refused', note: 'issue_closed', gateLines }), Date.now());
    await mirror.reconcileNow();
    expect(comments.get(1)).toContain('- alice: Declined. They wrote: "ask @\u200bbob"');
    expect(comments.get(1)).not.toContain('this issue is closed');
    await store.update(key, (run) => ({ ...run!, requestedBy: 'bob', statusDirty: true }), Date.now());
    await mirror.reconcileNow();
    expect(comments.get(1)).toContain('this issue is closed');
    expect(comments.get(1)).toContain('- alice: Declined.');
  });

  it('retries transient failures, pauses refusals until a change, and replaces a deleted status', async () => {
    create.mockRejectedValueOnce(new GitHubIssueApiError('create', 'transient', 502))
      .mockRejectedValueOnce(new GitHubIssueApiError('create', 'refused', 403));
    await mirror.reconcileNow();
    await mirror.reconcileNow();
    await mirror.reconcileNow();
    expect(create).toHaveBeenCalledTimes(2);
    await store.update(key, (run) => ({ ...run!, note: 'already_running' }), Date.now());
    await mirror.reconcileNow();
    comments.clear();
    state = 'in-review';
    edit.mockRejectedValueOnce(new GitHubIssueApiError('edit', 'not_found', 404));
    await mirror.reconcileNow();
    expect((await store.get(key))?.statusCommentId).toBeNull();
    await mirror.reconcileNow();
    expect(comments.get(1)).toContain('in review');
  });
});

describe('GitHub mirror on a bad link (PAN-7396)', () => {
  const offline = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) });
  afterEach(() => { resetBreakersForTests(); resetDataModeForTests(); });

  it('asks an unreachable GitHub once per pass, not once per run, and posts all when it is back', async () => {
    const first = (await store.get(key))!;
    for (const number of [43, 44]) {
      const other = { ...first, key: `9001:acme/web#${number}`, number, runId: `run-${number}` };
      await store.update(other.key, () => other, Date.now());
    }
    let sent = 0;
    let online = false;
    find.mockImplementation(async () => networkCall({ host: 'api.github.com' }, async () => {
      sent += 1;
      if (!online) throw offline();
      return null;
    }));
    await mirror.reconcileNow();
    expect(sent).toBe(1);
    // Each pass also reads files, so every pass is awaited instead of only advancing the clock.
    const pass = async () => { await vi.advanceTimersByTimeAsync(TICK_MS); await mirror.reconcileNow(); };
    const hour = Math.ceil(60 * 60_000 / TICK_MS);
    for (let i = 0; i < hour; i += 1) await pass();
    expect(sent).toBeGreaterThan(5);
    // One probe per wait of at most MAX_WAIT_MS less its jitter; without the stop it would be 3 per pass.
    expect(sent).toBeLessThanOrEqual(60);
    expect(create).not.toHaveBeenCalled();
    online = true;
    for (let i = 0; i < Math.ceil(MAX_WAIT_MS / TICK_MS) + 1; i += 1) await pass();
    expect(create).toHaveBeenCalledTimes(3);
  });

  it('posts a status in low-data mode', async () => {
    setDataModeState({ setting: 'auto', low: true, reason: 'iPhone hotspot' });
    find.mockImplementation(async () => networkCall({ host: 'api.github.com' }, async () => null));
    await mirror.reconcileNow();
    expect(create).toHaveBeenCalledTimes(1);
  });
});
