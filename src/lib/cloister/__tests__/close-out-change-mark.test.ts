/** PAN-7419: what moves the mark under which the close-out keeps why an issue waits. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../tracker-utils.js', async (original) => ({
  ...(await original<typeof import('../../tracker-utils.js')>()),
  resolveGitHubPullRequestRepo: () => ({ owner: 'acme', repo: 'web' }),
}));
const members = vi.hoisted(() => ({ has: false }));
vi.mock('../../workspace-manager/issue-members.js', async (original) => ({
  ...(await original<typeof import('../../workspace-manager/issue-members.js')>()),
  hasRegisteredMembers: () => members.has, adoptedHomePullRequest: () => null, reviewBranchFor: (id: string) => `feature/${id.toLowerCase()}`,
}));

import { setGitHubLocalState, type GitHubLocalState, type LocalPullRequest } from '../../github-state/local-state.js';
import { closeOutChangeMark } from '../auto-close-out-deps.js';

const pr = (number: number, headBranch: string, title: string, state: 'open' | 'merged' = 'merged') => ({
  key: { host: 'github.com', repository: 'acme/web', number }, headBranch, title, state, updatedAt: '2026-12-26T10:00:00Z',
}) as LocalPullRequest;
let open: LocalPullRequest[] | null;
let finished: LocalPullRequest[] | null;
let unregister: () => void;
const refresh = vi.fn(async () => {});
const answer = <T>(value: T | null) => (value === null ? null : { value, confirmedAt: 1, restored: false });
const mark = (updatedAt: string | undefined = 'u1') => closeOutChangeMark({ issueId: 'WEB-7', labels: [], ...(updatedAt ? { updatedAt } : {}) });

beforeEach(() => {
  open = [];
  finished = [pr(1, 'feature/web-7', 'WEB-7: one')];
  members.has = false;
  unregister = setGitHubLocalState({ openPullRequests: () => answer(open), finishedPullRequests: () => answer(finished), refresh } as unknown as GitHubLocalState);
});
afterEach(() => { unregister(); refresh.mockClear(); });

describe('closeOutChangeMark', () => {
  it('stays while other issues and pull requests of the repository change', () => {
    const before = mark();
    open = [pr(9, 'feature/web-70', 'WEB-70: another')];
    finished = [...finished!, pr(8, 'feature/web-17', 'WEB-17: another')];
    expect(mark()).toEqual(before);
  });

  it('moves with the issue, and with a pull request that names it by branch or title', () => {
    const before = mark();
    expect(mark('u2')).toEqual({ ...before, updatedAt: 'u2' });
    open = [pr(9, 'fix/web-7-again', 'more', 'open')];
    const second = mark();
    expect(second!.pullRequests).toEqual(['#9 open 2026-12-26T10:00:00Z', ...before!.pullRequests]);
    open = [pr(9, 'cleanup', 'WEB-7: the rest', 'open')];
    expect(mark()).toEqual(second);
    finished = [...finished!, pr(9, 'cleanup', 'WEB-7: the rest')];
    open = [];
    expect(mark()!.pullRequests).toContain('#9 merged 2026-12-26T10:00:00Z');
  });

  it('is null while the repository is not known, and asks for it', () => {
    finished = null;
    expect(mark()).toBeNull();
    expect(refresh).toHaveBeenCalledWith({ repository: 'acme/web' });
  });

  it('is undefined where a change would not show', () => {
    expect(closeOutChangeMark({ issueId: 'WEB-7', labels: [] })).toBeUndefined();
    members.has = true;
    expect(mark()).toBeUndefined();
    members.has = false;
    unregister();
    expect(mark()).toBeUndefined();
  });
});
