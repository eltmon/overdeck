/** PAN-7440: the head GitHub is known to have, for real checkouts and a fake GitHub state. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setGitHubLocalState, type GitHubLocalState, type LocalAnswer } from '../../../../src/lib/github-state/local-state.js';
import { knownRemoteHead } from '../../../../src/lib/workspaces/remote-head.js';

const answer = <T>(value: T, restored = false): LocalAnswer<T> => ({ value, confirmedAt: 42, restored });

describe('knownRemoteHead', () => {
  let repo: string;
  let commit: string;
  let release: () => void = () => {};
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf-8' }).trim();
  const github = (state: { main?: LocalAnswer<{ sha: string; checks: 'none' }>; pr?: LocalAnswer<object> }) => {
    release();
    release = setGitHubLocalState({
      defaultBranch: (repository) => (repository === 'o/r' ? state.main ?? null : null),
      pullRequestByHead: (repository, branch) => (repository === 'o/r' && branch === 'feature/x' ? state.pr ?? null : null),
    } as Partial<GitHubLocalState> as GitHubLocalState);
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'pan-remote-head-'));
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'one');
    commit = git('rev-parse', 'HEAD');
    git('remote', 'add', 'origin', 'git@github.com:o/r.git');
    for (const branch of ['main', 'feature/x']) git('update-ref', `refs/remotes/origin/${branch}`, commit);
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  });

  afterEach(() => {
    release();
    release = () => {};
    rmSync(repo, { recursive: true, force: true });
  });

  it('reads the default branch, by its name and as origin/HEAD', async () => {
    github({ main: answer({ sha: 'new', checks: 'none' }) });
    const known = { head: 'new', tracking: commit, confirmedAt: 42 };
    expect(await knownRemoteHead(repo, 'origin/main')).toEqual(known);
    expect(await knownRemoteHead(repo, 'origin/HEAD')).toEqual(known);
  });

  it('reads another branch from its open pull request', async () => {
    github({ pr: answer({ state: 'open', fromFork: false, headSha: 'pr' }) });
    expect(await knownRemoteHead(repo, 'origin/feature/x')).toEqual({ head: 'pr', tracking: commit, confirmedAt: 42 });
  });

  it.each([
    ['no pull request', {}],
    ['a pull request from a fork', { pr: answer({ state: 'open', fromFork: true, headSha: 'pr' }) }],
    ['a pull request without a known head', { pr: answer({ state: 'open', fromFork: false, headSha: null }) }],
    ['a finished pull request', { pr: answer({ state: 'merged', fromFork: false, headSha: 'pr' }) }],
    ['only restored state', { pr: answer({ state: 'open', fromFork: false, headSha: 'pr' }, true) }],
  ])('knows nothing with %s', async (_case, state) => {
    github(state);
    expect(await knownRemoteHead(repo, 'origin/feature/x')).toBeNull();
  });

  it('knows nothing without a GitHub state, for another host, or without the tracking ref', async () => {
    expect(await knownRemoteHead(repo, 'origin/main')).toBeNull();
    github({ main: answer({ sha: 'new', checks: 'none' }), pr: answer({ state: 'open', fromFork: false, headSha: 'pr' }) });
    git('update-ref', '-d', 'refs/remotes/origin/feature/x');
    expect(await knownRemoteHead(repo, 'origin/feature/x')).toBeNull();
    git('remote', 'add', 'lab', 'https://gitlab.com/o/r.git');
    git('update-ref', 'refs/remotes/lab/main', commit);
    expect(await knownRemoteHead(repo, 'lab/main')).toBeNull();
  });
});
