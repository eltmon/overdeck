/**
 * PAN-6185 WI-1: `git-dir-fs` reads a working tree's `.git` layout and HEAD
 * from disk with no git spawns, and answers the same sha as `git rev-parse
 * HEAD` for a primary checkout, a linked worktree, packed refs and a detached
 * HEAD. Unresolvable or unrecognized HEADs answer `sha: null` or `null`.
 *
 * The spawn ledger is installed in vi.hoisted, before the subject loads, and
 * reset right before each call under test (fixture git calls count too).
 * Fixture git runs isolated from the session running the tests: the
 * git-guard PATH segments are dropped and the agent/conversation ids deleted.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const isolated = await vi.hoisted(async () => {
  const saved = {
    PATH: process.env.PATH,
    OVERDECK_AGENT_ID: process.env.OVERDECK_AGENT_ID,
    OVERDECK_CONVERSATION: process.env.OVERDECK_CONVERSATION,
  };
  process.env.PATH = (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':');
  delete process.env.OVERDECK_AGENT_ID;
  delete process.env.OVERDECK_CONVERSATION;
  const ledger = (await import('../../../../tests/helpers/spawn-budget.js')).installSpawnLedger();
  return { saved, ledger };
});
const { ledger } = isolated;

import { findGitToplevel, readGitDirs, readGitRemoteState, readHeadFs, resolveGitCommonDir } from '../git-dir-fs.js';

const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  OVERDECK_PAN_GIT_OP: '1',
  GIT_AUTHOR_NAME: 'fs', GIT_AUTHOR_EMAIL: 'fs@example.test',
  GIT_COMMITTER_NAME: 'fs', GIT_COMMITTER_EMAIL: 'fs@example.test',
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const gitCount = () => ledger.count({ programs: ['git'] });

let root: string;
let primary: string;
let worktree: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6185-git-dir-fs-')));
  primary = join(root, 'primary');
  git(root, ['init', '--quiet', '-b', 'main', primary]);
  git(primary, ['commit', '--quiet', '--allow-empty', '-m', 'base']);
  worktree = join(root, 'wt');
  git(primary, ['worktree', 'add', '--quiet', '-b', 'feature/x', worktree]);
  git(worktree, ['commit', '--quiet', '--allow-empty', '-m', 'on feature']);
  mkdirSync(join(root, 'plain'));
});

afterAll(() => {
  ledger.restore();
  rmSync(root, { recursive: true, force: true });
  process.env.PATH = isolated.saved.PATH;
  for (const key of ['OVERDECK_AGENT_ID', 'OVERDECK_CONVERSATION'] as const) {
    if (isolated.saved[key] === undefined) delete process.env[key];
    else process.env[key] = isolated.saved[key];
  }
});

describe('readGitDirs', () => {
  it('answers the primary checkout with gitDir === commonDir and linked: false', async () => {
    ledger.reset();
    const dirs = await readGitDirs(primary);
    expect(gitCount()).toBe(0);
    expect(dirs).toEqual({ gitDir: join(primary, '.git'), commonDir: join(primary, '.git'), linked: false });
  });

  it('answers a linked worktree with linked: true and the primary .git as commonDir', async () => {
    ledger.reset();
    const dirs = await readGitDirs(worktree);
    expect(gitCount()).toBe(0);
    expect(dirs?.linked).toBe(true);
    expect(dirs?.commonDir).toBe(resolve(primary, '.git'));
    expect(dirs?.gitDir).toBe(resolve(primary, '.git', 'worktrees', 'wt'));
  });

  it('answers null for a directory with no .git', async () => {
    ledger.reset();
    expect(await readGitDirs(join(root, 'plain'))).toBeNull();
    expect(gitCount()).toBe(0);
  });
});

describe('readHeadFs', () => {
  it('resolves a primary checkout branch to git rev-parse HEAD with 0 spawns', async () => {
    const expected = git(primary, ['rev-parse', 'HEAD']);
    ledger.reset();
    const head = await readHeadFs(primary);
    expect(gitCount()).toBe(0);
    expect(head).toEqual({ symref: 'refs/heads/main', sha: expected });
  });

  it('resolves a linked worktree branch through the common dir', async () => {
    const expected = git(worktree, ['rev-parse', 'HEAD']);
    ledger.reset();
    const head = await readHeadFs(worktree);
    expect(gitCount()).toBe(0);
    expect(head).toEqual({ symref: 'refs/heads/feature/x', sha: expected });
  });

  it('resolves through packed-refs after git pack-refs --all', async () => {
    const repo = join(root, 'packed');
    git(root, ['init', '--quiet', '-b', 'main', repo]);
    git(repo, ['commit', '--quiet', '--allow-empty', '-m', 'base']);
    git(repo, ['pack-refs', '--all']);
    const expected = git(repo, ['rev-parse', 'HEAD']);
    ledger.reset();
    const head = await readHeadFs(repo);
    expect(gitCount()).toBe(0);
    expect(head).toEqual({ symref: 'refs/heads/main', sha: expected });
  });

  it('answers a detached HEAD with symref: null', async () => {
    const repo = join(root, 'detached');
    git(root, ['init', '--quiet', '-b', 'main', repo]);
    git(repo, ['commit', '--quiet', '--allow-empty', '-m', 'base']);
    git(repo, ['checkout', '--quiet', '--detach']);
    const expected = git(repo, ['rev-parse', 'HEAD']);
    ledger.reset();
    const head = await readHeadFs(repo);
    expect(gitCount()).toBe(0);
    expect(head).toEqual({ symref: null, sha: expected });
  });

  it('answers sha: null for an unborn branch', async () => {
    const repo = join(root, 'unborn');
    git(root, ['init', '--quiet', '-b', 'main', repo]);
    ledger.reset();
    expect(await readHeadFs(repo)).toEqual({ symref: 'refs/heads/main', sha: null });
    expect(gitCount()).toBe(0);
  });

  it('answers null for a HEAD containing garbage and for a directory with no .git', async () => {
    const repo = join(root, 'garbage');
    git(root, ['init', '--quiet', '-b', 'main', repo]);
    writeFileSync(join(repo, '.git', 'HEAD'), 'garbage\n');
    ledger.reset();
    expect(await readHeadFs(repo)).toBeNull();
    expect(await readHeadFs(join(root, 'plain'))).toBeNull();
    expect(gitCount()).toBe(0);
  });
});

describe('resolveGitCommonDir', () => {
  it('keeps its answers: primary .git, the worktree common dir, else the path itself', async () => {
    ledger.reset();
    expect(await resolveGitCommonDir(primary)).toBe(join(primary, '.git'));
    expect(await resolveGitCommonDir(worktree)).toBe(resolve(primary, '.git'));
    expect(await resolveGitCommonDir(join(root, 'plain'))).toBe(join(root, 'plain'));
    expect(gitCount()).toBe(0);
  });
});

describe('findGitToplevel (PAN-6483)', () => {
  let savedCeiling: string | undefined;

  beforeAll(() => {
    // Keep the walk inside the fixture root, so a repo around the temp dir cannot answer.
    savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = dirname(root);
    mkdirSync(join(primary, 'nested', 'deeper'), { recursive: true });
    symlinkSync(join(primary, 'nested'), join(root, 'link'));
    mkdirSync(join(root, 'broken', '.git', 'info'), { recursive: true });
    mkdirSync(join(root, 'broken', 'child-play-i1'));
    mkdirSync(join(root, 'headonly', '.git'), { recursive: true });
    mkdirSync(join(root, 'headonly', 'child'));
    writeFileSync(join(root, 'headonly', '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(root, 'headonly', '.git', 'config'), '[core]\n\tbare = false\n');
  });

  afterAll(() => {
    if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
  });

  it('matches git rev-parse --show-toplevel for a checkout, a subdir, a linked worktree and a symlinked dir with 0 spawns', async () => {
    const dirs = [primary, join(primary, 'nested', 'deeper'), worktree, join(root, 'link')];
    const expected = dirs.map((d) => git(d, ['rev-parse', '--show-toplevel']));
    expect(expected).toEqual([primary, primary, worktree, primary]);
    ledger.reset();
    const actual = await Promise.all(dirs.map((d) => findGitToplevel(d)));
    expect(gitCount()).toBe(0);
    expect(actual).toEqual(expected);
  });

  it('answers null for non-repo shapes with 0 spawns', async () => {
    const shapes = [
      join(root, 'plain'),
      join(root, 'broken', 'child-play-i1'),
      join(root, 'headonly', 'child'),
      join(primary, '.git', 'refs'),
      join(root, 'missing'),
    ];
    ledger.reset();
    const actual = await Promise.all(shapes.map((d) => findGitToplevel(d)));
    expect(gitCount()).toBe(0);
    expect(actual).toEqual(shapes.map(() => null));
  });

  it('does not climb into a GIT_CEILING_DIRECTORIES entry', async () => {
    const below = join(primary, 'ceiling', 'below');
    mkdirSync(below, { recursive: true });
    const previous = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = `${previous}:${join(primary, 'ceiling')}`;
    try {
      ledger.reset();
      expect(await findGitToplevel(below)).toBeNull();
      expect(gitCount()).toBe(0);
    } finally {
      process.env.GIT_CEILING_DIRECTORIES = previous;
    }
    expect(await findGitToplevel(below)).toBe(primary);
  });

  it('stops with null at a .git file that does not lead to a repository, like git', async () => {
    const inner = join(primary, 'gitfile');
    mkdirSync(join(inner, 'sub'), { recursive: true });
    writeFileSync(join(inner, '.git'), 'gitdir: /nonexistent-pan-6483\n');
    expect(() => git(join(inner, 'sub'), ['rev-parse', '--show-toplevel'])).toThrow();
    ledger.reset();
    expect(await findGitToplevel(join(inner, 'sub'))).toBeNull();
    expect(gitCount()).toBe(0);
  });
});

describe('readGitRemoteState (PAN-6483)', () => {
  let n = 0;

  function repoWithCommit(): string {
    const repo = join(root, `remote-state-${++n}`);
    git(root, ['init', '--quiet', '-b', 'main', repo]);
    git(repo, ['commit', '--quiet', '--allow-empty', '-m', 'base']);
    return repo;
  }

  function withBareOrigin(repo: string): string {
    const bare = join(root, `origin-${n}.git`);
    git(root, ['init', '--quiet', '--bare', bare]);
    git(repo, ['remote', 'add', 'origin', bare]);
    return bare;
  }

  async function stateNoSpawn(repo: string) {
    ledger.reset();
    const state = await readGitRemoteState(repo);
    expect(gitCount()).toBe(0);
    return state;
  }

  it('reports no remotes and no upstream for a repo without a remote', async () => {
    const repo = repoWithCommit();
    const state = await stateNoSpawn(repo);
    expect(state).toMatchObject({ hasRemotes: false, hasConfiguredUpstream: false, branch: 'main', commonDir: join(repo, '.git') });
  });

  it('reports a remote without an upstream, then an upstream after git push -u, and a new refStamp after another push', async () => {
    const repo = repoWithCommit();
    withBareOrigin(repo);
    expect(await stateNoSpawn(repo)).toMatchObject({ hasRemotes: true, hasConfiguredUpstream: false });

    git(repo, ['push', '--quiet', '-u', 'origin', 'main']);
    const pushed = await stateNoSpawn(repo);
    expect(pushed).toMatchObject({ hasRemotes: true, hasConfiguredUpstream: true });

    git(repo, ['commit', '--quiet', '--allow-empty', '-m', 'second']);
    git(repo, ['push', '--quiet', 'origin', 'main']);
    const again = await stateNoSpawn(repo);
    expect(again?.refStamp).not.toBe(pushed?.refStamp);
  });

  it('changes refStamp when an upstream-less feature/x branch is pushed', async () => {
    const repo = repoWithCommit();
    withBareOrigin(repo);
    git(repo, ['push', '--quiet', 'origin', 'main']);
    git(repo, ['checkout', '--quiet', '-b', 'feature/x']);
    git(repo, ['commit', '--quiet', '--allow-empty', '-m', 'feature']);
    const before = await stateNoSpawn(repo);
    expect(before).toMatchObject({ branch: 'feature/x', hasRemotes: true, hasConfiguredUpstream: false });

    git(repo, ['push', '--quiet', 'origin', 'feature/x']);
    const after = await stateNoSpawn(repo);
    expect(after).toMatchObject({ hasConfiguredUpstream: false });
    expect(after?.refStamp).not.toBe(before?.refStamp);
  });

  it('counts branch.main.remote = . as a configured upstream', async () => {
    const repo = repoWithCommit();
    git(repo, ['config', 'branch.main.remote', '.']);
    git(repo, ['config', 'branch.main.merge', 'refs/heads/base']);
    expect(await stateNoSpawn(repo)).toMatchObject({ hasRemotes: false, hasConfiguredUpstream: true });
  });

  it('reads the shared config from a linked worktree', async () => {
    const repo = repoWithCommit();
    withBareOrigin(repo);
    const linked = join(root, `remote-state-wt-${n}`);
    git(repo, ['worktree', 'add', '--quiet', '-b', 'lane', linked]);
    expect(await stateNoSpawn(linked)).toMatchObject({
      commonDir: join(repo, '.git'), branch: 'lane', hasRemotes: true, hasConfiguredUpstream: false,
    });
  });

  it('answers null for config it does not model and for a directory with no .git', async () => {
    const repo = repoWithCommit();
    appendFileSync(join(repo, '.git', 'config'), '[include]\n\tpath = extra.cfg\n');
    expect(await stateNoSpawn(repo)).toBeNull();
    expect(await stateNoSpawn(join(root, 'plain'))).toBeNull();
  });
});
