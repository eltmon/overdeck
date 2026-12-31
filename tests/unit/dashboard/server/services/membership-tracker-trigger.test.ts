/**
 * PAN-5224 FR-5: seedTrackerIssues/noteTrackerIssues diff per identifier
 * (never by array index), enqueue each changed project at most once, and
 * never throw.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveProjectFromIssueSync: vi.fn(),
  listProjectsSync: vi.fn(),
  enqueueProjectsResourceRefresh: vi.fn(),
  invalidateCachedIssueState: vi.fn(),
  enableIssueStateCache: vi.fn(),
}));

vi.mock('../../../../../src/lib/projects.js', () => ({
  resolveProjectFromIssueSync: mocks.resolveProjectFromIssueSync,
  listProjectsSync: mocks.listProjectsSync,
}));

vi.mock('../../../../../src/dashboard/server/services/project-resource-refresh-queue.js', () => ({
  enqueueProjectsResourceRefresh: mocks.enqueueProjectsResourceRefresh,
}));

vi.mock('../../../../../src/lib/pipeline-membership-gather.js', () => ({
  invalidateCachedIssueState: mocks.invalidateCachedIssueState,
  enableIssueStateCache: mocks.enableIssueStateCache,
}));

import {
  noteTrackerIssues,
  resetMembershipTrackerTriggerForTests,
  seedTrackerIssues,
  watchTrackerIssues,
} from '../../../../../src/dashboard/server/services/membership-tracker-trigger.js';

const PAN_PROJECT = { name: 'overdeck', path: '/repos/overdeck', github_repo: 'eltmon/overdeck' };
const MIN_PROJECT = { name: 'myn', path: '/repos/myn' };

beforeEach(() => {
  vi.resetAllMocks();
  resetMembershipTrackerTriggerForTests();
  mocks.listProjectsSync.mockReturnValue([
    { key: 'overdeck', config: PAN_PROJECT },
    { key: 'myn', config: MIN_PROJECT },
  ]);
  mocks.resolveProjectFromIssueSync.mockImplementation((identifier: string) =>
    identifier.startsWith('PAN-') ? { projectKey: 'overdeck' } : { projectKey: 'myn' });
});

describe('membership tracker trigger (PAN-5224)', () => {
  it('forgets the state of the ticket in the tickets repository, not of the same number in the code repository (PAN-8020)', () => {
    mocks.listProjectsSync.mockReturnValue([{ key: 'overdeck', config: { ...PAN_PROJECT, issues_repo: 'eltmon/tickets' } }]);
    seedTrackerIssues([{ identifier: 'PAN-12', state: 'open', labels: [] }]);
    noteTrackerIssues([{ identifier: 'PAN-12', state: 'closed', labels: [] }]);
    expect(mocks.invalidateCachedIssueState.mock.calls).toEqual([['eltmon', 'tickets', 12]]);
  });

  it('a label change on a seeded issue enqueues its project once (ac1)', () => {
    seedTrackerIssues([{ identifier: 'PAN-7', state: 'open', labels: ['a'] }]);

    noteTrackerIssues([{ identifier: 'PAN-7', state: 'open', labels: ['a', 'b'] }]);

    expect(mocks.enqueueProjectsResourceRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueProjectsResourceRefresh).toHaveBeenCalledWith([PAN_PROJECT], 'tracker:issues-changed');
  });

  it('an issue dropped from the tracker rows enqueues its project (ac2)', () => {
    seedTrackerIssues([{ identifier: 'PAN-7', state: 'open', labels: [] }]);

    noteTrackerIssues([]);

    expect(mocks.enqueueProjectsResourceRefresh).toHaveBeenCalledWith([PAN_PROJECT], 'tracker:issues-changed');
  });

  it('a title-only change, or a reordered array, enqueues nothing (ac3)', () => {
    seedTrackerIssues([
      { identifier: 'PAN-7', title: 'before', state: 'open', labels: ['a'] },
      { identifier: 'PAN-8', title: 'other', state: 'open', labels: [] },
    ]);

    noteTrackerIssues([
      { identifier: 'PAN-8', title: 'other', state: 'open', labels: [] },
      { identifier: 'PAN-7', title: 'after', state: 'open', labels: ['a'] },
    ]);

    expect(mocks.enqueueProjectsResourceRefresh).not.toHaveBeenCalled();
  });

  it('two changed issues in one project enqueue it once; label order does not count as a change', () => {
    seedTrackerIssues([
      { identifier: 'PAN-7', state: 'open', labels: ['a', 'b'] },
      { identifier: 'PAN-8', state: 'open', labels: [] },
    ]);

    noteTrackerIssues([
      { identifier: 'PAN-7', state: 'closed', labels: ['b', 'a'] },
      { identifier: 'PAN-8', state: 'in_review', labels: [] },
    ]);

    expect(mocks.enqueueProjectsResourceRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueProjectsResourceRefresh).toHaveBeenCalledWith([PAN_PROJECT], 'tracker:issues-changed');
  });

  it('noteTrackerIssues with no prior seed seeds only and enqueues nothing (ac4)', () => {
    noteTrackerIssues([{ identifier: 'PAN-7', state: 'open', labels: [] }]);

    expect(mocks.enqueueProjectsResourceRefresh).not.toHaveBeenCalled();

    noteTrackerIssues([{ identifier: 'PAN-7', state: 'closed', labels: [] }]);

    expect(mocks.enqueueProjectsResourceRefresh).toHaveBeenCalledTimes(1);
  });

  it('new issues not previously in the baseline enqueue their project', () => {
    seedTrackerIssues([{ identifier: 'PAN-7', state: 'open', labels: [] }]);

    noteTrackerIssues([
      { identifier: 'PAN-7', state: 'open', labels: [] },
      { identifier: 'MIN-1', state: 'open', labels: [] },
    ]);

    expect(mocks.enqueueProjectsResourceRefresh).toHaveBeenCalledWith([MIN_PROJECT], 'tracker:issues-changed');
  });

  it('never throws when resolveProjectFromIssueSync throws', () => {
    seedTrackerIssues([{ identifier: 'PAN-7', state: 'open', labels: [] }]);
    mocks.resolveProjectFromIssueSync.mockImplementation(() => {
      throw new Error('boom');
    });

    expect(() => noteTrackerIssues([{ identifier: 'PAN-7', state: 'closed', labels: [] }])).not.toThrow();
  });

  it('never throws on malformed issue rows', () => {
    expect(() => seedTrackerIssues([null, 42, { identifier: 7 }, { identifier: 'PAN-9' }])).not.toThrow();
    expect(() => noteTrackerIssues([undefined, 'not-an-issue'])).not.toThrow();
  });
});

describe('membership tracker trigger drops the issue-state cache answer for a changed identifier (PAN-5261)', () => {
  it("a label change on PAN-7 invalidates eltmon/overdeck#7 before enqueueing the project (ac1)", () => {
    seedTrackerIssues([{ identifier: 'PAN-7', state: 'open', labels: ['a'] }]);

    noteTrackerIssues([{ identifier: 'PAN-7', state: 'open', labels: ['a', 'b'] }]);

    expect(mocks.invalidateCachedIssueState).toHaveBeenCalledWith('eltmon', 'overdeck', 7);
    const invalidateOrder = mocks.invalidateCachedIssueState.mock.invocationCallOrder[0]!;
    const enqueueOrder = mocks.enqueueProjectsResourceRefresh.mock.invocationCallOrder[0]!;
    expect(invalidateOrder).toBeLessThan(enqueueOrder);
  });

  it('PAN-7 dropped from the rows invalidates its number; an unchanged issue invalidates nothing (ac2)', () => {
    seedTrackerIssues([
      { identifier: 'PAN-7', state: 'open', labels: [] },
      { identifier: 'PAN-8', state: 'open', labels: [] },
    ]);

    noteTrackerIssues([{ identifier: 'PAN-8', state: 'open', labels: [] }]);

    expect(mocks.invalidateCachedIssueState).toHaveBeenCalledWith('eltmon', 'overdeck', 7);
    expect(mocks.invalidateCachedIssueState).not.toHaveBeenCalledWith('eltmon', 'overdeck', 8);
  });

  it('a changed issue whose project has no github_repo invalidates nothing but the project is still enqueued (ac3)', () => {
    seedTrackerIssues([{ identifier: 'MIN-1', state: 'open', labels: [] }]);

    noteTrackerIssues([{ identifier: 'MIN-1', state: 'closed', labels: [] }]);

    expect(mocks.invalidateCachedIssueState).not.toHaveBeenCalled();
    expect(mocks.enqueueProjectsResourceRefresh).toHaveBeenCalledWith([MIN_PROJECT], 'tracker:issues-changed');
  });
});

describe('a read model that starts before the kept rows are loaded (PAN-7637)', () => {
  const kept = [{ identifier: 'PAN-7', state: 'closed', labels: [] }, { identifier: 'PAN-8', state: 'open', labels: [] }];

  it('the first loaded rows change nothing, and what the next poll changed does', () => {
    watchTrackerIssues([]);
    noteTrackerIssues(kept);
    expect(mocks.invalidateCachedIssueState).not.toHaveBeenCalled();
    expect(mocks.enqueueProjectsResourceRefresh).not.toHaveBeenCalled();

    // It changed while Overdeck was down.
    noteTrackerIssues([kept[0], { identifier: 'PAN-8', state: 'closed', labels: [] }]);
    expect(mocks.invalidateCachedIssueState.mock.calls).toEqual([['eltmon', 'overdeck', 8]]);
    expect(mocks.enqueueProjectsResourceRefresh).toHaveBeenCalledTimes(1);
  });

  it('rows that are loaded already are the baseline at once', () => {
    watchTrackerIssues(kept);
    noteTrackerIssues([kept[1]]);
    expect(mocks.invalidateCachedIssueState.mock.calls).toEqual([['eltmon', 'overdeck', 7]]);
  });

  it('lets this process reuse the states of issues', () => {
    watchTrackerIssues([]);
    expect(mocks.enableIssueStateCache).toHaveBeenCalledTimes(1);
  });
});
