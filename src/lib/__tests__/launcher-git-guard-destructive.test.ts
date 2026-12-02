/**
 * PAN-5698: the agent shims refuse destructive operations. Each case runs the
 * generated shim against a real temp repository with a bare remote (git) or a
 * fake real `gh` that echoes its arguments and exits 3, and checks both the
 * exit status and that the remote did not change.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Role } from '../agents/role.js';
import { buildConversationShimLines, buildGitGuardLines } from '../launcher-git-guard.js';
import { pushPlanArtifacts } from '../overdeck/plan-artifact-commit.js';

let home: string;
let previousHome: string | undefined;
let origin: string;
let primary: string;
let workspace: string;
let fixture: string;
let fixtureOrigin: string;
let shim: string;

const env = {
  ...process.env,
  OVERDECK_PAN_GIT_OP: '',
  GIT_AUTHOR_NAME: 'guard', GIT_AUTHOR_EMAIL: 'guard@example.test',
  GIT_COMMITTER_NAME: 'guard', GIT_COMMITTER_EMAIL: 'guard@example.test',
};

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function remoteRefs(bare: string): string {
  return execFileSync('git', ['--git-dir', bare, 'for-each-ref', '--format=%(refname) %(objectname)'], { encoding: 'utf8' });
}

function run(args: string[], cwd: string): { status: number; stderr: string } {
  const result = spawnSync(shim, args, { cwd, encoding: 'utf8', env });
  return { status: result.status ?? 1, stderr: result.stderr ?? '' };
}

function install(agentId: string, root: string, role?: Role, path?: string): void {
  execFileSync('bash', ['-ec', buildGitGuardLines(agentId, root, 'default', role).join('\n')], {
    cwd: home,
    stdio: 'ignore',
    env: path ? { ...process.env, PATH: path } : process.env,
  });
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'git-guard-destructive-'));
  previousHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = home;

  // origin has main and a branch to (not) delete; the clone gets origin/HEAD -> main.
  origin = join(home, 'origin.git');
  execFileSync('git', ['init', '--bare', '--quiet', '-b', 'main', origin], { stdio: 'ignore' });
  const seed = join(home, 'seed');
  execFileSync('git', ['init', '--quiet', '-b', 'main', seed], { stdio: 'ignore' });
  writeFileSync(join(seed, 'README.md'), 'x\n');
  git(['add', 'README.md'], seed);
  git(['commit', '--quiet', '-m', 'init'], seed);
  git(['push', '--quiet', origin, 'main', 'main:victim'], seed);

  primary = join(home, 'primary');
  git(['clone', '--quiet', origin, primary], home);
  workspace = join(primary, 'workspaces', 'feature-pan-1');
  git(['worktree', 'add', '--quiet', '-b', 'feature/pan-1', workspace, 'main'], primary);
  git(['commit', '--quiet', '--allow-empty', '-m', 'work'], workspace);

  // An unrelated repository standing in for a test fixture's temp repo.
  fixtureOrigin = join(home, 'fixture-origin.git');
  execFileSync('git', ['init', '--bare', '--quiet', '-b', 'main', fixtureOrigin], { stdio: 'ignore' });
  fixture = join(home, 'fixture');
  execFileSync('git', ['init', '--quiet', '-b', 'main', fixture], { stdio: 'ignore' });
  git(['commit', '--quiet', '--allow-empty', '-m', 'f'], fixture);
  git(['remote', 'add', 'origin', fixtureOrigin], fixture);
  git(['push', '--quiet', 'origin', 'main'], fixture);

  install('destructive-work', workspace, 'work');
  shim = join(home, 'agents', 'destructive-work', 'git-guard', 'git');
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe('git push guard (PAN-5698)', () => {
  it.each([
    [['push', '--force', 'origin', 'feature/pan-1']],
    [['push', '-f', 'origin', 'feature/pan-1']],
    [['push', '-uf', 'origin', 'feature/pan-1']],
    [['push', 'origin', 'feature/pan-1', '--force']],
    [['push', '--forc', 'origin', 'feature/pan-1']],
    [['push', 'origin', '+feature/pan-1']],
    [['push', 'origin', 'HEAD:main']],
    [['push', 'origin', 'HEAD:refs/heads/main']],
    [['push', 'origin', 'HEAD:heads/main']],
    [['push', 'origin', 'main']],
    [['push', 'origin', 'feature/pan-1', 'HEAD:main']],
    [['push', 'origin', '--delete', 'victim']],
    [['push', 'origin', '-d', 'victim']],
    [['push', '--del', 'origin', 'victim']],
    [['push', 'origin', ':victim']],
    [['push', 'origin', ':refs/heads/victim']],
    [['push', '--mirror', 'origin']],
    [['push', '--prune', 'origin', 'feature/pan-1']],
    [['push', '--all', 'origin']],
    [['push', 'origin', 'refs/heads/*:refs/heads/*']],
    [['push', '--force-with-lease', 'origin', 'HEAD:main']],
    [['push', '--force-with-lease', 'origin', 'HEAD:victim']],
    [['push', '--force-with-lease=victim', 'origin', 'HEAD:victim']],
    [['-c', 'push.default=matching', 'push', 'origin']],
    [['-c', 'remote.origin.push=HEAD:main', 'push']],
  ])('refuses git %j and leaves the remote unchanged', (args) => {
    const before = remoteRefs(origin);
    const result = run(args, workspace);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Overdeck refused git push');
    expect(remoteRefs(origin)).toBe(before);
  });

  it('refuses a branch that push.default=upstream or remote.origin.push maps to main', () => {
    const before = remoteRefs(origin);
    git(['config', 'branch.feature/pan-1.merge', 'refs/heads/main'], workspace);
    git(['config', 'push.default', 'upstream'], workspace);
    try {
      expect(run(['push', 'origin', 'feature/pan-1'], workspace).status).toBe(1);
      expect(run(['push', 'origin'], workspace).status).toBe(1);
    } finally {
      git(['config', '--unset', 'push.default'], workspace);
      git(['config', '--unset', 'branch.feature/pan-1.merge'], workspace);
    }
    git(['config', 'remote.origin.push', 'refs/heads/feature/pan-1:refs/heads/main'], workspace);
    try {
      expect(run(['push', 'origin', 'feature/pan-1'], workspace).status).toBe(1);
      expect(run(['push', 'origin'], workspace).status).toBe(1);
    } finally {
      git(['config', '--unset', 'remote.origin.push'], workspace);
    }
    expect(remoteRefs(origin)).toBe(before);
  });

  it('refuses a push from the primary checkout of the same repository', () => {
    const before = remoteRefs(origin);
    // `git -C <primary> push` from outside the worktree, and a bare push while main is checked out.
    expect(run(['-C', primary, 'push', 'origin', 'HEAD:main'], fixture).status).toBe(1);
    const bare = run(['push', 'origin'], primary);
    expect(bare.status).toBe(1);
    expect(bare.stderr).toContain('main is the default branch of origin');
    // pan wipe/teardown and hygiene delete remote branches from the primary
    // checkout; from an agent pane that stays refused (operators and
    // conversations run without this shim).
    expect(run(['push', 'origin', '--delete', 'victim'], primary).status).toBe(1);
    expect(remoteRefs(origin)).toBe(before);
  });

  it('reads the default branch from origin/HEAD instead of assuming main', () => {
    git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/victim'], primary);
    try {
      const refused = run(['push', '--dry-run', 'origin', 'HEAD:victim'], workspace);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain('victim is the default branch of origin');
      expect(run(['push', '--dry-run', 'origin', 'feature/pan-1'], workspace).status).toBe(0);
    } finally {
      git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], primary);
    }
  });

  it('treats main and master as the default branch when origin/HEAD is unset', () => {
    git(['symbolic-ref', '--delete', 'refs/remotes/origin/HEAD'], primary);
    try {
      expect(run(['push', '--dry-run', 'origin', 'HEAD:main'], workspace).status).toBe(1);
      expect(run(['push', '--dry-run', 'origin', 'HEAD:master'], workspace).status).toBe(1);
      expect(run(['push', '--dry-run', 'origin', 'feature/pan-1'], workspace).status).toBe(0);
    } finally {
      git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], primary);
    }
  });

  it('allows a plain push of the agent branch, with -u, then a bare push', () => {
    expect(run(['push', '--quiet', '-u', 'origin', 'HEAD'], workspace).status).toBe(0);
    git(['commit', '--quiet', '--allow-empty', '-m', 'more'], workspace);
    expect(run(['push', '--quiet'], workspace).status).toBe(0);
    expect(remoteRefs(origin)).toContain(`refs/heads/feature/pan-1 ${git(['rev-parse', 'HEAD'], workspace)}`);
  });

  it('allows --force-with-lease to the worktree\'s own branch, as pan done pushes it', () => {
    run(['push', '--quiet', 'origin', 'feature/pan-1'], workspace);
    git(['commit', '--quiet', '--amend', '--allow-empty', '-m', 'rewritten'], workspace);
    const result = run(['push', '--quiet', '--force-with-lease', 'origin', 'HEAD:refs/heads/feature/pan-1'], workspace);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(remoteRefs(origin)).toContain(`refs/heads/feature/pan-1 ${git(['rev-parse', 'HEAD'], workspace)}`);
  });

  it('leaves an unrelated repository alone, so a test fixture can force-push its own main', () => {
    git(['commit', '--quiet', '--amend', '--allow-empty', '-m', 'f2'], fixture);
    expect(run(['push', '--quiet', '--force', 'origin', 'main'], fixture).status).toBe(0);
  });
});

describe('legitimate pushes that must keep working (PAN-5698 review)', () => {
  function head(cwd: string): string {
    return git(['rev-parse', 'HEAD'], cwd);
  }

  it('lets a work agent force-with-lease its own branch with a bare push, as the merge door asks', () => {
    // merge-ops.ts asks the work agent to run `git push --force-with-lease` with no refspec.
    run(['push', '--quiet', '-u', 'origin', 'HEAD'], workspace);
    git(['commit', '--quiet', '--amend', '--allow-empty', '-m', 'rebased'], workspace);
    const result = run(['push', '--quiet', '--force-with-lease'], workspace);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(remoteRefs(origin)).toContain(`refs/heads/feature/pan-1 ${head(workspace)}`);
  });

  it('lets the same bare lease push run in a polyrepo sub-repository of the workspace', () => {
    const wrapper = join(home, 'poly', 'feature-pan-7');
    mkdirSync(wrapper, { recursive: true });
    const api = join(wrapper, 'api');
    git(['clone', '--quiet', origin, api], home);
    git(['checkout', '--quiet', '-b', 'feature/pan-7'], api);
    git(['commit', '--quiet', '--allow-empty', '-m', 'api work'], api);
    git(['push', '--quiet', '-u', 'origin', 'feature/pan-7'], api);
    install('poly-work', wrapper, 'work');
    const polyShim = join(home, 'agents', 'poly-work', 'git-guard', 'git');
    git(['commit', '--quiet', '--amend', '--allow-empty', '-m', 'api rebased'], api);
    const lease = spawnSync(polyShim, ['push', '--quiet', '--force-with-lease'], { cwd: api, encoding: 'utf8', env });
    expect(lease.stderr).toBe('');
    expect(lease.status).toBe(0);
    expect(remoteRefs(origin)).toContain(`refs/heads/feature/pan-7 ${head(api)}`);
    // The same shim still refuses that sub-repository's main.
    expect(spawnSync(polyShim, ['push', 'origin', 'HEAD:main'], { cwd: api, encoding: 'utf8', env }).status).toBe(1);
  });

  it('lets pushPlanArtifacts push a .pan/ commit to main from an agent pane', async () => {
    mkdirSync(join(primary, '.pan', 'backlog'), { recursive: true });
    writeFileSync(join(primary, '.pan', 'backlog', 'sequence.md'), 'seq\n');
    git(['add', '.pan/backlog/sequence.md'], primary);
    git(['commit', '--quiet', '-m', 'chore(workspace): backlog sequence'], primary);
    // A plain push of the same commit from the agent pane is refused...
    expect(run(['push', 'origin', 'HEAD:main'], primary).status).toBe(1);
    // ...but pan's own push, resolving `git` to the agent shim, goes through.
    const saved = { PATH: process.env.PATH, OP: process.env.OVERDECK_PAN_GIT_OP };
    process.env.PATH = `${join(home, 'agents', 'destructive-work', 'git-guard')}:${process.env.PATH ?? ''}`;
    delete process.env.OVERDECK_PAN_GIT_OP;
    try {
      const result = await pushPlanArtifacts(primary);
      expect(result).toMatchObject({ pushed: true });
    } finally {
      process.env.PATH = saved.PATH;
      if (saved.OP === undefined) delete process.env.OVERDECK_PAN_GIT_OP;
      else process.env.OVERDECK_PAN_GIT_OP = saved.OP;
    }
    expect(remoteRefs(origin)).toContain(`refs/heads/main ${head(primary)}`);
  });

  it('lets the Flywheel conversation push state and report commits to main from the primary checkout', () => {
    // Conversations get a trailer-only git shim (launcher-generator.ts: spawnMode
    // 'conversation' never calls buildGitGuardLines), so nothing is refused.
    execFileSync('bash', ['-ec', buildConversationShimLines('conv-flywheel', true).join('\n')], { cwd: home, stdio: 'ignore' });
    const convGit = join(home, 'conversations', 'conv-flywheel', 'git-guard', 'git');
    mkdirSync(join(primary, '.pan', 'flywheel'), { recursive: true });
    writeFileSync(join(primary, '.pan', 'flywheel', 'state.md'), 'tick\n');
    git(['add', '.pan/flywheel/state.md'], primary);
    git(['commit', '--quiet', '-m', 'chore(workspace): flywheel state'], primary);
    const result = spawnSync(convGit, ['push', '--quiet'], { cwd: primary, encoding: 'utf8', env });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(remoteRefs(origin)).toContain(`refs/heads/main ${head(primary)}`);
  });

  it('lets a release push main and its tag from a conversation, and the tag from any agent', () => {
    const convGit = join(home, 'conversations', 'conv-flywheel', 'git-guard', 'git');
    git(['commit', '--quiet', '--allow-empty', '-m', 'chore(release): v9.9.9'], primary);
    git(['tag', 'v9.9.9'], primary);
    const releaseEnv = { ...env, OVERDECK_OPERATOR_PUSH: '1' };
    expect(spawnSync(convGit, ['push', '--quiet', 'origin', 'main'], { cwd: primary, encoding: 'utf8', env: releaseEnv }).status).toBe(0);
    expect(spawnSync(convGit, ['push', '--quiet', 'origin', 'v9.9.9'], { cwd: primary, encoding: 'utf8', env: releaseEnv }).status).toBe(0);
    expect(remoteRefs(origin)).toContain(`refs/heads/main ${head(primary)}`);
    expect(remoteRefs(origin)).toContain('refs/tags/v9.9.9 ');
    // An agent pane may push a tag, but OVERDECK_OPERATOR_PUSH (a husky escape hatch) does not unlock main.
    git(['tag', 'v9.9.10'], workspace);
    expect(spawnSync(shim, ['push', '--quiet', 'origin', 'v9.9.10'], { cwd: workspace, encoding: 'utf8', env }).status).toBe(0);
    expect(spawnSync(shim, ['push', 'origin', 'HEAD:main'], { cwd: workspace, encoding: 'utf8', env: releaseEnv }).status).toBe(1);
  });
});

describe('gh destructive deny (PAN-5698)', () => {
  let fakeBin: string;

  function ghShim(agentId: string): string {
    return join(home, 'agents', agentId, 'git-guard', 'gh');
  }

  function runGh(path: string, args: string[]): { status: number; stdout: string; stderr: string } {
    const result = spawnSync('sh', [path, ...args], { encoding: 'utf8', env: { ...env, OVERDECK_GH_METERED: '1' } });
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }

  beforeAll(() => {
    fakeBin = join(home, 'fake-bin');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, 'gh'), '#!/bin/sh\necho "real-gh $*"\nexit 3\n');
    chmodSync(join(fakeBin, 'gh'), 0o755);
    const path = `${fakeBin}:${process.env.PATH ?? ''}`;
    install('gh-work', workspace, 'work', path);
    install('gh-review', workspace, 'review', path);
    install('gh-ship', workspace, 'ship', path);
    install('gh-norole', workspace, undefined, path);
    execFileSync('bash', ['-ec', buildConversationShimLines('conv-1', true).join('\n')], {
      cwd: home,
      stdio: 'ignore',
      env: { ...process.env, PATH: path },
    });
  });

  const refused: string[][] = [
    ['pr', 'merge', '12', '--squash'],
    ['pr', '-R', 'o/r', 'merge', '12'],
    ['pr', '--repo', 'o/r', 'merge'],
    ['release', 'create', 'v1.0.0'],
    ['release', 'delete', 'v1.0.0'],
    ['repo', 'delete', 'o/r', '--yes'],
    ['api', '-X', 'DELETE', 'repos/o/r/git/refs/heads/main'],
    ['api', '-XDELETE', 'repos/o/r'],
    ['api', '-X=DELETE', 'repos/o/r'],
    ['api', '--method', 'delete', 'repos/o/r'],
    ['api', '--method=DELETE', 'repos/o/r'],
    ['api', 'repos/o/r', '-X', 'GET', '-X', 'DELETE'],
  ];

  it.each(['gh-work', 'gh-review', 'gh-norole'])('refuses each destructive form for %s, even when metered', (agentId) => {
    for (const args of refused) {
      const result = runGh(ghShim(agentId), args);
      expect(result.status, args.join(' ')).toBe(1);
      expect(result.stdout, args.join(' ')).toBe('');
      expect(result.stderr, args.join(' ')).toContain('Overdeck refused gh');
    }
  });

  it.each([
    [['pr', 'view', '12']],
    [['pr', 'create', '--fill']],
    [['repo', 'view', 'o/r']],
    [['api', 'repos/o/r']],
    [['api', '-X', 'GET', 'repos/o/r']],
    [['api', '-X', 'POST', 'repos/o/r/issues', '-f', 'title=t']],
    [['api', 'repos/o/r/issues/1/comments', '-f', 'body=b']],
  ])('passes gh %j through for a work agent', (args) => {
    const result = runGh(ghShim('gh-work'), args);
    expect(result.status).toBe(3);
    expect(result.stdout).toBe(`real-gh ${args.join(' ')}\n`);
  });

  it('leaves the merge role (ship) and operator conversations unaffected', () => {
    const conversationGh = join(home, 'conversations', 'conv-1', 'git-guard', 'gh');
    for (const path of [ghShim('gh-ship'), conversationGh]) {
      for (const args of refused) {
        const result = runGh(path, args);
        expect(result.status, `${path} ${args.join(' ')}`).toBe(3);
        expect(result.stdout).toBe(`real-gh ${args.join(' ')}\n`);
      }
    }
  });

  it('keeps the grant-label deny working for the shared method parser', () => {
    expect(runGh(ghShim('gh-ship'), ['api', '-X', 'POST', 'repos/o/r/issues/1/labels', '-f', 'labels[]=released']).status).toBe(1);
    expect(runGh(ghShim('gh-ship'), ['api', '-XDELETE', 'repos/o/r/issues/1/labels/vetoed']).status).toBe(1);
    expect(runGh(ghShim('gh-ship'), ['api', 'repos/o/r/issues/1/labels/released']).status).toBe(3);
  });
});
