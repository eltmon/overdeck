/**
 * Route-level regression tests for GET /api/issues/:id/pr (PAN-830, pan-9yn5).
 *
 * Exercises `fetchIssuePullRequest()` and `fetchIssuePullRequestDiff()` — the
 * testable cores of the route handlers. The route shells out to `gh pr list`,
 * `gh pr view`, and `gh pr diff`, so we mock node:child_process exec; we also
 * mock the tracker resolution so non-GH and GH-resolved issues can be exercised
 * without touching projects.yaml.
 *
 * Cases covered:
 *   - Non-GitHub issue → metadata returns { pr: null } without shelling out
 *   - No PR for branch (gh pr list returns empty) → metadata returns { pr: null }
 *   - Happy path → metadata returns parsed pr; diff endpoint returns patch
 *   - gh pr view failure → metadata returns { pr: null, error }
 *   - gh pr diff failure → diff endpoint returns { diff: null, error }
 *
 * Same `vi.hoisted` + `vi.mock('node:child_process')` pattern as
 * approve-push.test.ts so the test stays insulated from the rest of issues.ts.
 */

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getGitHubQuotaDir } from '../../../../../src/lib/github-quota/ledger.js';

const mockExec = vi.fn();
const mockResolveGitHubIssue = vi.fn();

vi.mock('node:child_process', () => ({
  exec: (...args: unknown[]) => {
    const cb = args[args.length - 1] as Function;
    const cmdArgs = args.slice(0, -1);
    const result = mockExec(...cmdArgs);
    Promise.resolve(result).then(
      (val: any) => cb(null, val),
      (err: Error) => cb(err),
    );
    return { unref: vi.fn() };
  },
  execFile: (...args: unknown[]) => {
    const cb = args[args.length - 1] as Function;
    const file = args[0] as string;
    const cmdArgs = args[1] as string[];
    const command = `${file} ${cmdArgs.join(' ')}`;
    const result = mockExec(command);
    Promise.resolve(result).then(
      (val: any) => cb(null, val),
      (err: Error) => cb(err),
    );
    return { unref: vi.fn() };
  },
  spawn: vi.fn(),
}));

vi.mock('../../../../../src/lib/tracker-utils.js', () => ({
  resolveGitHubIssue: (...args: unknown[]) => mockResolveGitHubIssue(...args),
  resolveGitHubPullRequestRepo: (...args: unknown[]) => {
    const resolved = mockResolveGitHubIssue(...args);
    return resolved?.isGitHub ? { owner: resolved.owner, repo: resolved.repo } : null;
  },
  resolveTrackerType: vi.fn(() => 'github'),
}));

// PAN-5153: no repository is covered, matching isGitHubAppConfigured() === false,
// so no test sends a real installation lookup.
vi.mock('../../../../../src/lib/github-app-installations.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/lib/github-app-installations.js')>();
  return { ...actual, appCoversRepo: vi.fn(async () => false) };
});

vi.mock('../../../../../src/lib/github-app.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../src/lib/github-app.js')>();
  return {
    ...actual,
    isGitHubAppConfigured: vi.fn(() => false),
  };
});

// Stub modules imported at issues.ts module scope that are unused by this test.
vi.mock('../../../../../src/lib/projects.js', () => ({
  resolveProjectFromIssue: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(),
  extractTeamPrefix: vi.fn(),
  findProjectByTeam: vi.fn(),
}));
vi.mock('../../../../../src/lib/agents.js', () => ({
  getAgentStateAsync: vi.fn(),
  normalizeAgentId: vi.fn((s: string) => s),
}));
vi.mock('../../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: vi.fn(),
}));

// Import the function under test after mocks.
import {
  fetchIssueCheckRuns,
  fetchIssuePullRequest,
  fetchIssuePullRequestDiff,
} from '../../../../../src/lib/overdeck/pull-requests.js';
import { clearIssuePrTabCacheForTests } from '../../../../../src/dashboard/server/services/pr-tab-cache.js';

const endGitHubPause = () => rmSync(join(getGitHubQuotaDir(), 'pause.json'), { force: true });

beforeEach(() => {
  vi.clearAllMocks();
  clearIssuePrTabCacheForTests();
  // A refusal in one test would hold the reads of the next ones (PAN-7625).
  endGitHubPause();
});

describe('fetchIssuePullRequest — GET /api/issues/:id/pr', () => {
  it('returns { pr: null } when the issue is not a GitHub issue', async () => {
    mockResolveGitHubIssue.mockReturnValue({ isGitHub: false });
    const result = await fetchIssuePullRequest('PAN-830');
    expect(result.pr).toBeNull();
    expect(result.issueId).toBe('PAN-830');
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('returns { pr: null } when no PR exists for the feature or strike branch', async () => {
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });
    // Both branch probes miss: feature/ first, then the strike/ fallback (PAN-2883).
    mockExec.mockResolvedValueOnce({ stdout: '', stderr: '' });
    mockExec.mockResolvedValueOnce({ stdout: '', stderr: '' });

    const result = await fetchIssuePullRequest('PAN-830');

    expect(result.pr).toBeNull();
    expect(mockExec).toHaveBeenCalledTimes(2);
    const [featureCmd] = mockExec.mock.calls[0]!;
    expect(featureCmd).toContain('gh pr list');
    expect(featureCmd).toContain('--head feature/pan-830');
    expect(featureCmd).toContain('eltmon/overdeck');
    const [strikeCmd] = mockExec.mock.calls[1]!;
    expect(strikeCmd).toContain('--head strike/pan-830');
  });

  it('returns an OPEN feature PR without probing the strike head (PAN-6442)', async () => {
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });
    const prJson = {
      number: 642,
      title: 'feat: command deck',
      url: 'https://github.com/eltmon/overdeck/pull/642',
      state: 'OPEN',
      isDraft: false,
      baseRefName: 'main',
      headRefName: 'feature/pan-830',
      author: { login: 'overdeck-agent' },
      createdAt: '2026-04-25T00:00:00Z',
      updatedAt: '2026-04-25T00:00:00Z',
      reviewDecision: null,
      reviewRequests: [],
      statusCheckRollup: [],
      additions: 5,
      deletions: 2,
      changedFiles: 1,
      files: [{ path: 'src/foo.ts', additions: 5, deletions: 2 }],
      labels: [],
      mergeable: 'MERGEABLE',
      body: '',
    };
    mockExec
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 642, state: 'OPEN', mergedAt: null, isCrossRepository: false }]), stderr: '' })
      .mockResolvedValueOnce({ stdout: JSON.stringify(prJson), stderr: '' });

    const result = await fetchIssuePullRequest('PAN-830');

    expect(result.pr?.number).toBe(642);
    expect(result.pr?.title).toBe('feat: command deck');
    expect(mockExec).toHaveBeenCalledTimes(2);
    const [featureCmdCall, viewCmdCall] = mockExec.mock.calls;
    expect(featureCmdCall![0]).toContain('--head feature/pan-830');
    expect(viewCmdCall![0]).toContain('gh pr view 642');
    expect(viewCmdCall![0]).toContain('eltmon/overdeck');
  });

  it('reads the strike PR first for a strike landing, even with the feature PR open too (#4016)', async () => {
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });
    mockExec
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 900, state: 'OPEN', mergedAt: null, isCrossRepository: false }]), stderr: '' })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ number: 900, headRefName: 'strike/pan-830' }), stderr: '' });

    const result = await fetchIssuePullRequest('PAN-830', { preferBranch: 'strike/pan-830' });

    expect(result.pr?.number).toBe(900);
    // PAN-6442: the OPEN strike PR ends the probe; the feature head is not read.
    const [firstProbe, viewCmdCall] = mockExec.mock.calls;
    expect(mockExec).toHaveBeenCalledTimes(2);
    expect(firstProbe![0]).toContain('--head strike/pan-830');
    expect(viewCmdCall![0]).toContain('gh pr view 900');
  });

  it('prefers a merged strike PR over a closed feature PR', async () => {
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });
    const strikePr = {
      number: 3152,
      title: 'fix: strike landing',
      url: 'https://github.com/eltmon/overdeck/pull/3152',
      state: 'MERGED',
      mergedAt: '2026-07-26T12:00:00Z',
      mergeCommit: { oid: '6ac4a3dc11' },
    };
    mockExec
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 3127, state: 'CLOSED', mergedAt: null, isCrossRepository: false }]), stderr: '' })
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 3152, state: 'MERGED', mergedAt: '2026-07-26T12:00:00Z', isCrossRepository: false }]), stderr: '' })
      .mockResolvedValueOnce({ stdout: JSON.stringify(strikePr), stderr: '' });

    const result = await fetchIssuePullRequest('PAN-830');

    expect(result.pr).toMatchObject({
      number: 3152,
      state: 'MERGED',
      mergedAt: '2026-07-26T12:00:00Z',
      mergeCommit: { oid: '6ac4a3dc11' },
    });
    expect(mockExec.mock.calls[2]![0]).toContain('gh pr view 3152');
  });

  it('prefers an open feature PR over a merged strike PR', async () => {
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });
    const featurePr = {
      number: 3127,
      title: 'fix: active feature',
      url: 'https://github.com/eltmon/overdeck/pull/3127',
      state: 'OPEN',
    };
    mockExec
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 3127, state: 'OPEN', mergedAt: null, isCrossRepository: false }]), stderr: '' })
      .mockResolvedValueOnce({ stdout: JSON.stringify(featurePr), stderr: '' });

    const result = await fetchIssuePullRequest('PAN-830');

    expect(result.pr?.number).toBe(3127);
    expect(result.pr?.state).toBe('OPEN');
    // PAN-6442: the OPEN feature PR ends the probe before the strike head is read.
    expect(mockExec).toHaveBeenCalledTimes(2);
    expect(mockExec.mock.calls[1]![0]).toContain('gh pr view 3127');
  });

  it('returns error when gh pr view fails', async () => {
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });
    mockExec
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 642, state: 'OPEN', mergedAt: null, isCrossRepository: false }]), stderr: '' })
      .mockRejectedValueOnce(new Error('gh: not authenticated'));

    const result = await fetchIssuePullRequest('PAN-830');

    expect(result.pr).toBeNull();
    expect(result.error).toContain('gh pr view failed');
    expect(result.error).toContain('not authenticated');
  });

  it('does not cache a failed gh pr view, so the next read asks the forge again (PAN-4821)', async () => {
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });
    mockExec
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 642, state: 'OPEN', mergedAt: null, isCrossRepository: false }]), stderr: '' })
      .mockRejectedValueOnce(new Error('gh: secondary rate limit'));

    const first = await fetchIssuePullRequest('PAN-830');
    expect(first.error).toContain('secondary rate limit');

    mockExec
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 642, state: 'OPEN', mergedAt: null, isCrossRepository: false }]), stderr: '' })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ number: 642, state: 'OPEN' }), stderr: '' });

    endGitHubPause();
    const second = await fetchIssuePullRequest('PAN-830');
    expect(second.pr?.number).toBe(642);
    expect(second.error).toBeUndefined();
    expect(mockExec).toHaveBeenCalledTimes(4); // PAN-6442: one probe per read for an OPEN feature PR
  });

  it('does not cache a failed branch lookup (PAN-4821)', async () => {
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });
    mockExec.mockRejectedValueOnce(new Error('connect ETIMEDOUT'));

    const first = await fetchIssuePullRequest('PAN-830');
    expect(first.error).toContain('gh pr list failed');
    expect(first.error).toContain('ETIMEDOUT');

    mockExec
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 642, state: 'OPEN', mergedAt: null, isCrossRepository: false }]), stderr: '' })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ number: 642, state: 'OPEN' }), stderr: '' });

    const second = await fetchIssuePullRequest('PAN-830');
    expect(second.pr?.number).toBe(642);
  });

  it('still caches an absent answer (PAN-4821)', async () => {
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });
    mockExec.mockResolvedValueOnce({ stdout: '', stderr: '' }).mockResolvedValueOnce({ stdout: '', stderr: '' });

    const first = await fetchIssuePullRequest('PAN-830');
    const second = await fetchIssuePullRequest('PAN-830');

    expect(first.pr).toBeNull();
    expect(first.error).toBeUndefined();
    expect(second.pr).toBeNull();
    expect(second.error).toBeUndefined();
    expect(mockExec).toHaveBeenCalledTimes(2);
  });
});

describe('fetchIssuePullRequestDiff — GET /api/issues/:id/pr/diff', () => {
  it('returns { diff: null } when the issue is not a GitHub issue', async () => {
    mockResolveGitHubIssue.mockReturnValue({ isGitHub: false });
    const result = await fetchIssuePullRequestDiff('PAN-830');
    expect(result.diff).toBeNull();
    expect(result.issueId).toBe('PAN-830');
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('returns patch text on the happy path', async () => {
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });
    mockExec
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 642, state: 'OPEN', mergedAt: null, isCrossRepository: false }]), stderr: '' })
      .mockResolvedValueOnce({ stdout: 'diff --git a/foo b/foo\n+added\n', stderr: '' });

    const result = await fetchIssuePullRequestDiff('PAN-830');

    expect(result.diff).toContain('diff --git');
    expect(result.diff).toContain('+added');
    expect(mockExec).toHaveBeenCalledTimes(2); // PAN-6442: the OPEN feature PR ends the probe
    const [, diffCmdCall] = mockExec.mock.calls;
    expect(diffCmdCall![0]).toContain('gh pr diff 642');
    expect(diffCmdCall![0]).toContain('eltmon/overdeck');
  });

  it('returns error when gh pr diff fails', async () => {
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });
    mockExec
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 642, state: 'OPEN', mergedAt: null, isCrossRepository: false }]), stderr: '' })
      .mockRejectedValueOnce(new Error('diff too large'));

    const result = await fetchIssuePullRequestDiff('PAN-830');

    expect(result.diff).toBeNull();
    expect(result.error).toContain('gh pr diff failed');
  });
});

describe('fetchIssueCheckRuns — GET /api/issues/:id/check-runs', () => {
  it('returns empty checks when the issue is not a GitHub issue', async () => {
    mockResolveGitHubIssue.mockReturnValue({ isGitHub: false });

    const result = await fetchIssueCheckRuns('PAN-830');

    expect(result.pr).toBeNull();
    expect(result.checkRuns).toEqual([]);
    expect(result.summary.total).toBe(0);
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('returns empty checks when no PR exists for the feature or strike branch', async () => {
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });
    // feature/ probe then strike/ fallback, both miss (PAN-2883).
    mockExec.mockResolvedValueOnce({ stdout: '', stderr: '' });
    mockExec.mockResolvedValueOnce({ stdout: '', stderr: '' });

    const result = await fetchIssueCheckRuns('PAN-830');

    expect(result.pr).toBeNull();
    expect(result.checkRuns).toEqual([]);
    expect(mockExec).toHaveBeenCalledTimes(2);
  });

  it('returns normalized check runs and summary counts', async () => {
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });
    const prJson = {
      number: 642,
      url: 'https://github.com/eltmon/overdeck/pull/642',
      headRefName: 'feature/pan-830',
      headRefOid: 'abc123def456',
      mergeable: 'MERGEABLE',
      statusCheckRollup: [{ name: 'lint', conclusion: 'SUCCESS' }],
    };
    const checksJson = {
      total_count: 5,
      check_runs: [
        { id: 1, name: 'build', status: 'completed', conclusion: 'success', html_url: 'https://github/checks/1', app: { name: 'GitHub Actions' } },
        { id: 2, name: 'lint', status: 'completed', conclusion: 'failure', html_url: 'https://github/checks/2' },
        { id: 3, name: 'deploy', status: 'completed', conclusion: 'skipped' },
        { id: 4, name: 'uat', status: 'in_progress', conclusion: null },
        { id: 5, name: 'queue', status: 'queued', conclusion: null },
      ],
    };
    mockExec
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 642, state: 'OPEN', mergedAt: null, isCrossRepository: false }]), stderr: '' })
      .mockResolvedValueOnce({ stdout: JSON.stringify(prJson), stderr: '' })
      .mockResolvedValueOnce({ stdout: JSON.stringify(checksJson), stderr: '' });

    const result = await fetchIssueCheckRuns('PAN-830');

    expect(result.pr?.number).toBe(642);
    expect(result.checkRuns).toHaveLength(5);
    expect(result.checkRuns[0]).toMatchObject({ name: 'build', status: 'completed', conclusion: 'success', app: 'GitHub Actions' });
    expect(result.summary).toMatchObject({ total: 5, passed: 1, failed: 1, skipped: 1, running: 1, pending: 1 });
    const [, , apiCmdCall] = mockExec.mock.calls; // PAN-6442: probe, view, check runs
    expect(apiCmdCall![0]).toContain('gh api');
    expect(apiCmdCall![0]).toContain('repos/eltmon/overdeck/commits/abc123def456/check-runs');
  });

  it('returns PR metadata and an error when gh api fails', async () => {
    mockResolveGitHubIssue.mockReturnValue({
      isGitHub: true,
      owner: 'eltmon',
      repo: 'overdeck',
      number: 830,
    });
    mockExec
      .mockResolvedValueOnce({ stdout: JSON.stringify([{ number: 642, state: 'OPEN', mergedAt: null, isCrossRepository: false }]), stderr: '' })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ number: 642, url: 'https://github/pull/642', headRefName: 'feature/pan-830', mergeable: 'UNKNOWN', statusCheckRollup: [] }), stderr: '' })
      .mockRejectedValueOnce(new Error('gh: not authenticated'));

    const result = await fetchIssueCheckRuns('PAN-830');

    expect(result.pr?.number).toBe(642);
    expect(result.checkRuns).toEqual([]);
    expect(result.error).toContain('gh api check-runs failed');
  });
});
