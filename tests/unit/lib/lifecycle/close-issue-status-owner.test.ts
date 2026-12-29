import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usersHomeInUse } from '../../../helpers/users-home.js';

// PAN-7108 (WI-5): a kept ticket makes no transition, comment or label call;
// the Jira link call still goes out, and the agent is still saved as stopped.
const mocks = vi.hoisted(() => ({
  trackerOwnsStatus: vi.fn(() => true),
  resolveTrackerType: vi.fn(() => 'jira'),
  linkJiraPullRequest: vi.fn(),
  transitionJiraIssue: vi.fn(),
  commentOnJiraIssue: vi.fn(),
  getAgentState: vi.fn(),
  markAgentStoppedState: vi.fn(),
  saveAgentState: vi.fn(),
}));

vi.mock('../../../../src/lib/tracker/status-owner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/tracker/status-owner.js')>()),
  trackerOwnsStatus: mocks.trackerOwnsStatus,
}));

vi.mock('../../../../src/lib/tracker-utils.js', () => ({
  resolveTrackerType: mocks.resolveTrackerType,
}));

vi.mock('../../../../src/lib/tracker/jira-lifecycle.js', () => ({
  linkJiraPullRequest: mocks.linkJiraPullRequest,
  transitionJiraIssue: mocks.transitionJiraIssue,
  commentOnJiraIssue: mocks.commentOnJiraIssue,
}));

vi.mock('../../../../src/lib/agents.js', async () => {
  const { Effect: E } = await import('effect');
  return {
    getAgentState: mocks.getAgentState,
    markAgentStoppedState: mocks.markAgentStoppedState,
    saveAgentState: () => { mocks.saveAgentState(); return E.succeed(undefined); },
  };
});

import { closeIssue } from '../../../../src/lib/lifecycle/close-issue.js';

const prUrl = 'https://github.com/acme/app/pull/42';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.trackerOwnsStatus.mockReturnValue(true);
  mocks.getAgentState.mockReturnValue({ id: 'agent-proj-7' });
  mocks.markAgentStoppedState.mockImplementation((state: unknown) => state);
});

describe.each([
  ['Jira', 'jira'],
  ['Linear', 'linear'],
  ['Rally', 'rally'],
])('closeIssue for a kept %s ticket (PAN-7108)', (_name, trackerType) => {
  beforeEach(() => {
    mocks.resolveTrackerType.mockReturnValue(trackerType);
  });

  it('makes no status transition, comment or label call', async () => {
    const steps = await Effect.runPromise(closeIssue({ issueId: 'PROJ-7', projectPath: '/p', prUrl }));

    expect(mocks.transitionJiraIssue).not.toHaveBeenCalled();
    expect(mocks.commentOnJiraIssue).not.toHaveBeenCalled();
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ step: 'close-issue:transition', success: true, skipped: true });
  });

  it('saves the agent state as stopped', async () => {
    await Effect.runPromise(closeIssue({ issueId: 'PROJ-7', projectPath: '/p', prUrl }));

    expect(mocks.markAgentStoppedState).toHaveBeenCalledWith({ id: 'agent-proj-7' });
    expect(mocks.saveAgentState).toHaveBeenCalled();
  });
});

describe('closeIssue for a kept Jira ticket, pull request links (PAN-7108)', () => {
  beforeEach(() => {
    mocks.resolveTrackerType.mockReturnValue('jira');
  });

  it('still links the PR when one is known', async () => {
    await Effect.runPromise(closeIssue({ issueId: 'PROJ-7', projectPath: '/p', prUrl }));
    expect(mocks.linkJiraPullRequest).toHaveBeenCalledWith('PROJ-7', prUrl);
  });

  it('does not link when no PR is known', async () => {
    await Effect.runPromise(closeIssue({ issueId: 'PROJ-7', projectPath: '/p' }));
    expect(mocks.linkJiraPullRequest).not.toHaveBeenCalled();
  });
});

describe('closeIssue for a kept Linear or Rally ticket, pull request links (PAN-7108)', () => {
  it('never links a PR — linkJiraPullRequest is Jira-only', async () => {
    mocks.resolveTrackerType.mockReturnValue('linear');
    await Effect.runPromise(closeIssue({ issueId: 'PROJ-7', projectPath: '/p', prUrl }));
    expect(mocks.linkJiraPullRequest).not.toHaveBeenCalled();
  });
});

it('fails for an issue of another dashboard, and neither links nor stops an agent (PAN-7850)', async () => {
  const restore = usersHomeInUse();
  try {
    const steps = await Effect.runPromise(closeIssue({ issueId: 'PROJ-7', projectPath: '/p', prUrl }));
    expect(steps).toMatchObject([{ step: 'close-issue:transition', success: false, error: expect.stringContaining('only looks at PROJ-7') }]);
    expect(mocks.linkJiraPullRequest).not.toHaveBeenCalled();
    expect(mocks.saveAgentState).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});
