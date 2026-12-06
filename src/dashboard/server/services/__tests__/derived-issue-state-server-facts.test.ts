/**
 * The server adapter for the FR-6 derivation (PAN-3917).
 *
 * The derivation is shared with the CLI; what the server adds is where the
 * facts come from — the issue cache for the tracker row, the backend inventory
 * for panes. A route that asks for one issue id and nothing else must still
 * see `closed`, and an issue no tracker has answered for must not be reported
 * as open.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getTrackerIssue: vi.fn(),
  getBackendPanes: vi.fn(),
  readFeatureBranchCached: vi.fn(),
  projectPath: null as string | null,
}));

vi.mock('../issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getTrackerIssue: mocks.getTrackerIssue }),
}));
vi.mock('../backend-inventory.js', () => ({
  getBackendPanes: mocks.getBackendPanes,
}));
// PAN-6151: the server door's default branch reader is the cached branch map.
vi.mock('../../../../lib/overdeck/feature-branch-cache.js', () => ({
  readFeatureBranchCached: mocks.readFeatureBranchCached,
  readFeatureBranchesCached: async () => new Map(),
}));
vi.mock('../../../../lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/projects.js')>();
  return {
    ...actual,
    resolveProjectFromIssueSync: (issueId: string) => (mocks.projectPath
      ? { projectKey: 'test', projectName: 'test', projectPath: mocks.projectPath }
      : actual.resolveProjectFromIssueSync(issueId)),
  };
});

import { getDerivedIssueState, loadIssueStatesForProject } from '../derived-issue-state.js';

const offline = {
  now: () => 1_800_000_000_000,
  readPr: async () => null,
  readBranch: async () => null,
  readPaneText: async () => '',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getBackendPanes.mockResolvedValue([]);
  mocks.readFeatureBranchCached.mockResolvedValue(null);
  mocks.projectPath = null;
});

describe('getDerivedIssueState reads the tracker through the shared issue cache', () => {
  it('reports a closed issue as closed even with an open pull request', async () => {
    mocks.getTrackerIssue.mockReturnValue({ open: false, labels: [] });

    const derived = await getDerivedIssueState('PAN-3917', {
      ...offline,
      readPr: async () => ({
        url: 'https://example.test/pr/1', number: 1, reviewState: 'review-requested' as const,
        checks: 'pending' as const, mergeable: null, merged: false,
      }),
    });

    expect(mocks.getTrackerIssue).toHaveBeenCalledWith('PAN-3917');
    expect(derived.state).toBe('closed');
  });

  it('carries the tracker labels, so a parked issue reads as parked', async () => {
    mocks.getTrackerIssue.mockReturnValue({ open: true, labels: ['Parked'] });

    const derived = await getDerivedIssueState('PAN-3917', offline);

    expect(derived.state).toBe('parked');
  });

  it('marks an issue no tracker answered for as unknown rather than open', async () => {
    mocks.getTrackerIssue.mockReturnValue(null);

    const derived = await getDerivedIssueState('PAN-3917', offline);

    expect(derived.trackerUnknown).toBe(true);
    expect(derived.state).not.toBe('closed');
  });
});

describe('getDerivedIssueState reads branch facts from the cached branch map (PAN-6151)', () => {
  const { readBranch: _injected, ...offlineNoBranch } = offline;

  it('routes the branch read to readFeatureBranchCached by default (ac1)', async () => {
    mocks.getTrackerIssue.mockReturnValue({ open: true, labels: [] });
    mocks.projectPath = '/projects/example';
    mocks.readFeatureBranchCached.mockResolvedValue({ name: 'feature/pan-3917', aheadOfMain: 2, pushed: false });

    const derived = await getDerivedIssueState('PAN-3917', offlineNoBranch);

    expect(mocks.readFeatureBranchCached).toHaveBeenCalledWith('/projects/example', 'feature/pan-3917');
    expect(derived.branch).toEqual({ name: 'feature/pan-3917', aheadOfMain: 2, pushed: false });
  });

  it('lets an injected readBranch win (ac2)', async () => {
    mocks.getTrackerIssue.mockReturnValue({ open: true, labels: [] });
    const readBranch = vi.fn(async () => ({ name: 'feature/pan-3917', aheadOfMain: 5, pushed: true }));

    const derived = await getDerivedIssueState('PAN-3917', { ...offlineNoBranch, readBranch });

    expect(readBranch).toHaveBeenCalledTimes(1);
    expect(mocks.readFeatureBranchCached).not.toHaveBeenCalled();
    expect(derived.branch).toEqual({ name: 'feature/pan-3917', aheadOfMain: 5, pushed: true });
  });

  it('uses the cached branch map when the caller supplies the tracker row', async () => {
    mocks.projectPath = '/projects/example';

    await getDerivedIssueState('PAN-3917', { ...offlineNoBranch, issue: { open: true, labels: [] } });

    expect(mocks.readFeatureBranchCached).toHaveBeenCalledWith('/projects/example', 'feature/pan-3917');
  });
});

describe('the batch door', () => {
  it('fills the tracker rows from the cache when the caller has none', async () => {
    mocks.getTrackerIssue.mockImplementation((id: string) =>
      (id === 'PAN-1' ? { open: false, labels: [] } : { open: true, labels: [] }));

    const states = await loadIssueStatesForProject('/tmp/does-not-exist', ['PAN-1', 'PAN-2'], offline);

    expect(states.get('PAN-1')?.state).toBe('closed');
    expect(states.get('PAN-2')?.state).not.toBe('closed');
  });
});
