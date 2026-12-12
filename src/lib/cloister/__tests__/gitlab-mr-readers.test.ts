/**
 * PAN-6442 FR-18: the PR-facts GitLab readers (MR view and approvals) ask the
 * direct GitLab client first and spawn glab only when it is not used.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  tryGitLabSlugApi: vi.fn(),
  execFile: vi.fn(),
}));

vi.mock('../../overdeck/gitlab-http-client.js', () => ({ tryGitLabSlugApi: mocks.tryGitLabSlugApi }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: mocks.execFile,
}));

import { readGitLabMrApprovals, viewGitLabMr } from '../gitlab-mr-readers.js';

const view = { iid: 7, state: 'opened', sha: 'abc123', head_pipeline: { status: 'success' } };
const approvals = { approved: true, approvals_required: 1, approved_by: [{ user: { username: 'reviewer' } }] };

describe('GitLab MR readers (PAN-6442)', () => {
  beforeEach(() => {
    mocks.tryGitLabSlugApi.mockReset();
    mocks.execFile.mockReset();
  });

  it('view and approvals use the direct client when it is used', async () => {
    mocks.tryGitLabSlugApi.mockImplementation(async (_slug: string, path: (p: string) => string) => ({
      used: true,
      data: path('group%2Frepo').endsWith('/approvals') ? approvals : view,
    }));

    await expect(viewGitLabMr('group/repo', 7, 'gitlab.example.com')).resolves.toEqual(view);
    await expect(readGitLabMrApprovals('group/repo', 7, 'gitlab.example.com')).resolves.toEqual(approvals);

    expect(mocks.execFile).not.toHaveBeenCalled();
    // The MR URL's host goes to the client (CodeRabbit 4899754788).
    expect(mocks.tryGitLabSlugApi.mock.calls.map((call) => call[2])).toEqual(['gitlab.example.com', 'gitlab.example.com']);
    expect(mocks.tryGitLabSlugApi.mock.calls.map(([slug, path]) => [slug, (path as (p: string) => string)('group%2Frepo')])).toEqual([
      ['group/repo', 'projects/group%2Frepo/merge_requests/7'],
      ['group/repo', 'projects/group%2Frepo/merge_requests/7/approvals'],
    ]);
  });

  it('both fall back to glab when it is not', async () => {
    mocks.tryGitLabSlugApi.mockResolvedValue({ used: false });
    mocks.execFile.mockImplementation((_file: string, args: string[], _opts: unknown, callback: (e: Error | null, out: { stdout: string; stderr: string }) => void) => {
      callback(null, { stdout: JSON.stringify(args[0] === 'api' ? approvals : view), stderr: '' });
    });

    await expect(viewGitLabMr('group/repo', 7)).resolves.toEqual(view);
    await expect(readGitLabMrApprovals('group/repo', 7)).resolves.toEqual(approvals);

    expect(mocks.execFile.mock.calls.map(([file, args]) => [file, args])).toEqual([
      ['glab', ['mr', 'view', '7', '-R', 'group/repo', '-F', 'json']],
      ['glab', ['api', 'projects/group%2Frepo/merge_requests/7/approvals']],
    ]);
  });
});
