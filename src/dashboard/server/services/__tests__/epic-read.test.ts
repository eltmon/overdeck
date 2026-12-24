import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import type { DerivedIssueState, EpicPullRequest, EpicReadResponse, EpicTicket } from '@overdeck/contracts';

import { LinearApiError } from '../../../../lib/errors.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import { IssueNotFoundError, TrackerAuthError, type AnyTrackerError, type Issue, type IssueTracker } from '../../../../lib/tracker/interface.js';
import { createEpicReader, type EpicReadDeps, type EpicReadResult } from '../epic-read.js';

type TrackerType = 'jira' | 'linear' | 'github' | 'rally' | 'gitlab';

function issue(ref: string, over: Partial<Issue> = {}): Issue {
  return {
    id: ref, ref, title: `Title ${ref}`, description: '', state: 'open', labels: [], url: `https://tracker.test/${ref}`,
    tracker: 'jira', rawState: 'To Do', createdAt: '', updatedAt: '', ...over,
  };
}

function countingPr(number: number, over: Partial<EpicPullRequest> = {}): EpicPullRequest {
  return {
    url: `https://github.com/acme/web/pull/${number}`, repository: 'acme/web', number, title: `PR ${number}`, state: 'open', isDraft: false,
    headRef: 'feature/abc-2', adopted: false, checks: 'passing', review: 'none', mergeable: true, ...over,
  };
}

const project = (config: Partial<ProjectConfig>): ProjectConfig => ({ name: 'p', path: '/code/p', ...config });

/** A reader over one fake tracker; every read is a mock and nothing touches the disk or the network. */
function setup(type: TrackerType = 'jira', over: Partial<EpicReadDeps> = {}) {
  const getIssue = vi.fn((key: string): Effect.Effect<Issue, AnyTrackerError> => Effect.succeed(issue(key, { title: 'The epic' })));
  const getChildIssues = vi.fn((_key: string): Effect.Effect<Issue[], AnyTrackerError> => Effect.succeed([issue('ABC-2'), issue('ABC-3')]));
  const tracker = { name: type, getIssue, getChildIssues } as unknown as IssueTracker;
  const createTracker = vi.fn(() => tracker);
  const deps = {
    listProjects: async () => [
      { key: 'web', config: project({ issue_prefix: 'ABC' }) },
      { key: 'other', config: project({ issue_prefix: 'KNOWN' }) },
      { key: 'rally', config: project({ issue_prefixes: ['F', 'US'] }) },
    ],
    projectTracker: {
      resolveTrackerType: () => type,
      resolveGitHubIssue: () => ({ isGitHub: true as const, owner: 'acme', repo: 'web', prefix: 'ABC', number: 1 }),
      createTracker,
      createJiraTrackerForProject: createTracker as unknown as NonNullable<EpicReadDeps['projectTracker']['createJiraTrackerForProject']>,
    },
    gitHubRepos: () => [{ owner: 'Known', repo: 'Repo', prefix: 'KNOWN' }],
    loadStates: vi.fn<EpicReadDeps['loadStates']>(async () => new Map()),
    readCounting: vi.fn<EpicReadDeps['readCounting']>(async () => ({ pullRequests: [], incomplete: false, sources: [] })),
    ...over,
  } satisfies Partial<EpicReadDeps>;
  const { read } = createEpicReader(deps);
  return { read, getIssue, getChildIssues, createTracker, deps };
}

function epicOf(result: EpicReadResult): EpicReadResponse {
  if (!result.ok) throw new Error(`expected an epic, got ${result.status}: ${result.body.error}`);
  return result.epic;
}
const ticketsOf = (result: EpicReadResult) => epicOf(result).children as EpicTicket[];
const failing = (message: string) => Effect.fail(new LinearApiError({ operation: 'x', message }));
const derived = (key: string, over: Partial<DerivedIssueState>): [string, DerivedIssueState] => [key, { issueId: key, state: 'backlog', ...over }];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-24T10:00:00.000Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('createEpicReader: the epic and its tickets', () => {
  it('answers the epic, its tickets with their states, and the counts', async () => {
    const { read, getChildIssues, deps } = setup();
    getChildIssues.mockReturnValue(Effect.succeed([
      issue('ABC-2', { assignee: 'Ada', state: 'in_progress', rawState: 'In QA' }),
      issue('ABC-3', { state: 'closed', rawState: 'Done' }),
      issue('ABC-4', { state: 'closed', rawState: 'Won\'t do', canonicalState: 'canceled' }),
      issue('KNOWN-9'),
    ]));
    deps.readCounting.mockImplementation(async (key) => ({ pullRequests: key === 'ABC-2' ? [countingPr(8, { checks: 'failing' })] : [], incomplete: key === 'KNOWN-9', sources: [] }));

    const epic = epicOf(await read('abc-1'));

    expect(epic).toMatchObject({
      key: 'ABC-1', tracker: 'jira', title: 'The epic', trackerStatus: 'To Do', finished: false, childrenTruncated: false,
      counts: { total: 4, byState: { finished: 2, 'needs-you': 1, 'not-started': 1 } },
      foundCount: 0, readAt: '2026-12-24T10:00:00.000Z', stale: false,
    });
    expect(epic).not.toHaveProperty('staleReason');
    expect((epic.children as EpicTicket[]).map(({ key, projectKey, trackerStatus, assignee, state, stateText, pullRequestsIncomplete }) =>
      [key, projectKey, trackerStatus, assignee, state, stateText, pullRequestsIncomplete])).toEqual([
      ['ABC-2', 'web', 'In QA', 'Ada', 'needs-you', 'Checks failing', false],
      ['ABC-3', 'web', 'Done', null, 'finished', 'Finished', false],
      ['ABC-4', 'web', 'Won\'t do', null, 'finished', 'Closed', false],
      ['KNOWN-9', 'other', 'To Do', null, 'not-started', 'Not started', true],
    ]);
  });

  it('passes the tracker rows to the derived states, in one batch', async () => {
    const { read, getChildIssues, deps } = setup();
    getChildIssues.mockReturnValue(Effect.succeed([issue('ABC-2', { labels: ['epic'] }), issue('ABC-3', { state: 'closed', rawState: 'Done' })]));

    await read('ABC-1');

    expect(deps.loadStates).toHaveBeenCalledTimes(1);
    expect(deps.loadStates).toHaveBeenCalledWith(['ABC-2', 'ABC-3'], {
      'ABC-2': { open: true, labels: ['epic'], title: 'Title ABC-2', status: 'To Do' },
      'ABC-3': { open: false, labels: [], title: 'Title ABC-3', status: 'Done' },
    });
  });

  it('takes a live agent only from agentLive, never from a derived "working"', async () => {
    const { read, deps } = setup();
    deps.loadStates.mockResolvedValue(new Map([derived('ABC-2', { state: 'working' }), derived('ABC-3', { state: 'working', agentLive: true })]));

    expect(ticketsOf(await read('ABC-1')).map(({ agentLive, state, stateText }) => [agentLive, state, stateText])).toEqual([
      [false, 'not-started', 'Not started'],
      [true, 'in-progress', 'Agent working'],
    ]);
  });

  it('takes "ready" and attention from the derived state', async () => {
    const { read, deps } = setup();
    deps.loadStates.mockResolvedValue(new Map([derived('ABC-2', { state: 'ready' }), derived('ABC-3', { attention: 'awaiting-push' })]));
    deps.readCounting.mockImplementation(async (key) => ({ pullRequests: key === 'ABC-2' ? [countingPr(8)] : [], incomplete: false, sources: [] }));

    expect(ticketsOf(await read('ABC-1')).map((ticket) => ticket.stateText)).toEqual(['Ready to merge', 'Waiting for your push']);
  });

  it('keys GitHub children by the epic\'s prefix, a known project\'s prefix, or their repository', async () => {
    const { read, getChildIssues, deps } = setup('github');
    getChildIssues.mockReturnValue(Effect.succeed(['#12', 'known/repo#5', 'other/repo#7'].map((ref) => issue(ref, { rawState: undefined }))));

    const tickets = ticketsOf(await read('ABC-1'));

    expect(tickets.map(({ key, projectKey, trackerStatus }) => [key, projectKey, trackerStatus])).toEqual([
      ['ABC-12', 'web', 'Open'], ['KNOWN-5', 'other', 'Open'], ['other/repo#7', null, 'Open'],
    ]);
    expect(deps.readCounting.mock.calls.map(([key]) => key)).toEqual(['ABC-12', 'KNOWN-5']);
  });

  it('is unknown for a Jira ticket without a status name', async () => {
    const { read, getChildIssues } = setup();
    getChildIssues.mockReturnValue(Effect.succeed([issue('ABC-2', { rawState: '' })]));

    expect(ticketsOf(await read('ABC-1'))[0]).toMatchObject({ state: 'unknown', trackerStatus: null, stateText: 'Status unknown: Jira did not answer' });
  });

  it('shows at most 100 children and says when there may be more', async () => {
    const many = (count: number) => Effect.succeed(Array.from({ length: count }, (_, i) => issue(`ABC-${i + 2}`)));
    const read = async (type: TrackerType, count: number) => {
      const fake = setup(type);
      fake.getChildIssues.mockReturnValue(many(count));
      const epic = epicOf(await fake.read('ABC-1'));
      return [(epic.children as EpicTicket[]).length, epic.childrenTruncated];
    };

    expect(await read('linear', 101)).toEqual([100, true]);
    expect(await read('jira', 100)).toEqual([100, true]);
    expect(await read('linear', 100)).toEqual([100, false]);
    expect(await read('jira', 0)).toEqual([0, false]);
  });

  it('lists a repeated child once and never the epic itself', async () => {
    const { read, getChildIssues } = setup();
    getChildIssues.mockReturnValue(Effect.succeed([issue('ABC-2'), issue('ABC-1'), issue('ABC-2')]));

    expect(ticketsOf(await read('ABC-1')).map((ticket) => ticket.key)).toEqual(['ABC-2']);
  });

  it('answers "unsupported" for a GitLab-tracked project without asking a tracker', async () => {
    const { read, createTracker } = setup('gitlab');

    expect(epicOf(await read('ABC-1'))).toMatchObject({ tracker: 'gitlab', title: null, children: 'unsupported', counts: { total: 0 }, prSearch: { state: 'done', total: 0 } });
    expect(createTracker).not.toHaveBeenCalled();
  });

  it('reads a Rally key', async () => {
    const { read, getIssue, getChildIssues } = setup('rally');
    getChildIssues.mockReturnValue(Effect.succeed([issue('US7')]));

    expect(ticketsOf(await read('f29698')).map(({ key, projectKey }) => [key, projectKey])).toEqual([['US7', 'rally']]);
    expect(getIssue).toHaveBeenCalledWith('F29698');
  });

  it('answers the tickets when the derived states cannot be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { read } = setup('jira', { loadStates: async () => { throw new Error('no panes'); } });

    expect(ticketsOf(await read('ABC-1'))).toHaveLength(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no panes'));
    warn.mockRestore();
  });
});

describe('createEpicReader: errors', () => {
  it('answers 400 for a malformed key and 404 for a key no project owns', async () => {
    const { read, createTracker } = setup();

    expect(await read('not a key')).toEqual({ ok: false, status: 400, body: { error: 'Invalid ticket key' } });
    expect(await read('ZZZ-1')).toEqual({ ok: false, status: 404, body: { error: 'No registered project owns the prefix ZZZ' } });
    expect(createTracker).not.toHaveBeenCalled();
  });

  it('answers 404 for a ticket the tracker does not know, without a last good answer', async () => {
    const { read, getIssue } = setup();
    await read('ABC-1');
    getIssue.mockReturnValue(Effect.fail(new IssueNotFoundError({ id: 'ABC-1', tracker: 'jira' })));

    expect(await read('ABC-1', { refresh: true })).toEqual({ ok: false, status: 404, body: { error: 'Jira has no ticket ABC-1' } });
  });

  it('answers 502 with the redacted message, and the last good answer with current pull requests', async () => {
    const { read, getChildIssues, deps } = setup();
    await read('ABC-1');
    await vi.advanceTimersByTimeAsync(60_000);
    const token = ['ghp', 'a'.repeat(36)].join('_');
    getChildIssues.mockReturnValue(failing(`refused for ${token}`));
    deps.readCounting.mockResolvedValue({ pullRequests: [countingPr(8)], incomplete: false, sources: [] });

    const result = await read('ABC-1');

    if (result.ok) throw new Error('expected a failure');
    expect(result.status).toBe(502);
    expect(result.body.error).toContain('refused for');
    expect(result.body.error).not.toContain(token);
    expect(result.body.lastGood).toMatchObject({ stale: true, staleReason: result.body.error, readAt: '2026-12-24T10:00:00.000Z', title: 'The epic' });
    expect((result.body.lastGood!.children as EpicTicket[])[0]).toMatchObject({ trackerStatus: 'To Do', stateText: 'Pull request open' });
  });

  it('answers 502 without lastGood when there was no good read, sign-in errors included', async () => {
    const down = setup();
    down.getIssue.mockReturnValue(failing('Jira is down'));
    expect(await down.read('ABC-1')).toEqual({ ok: false, status: 502, body: { error: 'Jira is down' } });

    const signedOut = setup('linear');
    signedOut.createTracker.mockImplementation(() => { throw new TrackerAuthError({ tracker: 'linear', message: 'API key not found.' }); });
    expect(await signedOut.read('ABC-1')).toEqual({ ok: false, status: 502, body: { error: 'API key not found.' } });
  });

  it('answers 502 when the tracker does not answer in 30 seconds', async () => {
    const { read, getChildIssues } = setup();
    getChildIssues.mockReturnValue(Effect.never);

    const pending = read('ABC-1');
    await vi.advanceTimersByTimeAsync(30_000);

    expect(await pending).toEqual({ ok: false, status: 502, body: { error: 'Jira did not answer within 30 seconds' } });
  });

  it('tells a Linear outage from a missing ticket by the child read, because getIssue reports both as not found', async () => {
    const { read, getIssue, getChildIssues } = setup('linear');
    const notFound = Effect.fail(new IssueNotFoundError({ id: 'ABC-1', tracker: 'linear' }));
    getIssue.mockReturnValue(notFound);

    getChildIssues.mockReturnValue(failing('fetch failed'));
    expect(await read('ABC-1')).toEqual({ ok: false, status: 502, body: { error: 'fetch failed' } });
    getChildIssues.mockReturnValue(Effect.succeed([]));
    expect(await read('ABC-1', { refresh: true })).toMatchObject({ status: 502 });
    getChildIssues.mockReturnValue(notFound);
    expect(await read('ABC-1', { refresh: true })).toEqual({ ok: false, status: 404, body: { error: 'Linear has no ticket ABC-1' } });
  });

  it('names both causes for Rally, which cannot tell them apart', async () => {
    const { read, getIssue } = setup('rally');
    getIssue.mockReturnValue(Effect.fail(new IssueNotFoundError({ id: 'F1', tracker: 'rally' })));

    expect(await read('F1')).toEqual({ ok: false, status: 502, body: { error: 'Rally has no ticket F1, or it could not be reached' } });
  });
});

describe('createEpicReader: holds', () => {
  it('reads the tracker once for ten reads within 60 seconds, and again after that', async () => {
    const { read, getChildIssues } = setup();

    for (let i = 0; i < 10; i++) {
      await read('ABC-1');
      await vi.advanceTimersByTimeAsync(5_900);
    }
    expect(getChildIssues).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await read('ABC-1');
    expect(getChildIssues).toHaveBeenCalledTimes(2);
  });

  it('asks a failed tracker again only after 15 seconds, and at once with refresh', async () => {
    const { read, getChildIssues } = setup();
    getChildIssues.mockReturnValue(failing('down'));

    await read('ABC-1');
    await vi.advanceTimersByTimeAsync(14_000);
    await read('ABC-1');
    expect(getChildIssues).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await read('ABC-1');
    expect(getChildIssues).toHaveBeenCalledTimes(2);
    getChildIssues.mockReturnValue(Effect.succeed([issue('ABC-2')]));
    expect(ticketsOf(await read('ABC-1', { refresh: true }))).toHaveLength(1);
    expect(getChildIssues).toHaveBeenCalledTimes(3);
  });

  it('holds the states and counting pull requests for 15 seconds', async () => {
    const { read, deps } = setup();

    await read('ABC-1');
    await vi.advanceTimersByTimeAsync(14_000);
    await read('ABC-1');
    expect(deps.loadStates).toHaveBeenCalledTimes(1);
    expect(deps.readCounting).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    await read('ABC-1');
    expect(deps.loadStates).toHaveBeenCalledTimes(2);
    await read('ABC-1', { refresh: true });
    expect(deps.loadStates).toHaveBeenCalledTimes(3);
  });

  it('shares one flight between concurrent reads; a refresh follows a read that is not one', async () => {
    const { read, getChildIssues } = setup();

    await Promise.all([read('ABC-1'), read('abc-1'), read('ABC-1')]);
    expect(getChildIssues).toHaveBeenCalledTimes(1);
    await Promise.all([read('ABC-1'), read('ABC-1', { refresh: true }), read('ABC-1', { refresh: true })]);
    expect(getChildIssues).toHaveBeenCalledTimes(2);
  });

  it('keeps 50 epics and drops the least recently used first', async () => {
    const { read, getIssue } = setup();
    const readsOf = (key: string) => getIssue.mock.calls.filter(([asked]) => asked === key).length;

    for (let i = 1; i <= 50; i++) await read(`ABC-${i}`);
    await read('ABC-1');
    await read('ABC-51');
    await read('ABC-1');
    await read('ABC-2');

    expect(readsOf('ABC-1')).toBe(1);
    expect(readsOf('ABC-2')).toBe(2);
  });
});
