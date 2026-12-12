/**
 * PAN-6442 FR-17: the repo MR listing asks the direct GitLab client first and
 * spawns `glab api` only when the client is not used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  tryGitLabRepoApi: vi.fn(),
  execFile: vi.fn(),
}));

vi.mock('../gitlab-http-client.js', () => ({ tryGitLabRepoApi: mocks.tryGitLabRepoApi }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: mocks.execFile,
}));

import { readRepoMergeRequests } from '../gitlab-mr-listing.js';

const openRow = { iid: 7, state: 'opened', source_branch: 'feature/pan-6442', web_url: 'https://gitlab.example.com/g/r/-/merge_requests/7' };
const mergedRow = { iid: 6, state: 'merged', source_branch: 'feature/pan-6441' };

describe('readRepoMergeRequests direct reads (PAN-6442)', () => {
  beforeEach(() => {
    mocks.tryGitLabRepoApi.mockReset();
    mocks.execFile.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses the direct client and spawns no glab when it is used', async () => {
    mocks.tryGitLabRepoApi.mockImplementation(async (_repo: string, path: (p: string) => string) => ({
      used: true,
      data: path('g%2Fr').includes('state=opened') ? [openRow] : [mergedRow],
    }));

    const rows = await readRepoMergeRequests('/repos/direct-used');

    expect(rows).toEqual([openRow, mergedRow]);
    expect(mocks.execFile).not.toHaveBeenCalled();
    expect(mocks.tryGitLabRepoApi.mock.calls.map(([repo, path]) => [repo, (path as (p: string) => string)('g%2Fr')])).toEqual([
      ['/repos/direct-used', 'projects/g%2Fr/merge_requests?state=opened&per_page=100&page=1'],
      ['/repos/direct-used', 'projects/g%2Fr/merge_requests?state=merged&order_by=updated_at&per_page=100'],
    ]);
  });

  it('falls back to glab api when the direct client is not used', async () => {
    mocks.tryGitLabRepoApi.mockResolvedValue({ used: false });
    mocks.execFile.mockImplementation((_file: string, args: string[], _opts: unknown, callback: (e: Error | null, out: { stdout: string; stderr: string }) => void) => {
      const rows = String(args[1]).includes('state=opened') ? [openRow] : [mergedRow];
      callback(null, { stdout: JSON.stringify(rows), stderr: '' });
    });

    const rows = await readRepoMergeRequests('/repos/direct-unused');

    expect(rows).toEqual([openRow, mergedRow]);
    expect(mocks.execFile.mock.calls.map(([file, args, opts]) => [file, args, (opts as { cwd: string }).cwd])).toEqual([
      ['glab', ['api', 'projects/:fullpath/merge_requests?state=opened&per_page=100&page=1'], '/repos/direct-unused'],
      ['glab', ['api', 'projects/:fullpath/merge_requests?state=merged&order_by=updated_at&per_page=100'], '/repos/direct-unused'],
    ]);
  });
});
