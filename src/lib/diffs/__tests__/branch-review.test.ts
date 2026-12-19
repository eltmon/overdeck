import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

import { findStackParent, listReviewBranches, parseUpstreamTrack, reviewBaseFor } from '../branch-review.js';

const execFileSpy = vi.mocked(execFile);

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
};

let testRoot: string;

function git(dir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: dir, env: gitEnv, encoding: 'utf-8' }).trim();
}

function initRepo(dir: string, branch = 'main'): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', branch]);
  commit(dir, 'base.txt');
}

function commit(dir: string, file: string): string {
  writeFileSync(join(dir, file), `${file}\n`);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', `add ${file}`]);
  return git(dir, ['rev-parse', 'HEAD']);
}

beforeAll(() => {
  testRoot = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6703-branch-review-')));
});

afterAll(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

/** main -> feat-a (2 commits) -> feat-b (1 more), plus `same` at main's sha. */
function stackRepo(name: string): string {
  const repo = join(testRoot, name);
  initRepo(repo);
  git(repo, ['branch', 'same']);
  git(repo, ['checkout', '-q', '-b', 'feat-a']);
  commit(repo, 'a1.txt');
  commit(repo, 'a2.txt');
  git(repo, ['checkout', '-q', '-b', 'feat-b']);
  commit(repo, 'b1.txt');
  git(repo, ['checkout', '-q', 'main']);
  return repo;
}

describe('listReviewBranches', () => {
  it('detects a stacked branch and counts commits from its base', async () => {
    const repo = stackRepo('stack');
    const result = await listReviewBranches(repo, null);
    const byName = Object.fromEntries(result.branches.map((branch) => [branch.name, branch]));

    expect(result.defaultBase).toEqual({ ref: 'main', sha: git(repo, ['rev-parse', 'main']) });
    expect(result.truncated).toBe(false);
    expect(byName['feat-b']).toMatchObject({
      parent: 'feat-a', base: 'feat-a', ahead: 3, aheadOfBase: 1, aheadCapped: false,
      sha: git(repo, ['rev-parse', 'feat-b']), subject: 'add b1.txt', upstream: null,
    });
    expect(byName['feat-a']).toMatchObject({ parent: null, base: 'main', ahead: 2, aheadOfBase: 2 });
  });

  it('lists neither the local main nor a branch at main\'s sha', async () => {
    const repo = stackRepo('excluded');
    const names = (await listReviewBranches(repo, null)).branches.map((branch) => branch.name).sort();
    expect(names).toEqual(['feat-a', 'feat-b']);
  });

  it('returns no branches when there is no default base', async () => {
    const repo = join(testRoot, 'no-base');
    initRepo(repo, 'work');
    git(repo, ['checkout', '-q', '-b', 'other']);
    commit(repo, 'o.txt');
    expect(await listReviewBranches(repo, null)).toEqual({ repoRoot: repo, defaultBase: null, branches: [], truncated: false });
  });

  it('reports upstream status from the tracking ref', async () => {
    const repo = stackRepo('upstream');
    const featA = git(repo, ['rev-parse', 'feat-a']);
    git(repo, ['remote', 'add', 'origin', 'https://example.invalid/never-fetched.git']);
    git(repo, ['update-ref', 'refs/remotes/origin/feat-a', `${featA}~1`]);
    git(repo, ['branch', '--set-upstream-to=origin/feat-a', 'feat-a']);
    const byName = Object.fromEntries((await listReviewBranches(repo, null)).branches.map((branch) => [branch.name, branch]));
    expect(byName['feat-a'].upstream).toEqual({ ref: 'origin/feat-a', ahead: 1, behind: 0, gone: false });
  });

  it('runs at most 8 git processes at once', async () => {
    const repo = join(testRoot, 'many');
    initRepo(repo);
    for (let i = 0; i < 12; i++) {
      git(repo, ['checkout', '-q', '-b', `topic-${i}`, 'main']);
      commit(repo, `t${i}.txt`);
    }
    git(repo, ['checkout', '-q', 'main']);

    let inFlight = 0;
    let maxInFlight = 0;
    const actual = execFileSpy.getMockImplementation()!;
    execFileSpy.mockImplementation(((...args: unknown[]) => {
      const callback = args[args.length - 1] as (...result: unknown[]) => void;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return (actual as (...a: unknown[]) => unknown)(...args.slice(0, -1), (...result: unknown[]) => {
        inFlight--;
        callback(...result);
      });
    }) as typeof execFile);
    try {
      const result = await listReviewBranches(repo, null);
      expect(result.branches).toHaveLength(12);
    } finally {
      execFileSpy.mockImplementation(actual);
    }
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(8);
  });
});

describe('parseUpstreamTrack', () => {
  it.each([
    ['', { ahead: 0, behind: 0, gone: false }],
    ['[ahead 2]', { ahead: 2, behind: 0, gone: false }],
    ['[behind 1]', { ahead: 0, behind: 1, gone: false }],
    ['[ahead 2, behind 1]', { ahead: 2, behind: 1, gone: false }],
    ['[gone]', { ahead: 0, behind: 0, gone: true }],
  ])('parses %j', (track, expected) => {
    expect(parseUpstreamTrack(track)).toEqual(expected);
  });
});

describe('reviewBaseFor', () => {
  it('returns the stack parent for a stacked branch and the default base for a sha head', async () => {
    const repo = stackRepo('review-base-for');
    expect(await reviewBaseFor(repo, 'feat-b', null)).toEqual({ ref: 'feat-a', stackedOn: 'feat-a' });
    expect(await reviewBaseFor(repo, 'feat-a', null)).toEqual({ ref: 'main', stackedOn: null });
    expect(await reviewBaseFor(repo, git(repo, ['rev-parse', 'feat-b']), null)).toEqual({ ref: 'main', stackedOn: null });
  });

  it('returns null when there is no default base', async () => {
    const repo = join(testRoot, 'review-base-none');
    initRepo(repo, 'work');
    expect(await reviewBaseFor(repo, 'work', null)).toBeNull();
  });
});

describe('findStackParent', () => {
  it('picks the nearest parent and breaks a same-sha tie by name', () => {
    const head = { name: 'head', sha: 's0' };
    const ahead = ['s0', 's1', 's2'];
    expect(findStackParent(ahead, head, [
      { name: 'zeta', sha: 's1' },
      { name: 'alpha', sha: 's1' },
      { name: 'far', sha: 's2' },
      { name: 'twin', sha: 's0' },
      { name: 'head', sha: 's1' },
      { name: 'elsewhere', sha: 'x9' },
    ])).toEqual({ name: 'alpha', index: 1 });
  });

  it('returns null when no other branch tip is among the head commits', () => {
    expect(findStackParent(['s0'], { name: 'h', sha: 's0' }, [{ name: 'main', sha: 'b0' }])).toBeNull();
  });
});
