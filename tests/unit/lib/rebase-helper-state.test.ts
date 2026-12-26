/**
 * How `pan done` updates a branch from its target and pushes it (PAN-7390). PAN-5754: it runs outside the
 * agent's sandbox, so it never continues a rebase it finds. PAN-6692: it runs git only through the workspace's registered git dir,
 * never through the agent-writable `.git` file. Real git, in a temp origin, a registered checkout
 * and a worktree of it.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { MergeSet } from '../../../src/lib/merge-set.js';
import { pushBranches, updateBranches, type RebaseAllResult } from '../../../src/lib/rebase-helper.js';

const GIT_ENV_KEYS = ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'] as const;

let root: string;
let origin: string;
let seed: string;
let checkout: string;
let clone: string;
let saved: Record<string, string | undefined>;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitFile(cwd: string, file: string, content: string, message: string): void {
  mkdirSync(join(cwd, file, '..'), { recursive: true });
  writeFileSync(join(cwd, file), content);
  git(cwd, 'add', '--', file);
  git(cwd, 'commit', '-q', '--no-verify', '-m', message);
}

beforeEach(() => {
  saved = Object.fromEntries(GIT_ENV_KEYS.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  });
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5754-rebase-')));
  origin = join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  seed = join(root, 'seed');
  git(root, 'clone', '-q', origin, seed);
  git(seed, 'checkout', '-q', '-b', 'main');
  commitFile(seed, '.pan/state.json', 'base\n', 'base');
  git(seed, 'push', '-q', 'origin', 'main');

  // The project's registered checkout, and the issue workspace as a worktree of it.
  checkout = join(root, 'checkout');
  git(root, 'clone', '-q', origin, checkout);
  clone = join(root, 'workspace');
  git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/pan-1', clone, 'origin/main');
  commitFile(clone, '.pan/state.json', 'feature\n', 'feature change');
  git(clone, 'push', '-q', 'origin', 'feature/pan-1');

  // main moves on with a conflicting change to the same planning file.
  commitFile(seed, '.pan/state.json', 'main\n', 'main change');
  git(seed, 'push', '-q', 'origin', 'main');
});

afterEach(() => {
  for (const key of GIT_ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

const mergeSet = (): MergeSet => ({
  issueId: 'PAN-1',
  projectKey: 'p',
  projectPath: root,
  workspaceType: 'monorepo',
  status: 'ready',
  createdAt: '2026-12-04T00:00:00.000Z',
  updatedAt: '2026-12-04T00:00:00.000Z',
  repos: [{
    repoKey: 'p', repoPath: checkout, forge: 'github', sourceBranch: 'feature/pan-1', targetBranch: 'main',
    reviewStatus: 'passed', testStatus: 'passed', rebaseStatus: 'pending', verificationStatus: 'pending',
    mergeStatus: 'ready', mergeOrder: 0, required: true,
  }],
} as unknown as MergeSet);

const MERGE_SUBJECT = "Merge remote-tracking branch 'origin/main' into feature/pan-1";
const published = (): string => git(origin, 'rev-parse', 'refs/heads/feature/pan-1');

/** What `pan done` does with no check in between; the result is the update's. */
async function updateAndPush(): Promise<RebaseAllResult> {
  const update = await updateBranches(clone, mergeSet());
  if (update.success) expect((await pushBranches(clone, mergeSet(), update.results)).firstFailure).toBeUndefined();
  return update;
}

describe('updateBranches and pushBranches (PAN-7390)', () => {
  it('merges the target in without pushing, and a plain push is accepted afterwards', async () => {
    const before = published();

    const result = await updateBranches(clone, mergeSet());

    expect(result.results).toEqual([
      { repoKey: 'p', outcome: 'updated', dir: clone, head: git(clone, 'rev-parse', 'HEAD'), lockfileChanged: false },
    ]);
    expect(git(clone, 'merge-base', '--is-ancestor', git(origin, 'rev-parse', 'refs/heads/main'), 'HEAD')).toBe('');
    expect(git(clone, 'merge-base', '--is-ancestor', before, 'HEAD')).toBe('');
    expect(git(clone, 'status', '--porcelain')).toBe('');
    expect(git(clone, 'log', '-1', '--format=%B')).toBe(MERGE_SUBJECT);
    expect(published()).toBe(before);

    git(clone, 'push', '-q', 'origin', 'feature/pan-1');
    expect(published()).toBe(result.results[0]?.head);
  });

  it('names only the source files of a conflict and leaves the workspace alone', async () => {
    commitFile(seed, 'app/a.txt', 'main\n', 'main source');
    git(seed, 'push', '-q', 'origin', 'main');
    commitFile(clone, 'app/a.txt', 'feature\n', 'feature source');
    const head = git(clone, 'rev-parse', 'HEAD');
    const before = published();

    const result = await updateBranches(clone, mergeSet());

    // `.pan/state.json` conflicts too, and is not named.
    expect(result.firstFailure).toMatchObject({ outcome: 'conflict', dir: clone, conflictFiles: ['app/a.txt'] });
    expect(git(clone, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(clone, 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(clone, 'app/a.txt'), 'utf-8')).toBe('feature\n');
    expect(published()).toBe(before);
  });

  it('reports a lockfile the target changed', async () => {
    commitFile(seed, 'bun.lock', 'main\n', 'bump');
    git(seed, 'push', '-q', 'origin', 'main');
    expect((await updateBranches(clone, mergeSet())).results[0]?.lockfileChanged).toBe(true);
  });

  it('refuses to push when the workspace got another commit after the update', async () => {
    const before = published();
    const update = await updateBranches(clone, mergeSet());
    commitFile(clone, 'late.txt', 'late\n', 'late');

    const result = await pushBranches(clone, mergeSet(), update.results);

    expect(result.firstFailure).toMatchObject({ outcome: 'error', message: expect.stringContaining('new commit meanwhile') });
    expect(published()).toBe(before);
  });
});

describe('pan done rebase state (PAN-5754)', () => {
  it('refuses to continue a rebase that was already in progress, and runs none of its steps', async () => {
    git(clone, 'fetch', '-q', 'origin', 'main');
    expect(() => git(clone, 'rebase', 'origin/main')).toThrow();
    const todo = join(git(clone, 'rev-parse', '--path-format=absolute', '--git-path', 'rebase-merge'), 'git-rebase-todo');
    const marker = join(root, 'step-ran');
    appendFileSync(todo, `exec touch '${marker}'\n`);

    const result = await updateBranches(clone, mergeSet());
    expect(result.success).toBe(false);
    expect(result.firstFailure?.message).toMatch(/already in progress/);
    expect(existsSync(marker)).toBe(false);
    // Nothing was pushed from the half-finished rebase.
    expect(git(clone, 'rev-parse', 'origin/feature/pan-1')).toBe(git(clone, 'rev-parse', 'feature/pan-1'));
  });
});

describe('pan done refuses a cleanly paused rebase (PAN-6007)', () => {
  it('does not push the mid-rebase HEAD of a rebase stopped at a break', async () => {
    commitFile(clone, 'work.txt', 'work\n', 'workspace change');
    git(clone, 'push', '-q', 'origin', 'feature/pan-1');
    const before = published();
    git(clone, 'fetch', '-q', 'origin', 'main');
    // Stop on the target commit, before any feature commit is replayed: the tree is clean.
    // The variable, not `sequence.editor`: agent shells set GIT_SEQUENCE_EDITOR=false, which beats config.
    execFileSync('git', ['rebase', '-i', 'origin/main'], {
      cwd: clone, stdio: 'pipe', env: { ...process.env, GIT_SEQUENCE_EDITOR: "sed -i.bak '1i break'" },
    });
    expect(git(clone, 'status', '--porcelain')).toBe('');
    expect(git(clone, 'rev-parse', 'HEAD')).toBe(git(clone, 'rev-parse', 'origin/main'));

    const result = await updateBranches(clone, mergeSet());

    expect(result.success).toBe(false);
    expect(result.firstFailure?.message).toMatch(/already in progress/);
    expect(published()).toBe(before);
  });
});

describe('pan done planning-file conflicts (PAN-6007)', () => {
  /** A file's content on the pushed feature branch; null when the branch does not have it. */
  function pushed(file: string): string | null {
    const listed = git(origin, 'ls-tree', '--name-only', 'refs/heads/feature/pan-1', '--', file);
    return listed === '' ? null : git(origin, 'show', `refs/heads/feature/pan-1:${file}`);
  }

  function removeFile(cwd: string, file: string, message: string): void {
    git(cwd, 'rm', '-q', '--', file);
    git(cwd, 'commit', '-q', '--no-verify', '-m', message);
  }

  /** Put `file` on main, and make the workspace branch start from that main. */
  function seedShared(file: string): void {
    commitFile(seed, file, 'base\n', `add ${file}`);
    git(seed, 'push', '-q', 'origin', 'main');
    git(clone, 'fetch', '-q', 'origin', 'main');
    git(clone, 'reset', '-q', '--hard', 'origin/main');
  }

  async function updateFromMain(): Promise<void> {
    git(seed, 'push', '-q', 'origin', 'main');
    const head = git(clone, 'rev-parse', 'HEAD');
    const result = await updateAndPush();
    expect(result.firstFailure).toBeUndefined();
    expect(result.results[0]?.outcome).toBe('updated');
    expect(git(clone, 'status', '--porcelain')).toBe('');
    // Contains the branch's own commits as they were, and main.
    expect(git(origin, 'merge-base', '--is-ancestor', head, 'refs/heads/feature/pan-1')).toBe('');
    expect(git(origin, 'merge-base', '--is-ancestor', 'refs/heads/main', 'refs/heads/feature/pan-1')).toBe('');
  }

  it("keeps the feature branch's edit when both sides changed the file", async () => {
    await updateFromMain();
    expect(readFileSync(join(clone, '.pan/state.json'), 'utf-8')).toBe('feature\n');
    expect(pushed('.pan/state.json')).toBe('feature');
  });

  it("keeps the feature branch's copy when both sides added the file", async () => {
    seedShared('.pan/other.md');
    commitFile(clone, '.pan/drafts/pan-1.md', 'feature draft\n', 'feature draft');
    commitFile(seed, '.pan/drafts/pan-1.md', 'main draft\n', 'main draft');
    await updateFromMain();
    expect(pushed('.pan/drafts/pan-1.md')).toBe('feature draft');
  });

  it("keeps the feature branch's edit when main deleted the file", async () => {
    seedShared('.pan/specs/pan-1.json');
    commitFile(clone, '.pan/specs/pan-1.json', 'feature spec\n', 'feature spec');
    removeFile(seed, '.pan/specs/pan-1.json', 'main removes spec');
    await updateFromMain();
    expect(pushed('.pan/specs/pan-1.json')).toBe('feature spec');
  });

  it("keeps the feature branch's deletion when main edited the file", async () => {
    seedShared('.pan/specs/pan-1.json');
    removeFile(clone, '.pan/specs/pan-1.json', 'feature removes spec');
    commitFile(seed, '.pan/specs/pan-1.json', 'main spec\n', 'main spec');
    await updateFromMain();
    expect(pushed('.pan/specs/pan-1.json')).toBeNull();
  });

  it.each([
    '.pan/orders/book.md', '.pan/notes/n.md', '.pan/backlog/sequence.md', '.pan/flywheel/state.md',
    '.pan/skill-overrides/PAN-1.yaml', '.pan/parked.md',
  ])(
    "keeps main's copy of the project-level file %s",
    async (file) => {
      seedShared(file);
      commitFile(clone, file, 'stale feature copy\n', 'feature copy');
      commitFile(clone, 'work.txt', 'work\n', 'workspace change');
      commitFile(seed, file, 'main copy\n', 'main copy');
      await updateFromMain();
      expect(pushed(file)).toBe('main copy');
      expect(pushed('work.txt')).toBe('work');
    },
  );

  it("keeps main's deletion of a project-level file the feature branch edited", async () => {
    seedShared('.pan/orders/book.md');
    commitFile(clone, '.pan/orders/book.md', 'stale feature copy\n', 'feature copy');
    commitFile(clone, 'work.txt', 'work\n', 'workspace change');
    removeFile(seed, '.pan/orders/book.md', 'main removes the book');
    await updateFromMain();
    expect(pushed('.pan/orders/book.md')).toBeNull();
    expect(pushed('work.txt')).toBe('work');
  });
});

describe('pan done git dir (PAN-6692)', () => {
  it('pushes to the registered remote even when the workspace .git names a decoy git dir', async () => {
    // A decoy repository with its own origin, on the issue branch, holding a commit of its own.
    const decoyRemote = join(root, 'decoy-remote.git');
    git(root, 'clone', '-q', '--bare', origin, decoyRemote);
    const decoyRemoteBranch = git(decoyRemote, 'rev-parse', 'refs/heads/feature/pan-1');
    const decoy = join(root, 'decoy');
    git(root, 'clone', '-q', decoyRemote, decoy);
    git(decoy, 'checkout', '-q', '-b', 'feature/pan-1', 'origin/main');
    commitFile(decoy, 'decoy.txt', 'decoy\n', 'decoy change');
    commitFile(clone, 'work.txt', 'work\n', 'workspace change');
    writeFileSync(join(clone, '.git'), `gitdir: ${join(decoy, '.git')}\n`);

    const result = await updateAndPush();

    expect(result.success).toBe(true);
    expect(result.results[0]?.outcome).toBe('updated');
    // The registered remote has the workspace's own commit, merged with main.
    expect(git(origin, 'log', '-1', '--format=%s', 'refs/heads/feature/pan-1^1')).toBe('workspace change');
    expect(git(origin, 'merge-base', '--is-ancestor', 'refs/heads/main', 'refs/heads/feature/pan-1')).toBe('');
    expect(git(origin, 'log', '--format=%s', 'refs/heads/feature/pan-1')).not.toContain('decoy change');
    // The decoy's remote received nothing.
    expect(git(decoyRemote, 'rev-parse', 'refs/heads/feature/pan-1')).toBe(decoyRemoteBranch);
  });

  it('refuses a workspace that is not a worktree of the registered checkout, and runs no git in it', async () => {
    const stray = join(root, 'stray');
    git(root, 'clone', '-q', origin, stray);
    git(stray, 'checkout', '-q', '-b', 'feature/pan-1');
    commitFile(stray, 'stray.txt', 'stray\n', 'stray change');

    const result = await updateBranches(stray, mergeSet());

    expect(result.success).toBe(false);
    expect(result.firstFailure?.outcome).toBe('error');
    expect(result.firstFailure?.message).toMatch(/is not a worktree of/);
    expect(git(origin, 'log', '-1', '--format=%s', 'refs/heads/feature/pan-1')).toBe('feature change');
    expect(git(origin, 'log', '-1', '--format=%s', 'refs/heads/feature/pan-1~1')).toBe('base');
  });
});
