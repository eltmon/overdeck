import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// PAN-7108 (WI-11): overdeckClosedOut and mergedTicketFacts, the pure facts
// close-out's idempotent short circuit and the derived state read.
const mocks = vi.hoisted(() => ({
  trackerOwnsStatus: vi.fn(() => false),
  resolveTrackerType: vi.fn(() => 'jira'),
}));

vi.mock('../../../../src/lib/tracker/status-owner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/tracker/status-owner.js')>()),
  trackerOwnsStatus: mocks.trackerOwnsStatus,
}));

vi.mock('../../../../src/lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/tracker-utils.js')>()),
  resolveTrackerType: mocks.resolveTrackerType,
}));

import { appendPipelineEntry } from '../../../../src/lib/cloister/pipeline-journal.js';
import { mergedTicketFacts, overdeckClosedOut } from '../../../../src/lib/lifecycle/ticket-close-out.js';

let projectPath: string;
let workspacePath: string;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.trackerOwnsStatus.mockReturnValue(false);
  mocks.resolveTrackerType.mockReturnValue('jira');
  projectPath = mkdtempSync(join(tmpdir(), 'ticket-close-out-'));
  workspacePath = join(projectPath, 'workspaces', 'feature-proj-7');
  mkdirSync(workspacePath, { recursive: true });
});

afterEach(() => {
  rmSync(projectPath, { recursive: true, force: true });
});

describe('overdeckClosedOut', () => {
  it('is true when the workspace is gone', () => {
    rmSync(workspacePath, { recursive: true, force: true });
    expect(overdeckClosedOut(projectPath, 'PROJ-7')).toBe(true);
  });

  it('is false when the workspace exists and no close-out.completed entry was written', () => {
    expect(overdeckClosedOut(projectPath, 'PROJ-7')).toBe(false);
  });

  it('is true once close-out.completed is the last matching entry', () => {
    appendPipelineEntry(workspacePath, { type: 'merge.completed', issueId: 'PROJ-7' });
    appendPipelineEntry(workspacePath, { type: 'close-out.completed', issueId: 'PROJ-7', source: 'close-out' });
    expect(overdeckClosedOut(projectPath, 'PROJ-7')).toBe(true);
  });

  // CodeRabbit (thread 5039870494): reopen.reset invalidates a prior completion too.
  it.each(['handoff.started', 'review.requested', 'merge.completed', 'reopen.reset'] as const)(
    'is false when %s comes after close-out.completed',
    (laterType) => {
      appendPipelineEntry(workspacePath, { type: 'close-out.completed', issueId: 'PROJ-7', source: 'close-out' });
      appendPipelineEntry(workspacePath, { type: laterType, issueId: 'PROJ-7' });
      expect(overdeckClosedOut(projectPath, 'PROJ-7')).toBe(false);
    },
  );
});

describe('mergedTicketFacts', () => {
  it('is null when Overdeck owns the ticket status', () => {
    mocks.trackerOwnsStatus.mockReturnValue(false);
    expect(mergedTicketFacts('PROJ-7', projectPath, { status: 'QA' })).toBeNull();
  });

  it('is null when the resolved tracker is not jira, linear or rally', () => {
    mocks.trackerOwnsStatus.mockReturnValue(true);
    mocks.resolveTrackerType.mockReturnValue('github');
    expect(mergedTicketFacts('PROJ-7', projectPath, { status: 'QA' })).toBeNull();
  });

  it('returns the tracker, status and closedOut for a kept ticket', () => {
    mocks.trackerOwnsStatus.mockReturnValue(true);
    mocks.resolveTrackerType.mockReturnValue('jira');
    expect(mergedTicketFacts('PROJ-7', projectPath, { status: 'QA' })).toEqual({
      tracker: 'jira', closedOut: false, status: 'QA',
    });
  });

  it('omits status when the issue carries none', () => {
    mocks.trackerOwnsStatus.mockReturnValue(true);
    mocks.resolveTrackerType.mockReturnValue('jira');
    expect(mergedTicketFacts('PROJ-7', projectPath, null)).toEqual({ tracker: 'jira', closedOut: false });
  });
});
