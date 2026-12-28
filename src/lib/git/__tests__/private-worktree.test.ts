/**
 * PAN-6855: host merges of an agent's branch open no submodule repository of the workspace, in a partial
 * clone too, where git must keep its on-demand fetches. Real git. Each merge gets an environment resolved
 * before the agent commits the gitlink change and makes the submodule repository; the attack leaves `marker`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { holdRefLock } from '../../../../tests/helpers/held-ref-lock.js';
import type { ResolvedProjectRepo } from '../../project-repos.js';

const registry = vi.hoisted(() => ({ repos: [] as ResolvedProjectRepo[] }));
vi.mock('../../project-repos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../project-repos.js')>();
  return {
    ...actual,
    resolveProjectReposForIssue: () => registry.repos,
    resolveWorkspaceRepoRoots: (issueId: string, path: string) => actual.computeWorkspaceRepoRoots(registry.repos, issueId, path),
  };
});

const { doorMemberGit } = await import('../../../dashboard/server/routes/workspaces/polyrepo-member-update.js');
const { verifyAndMergeSlot } = await import('../../agents/slot-merge.js');
const { probeBranchConflictPaths } = await import('../../cloister/conflict-gate.js');
const { rebaseFeatureBranch } = await import('../../cloister/merge-rebase.js');
const { buildRealReconcileDeps } = await import('../../cloister/merge-train-deps.js');
const { skipCleanTargetMerge, syncSingleRepo } = await import('../../cloister/workspace-pr-head-sync.js');
const { mergeBranchIntoWorkspace, moveWorkspace, readHead, withPrivateWorktree } = await import('../private-worktree.js');
const { trustedGitEnv } = await import('../trusted-git-env.js');

const BRANCH = 'feature/pan-1';
const SLOT = 'feature/pan-1-slot-1';

let root: string;
let origin: string;
let seed: string;
let checkout: string;
let workspace: string;
let marker: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitFile(dir: string, path: string, content: string): string {
  writeFileSync(join(dir, path), content);
  git(dir, 'add', '--', path);
  git(dir, 'commit', '-q', '-m', path);
  return git(dir, 'rev-parse', 'HEAD');
}

const lines = (first: string, last: string) => `${[first, ...Array.from({ length: 20 }, (_, i) => `line ${i}`), last].join('\n')}\n`;

beforeEach(() => {
  for (const [key, value] of Object.entries({
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  })) vi.stubEnv(key, value);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6855-')));
  marker = join(root, 'command-ran');
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  origin = join(root, 'origin.git');
  seed = join(root, 'seed');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(origin, 'config', 'uploadpack.allowFilter', 'true');
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git(root, 'clone', '-q', origin, seed);
  commitFile(seed, 'f.txt', lines('first', 'last'));
  git(seed, 'push', '-q', 'origin', 'main');
  // The registered checkout is a partial clone: it lacks every blob it has not needed yet.
  checkout = join(root, 'checkout');
  git(root, 'clone', '-q', '--filter=blob:none', `file://${origin}`, checkout);
  workspace = join(checkout, 'workspaces', 'feature-pan-1');
  git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', BRANCH, workspace, 'origin/main');
  registry.repos = [{
    projectKey: 'p', projectPath: root, repoKey: 'api', repoPath: checkout, forge: 'github',
    sourceBranch: BRANCH, targetBranch: 'main', mergeOrder: 0, required: true,
  }];
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const privateTrees = () => readdirSync(join(root, 'home', 'host-git', 'private'));

describe('a gitlink commit made after the environment is resolved, in a partial clone (PAN-6855)', () => {
  let commits: string[];
  let env: NodeJS.ProcessEnv;

  function commitPointer(dir: string, sha: string): void {
    git(dir, 'update-index', '--add', '--cacheinfo', `160000,${sha},sub`);
    git(dir, 'commit', '-q', '-m', `sub at ${sha.slice(0, 7)}`);
  }

  beforeEach(async () => {
    const source = join(root, 'sub-source');
    git(root, 'init', '-q', '-b', 'main', source);
    for (const message of ['one', 'two', 'three']) git(source, 'commit', '-q', '--allow-empty', '-m', message);
    commits = git(source, 'log', '--reverse', '--format=%H').split('\n');
    // The registered checkout has the submodule, so a repository at its path is allowed.
    commitPointer(seed, commits[0]!);
    git(seed, 'push', '-q', 'origin', 'main');
    git(checkout, 'pull', '-q', '--ff-only', 'origin', 'main');
    git(workspace, 'merge', '-q', '--ff-only', 'origin/main');
    git(workspace, 'push', '-q', 'origin', BRANCH);
    env = await trustedGitEnv(workspace, checkout);
    expect(env.GIT_NO_LAZY_FETCH).toBeUndefined();

    // Both sides of every merge below move the pointer.
    commitPointer(seed, commits[2]!);
    git(seed, 'push', '-q', 'origin', 'main');
    git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', SLOT, `${workspace}-slot-1`, BRANCH);
    commitPointer(`${workspace}-slot-1`, commits[2]!);
    commitPointer(workspace, commits[1]!);
    git(workspace, 'push', '-q', 'origin', BRANCH);
    const sub = join(workspace, 'sub');
    git(root, 'init', '-q', '-b', 'main', sub);
    for (const [key, value] of [
      ['core.repositoryformatversion', '1'],
      ['extensions.partialClone', 'origin'],
      ['remote.origin.url', source],
      ['remote.origin.promisor', 'true'],
      ['remote.origin.uploadpack', `touch ${marker}; git-upload-pack`],
    ] as const) git(sub, 'config', key, value);
  });

  it('is a live attack on a merge in the workspace', () => {
    try {
      execFileSync('git', ['merge', '--no-edit', SLOT], { cwd: workspace, env, stdio: 'ignore' });
    } catch { /* the submodule can still conflict */ }
    expect(existsSync(marker)).toBe(true);
  });

  const item = { id: 'wi-1', title: 't', status: 'running', metadata: { verify_commands: ['true'], expected_outputs: ['ok'] } } as never;
  const operations: Array<[string, () => Promise<unknown>, unknown]> = [
    ['slot merge', () => verifyAndMergeSlot({ issueId: 'PAN-1', featureWorkspace: workspace }, 1, item, { deps: { gitEnvFor: async () => env } }),
      expect.objectContaining({ merged: false, conflicts: true })],
    ['conflict probe', () => probeBranchConflictPaths('PAN-1', workspace, 'main', { resolveGitEnv: async () => env }), { mergeability: 'conflicts', paths: ['sub'] }],
    ['verification base merge', () => syncSingleRepo(workspace, 'main', env), expect.objectContaining({ success: false, hasConflicts: true })],
    ['verification clean-merge probe', () => skipCleanTargetMerge(workspace, 'main', 50, env), null],
    ['server rebase', () => Effect.runPromise(Effect.flip(rebaseFeatureBranch(workspace, BRANCH, 'main', 'PAN-1', { gitEnvFor: async () => env }))),
      expect.objectContaining({ conflictedFiles: ['sub'] })],
    ['merge train', () => buildRealReconcileDeps({ workspacePathFor: () => workspace, gitEnvFor: async () => env }).rebaseSibling('PAN-1'), { status: 'conflict' }],
    ['polyrepo door', () => doorMemberGit(workspace, env)(`merge-tree --write-tree --name-only ${BRANCH} ${SLOT}`).catch((error: { code: number }) => error.code), 1],
  ];
  for (const [name, run, expected] of operations) {
    it(`${name}: runs no command, reports the conflict and leaves the workspace as it was`, async () => {
      const head = git(workspace, 'rev-parse', 'HEAD');

      const result = await run();

      expect(existsSync(marker)).toBe(false);
      expect(result).toEqual(expected);
      expect(git(workspace, 'rev-parse', 'HEAD')).toBe(head);
      expect(git(workspace, 'symbolic-ref', '--short', 'HEAD')).toBe(BRANCH);
      expect(git(workspace, 'status', '--porcelain', '--ignore-submodules=all')).toBe('');
      expect(privateTrees()).toEqual([]);
    });
  }
});

describe('a merge in a private tree (PAN-6855)', () => {
  it('fetches the files a partial clone lacks, and moves the workspace to the result', async () => {
    commitFile(workspace, 'f.txt', lines('first', 'ours'));
    commitFile(seed, 'f.txt', lines('theirs', 'last'));
    git(seed, 'push', '-q', 'origin', 'main');

    const result = await syncSingleRepo(workspace, 'main', await trustedGitEnv(workspace, checkout));

    expect(result, result.errorOutput).toMatchObject({ success: true, alreadyUpToDate: false });
    expect(readFileSync(join(workspace, 'f.txt'), 'utf8')).toBe(lines('theirs', 'ours'));
    expect(git(workspace, 'log', '-1', '--format=%P').split(' ')).toHaveLength(2);
    expect(git(workspace, 'symbolic-ref', '--short', 'HEAD')).toBe(BRANCH);
    expect(git(workspace, 'status', '--porcelain')).toBe('');
    expect(git(checkout, 'worktree', 'list').split('\n')).toHaveLength(2);
  });

  it('merges what origin has, whatever the repository\'s own origin/main says', async () => {
    const main = commitFile(seed, 'new.txt', 'new\n');
    git(seed, 'push', '-q', 'origin', 'main');
    const env = await trustedGitEnv(workspace, checkout);
    const fetched = await withPrivateWorktree({ dir: workspace, env }, await readHead({ dir: workspace, env }), async (tree) => {
      const sha = await tree.fetch('main');
      git(checkout, 'update-ref', 'refs/remotes/origin/main', BRANCH);
      return sha;
    });
    expect(fetched).toBe(main);
  });

  it('brings the target of a merge although another fetch holds its lock (PAN-7775)', async () => {
    const main = commitFile(seed, 'new.txt', 'new\n');
    git(seed, 'push', '-q', 'origin', 'main');
    const env = await trustedGitEnv(workspace, checkout);
    const head = await readHead({ dir: workspace, env });
    const lock = holdRefLock(join(checkout, '.git'), 'refs/remotes/origin/main');
    try {
      // `env` was read before, so it has no PATH with the git that sees the refusal.
      expect(await withPrivateWorktree({ dir: workspace, env: { ...env, PATH: process.env.PATH } }, head, (tree) => tree.fetch('main'))).toBe(main);
      expect(lock.wasRefused()).toBe(true);
    } finally {
      lock.end();
    }
  });

  describe('with settings chosen by folder or branch (includeIf)', () => {
    /** A config file holding one setting. */
    function include(name: string, setting: string): string {
      const [key, value] = setting.split(' = ') as [string, string];
      const file = join(root, name);
      execFileSync('git', ['config', '--file', file, key, value]);
      return file;
    }

    beforeEach(() => {
      const ssh = join(root, 'ssh');
      // A stand-in for ssh that lets in only the work key, and talks to the local origin.
      writeFileSync(ssh, `#!/bin/sh\n[ "$1" = -i ] && [ "$2" = work-key ] || { echo 'Permission denied (publickey).' >&2; exit 255; }\nfor last; do :; done\nexec sh -c "$last"\n`, { mode: 0o755 });
      const global = join(root, 'gitconfig');
      const gitdir = `gitdir:${checkout}/`;
      writeFileSync(global, [
        '[user]', '\temail = personal@x', '\tname = p', '[core]', `\tsshCommand = ${ssh} -i personal-key`,
        `[includeIf "${gitdir}"]`, `\tpath = ${include('work-mail', 'user.email = work@x')}`,
        `[includeIf "${gitdir}"]`, `\tpath = ${include('work-ssh', `core.sshCommand = ${ssh} -i work-key`)}`,
        `[includeIf "onbranch:feature/**"]`, `\tpath = ${include('branch-name', 'user.name = on-branch')}`, '',
      ].join('\n'));
      vi.stubEnv('GIT_CONFIG_GLOBAL', global);
      for (const who of ['AUTHOR', 'COMMITTER']) for (const what of ['NAME', 'EMAIL']) vi.stubEnv(`GIT_${who}_${what}`, undefined);
      // The same condition in the registered checkout's own config.
      git(checkout, 'config', `includeIf.${gitdir}.path`, include('in-repo', 'overdeck.test = in-repo'));
      git(checkout, 'remote', 'set-url', 'origin', `ssh://host${origin}`);
    });

    it('has every setting the workspace has, once, but those of branches', async () => {
      const env = await trustedGitEnv(workspace, checkout);
      const list = (cwd: string, gitEnv: NodeJS.ProcessEnv) => execFileSync('git', ['config', '--list', '-z'], { cwd, env: gitEnv, encoding: 'utf8' }).split('\0')
        .filter((entry) => !/^(?:core\.(?:repositoryformatversion|bare)|extensions\.|include|gc\.auto)/.test(entry));
      git(checkout, 'config', `branch.${BRANCH}.description`, 'not needed there');
      const expected = list(workspace, env);
      expect(expected).toEqual(expect.arrayContaining(['user.email\nwork@x', 'user.name\non-branch', 'overdeck.test\nin-repo']));

      await withPrivateWorktree({ dir: workspace, env }, await readHead({ dir: workspace, env }), async (tree) => {
        expect(list(tree.dir, tree.env)).toEqual(expected.filter((entry) => !entry.startsWith('branch.')));
      });
    });

    it('fetches and pushes with the key of the folder, and commits with its identity', async () => {
      commitFile(workspace, 'feature.txt', 'feature\n');
      git(workspace, 'push', '-q', 'origin', BRANCH);
      commitFile(seed, 'new.txt', 'new\n');
      git(seed, 'push', '-q', 'origin', 'main');
      const env = await trustedGitEnv(workspace, checkout);

      expect(await probeBranchConflictPaths('PAN-1', workspace, 'main', { resolveGitEnv: async () => env })).toMatchObject({ mergeability: 'clean' });
      const rebased = await Effect.runPromise(rebaseFeatureBranch(workspace, BRANCH, 'main', 'PAN-1', { gitEnvFor: async () => env }));

      expect(git(origin, 'rev-parse', BRANCH)).toBe(rebased.newHead);
      expect(git(origin, 'log', '-1', '--format=%ae %ce', BRANCH)).toBe('work@x work@x');
    });
  });

  it('honours merge=union from a .gitattributes in a subfolder, in a merge and in a probe', async () => {
    mkdirSync(join(seed, 'docs'));
    commitFile(seed, 'docs/.gitattributes', 'log.txt merge=union\n');
    commitFile(seed, 'docs/log.txt', 'base\n');
    git(seed, 'push', '-q', 'origin', 'main');
    git(checkout, 'fetch', '-q', 'origin');
    git(workspace, 'merge', '-q', '--ff-only', 'origin/main');
    commitFile(workspace, 'docs/log.txt', 'base\nours\n');
    commitFile(seed, 'docs/log.txt', 'base\ntheirs\n');
    git(seed, 'push', '-q', 'origin', 'main');
    const env = await trustedGitEnv(workspace, checkout);

    expect(await skipCleanTargetMerge(workspace, 'main', 50, env)).toMatchObject({ success: true, commitsBehind: 1 });
    expect(await syncSingleRepo(workspace, 'main', env)).toMatchObject({ success: true });
    expect(readFileSync(join(workspace, 'docs', 'log.txt'), 'utf8')).toBe('base\nours\ntheirs\n');
  });

  it('gives a sparse workspace a sparse tree', async () => {
    mkdirSync(join(seed, 'big'));
    commitFile(seed, 'big/b.txt', 'b\n');
    git(seed, 'push', '-q', 'origin', 'main');
    git(workspace, 'sparse-checkout', 'set', '--no-cone', '/f.txt');
    const env = await trustedGitEnv(workspace, checkout);
    const files = await withPrivateWorktree({ dir: workspace, env }, git(seed, 'rev-parse', 'HEAD~1'), async (tree) => {
      execFileSync('git', ['checkout', '-q', '--detach', await tree.fetch('main')], { cwd: tree.dir, env: tree.env, stdio: 'pipe' });
      return readdirSync(tree.dir);
    });
    expect(files).toEqual(['f.txt']);
  });

  it('keeps an uncommitted change, and moves nothing that would overwrite one', async () => {
    commitFile(seed, 'new.txt', 'new\n');
    git(seed, 'push', '-q', 'origin', 'main');
    writeFileSync(join(workspace, 'f.txt'), 'uncommitted\n');
    const env = await trustedGitEnv(workspace, checkout);
    expect(await syncSingleRepo(workspace, 'main', env)).toMatchObject({ success: true });

    commitFile(seed, 'f.txt', lines('theirs', 'last'));
    git(seed, 'push', '-q', 'origin', 'main');
    const head = git(workspace, 'rev-parse', 'HEAD');
    const refused = await syncSingleRepo(workspace, 'main', env);

    expect(refused.success).toBe(false);
    expect(refused.errorOutput).toContain('f.txt');
    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(join(workspace, 'f.txt'), 'utf8')).toBe('uncommitted\n');
  });

  describe('moving the workspace to the result', () => {
    let from: string;
    let to: string;

    beforeEach(() => {
      from = git(workspace, 'rev-parse', 'HEAD');
      commitFile(seed, 'new.txt', 'new\n');
      to = commitFile(seed, 'f.txt', lines('theirs', 'last'));
      git(seed, 'push', '-q', 'origin', 'main');
      git(checkout, 'fetch', '-q', 'origin');
    });

    it('does not move one the agent committed in before', async () => {
      const agent = commitFile(workspace, 'agent.txt', 'agent\n');
      await expect(moveWorkspace({ dir: workspace }, from, to)).rejects.toThrow(/the workspace moved/);
      expect(git(workspace, 'rev-parse', 'HEAD')).toBe(agent);
    });

    it.each([['forward', () => [from, to]], ['back', () => [to, from]]])('keeps a commit the agent makes during the move %s, and puts the files back', async (_way, ends) => {
      const [start, end] = ends() as [string, string];
      git(workspace, 'reset', '-q', '--hard', start);
      // The stand-in commits, as the agent would, between the files and HEAD.
      const bin = join(root, 'bin');
      mkdirSync(bin);
      const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      writeFileSync(join(bin, 'git'), `#!/bin/sh\nif [ "$1" = update-ref ]; then '${real}' commit-tree -p HEAD -m agent 'HEAD^{tree}' > '${root}/agent' && '${real}' update-ref HEAD "$(cat '${root}/agent')"; fi\nexec '${real}' "$@"\n`, { mode: 0o755 });

      await expect(moveWorkspace({ dir: workspace, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }, start, end)).rejects.toThrow(/the workspace moved/);

      expect(git(workspace, 'log', '-1', '--format=%s %P')).toBe(`agent ${start}`);
      expect(git(workspace, 'status', '--porcelain')).toBe('');
    });

    it('moves HEAD whatever the merge settings say, and never stashes a local edit', async () => {
      git(checkout, 'config', `branch.${BRANCH}.mergeOptions`, '--squash');
      git(checkout, 'config', 'merge.autoStash', 'true');
      writeFileSync(join(workspace, 'f.txt'), 'uncommitted\n');
      await expect(moveWorkspace({ dir: workspace }, from, to)).rejects.toThrow(/f\.txt/);
      expect(readFileSync(join(workspace, 'f.txt'), 'utf8')).toBe('uncommitted\n');
      git(workspace, 'checkout', '-q', '--', 'f.txt');

      await moveWorkspace({ dir: workspace }, from, to);

      expect(git(workspace, 'rev-parse', 'HEAD')).toBe(to);
      expect(git(workspace, 'status', '--porcelain')).toBe('');
      expect(git(workspace, 'reflog', '-1', '--format=%gs')).toContain('overdeck: move');
    });

    it('refuses while the agent has a merge in progress', async () => {
      git(workspace, 'merge', '-q', '--no-ff', '--no-commit', to);
      await expect(moveWorkspace({ dir: workspace }, from, to)).rejects.toThrow(/a merge is in progress/);
    });
  });

  it('fetches from a relative remote, as the workspace does', async () => {
    const main = commitFile(seed, 'new.txt', 'new\n');
    git(seed, 'push', '-q', 'origin', 'main');
    git(checkout, 'remote', 'set-url', 'origin', relative(workspace, origin));
    git(workspace, 'fetch', '-q', 'origin', 'main');

    expect(await syncSingleRepo(workspace, 'main', await trustedGitEnv(workspace, checkout))).toMatchObject({ success: true });
    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(main);
  });

  it('merges a local branch with a merge commit, as git merge --no-ff does', async () => {
    git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', SLOT, `${workspace}-slot-1`, BRANCH);
    commitFile(`${workspace}-slot-1`, 'slot.txt', 'slot\n');

    await mergeBranchIntoWorkspace({ dir: workspace, env: await trustedGitEnv(workspace, checkout) }, SLOT);

    expect(git(workspace, 'log', '-1', '--format=%s')).toBe(`Merge branch '${SLOT}' into ${BRANCH}`);
    expect(existsSync(join(workspace, 'slot.txt'))).toBe(true);
  });
});
