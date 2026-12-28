/** PAN-7419: what moves the mark under which the close-out keeps why an issue waits. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../tracker-utils.js', async (original) => ({
  ...(await original<typeof import('../../tracker-utils.js')>()),
  resolveGitHubPullRequestRepo: () => ({ owner: 'acme', repo: 'web' }),
}));
const members = vi.hoisted(() => ({ list: null as unknown[] | null, unreadable: false }));
vi.mock('../../workspace-manager/issue-members.js', async (original) => ({
  ...(await original<typeof import('../../workspace-manager/issue-members.js')>()),
  hasRegisteredMembers: () => {
    if (members.unreadable) throw new Error('the record is not valid JSON');
    return members.list !== null;
  },
  resolveIssueMembers: () => members.list,
  adoptedHomePullRequest: () => null, reviewBranchFor: (id: string) => `feature/${id.toLowerCase()}`,
}));

import { setDeferred } from '../../github-state/deferred.js';
import { setGitHubLocalState, type GitHubLocalState, type LocalPullRequest } from '../../github-state/local-state.js';
import { closeOutChangeMark } from '../auto-close-out-deps.js';

const pr = (number: number, headBranch: string, title: string, state: 'open' | 'merged' = 'merged') => ({
  key: { host: 'github.com', repository: 'acme/web', number }, headBranch, title, state, updatedAt: '2026-12-26T10:00:00Z',
}) as LocalPullRequest;
let open: LocalPullRequest[] | null;
let finished: LocalPullRequest[] | null;
/** Of the other member's repository. */
let elsewhere: LocalPullRequest[] | null;
let unregister: () => void;
const refresh = vi.fn(async () => {});
const answer = <T>(value: T | null) => (value === null ? null : { value, confirmedAt: 1, restored: false });
const mark = (updatedAt: string | undefined = 'u1') => closeOutChangeMark({ issueId: 'WEB-7', labels: [], ...(updatedAt ? { updatedAt } : {}) });

beforeEach(() => {
  open = [];
  finished = [pr(1, 'feature/web-7', 'WEB-7: one')];
  elsewhere = [];
  Object.assign(members, { list: null, unreadable: false });
  unregister = setGitHubLocalState({
    openPullRequests: (repository: string) => answer(repository === 'acme/web' ? open : []),
    finishedPullRequests: (repository: string) => answer(repository === 'acme/web' ? finished : elsewhere), refresh,
  } as unknown as GitHubLocalState);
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

  it('says that the turn of a repository has not come, of another member too (PAN-7683)', () => {
    try {
      setDeferred(['Acme/web'], 60_000);
      expect(mark()).toMatchObject({ updatedAt: 'u1' });
      finished = null;
      expect(mark()).toBe('deferred');
      finished = [];
      elsewhere = null;
      setDeferred(['acme/api'], 60_000);
      members.list = [{ key: 'web', config: { github_repo: 'acme/web' }, entry: { key: 'web' }, isHome: true }, { key: 'api', config: { github_repo: 'acme/api' }, entry: { key: 'api' }, isHome: false }] as never;
      expect(mark()).toBe('deferred');
      setDeferred([], 0);
      expect(mark()).toBeNull();
    } finally {
      setDeferred([], 0);
    }
  });

  it('is undefined where a change would not show', () => {
    expect(closeOutChangeMark({ issueId: 'WEB-7', labels: [] })).toBeUndefined();
    unregister();
    expect(mark()).toBeUndefined();
  });

  describe('of an issue that spans projects (PAN-7441)', () => {
    const member = (key: string, config: object, entry: object = {}) => ({ key, config, entry: { key, ...entry }, isHome: key === 'web' });
    const home = member('web', { github_repo: 'acme/web' });
    const HOME_PR = '#1 merged 2026-12-26T10:00:00Z';

    it('has the pull requests of every member, and keeps the form of those in the home project', () => {
      const alone = mark();
      members.list = [home, member('api', { github_repo: 'acme/api' })];
      expect(mark()).toEqual(alone);
      expect(alone!.pullRequests).toEqual([HOME_PR]);
      // A member's pull request counts by its branch; that another one there names the issue in its title says nothing.
      elsewhere = [pr(4, 'feature/web-7', 'api part'), pr(5, 'other', 'WEB-7: not from the member branch')];
      expect(mark()!.pullRequests).toEqual([HOME_PR, 'acme/api#4 merged 2026-12-26T10:00:00Z']);
    });

    it('finds an adopted member by its number and by its own branch', () => {
      members.list = [home, member('api', { github_repo: 'acme/api' }, { branch: 'fix/login', adopted: { number: 4 } })];
      elsewhere = [pr(4, 'renamed', 'one'), pr(6, 'fix/login', 'two'), pr(7, 'feature/web-7', 'three')];
      expect(mark()!.pullRequests).toEqual([HOME_PR, 'acme/api#4 merged 2026-12-26T10:00:00Z', 'acme/api#6 merged 2026-12-26T10:00:00Z']);
    });

    it('is null while one member is not known, and asks for that one', () => {
      members.list = [home, member('api', { github_repo: 'acme/api' })];
      elsewhere = null;
      expect(mark()).toBeNull();
      expect(refresh.mock.calls).toEqual([[{ repository: 'acme/api' }]]);
    });

    it('is undefined for a member that is not on GitHub, and for a record that cannot be read', () => {
      members.list = [home, member('api', { gitlab_repo: 'acme/api' })];
      expect(mark()).toBeUndefined();
      members.unreadable = true;
      expect(mark()).toBeUndefined();
    });
  });
});
