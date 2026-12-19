/**
 * PAN-6658 WI-5: read-only git primitives against fixture repos.
 *
 * Fixture git calls run isolated from the session running the tests (agent
 * git guard stripped from PATH, clean identity); the code under test runs
 * with process.env.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { branchChangedPaths, commitPaths, logCommits, refResolves, resolveBaseRef, uncommittedPaths } from '../git-reads.js';

const fixtureEnv: NodeJS.ProcessEnv = (() => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':'),
    OVERDECK_PAN_GIT_OP: '1',
    GIT_AUTHOR_NAME: 'arch-map', GIT_AUTHOR_EMAIL: 'arch-map@example.test',
    GIT_COMMITTER_NAME: 'arch-map', GIT_COMMITTER_EMAIL: 'arch-map@example.test',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
  };
  delete env.OVERDECK_AGENT_ID;
  delete env.OVERDECK_CONVERSATION;
  return env;
})();

let root: string;
let repo: string;

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: repo, env: fixtureEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitFile(path: string, content: string, message: string): string {
  writeFileSync(join(repo, path), content);
  git(['add', '--', path]);
  git(['commit', '--quiet', '-m', message]);
  return git(['rev-parse', 'HEAD']);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6658-git-reads-'));
  repo = join(root, 'repo');
  execFileSync('git', ['init', '--quiet', '-b', 'main', repo], { env: fixtureEnv, stdio: 'ignore' });
  commitFile('base.txt', 'base\n', 'base');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('branchChangedPaths', () => {
  it('reports every file a branch changed against main', async () => {
    git(['switch', '--quiet', '-c', 'feature/x']);
    commitFile('a.txt', 'a\n', 'add a');
    commitFile('b.txt', 'b\n', 'add b');
    git(['switch', '--quiet', 'main']);
    commitFile('main-only.txt', 'm\n', 'main moves on');
    expect((await branchChangedPaths(repo, 'feature/x', 'main')).sort()).toEqual(['a.txt', 'b.txt']);
  });
});

describe('uncommittedPaths', () => {
  it('lists untracked, modified and both sides of a staged rename', async () => {
    commitFile('old.txt', 'old\n', 'add old');
    writeFileSync(join(repo, 'base.txt'), 'changed\n');
    writeFileSync(join(repo, 'new file.txt'), 'untracked\n');
    git(['mv', 'old.txt', 'renamed.txt']);
    expect((await uncommittedPaths(repo)).sort()).toEqual(['base.txt', 'new file.txt', 'old.txt', 'renamed.txt']);
  });

  it('returns nothing for a clean tree', async () => {
    expect(await uncommittedPaths(repo)).toEqual([]);
  });
});

describe('commitPaths', () => {
  it('lists the files of a squash commit', async () => {
    writeFileSync(join(repo, 'x.ts'), 'x\n');
    writeFileSync(join(repo, 'y.ts'), 'y\n');
    git(['add', '--', 'x.ts', 'y.ts']);
    git(['commit', '--quiet', '-m', 'squash']);
    expect((await commitPaths(repo, git(['rev-parse', 'HEAD'])))?.sort()).toEqual(['x.ts', 'y.ts']);
  });

  it('lists the whole tree of a root commit', async () => {
    const rootSha = git(['rev-list', '--max-parents=0', 'HEAD']);
    expect(await commitPaths(repo, rootSha)).toEqual(['base.txt']);
  });

  it('returns null for an absent or malformed sha', async () => {
    expect(await commitPaths(repo, '0123456789abcdef0123456789abcdef01234567')).toBeNull();
    expect(await commitPaths(repo, '--output=x')).toBeNull();
  });
});

describe('refResolves and resolveBaseRef', () => {
  it('prefers origin/<branch> when that ref exists', async () => {
    expect(await resolveBaseRef(repo, 'main')).toBe('main');
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    expect(await resolveBaseRef(repo, 'main')).toBe('origin/main');
  });

  it('answers false and null for refs that do not exist', async () => {
    expect(await refResolves(repo, 'nope')).toBe(false);
    expect(await resolveBaseRef(repo, 'nope')).toBeNull();
  });
});

describe('logCommits', () => {
  it('reports truncated when more commits exist than max', async () => {
    commitFile('second.txt', '2\n', 'second commit');
    const { commits, truncated } = await logCommits(repo, ['HEAD'], 1);
    expect(truncated).toBe(true);
    expect(commits).toHaveLength(1);
    expect(commits[0]).toMatchObject({ subject: 'second commit', paths: ['second.txt'] });
    expect(commits[0].sha).toMatch(/^[0-9a-f]{40}$/);
    expect(Number.isNaN(Date.parse(commits[0].authoredAt))).toBe(false);
  });

  it('reads a range with every file of every commit', async () => {
    const from = git(['rev-parse', 'HEAD']);
    commitFile('one.txt', '1\n', 'one');
    commitFile('two.txt', '2\n', 'two');
    const { commits, truncated } = await logCommits(repo, [`${from}..HEAD`], 10);
    expect(truncated).toBe(false);
    expect(commits.map((c) => c.paths)).toEqual([['two.txt'], ['one.txt']]);
  });

  it('passes fixed log options before the revisions', async () => {
    const { commits } = await logCommits(repo, ['HEAD'], 10, ['--first-parent']);
    expect(commits.map((c) => c.subject)).toEqual(['base']);
  });
});
