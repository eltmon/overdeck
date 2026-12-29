import { seedSharedPrefix } from '../../../../../tests/helpers/shared-prefix.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import type { DerivedIssueState, EpicPullRequest, EpicReadResponse, EpicTicket } from '@overdeck/contracts';

import { LinearApiError } from '../../../../lib/errors.js';
import type { StoredEpicItem } from '../../../../lib/overdeck/epic-items.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import { findTicketWorkForKeys, type TicketKeysSourceWork, type TicketPrMatch, type TicketWorkSource } from '../../../../lib/tickets/ticket-work-search.js';
import { IssueNotFoundError, TrackerAuthError, type AnyTrackerError, type Issue, type IssueTracker } from '../../../../lib/tracker/interface.js';
import { _resetFinishedEpicsForTests, finishedEpicKeys } from '../epic-finished.js';
import { currentNetworkLane } from '../../../../lib/network/network-call.js';
import { resetDataModeForTests, setDataModeState } from '../../../../lib/network/data-mode.js';
import type { PolledIssue } from '../polled-issues.js';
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
    polledIssues: () => new Map(),
    gitHubRepos: () => [{ owner: 'Known', repo: 'Repo', prefix: 'KNOWN' }],
    loadStates: vi.fn<EpicReadDeps['loadStates']>(async () => new Map()),
    readCounting: vi.fn<EpicReadDeps['readCounting']>(async () => ({ pullRequests: [], incomplete: false, sources: [] })),
    buildSources: vi.fn<EpicReadDeps['buildSources']>(async () => []),
    findWork: vi.fn<EpicReadDeps['findWork']>(async () => []),
    isOwnSearchResult: vi.fn<EpicReadDeps['isOwnSearchResult']>(async () => false),
    listAnswers: vi.fn<EpicReadDeps['listAnswers']>(() => []),
    listEpicItems: vi.fn<EpicReadDeps['listEpicItems']>(() => []),
    listKept: vi.fn<EpicReadDeps['listKept']>(() => []),
    deployProofs: { peek: vi.fn(() => 'not-deployed' as const) },
    ticketNamedBy: vi.fn<EpicReadDeps['ticketNamedBy']>(() => null),
    readConfirmed: vi.fn<EpicReadDeps['readConfirmed']>(async (ref) => countingPr(ref.number)),
    ...over,
  } satisfies Partial<EpicReadDeps>;
  const { read, list, candidates } = createEpicReader(deps);
  return { read, list, candidates, getIssue, getChildIssues, createTracker, deps };
}

function epicOf(result: EpicReadResult): EpicReadResponse {
  if (!result.ok) throw new Error(`expected an epic, got ${result.status}: ${result.body.error}`);
  return result.epic;
}
const ticketsOf = (result: EpicReadResult) => epicOf(result).children as EpicTicket[];
const ref = (number: number) => `github.com/acme/web#${number}`;
const stored = (over: Partial<NonNullable<StoredEpicItem['snapshot']>> = {}): NonNullable<StoredEpicItem['snapshot']> => ({
  state: 'open', isDraft: false, title: 'Loose work', headBranch: 'loose', baseBranch: 'main', reviewState: 'none', checks: 'green', mergeable: true,
  additions: null, deletions: null, changedFiles: null, author: 'ada', updatedAt: null, mergedAt: null, closedAt: null, syncedAt: '', ...over,
});
let itemId = 0;
/** One row of ABC-1 in `epic_items`. */
const item = (kind: StoredEpicItem['kind'], subject: string, over: Partial<StoredEpicItem> = {}): StoredEpicItem => ({
  id: ++itemId, epicKey: 'ABC-1', kind, subject, target: null, until: null, confirmedAt: null, createdAt: '', mergeCommit: null, snapshot: null, ...over,
});
/** The operator's answer for ABC-2 and one pull request. */
const answer = (kind: 'confirmed' | 'not-this-ticket', number: number, over: Partial<StoredEpicItem> = {}): StoredEpicItem => ({
  id: 70 + number, epicKey: 'ABC-90', kind, subject: 'ABC-2', target: `github.com/acme/web#${number}`, until: null, confirmedAt: null,
  createdAt: '', mergeCommit: null, snapshot: null, ...over,
});
const failing = (message: string) => Effect.fail(new LinearApiError({ operation: 'x', message }));
const derived = (key: string, over: Partial<DerivedIssueState>): [string, DerivedIssueState] => [key, { issueId: key, state: 'backlog', ...over }];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-24T10:00:00.000Z'));
});
afterEach(() => {
  _resetFinishedEpicsForTests();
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
      ['ABC-2', 'web', 'In QA', 'Ada', 'needs-you', 'In review, a test failed', false],
      ['ABC-3', 'web', 'Done', null, 'finished', 'Closed', false],
      ['ABC-4', 'web', 'Won\'t do', null, 'finished', 'Closed', false],
      ['KNOWN-9', 'other', 'To Do', null, 'not-started', 'Not started', true],
    ]);
  });

  it('answers for an epic of a shared prefix, with the home of each child (PAN-7807)', async () => {
    const keys = ['monolith', 'shared-lib', 'analytics', 'assistant'];
    const cleanup = seedSharedPrefix({}, { 'ACME-3': 'monolith', 'ACME-6': 'shared-lib', 'ACME-8': 'analytics', 'ACME-9': 'assistant' });
    try {
      const { read, getChildIssues } = setup('jira', {
        listProjects: async () => keys.map((key) => ({ key, config: project({ name: key, path: `/nowhere/${key}`, issue_prefix: 'ACME', tracker: 'jira' }) })),
      });
      getChildIssues.mockReturnValue(Effect.succeed(['ACME-3', 'ACME-6', 'ACME-8', 'ACME-9', 'ACME-11'].map((key) => issue(key))));
      expect(ticketsOf(await read('ACME-10')).map(({ key, projectKey }) => [key, projectKey])).toEqual([
        ['ACME-3', 'monolith'], ['ACME-6', 'shared-lib'], ['ACME-8', 'analytics'], ['ACME-9', 'assistant'], ['ACME-11', null],
      ]);
    } finally {
      cleanup();
    }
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
      [true, 'in-progress', 'Building'],
    ]);
  });

  it('takes "ready" and attention from the derived state', async () => {
    const { read, deps } = setup();
    deps.loadStates.mockResolvedValue(new Map([derived('ABC-2', { state: 'ready' }), derived('ABC-3', { attention: 'awaiting-push' })]));
    deps.readCounting.mockImplementation(async (key) => ({ pullRequests: key === 'ABC-2' ? [countingPr(8)] : [], incomplete: false, sources: [] }));

    expect(ticketsOf(await read('ABC-1')).map((ticket) => ticket.stateText)).toEqual(['Approved, waits for the merge', 'Ready, waiting for your push']);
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

describe('createEpicReader: what the operator stored', () => {
  const waitFor = (from: number, to: number, state: 'open' | 'closed' | 'merged', until: 'merged' | 'deployed' = 'merged') =>
    item('wait', ref(from), { target: ref(to), until, snapshot: stored({ state, title: 'The first one' }) });

  it('blocks a ticket while its open pull request waits for one that is not merged', async () => {
    const { read, deps } = setup();
    deps.readCounting.mockImplementation(async (key) => ({ pullRequests: key === 'ABC-2' ? [countingPr(8)] : [countingPr(9)], incomplete: false, sources: [] }));

    for (const [state, statusText, expected] of [['open', 'Still open', 'blocked'], ['closed', 'Closed without merging', 'blocked'], ['merged', 'Merged', 'in-progress']] as const) {
      const wait = waitFor(8, 9, state);
      deps.listEpicItems.mockReturnValue([wait]);
      const epic = epicOf(await read('ABC-1'));
      const [first, second] = epic.children as EpicTicket[];
      expect(first!.state).toBe(expected);
      expect(first!.pullRequests[0]!.waits).toEqual([expect.objectContaining({
        id: wait.id, waitingUrl: 'https://github.com/acme/web/pull/8', ticket: 'ABC-3', until: 'merged', done: state === 'merged', statusText,
      })]);
      expect(second!.pullRequests[0]!.waits).toEqual([]);
      expect(epic.signal).toEqual(expected === 'blocked' ? { name: 'blocked', count: 1 } : { name: 'in-progress', count: 0 });
    }
  });

  it('says that a pull request is ready to merge also while it waits', async () => {
    const { read, deps } = setup();
    deps.readCounting.mockImplementation(async (key) => ({ pullRequests: key === 'ABC-2' ? [countingPr(8, { review: 'approved' })] : [], incomplete: false, sources: [] }));
    deps.listEpicItems.mockReturnValue([waitFor(8, 9, 'open')]);
    expect(ticketsOf(await read('ABC-1'))[0]).toMatchObject({ state: 'blocked', pullRequests: [{ number: 8, ready: true }] });
  });

  it('says that a pull request is ready to merge when only the merge gate approved it, never with failing checks', async () => {
    const { read, deps } = setup();
    deps.loadStates.mockResolvedValue(new Map([derived('ABC-2', { state: 'ready' })]));
    deps.readCounting.mockImplementation(async (key) => ({
      pullRequests: key === 'ABC-2' ? [countingPr(8), countingPr(7, { checks: 'failing' })] : [countingPr(9)], incomplete: false, sources: [],
    }));
    const [gated, other] = ticketsOf(await read('ABC-1'));
    expect(gated!.pullRequests.map((pr) => [pr.number, pr.ready])).toEqual([[8, true], [7, undefined]]);
    expect(gated!.pullRequests[1]).not.toHaveProperty('ready');
    expect(other!.pullRequests[0]).not.toHaveProperty('ready');
  });

  it('asks the deploy proof for a wait until deployed, and names a ticket of another epic', async () => {
    const { read, deps } = setup();
    deps.readCounting.mockResolvedValue({ pullRequests: [countingPr(8)], incomplete: false, sources: [] });
    deps.listEpicItems.mockReturnValue([waitFor(8, 30, 'merged', 'deployed')]);
    deps.ticketNamedBy.mockReturnValue('KNOWN-4');
    expect(ticketsOf(await read('ABC-1'))[0]).toMatchObject({ state: 'blocked', pullRequests: [{ waits: [{ status: 'not-deployed', ticket: 'KNOWN-4' }] }] });
  });

  it('keeps optional and replaced tickets in the list and leaves them out of what is needed', async () => {
    const { read, getChildIssues, deps } = setup();
    getChildIssues.mockReturnValue(Effect.succeed([issue('ABC-2'), issue('ABC-3'), issue('ABC-4', { state: 'closed', rawState: 'Done' }), issue('ABC-5', { state: 'closed', rawState: 'Done' })]));
    const [optional, replaced] = [item('optional', 'ABC-2'), item('replaced', 'ABC-3', { target: 'ABC-7' })];
    deps.listEpicItems.mockReturnValue([item('kept', 'ABC-1', { id: 900 }), optional, replaced]);

    const epic = epicOf(await read('ABC-1'));

    expect((epic.children as EpicTicket[]).map((ticket) => [ticket.key, ticket.stateText, ticket.optional, ticket.replaced])).toEqual([
      ['ABC-2', 'Not started', { id: optional.id }, null],
      ['ABC-3', 'Replaced by ABC-7', null, { id: replaced.id, by: 'ABC-7' }],
      ['ABC-4', 'Closed', null, null],
      ['ABC-5', 'Closed', null, null],
    ]);
    expect(epic).toMatchObject({ counts: { total: 4 }, needed: { total: 2 }, signal: { name: 'work-finished' }, kept: { id: 900 }, attached: [] });
  });

  it('counts an attached pull request under the tickets its title or branch names, else lists it as loose', async () => {
    const { read, deps } = setup();
    const named = item('pull-request', ref(20), { snapshot: stored({ title: 'Fix abc-2', headBranch: 'also/ABC-3', checks: 'red' }) });
    const loose = item('pull-request', ref(21), { snapshot: stored({ reviewState: 'approved' }) });
    const unread = item('pull-request', ref(22));
    deps.listEpicItems.mockReturnValue([named, loose, unread, waitFor(21, 9, 'merged')]);

    const epic = epicOf(await read('ABC-1'));

    expect((epic.children as EpicTicket[]).map((ticket) => [ticket.stateText, ticket.pullRequests.map((pr) => [pr.number, pr.itemId, pr.checks])])).toEqual([
      ['In review, a test failed', [[20, named.id, 'failing']]], ['In review, a test failed', [[20, named.id, 'failing']]],
    ]);
    expect(epic.attached).toEqual([
      expect.objectContaining({ id: loose.id, author: 'ada', state: 'needs-you', stateText: 'Approved, waits for the merge', pullRequest: expect.objectContaining({ number: 21, itemId: loose.id, ready: true, waits: [expect.objectContaining({ done: true })] }) }),
      expect.objectContaining({ id: unread.id, author: null, state: 'unknown', stateText: 'Could not be read' }),
    ]);
    expect(epic.signal).toEqual({ name: 'needs-you', count: 3 });
  });

  it('never says that a stale attached pull request is ready to merge', async () => {
    const { read, deps } = setup();
    deps.listEpicItems.mockReturnValue([item('pull-request', ref(21), { snapshot: stored({ reviewState: 'approved', stale: true }) })]);
    expect(epicOf(await read('ABC-1')).attached[0]).toMatchObject({
      state: 'in-progress', stateText: 'In review', pullRequest: { state: 'open', stale: true, checks: 'unknown', review: 'unknown', mergeable: null },
    });
  });

  it('lets the operator answer about an attached pull request that names a ticket, not about a loose one', async () => {
    const { read, candidates, deps } = setup();
    deps.listEpicItems.mockReturnValue([
      item('pull-request', ref(20), { snapshot: stored({ title: 'Fix abc-2' }) }), item('pull-request', ref(21), { snapshot: stored() }),
    ]);
    await read('ABC-1');
    expect([...candidates('ABC-1')!.pairs]).toEqual([
      ['ABC-2 github.com/acme/web#20', expect.objectContaining({ number: 20, title: 'Fix abc-2', state: 'open', headRef: 'loose' })],
    ]);
  });

  it('lists an attached pull request as loose when the operator refused it for the only ticket it names', async () => {
    const { read, deps } = setup();
    deps.listEpicItems.mockReturnValue([item('pull-request', ref(20), { snapshot: stored({ title: 'ABC-2' }) })]);
    deps.listAnswers.mockReturnValue([answer('not-this-ticket', 20)]);
    const epic = epicOf(await read('ABC-1'));
    expect((epic.children as EpicTicket[])[0]).toMatchObject({ pullRequests: [], leftOut: [{ number: 20 }] });
    expect(epic.attached.map((entry) => entry.pullRequest.number)).toEqual([20]);
  });

  it('never says that the checks of an attached open merge request pass', async () => {
    const { read, deps } = setup();
    deps.listEpicItems.mockReturnValue([item('pull-request', 'gitlab.com/acme/api!7', { snapshot: stored({ reviewState: 'approved' }) })]);
    expect(epicOf(await read('ABC-1')).attached[0]).toMatchObject({ state: 'in-progress', stateText: 'In review', pullRequest: { checks: 'unknown' } });
  });

  it('shows what is attached to an epic whose tickets it cannot read', async () => {
    const { read, deps } = setup('gitlab');
    deps.listEpicItems.mockReturnValue([item('kept', 'ABC-1', { id: 900 }), item('pull-request', ref(20), { snapshot: stored({ checks: 'red' }) })]);
    expect(epicOf(await read('ABC-1'))).toMatchObject({
      children: 'unsupported', kept: { id: 900 }, attached: [{ stateText: 'In review, a test failed' }], needed: { total: 0 }, signal: { name: 'needs-you', count: 1 },
    });
  });

  it('notes whether the tracker calls the epic finished', async () => {
    const { read, getIssue } = setup();
    getIssue.mockReturnValue(Effect.succeed(issue('ABC-1', { state: 'closed', rawState: 'Done' })));
    expect(epicOf(await read('ABC-1')).signal.name).toBe('finished');
    expect([...finishedEpicKeys()]).toEqual(['ABC-1']);
    getIssue.mockReturnValue(Effect.succeed(issue('ABC-1')));
    await read('ABC-1', { refresh: true });
    expect([...finishedEpicKeys()]).toEqual([]);
  });
});

describe('createEpicReader: the list of kept epics', () => {
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const kept = (epicKey: string, id: number) => item('kept', epicKey, { epicKey, id });
  const MINUTE = 60_000;

  it('answers at once with the waits and no facts, starts one read without a search, and then has the facts', async () => {
    const { list, getIssue, deps } = setup();
    deps.listKept.mockReturnValue([kept('ABC-1', 900)]);
    deps.readCounting.mockImplementation(async (key) => ({ pullRequests: key === 'ABC-3' ? [countingPr(9)] : [], incomplete: false, sources: [] }));
    deps.listEpicItems.mockReturnValue([item('wait', ref(8), { target: ref(9), until: 'merged', snapshot: stored() })]);

    const [first] = list().epics;
    expect(first).toMatchObject({ key: 'ABC-1', id: 900, title: null, counts: null, ticketKeys: null, signal: null, readAt: null, waits: [{ statusText: 'Still open', ticket: null }] });
    list();
    await settle();

    expect(list().epics[0]).toMatchObject({
      title: 'The epic', tracker: 'jira', finished: false, counts: { total: 2 }, needed: { total: 2 }, signal: { name: 'in-progress' },
      ticketKeys: ['ABC-2', 'ABC-3'], readAt: '2026-12-24T10:00:00.000Z', waits: [{ ticket: 'ABC-3' }],
    });
    expect(getIssue).toHaveBeenCalledTimes(1);
    expect(deps.buildSources).not.toHaveBeenCalled();
  });

  it('reads again after 15 minutes, and after a failure only after 60 seconds, with the last facts meanwhile', async () => {
    const { list, getIssue, deps } = setup();
    deps.listKept.mockReturnValue([kept('ABC-1', 900)]);
    const readsAfter = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      list();
      await settle();
      return getIssue.mock.calls.length;
    };
    expect(await readsAfter(0)).toBe(1);
    expect(await readsAfter(15 * MINUTE - 1)).toBe(1);
    getIssue.mockReturnValueOnce(failing('down'));
    expect(await readsAfter(1)).toBe(2);
    expect(await readsAfter(MINUTE - 1)).toBe(2);
    expect(list().epics[0]).toMatchObject({ title: 'The epic', readAt: '2026-12-24T10:00:00.000Z' });
    expect(await readsAfter(1)).toBe(3);
    expect(list().epics[0]!.readAt).toBe('2026-12-24T10:16:00.000Z');
    expect(await readsAfter(MINUTE)).toBe(3);
  });

  it('waits 60 seconds also for a key that no project owns, and forgets an epic that is no longer kept', async () => {
    const { list, read, deps } = setup();
    const listProjects = vi.spyOn(deps, 'listProjects');
    const other = createEpicReader({ ...deps, listProjects });
    deps.listKept.mockReturnValue([kept('NONE-1', 901)]);
    for (let i = 0; i < 3; i += 1) { other.list(); await settle(); }
    expect(listProjects).toHaveBeenCalledTimes(1);
    expect(other.list().epics[0]).toMatchObject({ key: 'NONE-1', title: null });

    await read('ABC-1');
    deps.listKept.mockReturnValue([kept('ABC-1', 900)]);
    expect(list().epics[0]!.title).toBe('The epic');
    deps.listKept.mockReturnValue([]);
    expect(list()).toEqual({ epics: [] });
    deps.listKept.mockReturnValue([kept('ABC-1', 902)]);
    expect(list().epics[0]).toMatchObject({ id: 902, title: null });
  });

  it('reads two epics at a time', async () => {
    const { list, getIssue, deps } = setup();
    getIssue.mockImplementation((key) => Effect.succeed(issue(key)).pipe(Effect.delay('1 second')));
    deps.listKept.mockReturnValue(['ABC-1', 'ABC-20', 'ABC-30'].map((key, index) => kept(key, index)));
    list();
    await settle();
    expect(getIssue).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getIssue).toHaveBeenCalledTimes(3);
  });

  it('a page read during a background read starts the search itself', async () => {
    const { list, read, getIssue, deps } = setup();
    getIssue.mockImplementation((key) => Effect.succeed(issue(key)).pipe(Effect.delay('1 second')));
    deps.listKept.mockReturnValue([kept('ABC-1', 900)]);
    list();
    await settle();
    const page = read('ABC-1');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(epicOf(await page).key).toBe('ABC-1');
    expect(getIssue).toHaveBeenCalledTimes(1);
    expect(deps.buildSources).toHaveBeenCalledTimes(1);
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
    expect((result.body.lastGood!.children as EpicTicket[])[0]).toMatchObject({ trackerStatus: 'To Do', stateText: 'In review' });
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

  it.each(['linear', 'rally'] as const)('%s: a missing ticket is 404, an outage is not', async (type) => {
    const { read, getIssue } = setup(type);
    getIssue.mockReturnValue(Effect.fail(new IssueNotFoundError({ id: 'ABC-1', tracker: type })));
    expect(await read('ABC-1')).toMatchObject({ status: 404, body: { error: `${type === 'linear' ? 'Linear' : 'Rally'} has no ticket ABC-1` } });
    getIssue.mockReturnValue(failing('fetch failed'));
    expect(await read('ABC-1', { refresh: true })).toEqual({ ok: false, status: 502, body: { error: 'fetch failed' } });
  });
});

describe('createEpicReader: holds', () => {
  /** The epic page: it asks again 30 s after each answer. */
  const openFor = async (read: ReturnType<typeof setup>['read'], minutes: number) => {
    for (let i = 0; i < minutes * 2; i += 1) {
      await read('ABC-1');
      await vi.advanceTimersByTimeAsync(30_000);
    }
  };

  it('reads the tracker when the page opens, and an open page only every 15 minutes', async () => {
    const { read, getIssue, getChildIssues } = setup();
    await openFor(read, 15);
    expect(getChildIssues).toHaveBeenCalledTimes(1);
    await openFor(read, 45);
    expect(getChildIssues).toHaveBeenCalledTimes(4);
    expect(getIssue).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(60_000);
    await read('ABC-1');
    expect(getChildIssues).toHaveBeenCalledTimes(5);
  });

  it('follows a ticket from the polled issues without asking the tracker, and never from an older row', async () => {
    const rows = new Map<string, PolledIssue>();
    const { read, getChildIssues, deps } = setup('jira', { polledIssues: () => rows });
    const at = '2026-12-24T09:00:00.000Z';
    getChildIssues.mockReturnValue(Effect.succeed([issue('ABC-2', { updatedAt: at }), issue('ABC-3', { updatedAt: at })]));
    const done = { title: 'Renamed', state: 'closed', canonicalState: 'done', rawState: 'Done', labels: [], assignee: 'Ada' } as const;
    rows.set('ABC-3', { ...done, labels: [], updatedAt: '2026-12-24T08:00:00.000Z' });
    await read('ABC-1');
    rows.set('ABC-2', { ...done, labels: [], updatedAt: '2026-12-24T10:00:10.000Z' });
    const [second, third] = ticketsOf(await read('ABC-1'));
    expect(second).toMatchObject({ title: 'Renamed', trackerStatus: 'Done', assignee: 'Ada' });
    expect(third).toMatchObject({ title: 'Title ABC-3', trackerStatus: 'To Do' });
    expect(getChildIssues).toHaveBeenCalledTimes(1);
    expect(deps.loadStates).toHaveBeenCalledTimes(2);
  });

  it('low-data mode: an open page keeps its answer, follows the poller, and catches up afterwards', async () => {
    const rows = new Map<string, PolledIssue>();
    const { read, getChildIssues } = setup('linear', { polledIssues: () => rows });
    getChildIssues.mockReturnValue(Effect.succeed([issue('ABC-2', { updatedAt: '2026-12-24T09:00:00.000Z' })]));
    try {
      await read('ABC-1');
      setDataModeState({ setting: 'auto', low: true, reason: 'iPhone hotspot' });
      rows.set('ABC-2', { title: 'Renamed', state: 'closed', canonicalState: 'canceled', rawState: 'Canceled', labels: [], updatedAt: '2026-12-24T10:00:10.000Z' });
      await vi.advanceTimersByTimeAsync(30_000);
      await openFor(read, 60);
      const result = await read('ABC-1');
      expect(epicOf(result)).toMatchObject({ stale: false });
      expect(ticketsOf(result)[0]).toMatchObject({ title: 'Renamed', trackerStatus: 'Canceled' });
      expect(getChildIssues).toHaveBeenCalledTimes(1);
      setDataModeState({ setting: 'auto', low: false, reason: null });
      await vi.advanceTimersByTimeAsync(30_000);
      await openFor(read, 5);
      expect(getChildIssues).toHaveBeenCalledTimes(2);
    } finally {
      resetDataModeForTests();
    }
  });

  it('asks the tracker once when the poller sees a change of the epic itself, in the background', async () => {
    const rows = new Map<string, PolledIssue>();
    const lanes: string[] = [];
    const { read, getIssue, getChildIssues } = setup('github', { polledIssues: () => rows });
    let updatedAt = '2026-12-24T09:00:00.000Z';
    getIssue.mockImplementation((key) => { lanes.push(currentNetworkLane()); return Effect.succeed(issue(key, { updatedAt })); });
    const row = (at: string, subIssues: number): PolledIssue => ({ title: 'Epic', state: 'open', canonicalState: 'todo', labels: [], updatedAt: at, subIssues });
    rows.set('ABC-1', row(updatedAt, 2));
    await openFor(read, 2);
    expect(getChildIssues).toHaveBeenCalledTimes(1);
    updatedAt = '2026-12-24T10:01:00.000Z';
    rows.set('ABC-1', row(updatedAt, 2));
    await openFor(read, 2);
    expect(getChildIssues).toHaveBeenCalledTimes(2);
    // GitHub's count of sub-issues can move without the epic's own time.
    rows.set('ABC-1', row(updatedAt, 3));
    await openFor(read, 2);
    expect(getChildIssues).toHaveBeenCalledTimes(3);
    await read('ABC-1', { refresh: true });
    expect(lanes).toEqual(['foreground', 'background', 'background', 'foreground']);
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

describe('createEpicReader: the key search', () => {
  const source = (name: string) => ({ projectKey: name, repoKey: name, forge: 'github', repository: `acme/${name}`, repoPath: `/code/${name}` }) as TicketWorkSource;
  const match = (number: number, over: Partial<TicketPrMatch> = {}): TicketPrMatch => ({
    number, url: `https://github.com/acme/web/pull/${number}`, title: `PR ${number}`, state: 'open', headRef: `branch-${number}`, headSha: 's',
    baseRef: 'main', isCrossRepository: false, author: null, matchedBy: ['title'], ...over,
  });
  const work = (name: string, prs: Record<string, TicketPrMatch[]>, over: Partial<TicketKeysSourceWork> = {}): TicketKeysSourceWork => ({
    projectKey: name, repoKey: name, forge: 'github', repository: `acme/${name}`, repoPath: `/code/${name}`,
    prsByKey: new Map(Object.entries(prs)), unsearchedKeys: [], ...over,
  });
  /** A search whose sources finish only when the test says so. */
  function heldSearch(reader: ReturnType<typeof setup>, ...names: string[]) {
    reader.deps.buildSources.mockResolvedValue(names.map(source));
    const calls: Array<{ keys: readonly string[]; finish: (work: TicketKeysSourceWork) => void; end: () => Promise<void>; fail: (error: Error) => Promise<void> }> = [];
    reader.deps.findWork.mockImplementation((keys, { onProgress }) => new Promise((resolve, reject) => {
      let done = 0;
      onProgress?.({ done, total: names.length });
      calls.push({
        keys,
        finish: (latest) => onProgress?.({ done: ++done, total: names.length, latest }),
        end: async () => { resolve([]); await vi.advanceTimersByTimeAsync(0); },
        fail: async (error) => { reject(error); await vi.advanceTimersByTimeAsync(0); },
      });
    }));
    return calls;
  }
  const refresh = { refresh: true };

  it('answers at once while a search runs, shows finds as sources finish, and starts one search for concurrent reads', async () => {
    const reader = setup();
    const calls = heldSearch(reader, 'web', 'api');

    const [first] = await Promise.all([reader.read('ABC-1'), reader.read('ABC-1')]);
    expect(epicOf(first)).toMatchObject({ foundCount: 0, prSearch: { state: 'running', done: 0, total: 2 } });
    calls[0]!.finish(work('web', { 'ABC-2': [match(5)] }));
    expect(epicOf(await reader.read('ABC-1'))).toMatchObject({ foundCount: 1, prSearch: { state: 'running', done: 1, total: 2 } });
    await reader.read('ABC-1', refresh);
    expect(calls).toHaveLength(1);

    calls[0]!.finish(work('api', {}));
    await calls[0]!.end();
    expect(epicOf(await reader.read('ABC-1')).prSearch).toEqual({ state: 'done', done: 2, total: 2, errors: [], unsupportedKeys: [] });
    expect(calls).toHaveLength(1);
  });

  it('a found pull request changes no state and no count', async () => {
    const reader = setup();
    const calls = heldSearch(reader, 'web');
    const before = epicOf(await reader.read('ABC-1'));
    calls[0]!.finish(work('web', {
      'ABC-2': [match(5, { author: 'ada' }), match(6, { state: 'merged' })],
      'ABC-3': [match(7, { state: 'closed', matchedBy: ['branch', 'body'] })],
    }));

    const after = epicOf(await reader.read('ABC-1'));

    expect(after.foundCount).toBe(3);
    expect(after.counts).toEqual(before.counts);
    expect((after.children as EpicTicket[]).map(({ state, stateText }) => [state, stateText])).toEqual(
      (before.children as EpicTicket[]).map(({ state, stateText }) => [state, stateText]));
    expect((after.children as EpicTicket[])[1]!.found).toEqual([{
      url: 'https://github.com/acme/web/pull/7', repository: 'acme/web', number: 7, title: 'PR 7', state: 'closed', headRef: 'branch-7', author: null,
      matchedBy: ['branch', 'body'], confirmed: false,
    }]);
    expect((after.children as EpicTicket[])[0]!.found.map((pr) => [pr.number, pr.author])).toEqual([[5, 'ada'], [6, null]]);
  });

  it('puts each pull request of a ticket into exactly one list', async () => {
    const reader = setup();
    const adopted = countingPr(40, { adopted: true, headRef: 'their-branch' });
    const own = { forge: 'github' as const, repoPath: '/code/web', branch: 'feature/abc-2' };
    reader.deps.readCounting.mockImplementation(async (key) => (key === 'ABC-2'
      ? { pullRequests: [adopted], incomplete: false, sources: [own] }
      : { pullRequests: [], incomplete: false, sources: [] }));
    reader.deps.isOwnSearchResult.mockImplementation(async (_work, pr, sources) => sources.includes(own) && pr.headRef === own.branch);
    const calls = heldSearch(reader, 'web');
    await reader.read('ABC-1');
    calls[0]!.finish(work('web', { 'ABC-2': [
      match(40, { url: `${adopted.url}/`, headRef: 'their-branch', matchedBy: ['branch', 'title'] }),
      match(41, { headRef: 'feature/abc-2', state: 'open', matchedBy: ['branch'] }),
      match(42, { headRef: 'spike/ABC-2-try', matchedBy: ['branch'] }),
      match(43, { matchedBy: ['body', 'commit'] }),
    ] }));

    const [ticket] = ticketsOf(await reader.read('ABC-1'));

    expect(ticket!.pullRequests.map(({ number, checks }) => [number, checks])).toEqual([[41, 'unknown'], [40, 'passing']]);
    expect(ticket!.found.map((pr) => pr.number)).toEqual([42]);
    expect(ticket!.mentions).toEqual([expect.objectContaining({ number: 43, matchedBy: ['body', 'commit'] })]);
    expect(ticket!.mentions[0]).not.toHaveProperty('confirmed');
  });

  it('searches again after 10 minutes and for a new child, and shows the previous finds meanwhile', async () => {
    const reader = setup();
    const calls = heldSearch(reader, 'web');
    await reader.read('ABC-1');
    calls[0]!.finish(work('web', { 'ABC-2': [match(5)], 'ABC-3': [] }));
    await calls[0]!.end();

    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
    await reader.read('ABC-1');
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(epicOf(await reader.read('ABC-1'))).toMatchObject({ foundCount: 1, prSearch: { state: 'running', done: 0, total: 1 } });
    expect(calls).toHaveLength(2);
    calls[1]!.finish(work('web', { 'ABC-2': [], 'ABC-3': [] }));
    await calls[1]!.end();
    expect(epicOf(await reader.read('ABC-1')).foundCount).toBe(0);

    reader.getChildIssues.mockReturnValue(Effect.succeed([issue('ABC-2'), issue('ABC-9')]));
    await vi.advanceTimersByTimeAsync(60_000);
    await reader.read('ABC-1');
    expect(calls.map((call) => call.keys)).toEqual([['ABC-2', 'ABC-3'], ['ABC-2', 'ABC-3'], ['ABC-2', 'ABC-9']]);
  });

  it('a key that no source reached starts no search, keeps its finds, and comes first in the next one', async () => {
    const reader = setup();
    const calls = heldSearch(reader, 'web');
    await reader.read('ABC-1');
    calls[0]!.finish(work('web', { 'ABC-2': [match(5)], 'ABC-3': [match(6)] }));
    await calls[0]!.end();
    await reader.read('ABC-1', refresh);
    calls[1]!.finish(work('web', { 'ABC-2': [], 'ABC-3': [] }, { error: 'timed out after 20s', unsearchedKeys: ['ABC-3'] }));
    await calls[1]!.end();

    const epic = epicOf(await reader.read('ABC-1'));

    expect(calls).toHaveLength(2);
    expect((epic.children as EpicTicket[]).map((ticket) => ticket.found.map((pr) => pr.number))).toEqual([[], [6]]);
    expect(epic.prSearch.errors).toEqual([{ repository: 'acme/web', message: 'timed out after 20s' }]);
    await reader.read('ABC-1', refresh);
    expect(calls[2]!.keys).toEqual(['ABC-3', 'ABC-2']);
  });

  it('searches two repositories at a time, those of the epic\'s own projects first', async () => {
    const reader = setup();
    const started: string[] = [];
    const release: Array<() => void> = [];
    // ABC is the prefix of `web`; both of its repositories are built last but one and last.
    reader.deps.buildSources.mockResolvedValue([['other', 'a'], ['other', 'b'], ['web', 'c'], ['rally', 'd'], ['web', 'e']].map(([projectKey, name]) => ({
      ...source(name!), projectKey: projectKey!,
      remoteBranches: async () => [],
      pullRequestsForBranches: async () => new Map(),
      candidatePullRequests: (key: string) => new Promise((resolve) => {
        if (key === 'ABC-2') started.push(name!);
        release.push(() => resolve({ prs: [], truncated: false }));
      }),
    })));
    reader.deps.findWork.mockImplementation((keys, searchDeps) => findTicketWorkForKeys(keys, searchDeps));
    const answerAll = async () => {
      for (const answer of release.splice(0)) answer();
      await vi.advanceTimersByTimeAsync(0);
    };

    await reader.read('ABC-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(['c', 'e']);

    // Two keys, one search each: after both answered, the next two start.
    await answerAll();
    await answerAll();
    expect(started).toEqual(['c', 'e', 'a', 'b']);
    await answerAll();
    await answerAll();
    await answerAll();
    await answerAll();

    expect(started).toEqual(['c', 'e', 'a', 'b', 'd']);
    expect(epicOf(await reader.read('ABC-1')).prSearch).toMatchObject({ state: 'done', done: 5, total: 5, errors: [] });
  });

  it('searches a repository first when an epic project is one of the other projects that name it', async () => {
    const reader = setup();
    const started: string[] = [];
    // ABC is the prefix of `web`; `shared` is kept under `other`, which named it first.
    reader.deps.buildSources.mockResolvedValue([
      { name: 'a', projectKey: 'other' },
      { name: 'b', projectKey: 'other' },
      { name: 'shared', projectKey: 'other', sharedProjectKeys: ['web'] },
    ].map(({ name, ...owners }) => ({
      ...source(name), ...owners,
      remoteBranches: async () => [],
      pullRequestsForBranches: async () => new Map(),
      candidatePullRequests: () => {
        if (!started.includes(name)) started.push(name);
        return new Promise<never>(() => {});
      },
    })));
    reader.deps.findWork.mockImplementation((keys, searchDeps) => findTicketWorkForKeys(keys, searchDeps));

    await reader.read('ABC-1');
    await vi.advanceTimersByTimeAsync(0);

    expect(started).toEqual(['shared', 'a']);
  });

  it('searches 30 keys in rounds of 24 and 6, and counts a repository when every round finished it', async () => {
    const reader = setup();
    reader.getChildIssues.mockReturnValue(Effect.succeed(Array.from({ length: 30 }, (_, i) => issue(`ABC-${i + 2}`))));
    const calls = heldSearch(reader, 'web', 'api');
    await reader.read('ABC-1');

    calls[0]!.finish(work('web', {}));
    calls[0]!.finish(work('api', {}));
    await calls[0]!.end();
    expect(epicOf(await reader.read('ABC-1')).prSearch).toMatchObject({ state: 'running', done: 1, total: 2 });
    calls[1]!.finish(work('web', {}));
    calls[1]!.finish(work('api', {}));
    await calls[1]!.end();

    expect(calls.map((call) => call.keys.length)).toEqual([24, 6]);
    expect(reader.deps.buildSources).toHaveBeenCalledTimes(1);
    expect(epicOf(await reader.read('ABC-1')).prSearch).toMatchObject({ state: 'done', done: 2, total: 2 });
  });

  it('names a failed repository and shows what the others found', async () => {
    const reader = setup();
    const calls = heldSearch(reader, 'web', 'api');
    await reader.read('ABC-1');
    calls[0]!.finish(work('web', { 'ABC-2': [match(5)] }));
    calls[0]!.finish(work('api', { 'ABC-2': [] }, { error: 'HTTP 502', unsearchedKeys: ['ABC-2', 'ABC-3'] }));
    await calls[0]!.end();

    expect(epicOf(await reader.read('ABC-1'))).toMatchObject({
      foundCount: 1, prSearch: { state: 'done', done: 2, total: 2, errors: [{ repository: 'acme/api', message: 'HTTP 502' }] },
    });
  });

  it('ends a search that fails as a whole with one error, and answers the epic', async () => {
    const reader = setup();
    const calls = heldSearch(reader, 'web');
    await reader.read('ABC-1');
    await calls[0]!.fail(new Error('the registry is damaged'));

    expect(epicOf(await reader.read('ABC-1')).prSearch).toMatchObject({ state: 'done', errors: [{ repository: 'all repositories', message: 'the registry is damaged' }] });
    expect(calls).toHaveLength(1);
  });

  it('never searches Rally keys or GitHub issues of an unregistered repository', async () => {
    const rally = setup('rally');
    rally.getChildIssues.mockReturnValue(Effect.succeed([issue('US7')]));
    expect(epicOf(await rally.read('F1')).prSearch).toEqual({ state: 'done', done: 0, total: 0, errors: [], unsupportedKeys: ['US7'] });
    expect(rally.deps.buildSources).not.toHaveBeenCalled();

    const github = setup('github');
    github.getChildIssues.mockReturnValue(Effect.succeed([issue('#12'), issue('other/repo#7')]));
    const calls = heldSearch(github, 'web');
    expect(epicOf(await github.read('ABC-1')).prSearch.unsupportedKeys).toEqual(['other/repo#7']);
    expect(calls.map((call) => call.keys)).toEqual([['ABC-12']]);
  });

  describe('the operator\'s answers', () => {
    it('counts a found pull request with failing checks only once it is confirmed', async () => {
      const reader = setup();
      const calls = heldSearch(reader, 'web');
      await reader.read('ABC-1');
      calls[0]!.finish(work('web', { 'ABC-2': [match(5), match(6)] }));
      const before = epicOf(await reader.read('ABC-1'));
      expect(before).toMatchObject({ foundCount: 2, counts: { byState: { 'needs-you': 0, 'not-started': 2 } } });

      reader.deps.listAnswers.mockReturnValue([answer('confirmed', 5)]);
      reader.deps.readConfirmed.mockResolvedValue(countingPr(5, { checks: 'failing' }));
      const after = epicOf(await reader.read('ABC-1'));

      expect(after).toMatchObject({ foundCount: 1, counts: { byState: { 'needs-you': 1, 'not-started': 1 } } });
      const [ticket] = after.children as EpicTicket[];
      expect(ticket).toMatchObject({ state: 'needs-you', stateText: 'In review, a test failed', pullRequests: [{ number: 5, itemId: 75, waits: [] }] });
      expect(ticket!.found.map((pr) => pr.number)).toEqual([6]);
      expect(reader.deps.listAnswers).toHaveBeenCalledWith(['ABC-2', 'ABC-3']);
    });

    it('lists a confirmed pull request in a new reader, before any search has found it', async () => {
      const reader = setup();
      heldSearch(reader, 'web');
      reader.deps.listAnswers.mockReturnValue([answer('confirmed', 5)]);
      reader.deps.readConfirmed.mockResolvedValue({ ...countingPr(5, { title: 'Names no ticket' }), stale: true });

      const [ticket, other] = ticketsOf(await reader.read('ABC-1'));

      expect(ticket!.pullRequests).toEqual([{ ...countingPr(5, { title: 'Names no ticket' }), stale: true, itemId: 75, waits: [] }]);
      expect(other!.pullRequests).toEqual([]);
    });

    it('leaves a refused pull request out of every other list, with the newest find, also after another search', async () => {
      const reader = setup();
      const calls = heldSearch(reader, 'web');
      const stored = { state: 'open', title: 'Old title', headBranch: 'old', author: 'ada', isDraft: false } as StoredEpicItem['snapshot'];
      reader.deps.listAnswers.mockReturnValue([answer('not-this-ticket', 5, { snapshot: stored })]);
      expect(ticketsOf(await reader.read('ABC-1'))[0]!.leftOut).toEqual([expect.objectContaining({ itemId: 75, number: 5, title: 'Old title', state: 'open' })]);

      for (const call of [0, 1]) {
        calls[call]!.finish(work('web', { 'ABC-2': [match(5, { state: 'merged' })] }));
        await calls[call]!.end();
        const epic = epicOf(await reader.read('ABC-1'));
        expect(epic.foundCount).toBe(0);
        expect((epic.children as EpicTicket[])[0]).toMatchObject({
          pullRequests: [], found: [], mentions: [], leftOut: [{ itemId: 75, title: 'PR 5', state: 'merged', headRef: 'branch-5', author: 'ada' }],
        });
        await reader.read('ABC-1', refresh);
      }
      expect(reader.deps.readConfirmed).not.toHaveBeenCalled();
    });

    it('keeps the author of the find on a refused pull request', async () => {
      const reader = setup();
      const calls = heldSearch(reader, 'web');
      reader.deps.listAnswers.mockReturnValue([answer('not-this-ticket', 5)]);
      await reader.read('ABC-1');
      calls[0]!.finish(work('web', { 'ABC-2': [match(5, { author: 'grace' })] }));
      expect(ticketsOf(await reader.read('ABC-1'))[0]!.leftOut).toEqual([expect.objectContaining({ itemId: 75, author: 'grace' })]);
    });

    it('lists Overdeck\'s own pull request once and without an answer', async () => {
      const reader = setup();
      const own = { forge: 'github' as const, repoPath: '/code/web', branch: 'feature/abc-2' };
      reader.deps.readCounting.mockResolvedValue({ pullRequests: [countingPr(4)], incomplete: false, sources: [own] });
      reader.deps.isOwnSearchResult.mockImplementation(async (_work, pr) => pr.headRef === own.branch);
      reader.deps.listAnswers.mockReturnValue([answer('confirmed', 4), answer('not-this-ticket', 5)]);
      const calls = heldSearch(reader, 'web');
      await reader.read('ABC-1');
      calls[0]!.finish(work('web', { 'ABC-2': [match(5, { headRef: own.branch })] }));

      const [ticket] = ticketsOf(await reader.read('ABC-1'));

      expect(ticket!.pullRequests.map((pr) => [pr.number, pr.itemId])).toEqual([[5, undefined], [4, undefined]]);
      expect(ticket!.leftOut).toEqual([]);
    });

    it('knows the pairs of its last answer, and whether the search still runs', async () => {
      const reader = setup();
      const calls = heldSearch(reader, 'web');
      expect(reader.candidates('ABC-1')).toBeNull();
      await reader.read('ABC-1');
      calls[0]!.finish(work('web', { 'ABC-2': [match(5), match(6, { matchedBy: ['body'] }), match(7)] }));
      reader.deps.listAnswers.mockReturnValue([answer('confirmed', 7)]);
      await reader.read('ABC-1');

      expect(reader.candidates('ABC-1')!.searching).toBe(true);
      expect([...reader.candidates('ABC-1')!.pairs.keys()]).toEqual(['ABC-2 github.com/acme/web#5', 'ABC-2 github.com/acme/web#6']);
      await calls[0]!.end();
      expect(reader.candidates('ABC-1')!.searching).toBe(false);
      expect(reader.candidates('ABC-2')).toBeNull();
    });

    it('a found pull request with a wait blocks nothing, and one that is attached leaves the mentions', async () => {
      const reader = setup();
      const calls = heldSearch(reader, 'web');
      await reader.read('ABC-1');
      calls[0]!.finish(work('web', { 'ABC-2': [match(5), match(6, { matchedBy: ['body'] }), match(7, { matchedBy: ['body'] })] }));
      reader.deps.listEpicItems.mockReturnValue([
        item('wait', ref(5), { target: ref(9), until: 'merged', snapshot: stored() }),
        item('pull-request', ref(6), { snapshot: stored() }),
      ]);

      const epic = epicOf(await reader.read('ABC-1'));

      const [ticket] = epic.children as EpicTicket[];
      expect(ticket).toMatchObject({ state: 'not-started', found: [{ number: 5 }], mentions: [{ number: 7 }] });
      expect(ticket!.mentions).toHaveLength(1);
      expect(epic.attached.map((entry) => entry.pullRequest.number)).toEqual([6]);
    });
  });
});
