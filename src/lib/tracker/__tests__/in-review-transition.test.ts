/**
 * Tests for in_review state transitions in tracker implementations (PAN-368)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Effect } from 'effect';
import { GitHubTracker, _resetConfirmedGitHubLabelsForTests } from '../github.js';
import { LinearTracker } from '../linear.js';

// PAN-7108 (WI-4): a kept ticket skips the spawn-time transition entirely.
const spawnPrepMocks = vi.hoisted(() => ({
  findProjectByPath: vi.fn(),
  createTracker: vi.fn(),
  createTrackerFromConfig: vi.fn(),
  transitionJiraIssue: vi.fn(async () => ({ kind: 'transitioned', message: 'moved' })),
  trackerOwnsStatus: vi.fn(() => false),
}));

vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  findProjectByPath: spawnPrepMocks.findProjectByPath,
}));

vi.mock('../factory.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../factory.js')>()),
  createTracker: spawnPrepMocks.createTracker,
  createTrackerFromConfig: spawnPrepMocks.createTrackerFromConfig,
}));

vi.mock('../jira-lifecycle.js', () => ({
  transitionJiraIssue: spawnPrepMocks.transitionJiraIssue,
}));

vi.mock('../status-owner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../status-owner.js')>()),
  trackerOwnsStatus: spawnPrepMocks.trackerOwnsStatus,
}));

// Real UUID to satisfy the UUID check in LinearTracker.transitionIssue
const LINEAR_ISSUE_UUID = '11111111-1111-1111-1111-111111111111';

// ---------------------------------------------------------------------------
// GitHubTracker — in_review label swap
// ---------------------------------------------------------------------------

describe('GitHubTracker.transitionIssue(in_review)', () => {
  let addLabelsMock: ReturnType<typeof vi.fn>;
  let removeLabelMock: ReturnType<typeof vi.fn>;
  let getLabelMock: ReturnType<typeof vi.fn>;
  let getIssueMock: ReturnType<typeof vi.fn>;
  let tracker: GitHubTracker;

  const makeIssue = (labels: string[]) => ({
    id: '1',
    ref: '#1',
    title: 'Test issue',
    description: '',
    state: 'in_progress' as const,
    labels,
    url: 'https://github.com/owner/repo/issues/1',
    tracker: 'github' as const,
    priority: undefined,
    dueDate: undefined,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  beforeEach(() => {
    _resetConfirmedGitHubLabelsForTests();
    addLabelsMock = vi.fn().mockResolvedValue({});
    removeLabelMock = vi.fn().mockResolvedValue({});
    getLabelMock = vi.fn().mockResolvedValue({}); // label exists
    getIssueMock = vi.fn().mockReturnValue(Effect.succeed(makeIssue(['in-progress'])));

    tracker = new GitHubTracker('fake-token', 'owner', 'repo');

    const octokitMock = {
      issues: {
        addLabels: addLabelsMock,
        removeLabel: removeLabelMock,
        getLabel: getLabelMock,
        createLabel: vi.fn().mockResolvedValue({}),
      },
    };
    (tracker as any).octokit = octokitMock;
    (tracker as any).getIssue = getIssueMock;
  });

  it('adds in-review label', async () => {
    await Effect.runPromise(tracker.transitionIssue('1', 'in_review'));
    expect(addLabelsMock).toHaveBeenCalledWith(
      expect.objectContaining({ labels: ['in-review'] }),
    );
  });

  it('removes in-progress label when it is present', async () => {
    await Effect.runPromise(tracker.transitionIssue('1', 'in_review'));
    expect(removeLabelMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'in-progress' }),
    );
  });

  it('does not throw when in-progress label is absent and removeLabel fails', async () => {
    getIssueMock.mockReturnValue(Effect.succeed(makeIssue([])));
    removeLabelMock.mockRejectedValue(new Error('Label not found'));
    // Should not throw — removeLabel errors are swallowed by orElseSucceed
    await expect(
      Effect.runPromise(tracker.transitionIssue('1', 'in_review')),
    ).resolves.not.toThrow();
  });

  it('adds in-review label for issue with no prior labels', async () => {
    getIssueMock.mockReturnValue(Effect.succeed(makeIssue([])));
    removeLabelMock.mockRejectedValue(new Error('Label not found'));
    await Effect.runPromise(tracker.transitionIssue('1', 'in_review'));
    expect(addLabelsMock).toHaveBeenCalledWith(
      expect.objectContaining({ labels: ['in-review'] }),
    );
  });
});

describe('GitHubTracker.transitionIssue(in_progress)', () => {
  let addLabelsMock: ReturnType<typeof vi.fn>;
  let removeLabelMock: ReturnType<typeof vi.fn>;
  let getLabelMock: ReturnType<typeof vi.fn>;
  let tracker: GitHubTracker;
  let getIssueMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    _resetConfirmedGitHubLabelsForTests();
    addLabelsMock = vi.fn().mockResolvedValue({});
    removeLabelMock = vi.fn().mockResolvedValue({});
    getLabelMock = vi.fn().mockResolvedValue({});
    getIssueMock = vi.fn().mockReturnValue(Effect.succeed({
      id: '1', ref: '#1', title: 'Test issue', description: '', state: 'in_progress',
      labels: ['verifying-on-main'], url: 'https://github.com/owner/repo/issues/1',
      tracker: 'github', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }));

    tracker = new GitHubTracker('fake-token', 'owner', 'repo');
    (tracker as any).octokit = {
      issues: {
        addLabels: addLabelsMock,
        removeLabel: removeLabelMock,
        getLabel: getLabelMock,
        createLabel: vi.fn().mockResolvedValue({}),
      },
    };
    (tracker as any).getIssue = getIssueMock;
  });

  it('removes stale verifying-on-main label when work restarts', async () => {
    await Effect.runPromise(tracker.transitionIssue('1', 'in_progress'));

    expect(addLabelsMock).toHaveBeenCalledWith(
      expect.objectContaining({ labels: ['in-progress'] }),
    );
    expect(removeLabelMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'verifying-on-main' }),
    );
  });
});

// ---------------------------------------------------------------------------
// LinearTracker — in_review name-based state lookup
// ---------------------------------------------------------------------------

describe('LinearTracker.transitionIssue(in_review)', () => {
  let updateIssueMock: ReturnType<typeof vi.fn>;
  let tracker: LinearTracker;

  const makeTeamStates = (
    states: Array<{ id: string; name: string; type: string; position: number }>,
  ) => ({
    nodes: states,
  });

  // PAN-6442: the issue and its team's states arrive in one raw request.
  const answerTeamStates = (states: ReturnType<typeof makeTeamStates>) => {
    (tracker as any).client.client = {
      rawRequest: vi.fn().mockResolvedValue({ data: { issue: { id: LINEAR_ISSUE_UUID, team: { states } } } }),
    };
  };

  beforeEach(() => {
    updateIssueMock = vi.fn().mockResolvedValue({});
    tracker = new LinearTracker('fake-api-key');

    const clientMock = {
      issue: vi.fn(),
      searchIssues: vi.fn(),
      updateIssue: updateIssueMock,
    };
    (tracker as any).client = clientMock;
  });

  it('transitions to "In Review" state when it exists', async () => {
    const states = makeTeamStates([
      { id: 'state-in-progress', name: 'In Progress', type: 'started', position: 1 },
      { id: 'state-in-review', name: 'In Review', type: 'started', position: 2 },
    ]);
    answerTeamStates(states);

    await Effect.runPromise(
      tracker.transitionIssue(LINEAR_ISSUE_UUID, 'in_review'),
    );

    expect(updateIssueMock).toHaveBeenCalledWith(LINEAR_ISSUE_UUID, {
      stateId: 'state-in-review',
    });
  });

  it('falls back to lowest-position started state when no "In Review" state exists', async () => {
    const states = makeTeamStates([
      { id: 'state-started-2', name: 'Active', type: 'started', position: 2 },
      { id: 'state-started-1', name: 'In Progress', type: 'started', position: 1 },
    ]);
    answerTeamStates(states);

    await Effect.runPromise(
      tracker.transitionIssue(LINEAR_ISSUE_UUID, 'in_review'),
    );

    // Should pick the lowest-position started state
    expect(updateIssueMock).toHaveBeenCalledWith(LINEAR_ISSUE_UUID, {
      stateId: 'state-started-1',
    });
  });

  it('is case-insensitive when matching "In Review" state name', async () => {
    const states = makeTeamStates([
      { id: 'state-in-review', name: 'in review', type: 'started', position: 1 },
    ]);
    answerTeamStates(states);

    await Effect.runPromise(
      tracker.transitionIssue(LINEAR_ISSUE_UUID, 'in_review'),
    );

    expect(updateIssueMock).toHaveBeenCalledWith(LINEAR_ISSUE_UUID, {
      stateId: 'state-in-review',
    });
  });

  it('throws when no started states exist at all', async () => {
    const states = makeTeamStates([
      { id: 'state-open', name: 'Open', type: 'unstarted', position: 1 },
    ]);
    answerTeamStates(states);

    await expect(
      Effect.runPromise(tracker.transitionIssue(LINEAR_ISSUE_UUID, 'in_review')),
    ).rejects.toThrow(/No "In Review" or "started" state found/);
  });
});

// ---------------------------------------------------------------------------
// LinearTracker — reverseMapState correctness
// ---------------------------------------------------------------------------

describe('LinearTracker reverseMapState', () => {
  let tracker: LinearTracker;

  beforeEach(() => {
    tracker = new LinearTracker('fake-api-key');
  });

  it('maps in_review to started (so listIssues({ state: in_review }) returns correct results)', () => {
    const result = (tracker as any).reverseMapState('in_review');
    expect(result).toBe('started');
  });

  it('maps in_progress to started', () => {
    const result = (tracker as any).reverseMapState('in_progress');
    expect(result).toBe('started');
  });
});

// ---------------------------------------------------------------------------
// spawn-prep.ts transitionIssueState — PAN-7108 (WI-4) status_owner: tracker guard
// ---------------------------------------------------------------------------

describe('spawn-time transitions with status_owner: tracker', () => {
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    spawnPrepMocks.trackerOwnsStatus.mockReturnValue(false);
    spawnPrepMocks.findProjectByPath.mockReturnValue({
      name: 'Acme', path: '/home/user/acme', tracker: 'jira', issue_prefix: 'ACME', github_repo: 'o/acme',
    });
  });

  it('skips the tracker entirely and logs once for a kept ticket', async () => {
    spawnPrepMocks.trackerOwnsStatus.mockReturnValue(true);
    const { transitionIssueToInProgress, transitionIssueToInReview } = await import('../../agents/spawn-prep.js');

    await transitionIssueToInProgress('ACME-5', '/home/user/acme/workspaces/feature-acme-5');
    await transitionIssueToInReview('ACME-5', '/home/user/acme/workspaces/feature-acme-5');

    expect(spawnPrepMocks.transitionJiraIssue).not.toHaveBeenCalled();
    expect(spawnPrepMocks.createTracker).not.toHaveBeenCalled();
    expect(spawnPrepMocks.createTrackerFromConfig).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('wanted in_progress'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('wanted in_review'));
  });

  // PAN-6979: trackerOwnsStatus (the one rule, status-owner.ts) is also true for a
  // ticket gathered from existing PRs, which has no registered project either — so
  // a kept ticket no longer requires one. Only an unkept ticket still throws.
  it('a kept ticket needs no registered project; an unkept one still throws without one', async () => {
    spawnPrepMocks.trackerOwnsStatus.mockReturnValue(true);
    spawnPrepMocks.findProjectByPath.mockReturnValue(null);
    const { transitionIssueToInProgress } = await import('../../agents/spawn-prep.js');

    await expect(transitionIssueToInProgress('ACME-5', '/home/user/acme/workspaces/feature-acme-5')).resolves.toBeUndefined();
    expect(spawnPrepMocks.createTracker).not.toHaveBeenCalled();

    spawnPrepMocks.trackerOwnsStatus.mockReturnValue(false);
    await expect(transitionIssueToInProgress('ACME-5', '/home/user/acme/workspaces/feature-acme-5'))
      .rejects.toThrow(/no project config found/);
  });

  it('still transitions a GitHub project when the ticket is not kept', async () => {
    spawnPrepMocks.findProjectByPath.mockReturnValue({
      name: 'GhApp', path: '/home/user/gh', issue_prefix: 'GH', github_repo: 'o/gh',
    });
    const tracker = { transitionIssue: vi.fn(() => Effect.void) };
    spawnPrepMocks.createTracker.mockReturnValue(tracker);
    const { transitionIssueToInProgress } = await import('../../agents/spawn-prep.js');

    await transitionIssueToInProgress('GH-5', '/home/user/gh/workspaces/feature-gh-5');

    expect(tracker.transitionIssue).toHaveBeenCalledWith('GH-5', 'in_progress');
  });
});
