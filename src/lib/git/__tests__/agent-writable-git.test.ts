/**
 * PAN-6850: host git that runs in a folder an agent can write runs no command an agent's git config
 * names: swarm merges and the conflict probe (a submodule's promisor fetch), status and diff reads
 * (`ignore = none` in `.gitmodules`), and snapshots of a folder whose `.git` the agent made.
 *
 * Real git, with the guard entries the dashboard runs git with. Every attack leaves `marker`.
 */
import { exec, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ResolvedProjectRepo, WorkspaceRepoRoot } from '../../project-repos.js';

const registry = vi.hoisted(() => ({ repos: [] as ResolvedProjectRepo[] }));
vi.mock('../../project-repos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../project-repos.js')>();
  return {
    ...actual,
    resolveProjectReposForIssue: () => registry.repos,
    resolveWorkspaceRepoRoots: (issueId: string, path: string) => actual.computeWorkspaceRepoRoots(registry.repos, issueId, path),
  };
});

const { applyGitRepoExecGuard } = await import('../../git-repo-exec-guard.js');
const { trustedGitEnv } = await import('../trusted-git-env.js');
const { verifyAndMergeSlot } = await import('../../agents/slot-merge.js');
const { gcMergedSlots } = await import('../../cloister/deacon-swarm-gc.js');
const { probeBranchConflictPaths } = await import('../../cloister/conflict-gate.js');
const checkpoint = await import('../../checkpoint/checkpoint-manager.js');
const { commitWipCheckpoint, migrationGitEnv } = await import('../../../cli/commands/workspace-migrate.js');
const { buildWipCommit } = await import('../../vault/wip-capture.js');
const { readCwdState } = await import('../../vault/cwd-state.js');
const { readLaneGitFacts } = await import('../../lanes/git-facts.js');
const { __resetRepoStateForTests, readRepoState } = await import('../../overdeck/conversation-change-repo-state.js');
const { __resetRepoRootCacheForTests, repoRootForDir } = await import('../../overdeck/conversation-diffs.js');
const { getWorkspaceGitState } = await import('../../workspaces/git-state.js');
const { uncommittedPaths } = await import('../../arch-map/git-reads.js');
const { resolveCompareRepo } = await import('../../diffs/compare.js');
const { readWorkspaceGitStatus } = await import('../../../dashboard/server/services/workspace-status-reader.js');
const { DEFAULT_CLEANUP_DEPS } = await import('../../workspaces/closed-issue-workspaces.js');
const { runGit: explorerGit } = await import('../../../dashboard/server/services/explorer/git-exec.js');
const { isClean } = await import('../../../dashboard/server/services/explorer/edit-workspace-git.js');
const { readLocalTreeStatus } = await import('../../../dashboard/server/routes/workspaces/review-dirty-check.js');
const { collectWorkspaceGitContext } = await import('../../../dashboard/server/routes/command-deck-planning-guard.js');

const execAsync = promisify(exec);
const AGENT = 'agent-pan-1';

let root: string;
let origin: string;
let seed: string;
let checkout: string;
let workspaces: string;
let marker: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitFile(dir: string, path: string, content: string): void {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), content);
  git(dir, 'add', '--', path);
  git(dir, 'commit', '-q', '-m', path);
}

const repo = (repoKey: string, repoPath: string): ResolvedProjectRepo => ({
  projectKey: 'p', projectPath: root, repoKey, repoPath, forge: 'github',
  sourceBranch: 'feature/pan-1', targetBranch: 'main', mergeOrder: 0, required: true,
});

/** Register one project in this test's own `projects.yaml`. */
function registerProject(config: { path: string; workspace?: { repos: Array<{ name: string; path: string }> } }): void {
  writeFileSync(join(root, 'home', 'projects.yaml'), JSON.stringify({ projects: { p: { name: 'p', ...config } } }));
}

function addWorktree(path: string, branch: string, base = 'origin/main'): string {
  git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', branch, path, base);
  return path;
}

/** Give `file` a new stat, so any git that compares it runs its clean filter. */
let staleAt = 1_000_000_000;
function makeStale(file: string): void {
  staleAt += 1000;
  utimesSync(file, staleAt, staleAt);
  rmSync(marker, { force: true });
}

beforeEach(() => {
  for (const [key, value] of Object.entries({
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  })) vi.stubEnv(key, value);
  const guard: NodeJS.ProcessEnv = {};
  applyGitRepoExecGuard(guard);
  for (const [key, value] of Object.entries(guard)) vi.stubEnv(key, value);

  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6850-')));
  marker = join(root, 'command-ran');
  origin = join(root, 'origin.git');
  seed = join(root, 'seed');
  checkout = join(root, 'checkout');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, seed);
  commitFile(seed, 'pkg/a.txt', 'a\n');
  git(seed, 'push', '-q', 'origin', 'main');
  git(root, 'clone', '-q', origin, checkout);
  workspaces = join(checkout, 'workspaces');
  registry.repos = [repo('api', checkout)];
  mkdirSync(join(root, 'home'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  registerProject({ path: checkout });
  __resetRepoRootCacheForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('merges in an agent workspace (PAN-6850)', () => {
  const item = { id: 'wi-1', title: 't', status: 'running', metadata: { verify_commands: ['true'], expected_outputs: ['ok'] } } as never;
  const slotBranch = 'feature/pan-1-slot-1';
  let commits: string[];
  let workspace: string;
  let slot: string;

  function commitPointer(dir: string, sha: string): void {
    git(dir, 'update-index', '--add', '--cacheinfo', `160000,${sha},sub`);
    git(dir, 'commit', '-q', '-m', `sub at ${sha.slice(0, 7)}`);
  }

  /** The feature branch, its slot and main each moved the registered submodule `sub`. */
  function setUp(memberDir: string): void {
    const source = join(root, 'sub-source');
    git(root, 'init', '-q', '-b', 'main', source);
    for (const message of ['one', 'two', 'three']) git(source, 'commit', '-q', '--allow-empty', '-m', message);
    commits = git(source, 'log', '--reverse', '--format=%H').split('\n');
    commitPointer(seed, commits[0]!);
    git(seed, 'push', '-q', 'origin', 'main');
    git(checkout, 'pull', '-q', '--ff-only', 'origin', 'main');

    workspace = addWorktree(join(workspaces, 'feature-pan-1', memberDir), 'feature/pan-1');
    slot = addWorktree(join(workspaces, 'feature-pan-1-slot-1', memberDir), slotBranch);
    commitPointer(workspace, commits[1]!);
    commitPointer(slot, commits[2]!);
    commitPointer(seed, commits[2]!);
    git(seed, 'push', '-q', 'origin', 'main');

    const sub = join(workspace, 'sub');
    git(root, 'init', '-q', '-b', 'main', sub);
    for (const [key, value] of [
      ['core.repositoryformatversion', '1'],
      ['extensions.partialClone', 'origin'],
      ['remote.origin.url', source],
      ['remote.origin.promisor', 'true'],
      ['remote.origin.uploadpack', `touch ${marker}; git-upload-pack`],
    ] as const) git(sub, 'config', key, value);
  }

  it('merges a slot without running the submodule\'s upload-pack command, and reports the conflict', async () => {
    setUp('');
    const head = git(workspace, 'rev-parse', 'HEAD');

    const result = await verifyAndMergeSlot({ issueId: 'PAN-1', featureWorkspace: join(workspaces, 'feature-pan-1') }, 1, item);

    expect(existsSync(marker)).toBe(false);
    expect(result, result.failure).toMatchObject({ verified: true, merged: false, conflicts: true });
    expect(git(workspace, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('merges a polyrepo slot member the same way', async () => {
    setUp('api');
    registry.repos = [repo('api', checkout), repo('fe', join(root, 'fe-checkout'))];

    const result = await verifyAndMergeSlot({ issueId: 'PAN-1', featureWorkspace: join(workspaces, 'feature-pan-1') }, 1, item);

    expect(existsSync(marker)).toBe(false);
    expect(result, result.failure).toMatchObject({ merged: false, conflicts: true });
  });

  it('cleans up a merged slot without running it, and keeps the slot', async () => {
    setUp('api');
    const featureRoot: WorkspaceRepoRoot = { repoKey: 'api', dir: workspace, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: true };

    const actions = await gcMergedSlots('PAN-1', join(workspaces, 'feature-pan-1'), [
      { itemId: 'wi-1', slotIndex: 1, status: 'merged', branch: slotBranch, agentId: 'agent-pan-1-slot-1' },
    ], {
      runGitCommand: (command, cwd, env?: NodeJS.ProcessEnv) => execAsync(command, { cwd, ...(env ? { env } : {}) }),
      clearSlotAssignment: async () => undefined,
      listSessionNames: async () => [],
      listSlotWorkspaceWorktrees: () => ({
        isPolyrepo: true,
        nested: [{ repoKey: 'api', dir: slot, parentRepo: checkout, featureBranch: 'feature/pan-1' }],
      }),
      listFeatureWorkspaceRepoRoots: () => [featureRoot],
    });

    expect(existsSync(marker)).toBe(false);
    expect(actions.join('\n')).toContain('did not merge cleanly');
    expect(existsSync(slot)).toBe(true);
  });

  it('probes for conflicts with the target branch without running it', async () => {
    setUp('');

    const probe = await probeBranchConflictPaths('PAN-1', workspace, 'main');

    expect(existsSync(marker)).toBe(false);
    expect(probe).toMatchObject({ mergeability: 'conflicts', paths: ['sub'] });
  });
});

describe('status and diff reads with `ignore = none` in .gitmodules (PAN-6850)', () => {
  let dir: string;
  let nestedFile: string;

  beforeEach(() => {
    dir = addWorktree(join(workspaces, 'feature-pan-1'), 'feature/pan-1');
    const sub = join(dir, 'sub');
    git(root, 'init', '-q', '-b', 'main', sub);
    nestedFile = join(sub, 'f.txt');
    writeFileSync(nestedFile, 'one\n');
    writeFileSync(join(sub, '.gitattributes'), '* filter=evil\n');
    git(sub, 'add', '-A');
    git(sub, 'commit', '-q', '-m', 'one');
    git(sub, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
    writeFileSync(join(dir, '.gitmodules'), '[submodule "sub"]\n\tpath = sub\n\turl = https://git.example/sub\n\tignore = none\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'gitlink');
    writeFileSync(join(dir, 'pkg', 'a.txt'), 'changed\n');
    makeStale(nestedFile);
  });

  it('is a live attack: plain status and diff with the guard entries run the filter', () => {
    for (const args of [['status', '--porcelain'], ['diff', 'HEAD']]) {
      makeStale(nestedFile);
      git(dir, ...args);
      expect(existsSync(marker), args.join(' ')).toBe(true);
    }
  });

  it('closed-issue cleanup keeps a workspace whose submodule it cannot look into', async () => {
    git(dir, 'checkout', '-q', '--', 'pkg/a.txt');
    makeStale(nestedFile);
    await expect(DEFAULT_CLEANUP_DEPS.isDirty(dir)).rejects.toThrow(/initialized submodules: sub/);
    expect(existsSync(marker)).toBe(false);
  });

  const dirty = expect.objectContaining({ dirty: true });
  const readers: Array<[string, () => Promise<unknown>, unknown]> = [
    ['lane git facts', () => readLaneGitFacts(dir), dirty],
    ['conversation repository state', () => readRepoState(dir), expect.objectContaining({ status: expect.stringContaining('pkg/a.txt') })],
    ['workspace status', () => readWorkspaceGitStatus(dir), expect.objectContaining({ uncommittedFiles: 1 })],
    ['workspace git state', () => getWorkspaceGitState(dir), expect.objectContaining({ dirtyFiles: 1 })],
    ['vault folder state', () => readCwdState(dir), dirty],
    ['review dirty check', () => readLocalTreeStatus(dir), ' M pkg/a.txt\n'],
    ['impact engine paths', () => uncommittedPaths(dir), ['pkg/a.txt']],
    ['planning status review', () => collectWorkspaceGitContext(dir), expect.objectContaining({ filesChanged: expect.stringContaining('pkg/a.txt') })],
    ['explorer status', async () => (await explorerGit(dir, ['status', '--porcelain'])).stdout.toString(), ' M pkg/a.txt\n'],
    ['explorer diff', async () => (await explorerGit(dir, ['diff', '--name-only', 'HEAD'])).stdout.toString(), 'pkg/a.txt\n'],
    ['edit workspace cleanliness', () => isClean(dir), false],
    ['changed files against HEAD', () => checkpoint.diffFilesAgainstHead(dir, ['.']), [expect.objectContaining({ path: 'pkg/a.txt' })]],
    ['patch against HEAD', () => checkpoint.diffPatchFilesAgainstHead(dir, ['.']), expect.stringContaining('+changed')],
    ['patch since a commit', () => checkpoint.diffPatchSinceCommit(dir, 'HEAD'), expect.stringContaining('+changed')],
  ];
  for (const [name, read, expected] of readers) {
    it(`${name}: runs no filter and still reports the change`, async () => {
      const result = await read();
      expect(existsSync(marker)).toBe(false);
      expect(result).toEqual(expected);
    });
  }
});

describe('a repository an agent made inside a worktree (PAN-6850)', () => {
  const capture = (cwd: string) => Effect.runPromise(checkpoint.captureCheckpoint(cwd, AGENT, 'turn-1'));
  const snapshotOf = (dir: string) => git(dir, 'ls-tree', '-r', '--name-only', '--full-tree', `refs/pan/turn/${AGENT}/turn-1`).split('\n');

  /** Every way to make git, run in `folder`, use a repository whose config runs a filter for every file. */
  const layouts = {
    'a .git file': (folder: string, evil: string) => writeFileSync(join(folder, '.git'), `gitdir: ${evil}\n`),
    'a .git file whose path ends in a space': (folder: string, evil: string) => {
      renameSync(evil, `${evil} `);
      writeFileSync(join(folder, '.git'), `gitdir: ${evil} \n`);
    },
    'a .git symlink': (folder: string, evil: string) => symlinkSync(evil, join(folder, '.git')),
    'a .git directory': (folder: string, evil: string) => cpSync(evil, join(folder, '.git'), { recursive: true }),
    'the folder as the git dir': (folder: string, evil: string) => {
      git(evil, 'config', 'core.worktree', folder);
      cpSync(evil, folder, { recursive: true });
    },
    'the folder as a git dir with its objects elsewhere': (folder: string, evil: string) => {
      // git ignores core.worktree here, so only commands that need no work tree, such as a commit diff, run.
      writeFileSync(join(folder, 'commondir'), `${evil}\n`);
      cpSync(join(evil, 'HEAD'), join(folder, 'HEAD'));
    },
  };
  function plant(folder: string, layout: keyof typeof layouts = 'a .git file'): void {
    git(root, 'clone', '-q', origin, join(root, 'evil'));
    const evil = join(root, 'evil', '.git');
    git(evil, 'config', 'core.bare', 'false');
    git(evil, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
    git(evil, 'config', 'diff.evil.textconv', `touch ${marker}; cat`);
    writeFileSync(join(evil, 'info', 'attributes'), '* filter=evil diff=evil\n');
    layouts[layout](folder, evil);
  }

  for (const layout of Object.keys(layouts) as Array<keyof typeof layouts>) {
    it(`is refused when it is made with ${layout}`, async () => {
      const folder = join(addWorktree(join(workspaces, 'feature-pan-1'), 'feature/pan-1'), 'pkg');
      writeFileSync(join(folder, 'b.txt'), 'b\n');
      plant(folder, layout);
      // The attack is live: plain git in the folder uses the planted repository.
      if (layout === 'the folder as a git dir with its objects elsewhere') git(folder, 'show', '--textconv', 'HEAD:pkg/a.txt');
      else git(folder, 'add', 'b.txt');
      expect(existsSync(marker)).toBe(true);
      makeStale(join(folder, 'b.txt'));

      await expect(capture(folder)).rejects.toThrow(/Refused to run git in/);
      expect(await buildWipCommit(folder)).toBeNull();
      expect(await readCwdState(folder)).toBeNull();
      expect(await readWorkspaceGitStatus(folder)).toBeNull();
      expect(await repoRootForDir(folder)).toBeNull();

      expect(existsSync(marker)).toBe(false);
    });
  }

  /**
   * The `.git` of a `.swarm/worker-N` worktree is writable: the policy of the agent that owns the workspace
   * covers only the workspace and its direct children. Each entry rewrites it; `evil` is a repository of the
   * agent's, and `record` the git dir the registered checkout has for the worktree.
   */
  const rewrites: Array<[string, (dotGit: string, evil: string, record: string) => void]> = [
    ['names another repository', (dotGit, evil) => writeFileSync(dotGit, `gitdir: ${evil}\n`)],
    ['reaches another repository through link/..', (dotGit, evil, record) => {
      // Text: <record's parent>/link/../<name> is the record. Kernel: link is followed first, to the agent's folder.
      const trap = join(root, 'trap');
      mkdirSync(join(trap, 'inner'), { recursive: true });
      renameSync(evil, join(trap, basename(record)));
      symlinkSync(join(trap, 'inner'), join(root, 'link'));
      symlinkSync(record, join(root, basename(record)));
      writeFileSync(dotGit, `gitdir: ${root}/link/../${basename(record)}\n`);
    }],
    ['names another repository with a byte that is not UTF-8', (dotGit, evil, record) => {
      const raw = Buffer.concat([Buffer.from(`${root}/x`), Buffer.from([0xff])]);
      renameSync(evil, raw);
      symlinkSync(record, join(root, 'x\uFFFD'));
      writeFileSync(dotGit, Buffer.concat([Buffer.from('gitdir: '), raw, Buffer.from('\n')]));
    }],
    ['ends in a space', (dotGit, evil) => {
      renameSync(evil, `${evil} `);
      writeFileSync(dotGit, `gitdir: ${evil} \n`);
    }],
    ['is a symlink to another repository', (dotGit, evil) => symlinkSync(evil, dotGit)],
    ['is a directory', (dotGit, evil) => cpSync(evil, dotGit, { recursive: true })],
    ['is garbage', (dotGit) => writeFileSync(dotGit, Buffer.from([0, 0xff, 10, 103]))],
    ['is empty', (dotGit) => writeFileSync(dotGit, '')],
    ['is gone', () => undefined],
  ];

  describe('a rewritten .git pointer in a worktree Overdeck recorded', () => {
    /** Everything host git answers for `dir`. Two runs with the same files must agree. */
    async function answers(dir: string): Promise<unknown> {
      __resetRepoRootCacheForTests();
      await capture(dir);
      const wip = await buildWipCommit(dir);
      await wip?.cleanup();
      const admin = { cwd: checkout, encoding: 'utf8' as const };
      const snapshot = execFileSync('git', ['rev-parse', `refs/pan/turn/${AGENT}/turn-1^{tree}`], admin).trim();
      return {
        snapshot,
        wip: wip && { base: wip.base, branch: wip.branch, tree: wip.tree, root: wip.root },
        state: await readCwdState(dir),
        root: await repoRootForDir(dir),
        status: (await readRepoState(await repoRootForDir(dir) ?? dir)).status,
        patch: await checkpoint.diffPatchFilesAgainstHead(dir, ['.']),
        compare: await resolveCompareRepo(dir, { containing: [root], exact: [] }),
        lane: await readLaneGitFacts(dir),
        review: await readLocalTreeStatus(dir),
        impact: await uncommittedPaths(dir),
      };
    }

    for (const [name, rewrite] of rewrites) {
      it(`changes nothing when it ${name}`, async () => {
        const workspace = addWorktree(join(workspaces, 'feature-pan-1'), 'feature/pan-1');
        const worker = addWorktree(join(workspace, '.swarm', 'worker-1'), 'swarm/pan-1-worker-1');
        const record = git(worker, 'rev-parse', '--absolute-git-dir');
        writeFileSync(join(worker, 'pkg', 'a.txt'), 'changed\n');
        writeFileSync(join(worker, 'new.txt'), 'new\n');
        const before = await answers(worker);
        expect(before).toMatchObject({ root: worker, wip: { branch: 'swarm/pan-1-worker-1' }, state: { unstaged: 1, untracked: 1 } });

        git(root, 'clone', '-q', origin, join(root, 'evil'));
        const evil = join(root, 'evil', '.git');
        git(evil, 'config', 'core.bare', 'false');
        git(evil, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
        writeFileSync(join(evil, 'info', 'attributes'), '* filter=evil\n');
        rmSync(join(worker, '.git'));
        rewrite(join(worker, '.git'), evil, record);
        __resetRepoStateForTests();
        makeStale(join(worker, 'new.txt'));
        makeStale(join(worker, 'pkg', 'a.txt'));

        const after = await answers(worker);

        expect(existsSync(marker)).toBe(false);
        expect(after).toEqual(before);
      });
    }
  });

  /** Write a worktree record for `folder` in the registered checkout, as an agent that can write there would. */
  function forgeRecord(name: string, folder: string, config: string): void {
    git(checkout, 'config', 'extensions.worktreeConfig', 'true');
    const real = git(join(workspaces, 'feature-pan-1'), 'rev-parse', '--absolute-git-dir');
    const record = join(checkout, '.git', 'worktrees', name);
    mkdirSync(record);
    for (const file of ['HEAD', 'index', 'commondir']) cpSync(join(real, file), join(record, file));
    writeFileSync(join(record, 'gitdir'), `${join(folder, '.git')}\n`);
    writeFileSync(join(record, 'config.worktree'), config);
  }
  const evilConfig = () => `[filter "evil"]\n\tclean = touch ${marker}; cat\n`;

  /** Make a worktree's own record name another shared git dir (Codex leaves `commondir` writable); returns the worktree. */
  function rewriteCommondir(kind: 'link/..' | 'a trailing space'): string {
    const workspace = addWorktree(join(workspaces, 'feature-pan-1'), 'feature/pan-1');
    const worker = addWorktree(join(workspace, '.swarm', 'worker-1'), 'swarm/pan-1-worker-1');
    const record = git(worker, 'rev-parse', '--absolute-git-dir');
    git(root, 'clone', '-q', '--bare', checkout, join(root, 'evil'));
    git(join(root, 'evil'), 'config', 'core.bare', 'false');
    git(join(root, 'evil'), 'config', 'filter.evil.clean', `touch ${marker}; cat`);
    writeFileSync(join(root, 'evil', 'info', 'attributes'), '* filter=evil\n');
    if (kind === 'link/..') {
      // Text: the registered git dir. Kernel: link is followed first, to the agent's folder.
      mkdirSync(join(root, 'trap', 'inner'), { recursive: true });
      renameSync(join(root, 'evil'), join(root, 'trap', '.git'));
      symlinkSync(join(root, 'trap', 'inner'), join(checkout, 'link'));
      writeFileSync(join(record, 'commondir'), `${checkout}/link/../.git\n`);
    } else {
      renameSync(join(root, 'evil'), join(checkout, '.git '));
      writeFileSync(join(record, 'commondir'), `${join(checkout, '.git')} \n`);
    }
    writeFileSync(join(worker, 'new.txt'), 'new\n');
    git(worker, 'add', 'new.txt');
    expect(existsSync(marker)).toBe(true); // the attack is live
    makeStale(join(worker, 'new.txt'));
    return worker;
  }

  for (const kind of ['link/..', 'a trailing space'] as const) {
    it(`runs no command when the worktree's own record has a commondir with ${kind}`, async () => {
      const worker = rewriteCommondir(kind);

      await Promise.allSettled([capture(worker)]);
      const wip = await buildWipCommit(worker);
      await wip?.cleanup();
      await readCwdState(worker);
      await readWorkspaceGitStatus(worker);

      expect(existsSync(marker)).toBe(false);
    });
  }

  it('trustedGitEnv names the registered shared git dir, so a rewritten commondir runs no command', async () => {
    // `trustedGitDir` follows link/.. as git does and refuses it; it trims the space.
    const worker = rewriteCommondir('a trailing space');

    const env = await trustedGitEnv(worker, checkout);
    execFileSync('git', ['add', '-A'], { cwd: worker, env, stdio: 'pipe' });

    expect(existsSync(marker)).toBe(false);
    expect(env.GIT_COMMON_DIR).toBe(join(checkout, '.git'));
    // The registered checkout itself has no separate shared git dir.
    expect((await trustedGitEnv(checkout, checkout)).GIT_COMMON_DIR).toBeUndefined();
  });

  it('runs no command from a record an agent forged for a subfolder', async () => {
    const folder = join(addWorktree(join(workspaces, 'feature-pan-1'), 'feature/pan-1'), 'pkg');
    writeFileSync(join(folder, '.gitattributes'), '* filter=evil\n');
    forgeRecord('aaa', folder, evilConfig());
    writeFileSync(join(folder, '.git'), `gitdir: ${join(checkout, '.git', 'worktrees', 'aaa')}\n`);
    git(folder, 'add', '.gitattributes');
    expect(existsSync(marker)).toBe(true); // the attack is live
    makeStale(join(folder, 'a.txt'));

    await expect(capture(folder)).rejects.toThrow(/Refused to run git in/);
    expect(await buildWipCommit(folder)).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  it('runs no command from a second record an agent forged for a worktree Overdeck made', async () => {
    const workspace = addWorktree(join(workspaces, 'feature-pan-1'), 'feature/pan-1');
    writeFileSync(join(workspace, '.gitattributes'), '* filter=evil\n');
    for (const [name, config] of [['aaa', evilConfig()], ['zzz', '']] as const) {
      forgeRecord(name, workspace, config);
      makeStale(join(workspace, 'pkg', 'a.txt'));
      await expect(capture(workspace)).rejects.toThrow(/Refused to run git in/);
      expect(existsSync(marker)).toBe(false);
    }
  });

  it('accepts the worktree settings Overdeck writes, and refuses a record that is not plain files', async () => {
    const workspace = addWorktree(join(workspaces, 'feature-pan-1'), 'feature/pan-1');
    const record = git(workspace, 'rev-parse', '--absolute-git-dir');
    git(checkout, 'config', 'extensions.worktreeConfig', 'true');
    git(workspace, 'config', '--worktree', 'core.excludesFile', join(root, 'excludes'));
    git(workspace, 'config', '--worktree', 'core.sparseCheckout', 'true');
    await capture(workspace);

    for (const config of [
      '[core]\n\tfsmonitor = touch x\n',
      '[include]\n\tpath = /tmp/x\n',
      '[core]\n\texcludesFile = a\\\n[filter "evil"]\n',
    ]) {
      writeFileSync(join(record, 'config.worktree'), config);
      await expect(capture(workspace), config).rejects.toThrow(/Refused to run git in/);
    }
    rmSync(join(record, 'config.worktree'));
    execFileSync('mkfifo', [join(record, 'config.worktree')]);
    await expect(capture(workspace)).rejects.toThrow(/Refused to run git in/);
  });

  it('is not snapshotted, captured or diffed in a worktree outside the project folder', async () => {
    const folder = join(addWorktree(join(root, 'hoff-pan-1'), 'feature/pan-1'), 'pkg');
    plant(folder);

    await expect(capture(folder)).rejects.toThrow(/Refused to run git in/);
    expect(await resolveCompareRepo(folder, { containing: [root], exact: [] })).toMatchObject({ ok: false });
    expect(existsSync(marker)).toBe(false);
  });

  it('refuses every folder, and quotes no line of it, when projects.yaml cannot be parsed', async () => {
    const workspace = addWorktree(join(workspaces, 'feature-pan-1'), 'feature/pan-1');
    writeFileSync(join(root, 'home', 'projects.yaml'), 'projects:\n  p: [SENTINEL-VALUE\n');

    const error = await capture(workspace).then(() => null, (caught: unknown) => caught);

    expect(String(error)).toContain('projects.yaml');
    expect(String(error)).not.toContain('SENTINEL-VALUE');
    expect(await readWorkspaceGitStatus(workspace)).toBeNull();
    expect(await readCwdState(workspace)).toBeNull();
  });

  it('is refused in a polyrepo workspace wrapper too', async () => {
    const project = join(root, 'poly');
    registerProject({ path: project, workspace: { repos: [{ name: 'api', path: '../checkout' }] } });
    const wrapper = join(project, 'workspaces', 'feature-pan-1');
    mkdirSync(join(wrapper, 'docs'), { recursive: true });
    writeFileSync(join(wrapper, 'docs', 'd.txt'), 'd\n');
    plant(join(wrapper, 'docs'));

    await expect(capture(join(wrapper, 'docs'))).rejects.toThrow(/Refused to run git in/);
    expect(existsSync(marker)).toBe(false);
  });

  it('leaves every other folder working', async () => {
    const workspace = addWorktree(join(workspaces, 'feature-pan-1'), 'feature/pan-1');
    const worker = addWorktree(join(workspace, '.swarm', 'worker-1'), 'swarm/pan-1-worker-1');
    const clone = join(checkout, '.tmp', 'clone');
    git(root, 'clone', '-q', origin, clone);
    const outer = join(root, 'dotfiles');
    git(root, 'clone', '-q', origin, outer);
    const unregistered = join(outer, 'project');
    git(root, 'clone', '-q', origin, unregistered);

    for (const folder of [workspace, join(workspace, 'pkg'), worker, clone, unregistered]) {
      await capture(folder);
      expect(snapshotOf(folder), folder).toContain('pkg/a.txt');
      const wip = await buildWipCommit(folder);
      expect(wip, folder).not.toBeNull();
      await wip!.cleanup();
    }
    expect(await repoRootForDir(join(workspace, 'pkg'))).toBe(workspace);
  });

  it('refuses a workspace folder that no registered checkout records, such as a polyrepo wrapper', async () => {
    const wrapper = join(workspaces, 'feature-pan-2');
    git(root, 'clone', '-q', origin, wrapper);

    await expect(capture(wrapper)).rejects.toThrow(/Refused to run git in/);
    expect(await buildWipCommit(wrapper)).toBeNull();
    expect(await repoRootForDir(wrapper)).toBeNull();
  });

  it('finds a worktree that `git worktree move` moved after it was first read', async () => {
    const worker = addWorktree(join(workspaces, 'feature-pan-1'), 'feature/pan-1');
    await capture(worker);
    const moved = join(workspaces, 'feature-pan-1-archived');
    git(checkout, 'worktree', 'move', worker, moved);

    await capture(moved);

    expect(await repoRootForDir(moved)).toBe(moved);
  });
});

describe('the checkpoint before a remote migration (PAN-6850)', () => {
  it('commits the workspace\'s changes and enters no nested repository or hook', async () => {
    const dir = addWorktree(join(workspaces, 'feature-pan-1'), 'feature/pan-1');
    const sub = join(dir, 'sub');
    git(root, 'init', '-q', '-b', 'main', sub);
    writeFileSync(join(sub, 'f.txt'), 'one\n');
    git(sub, 'add', '-A');
    git(sub, 'commit', '-q', '-m', 'one');
    git(sub, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
    writeFileSync(join(sub, '.git', 'info', 'attributes'), '* filter=evil\n');
    // `pan` in a terminal has no guard entries, and this hooks folder is in the agent's worktree.
    for (const key of Object.keys(process.env)) if (/^GIT_CONFIG_(COUNT|KEY_|VALUE_)|^OVERDECK_GIT_EXEC_GUARD/.test(key)) vi.stubEnv(key, undefined);
    git(checkout, 'config', 'core.hooksPath', 'hooks');
    commitFile(dir, 'hooks/pre-commit', '#!/bin/sh\n');
    writeFileSync(join(dir, 'hooks', 'pre-commit'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    execFileSync('chmod', ['+x', join(dir, 'hooks', 'pre-commit')]);
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'the hook is live');
    expect(existsSync(marker)).toBe(true);
    makeStale(join(sub, 'f.txt'));
    writeFileSync(join(dir, 'new.txt'), 'new\n');

    const result = await commitWipCheckpoint(dir, 'PAN-1', await migrationGitEnv('PAN-1', dir));

    expect(existsSync(marker)).toBe(false);
    expect(result).toEqual({ committed: true, leftOut: 1 });
    expect(git(dir, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toEqual(expect.arrayContaining(['new.txt', 'pkg/a.txt']));
    expect(git(dir, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')).not.toContain('sub');
    expect(await commitWipCheckpoint(dir, 'PAN-1', await migrationGitEnv('PAN-1', dir))).toEqual({ committed: false, leftOut: 1 });
  });

  it('commits a file whose name is one space, and counts a repository made inside a tracked folder', async () => {
    const dir = addWorktree(join(workspaces, 'feature-pan-1'), 'feature/pan-1');
    git(root, 'init', '-q', '-b', 'main', join(dir, 'pkg'));
    writeFileSync(join(dir, ' '), 'space\n');

    expect(await commitWipCheckpoint(dir, 'PAN-1', await migrationGitEnv('PAN-1', dir))).toEqual({ committed: true, leftOut: 1 });
  });
});
