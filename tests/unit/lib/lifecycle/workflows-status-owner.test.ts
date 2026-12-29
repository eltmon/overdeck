import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usersHomeInUse } from '../../../helpers/users-home.js';

// PAN-7108 (WI-6): reset, cancel and the non-GitHub branch of label-cleanup
// skip the tracker write for a kept ticket, but the issue step still returns
// — the workspace teardown that surrounds it, elsewhere in the pipeline, is untouched by this guard.
const mocks = vi.hoisted(() => ({
  trackerOwnsStatus: vi.fn(() => true),
  transitionJiraIssue: vi.fn(),
  linearImported: vi.fn(),
}));

vi.mock('../../../../src/lib/tracker/status-owner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/tracker/status-owner.js')>()),
  trackerOwnsStatus: mocks.trackerOwnsStatus,
}));

vi.mock('../../../../src/lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/tracker-utils.js')>()),
  resolveTrackerType: vi.fn(() => 'jira'),
}));

vi.mock('../../../../src/lib/tracker/jira-lifecycle.js', () => ({
  transitionJiraIssue: mocks.transitionJiraIssue,
}));

vi.mock('@linear/sdk', () => {
  mocks.linearImported();
  return { LinearClient: vi.fn() };
});

import { __testInternals, closeOut } from '../../../../src/lib/lifecycle/workflows.js';
import { cleanupMergedLabels as cleanupMergedLabelsProgram } from '../../../../src/lib/lifecycle/label-cleanup.js';

const cleanupMergedLabels = (...args: Parameters<typeof cleanupMergedLabelsProgram>) =>
  Effect.runPromise(cleanupMergedLabelsProgram(...args));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.trackerOwnsStatus.mockReturnValue(true);
});

describe('reset and cancel for a kept ticket (PAN-7108)', () => {
  it('skips the Jira transition on reset and returns a skipped step', async () => {
    const step = await Effect.runPromise(__testInternals.resetIssueToTodo({ issueId: 'PROJ-3', projectPath: '/p' }));

    expect(mocks.transitionJiraIssue).not.toHaveBeenCalled();
    expect(mocks.linearImported).not.toHaveBeenCalled();
    expect(step).toMatchObject({ step: 'reset:reset-issue', success: true, skipped: true });
  });

  it('skips the Jira transition on cancel and returns a skipped step', async () => {
    const step = await Effect.runPromise(__testInternals.resetIssueToCanceled({ issueId: 'PROJ-3', projectPath: '/p' }));

    expect(mocks.transitionJiraIssue).not.toHaveBeenCalled();
    expect(mocks.linearImported).not.toHaveBeenCalled();
    expect(step).toMatchObject({ step: 'cancel:reset-issue', success: true, skipped: true });
  });

  it('still resets through the seam when the setting is unset', async () => {
    mocks.trackerOwnsStatus.mockReturnValue(false);
    mocks.transitionJiraIssue.mockResolvedValue({ kind: 'transitioned', message: 'Jira PROJ-3: moved from "Done" to "To Do".' });

    const step = await Effect.runPromise(__testInternals.resetIssueToTodo({ issueId: 'PROJ-3', projectPath: '/p' }));

    expect(mocks.transitionJiraIssue).toHaveBeenCalledWith('PROJ-3', 'todo');
    expect(step).toMatchObject({ step: 'reset:reset-issue', success: true, skipped: false });
  });

  it('still cancels through the seam when the setting is unset', async () => {
    mocks.trackerOwnsStatus.mockReturnValue(false);
    mocks.transitionJiraIssue.mockResolvedValue({ kind: 'transitioned', message: 'Jira PROJ-3: moved to Canceled.' });

    const step = await Effect.runPromise(__testInternals.resetIssueToCanceled({ issueId: 'PROJ-3', projectPath: '/p' }));

    expect(mocks.transitionJiraIssue).toHaveBeenCalledWith('PROJ-3', 'canceled');
    expect(step).toMatchObject({ step: 'cancel:reset-issue', success: true, skipped: false });
  });
});

describe('cleanupMergedLabels for a kept ticket, non-GitHub (PAN-7108)', () => {
  it('sends no issue.update or label request for a kept Linear ticket', async () => {
    const result = await cleanupMergedLabels({ issueId: 'PROJ-3', projectPath: '/p' });

    expect(mocks.linearImported).not.toHaveBeenCalled();
    expect(result).toMatchObject({ step: 'label-cleanup:merged', success: true, skipped: true });
  });
});

it('closeOut stops at its first step for an issue of another dashboard (PAN-7850)', async () => {
  const restore = usersHomeInUse();
  try {
    const result = await Effect.runPromise(closeOut({ issueId: 'PROJ-3', projectPath: '/p' }));
    expect(result.success).toBe(false);
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]).toMatchObject({ step: 'close-out:responsible', success: false, error: expect.stringContaining('only looks at PROJ-3') });
  } finally {
    restore();
  }
});
