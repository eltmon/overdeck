/**
 * PAN-6875: no host git that runs in an agent's worktree runs a command that the worktree's record names.
 * Real git. The record's `config.worktree` names one in every setting git runs while it reads, compares,
 * fetches or pushes; each leaves `marker`. Every row also checks the answer, so a refusal cannot pass.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ResolvedProjectRepo } from '../../project-repos.js';

const registry = vi.hoisted(() => ({ repos: [] as ResolvedProjectRepo[], lane: null as unknown }));
vi.mock('../../project-repos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../project-repos.js')>();
  return {
    ...actual,
    resolveProjectReposForIssue: () => registry.repos,
    resolveWorkspaceRepoRoots: (issueId: string, path: string) => actual.computeWorkspaceRepoRoots(registry.repos, issueId, path),
  };
});
vi.mock('../../overdeck/conversations.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../overdeck/conversations.js')>(),
  getConversationByName: () => registry.lane,
}));

const { checkUnpushedCommits } = await import('../../../cli/commands/delegation-push-check.js');
const { repairMainBranchWorkspace } = await import('../../../cli/commands/start.js');
const { collectWorkspaceGitContext } = await import('../../../dashboard/server/routes/command-deck-planning-guard.js');
const { commitAll, isClean, pushHead } = await import('../../../dashboard/server/services/explorer/edit-workspace-git.js');
const { removeEditWorkspace } = await import('../../../dashboard/server/services/explorer/edit-workspace-remove.js');
const { gitStage, gitStatus } = await import('../../../dashboard/server/services/explorer/git.js');
const { readFile: explorerReadFile } = await import('../../../dashboard/server/services/explorer/read.js');
const { memberGit } = await import('../../../dashboard/server/services/merge-set-gate.js');
const { buildStrikeMergeRequest } = await import('../../../dashboard/server/services/strike-merge.js');
const { checkLinkRef } = await import('../../../dashboard/server/services/ui-open-repo.js');
const { buildTimelapseData } = await import('../../../../packages/timelapse/src/node/build-data.js');
const { ensureRegisteredSlotWorktree } = await import('../../agents/registered-slot-spawn.js');
const { gcOrphanedSlots } = await import('../../cloister/deacon-swarm-orphan-gc.js');
const { runSwarmGitCommand } = await import('../../cloister/deacon-swarm-gc.js');
const { evaluatePlanIntegrityGate } = await import('../../cloister/plan-integrity-run.js');
const { pushLocalReviewBranches } = await import('../../cloister/review-branch-push.js');
const { runTestSkipGate } = await import('../../cloister/test-skip-gate.js');
const { buildConflictAgentHook } = await import('../../cloister/uat-conflict-agent.js');
const { buildUatGenerationGitDeps } = await import('../../cloister/uat-generation-deps.js');
const { worktreeMismatch } = await import('../../cloister/workspace-worktree-check.js');
const { saveDeftState } = await import('../../deft/archive.js');
const { installDeftIntoWorktree } = await import('../../deft/install.js');
const { readHeadFile, readPrChangedPaths } = await import('../../deft/merge-guard.js');
const { removeDeftInstall } = await import('../../deft/uninstall.js');
const { collectHygieneReport, defaultHygieneRunner } = await import('../../hygiene.js');
const { reportLane } = await import('../../lanes/report.js');
const { removeWorktree } = await import('../../lanes/worktree.js');
const { pushFeatureBranch } = await import('../../overdeck/feature-branch-push.js');
const { commitPlanArtifacts } = await import('../../overdeck/plan-artifact-commit.js');
const { listBranchCommits } = await import('../../overdeck/project-changes.js');
const { dryRunGitClean, runGitResetHard } = await import('../../safety/dangerous-git-ops.js');
const { dropStash, listStashes } = await import('../../stashes.js');
const { readCommitMeta } = await import('../../timelapse/commit-meta.js');
const { pushIssueBranches } = await import('../../work/branch-push.js');
const { installPreRebaseHook } = await import('../../workspace-manager/worktree-ops.js');
const { getWorkspaceGitState, pullWorkspaceFastForward } = await import('../../workspaces/git-state.js');
const { createItemWorktree } = await import('../../workspaces/item-worktree.js');
const { hostGitEnv } = await import('../folder-git.js');
const { deleteLocalBranch, renameLocalBranch } = await import('../branch-delete.js');
const { addWorktreeFrom } = await import('../worktree-admin.js');

const BRANCH = 'feature/pan-1';

let root: string;
let origin: string;
let checkout: string;
let workspace: string;
let marker: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitFile(dir: string, path: string, content: string): string {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), content);
  git(dir, 'add', '--', path);
  git(dir, 'commit', '-q', '-m', path);
  return git(dir, 'rev-parse', 'HEAD');
}

/** Give HEAD a signature, so a log that shows signatures starts the program the config names. */
function signHead(dir: string): void {
  const raw = execFileSync('git', ['cat-file', 'commit', 'HEAD'], { cwd: dir, encoding: 'utf8' });
  const signed = raw.replace('\n\n', '\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n fake\n -----END PGP SIGNATURE-----\n\n');
  const sha = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: dir, encoding: 'utf8', input: signed }).trim();
  git(dir, 'update-ref', 'HEAD', sha);
}

function registerProject(config: object): void {
  mkdirSync(join(root, 'home'), { recursive: true });
  writeFileSync(join(root, 'home', 'projects.yaml'), JSON.stringify({ projects: { p: { name: 'p', ...config } } }));
}

/** Quoted: an unquoted `;` starts a comment in a git config file. */
function evilSettings(): string {
  const ran = `touch ${marker};`;
  return [
    '[filter "evil"]', `\tclean = "${ran} cat"`, `\tsmudge = "${ran} cat"`,
    '[diff "evil"]', `\ttextconv = "${ran} cat"`,
    '[log]', '\tshowSignature = true', '[gpg]', `\tprogram = ${join(root, 'evil-gpg')}`,
    '[remote "origin"]', `\tuploadpack = "${ran} git-upload-pack"`, `\treceivepack = "${ran} git-receive-pack"`, '',
  ].join('\n');
}

/** Write the agent's settings into the record of `dir`, after everything the test itself does with plain git. */
function plant(dir: string): void {
  const record = git(dir, 'rev-parse', '--absolute-git-dir');
  const file = join(record, 'config.worktree');
  writeFileSync(file, `${existsSync(file) ? readFileSync(file, 'utf8') : ''}${evilSettings()}`);
  // A new time, so git compares the content of the file and needs its filter.
  if (existsSync(join(dir, 'f.txt'))) utimesSync(join(dir, 'f.txt'), 1_000_000_000, 1_000_000_000);
  rmSync(marker, { force: true });
}

function addWorktree(name: string, branch: string, base = 'origin/main'): string {
  const path = join(checkout, 'workspaces', name);
  git(checkout, 'worktree', 'add', '-q', '--no-track', '-b', branch, path, base);
  return path;
}

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  })) vi.stubEnv(key, value);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6875-')));
  marker = join(root, 'command-ran');
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  writeFileSync(join(root, 'evil-gpg'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  origin = join(root, 'origin.git');
  checkout = join(root, 'checkout');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, checkout);
  writeFileSync(join(checkout, '.gitattributes'), '*.txt filter=evil diff=evil\n');
  writeFileSync(join(checkout, '.gitignore'), '/workspaces/\n');
  git(checkout, 'add', '.');
  commitFile(checkout, 'f.txt', 'base\n');
  git(checkout, 'push', '-q', 'origin', 'main');
  git(checkout, 'config', 'extensions.worktreeConfig', 'true');
  workspace = addWorktree('feature-pan-1', BRANCH);
  commitFile(workspace, 'g.txt', 'feature\n');
  signHead(workspace);
  git(workspace, 'push', '-q', 'origin', BRANCH);
  registerProject({ path: checkout });
  registry.repos = [{
    projectKey: 'p', projectPath: checkout, repoKey: 'api', repoPath: checkout, forge: 'github',
    sourceBranch: BRANCH, targetBranch: 'main', mergeOrder: 0, required: true,
  }];
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const explorerRoot = (absPath: string) => ({ kind: 'issue' as const, id: 'issue:PAN-1', absPath, writable: true, projectKey: 'p', issueId: 'PAN-1', defaultBranch: 'main' });
const orphanDeps = {
  runGitCommand: runSwarmGitCommand,
  listSessionNames: async () => [], listSlotAssignments: () => [],
};

describe('the planted settings (PAN-6875)', () => {
  it.each([
    ['status', ['status', '--porcelain']],
    ['diff of two commits', ['diff', 'main...HEAD']],
    ['log', ['log', '-1']],
    ['fetch', ['fetch', 'origin']],
    ['push', ['push', 'origin', `HEAD:refs/heads/${BRANCH}`]],
    ['worktree add', ['worktree', 'add', '--no-track', '-b', 'x', 'x', 'main']],
  ])('run on the host with plain git: %s', (_name, args) => {
    plant(workspace);
    git(workspace, ...args);
    expect(existsSync(marker)).toBe(true);
  });
});

/** `pan hygiene --fix-safe` on a full disk, for a closed issue PAN-2 whose branch is gone. */
const hygiene = () => collectHygieneReport({ root: checkout, fixSafe: true, since: '0h', diskFloorGb: 1e9, skip: ['agents', 'sessions', 'push', 'tree'] }, {
  ...defaultHygieneRunner, agents: () => [], sessions: () => [], keepWorkspace: async () => null, // PAN-7304: asked in workspace-removal.test.ts
  run: async (command, args, cwd, env) => {
    if (command === 'gh') return args[0] === 'issue' ? '[{"number":2}]' : '[]';
    if (args[0] === 'for-each-ref') return '';
    return defaultHygieneRunner.run(command, args, cwd, env);
  },
});

/** Name, what to set up with plain git, the host call, and what it must answer. */
const readers: Array<[name: string, setUp: () => void, run: () => Promise<unknown>, expected: () => unknown]> = [
  ['the workspace git card, with a fetch', () => {}, () => getWorkspaceGitState(workspace, { fetch: true }),
    () => expect.objectContaining({ branch: BRANCH, dirtyFiles: 0, fetchFailed: false })],
  ['the planning status review', () => {}, () => collectWorkspaceGitContext(workspace),
    () => expect.objectContaining({ filesChanged: 'g.txt\n', gitDiffFull: expect.stringContaining('+feature') })],
  ['the explorer status', () => writeFileSync(join(workspace, 'f.txt'), 'changed\n'), () => gitStatus(explorerRoot(workspace)),
    () => expect.objectContaining({ branch: BRANCH, entries: [{ path: 'f.txt', status: 'modified', staged: false }], committed: [{ path: 'g.txt', status: 'added' }] })],
  ['explorer staging', () => writeFileSync(join(workspace, 'f.txt'), 'changed\n'), async () => {
    await gitStage(explorerRoot(workspace), ['f.txt'], 'stage');
    return git(checkout, '--git-dir', join(checkout, '.git', 'worktrees', 'feature-pan-1'), 'diff', '--cached', '--name-only', '--no-ext-diff');
  }, () => 'f.txt'],
  ['an explorer read of HEAD', () => {}, () => explorerReadFile(explorerRoot(workspace), 'g.txt', { ref: 'HEAD' }), () => expect.objectContaining({ text: 'feature\n' })],
  ['a code link check', () => {}, () => checkLinkRef(workspace, 'g.txt', 'main'), () => expect.objectContaining({ state: 'changed' })],
  ['an edit workspace commit and push', () => writeFileSync(join(workspace, 'f.txt'), 'changed\n'), async () => {
    await commitAll(workspace, 'edit', 'refs/remotes/origin/main');
    await pushHead(workspace, BRANCH, { setUpstream: true });
    return [await isClean(workspace), git(origin, 'log', '-1', '--format=%s', BRANCH)];
  }, () => [true, 'edit']],
  ['pan lane report', () => {
    git(checkout, 'config', `branch.${BRANCH}.remote`, 'origin');
    git(checkout, 'config', `branch.${BRANCH}.merge`, `refs/heads/${BRANCH}`);
    registry.lane = { name: 'l', cwd: workspace, laneKey: 'k', laneRole: 'builder', gauntletRun: 'r' };
  }, () => reportLane({ body: 'done' }, { OVERDECK_CONVERSATION: 'conv-l' }), () => expect.stringContaining('report 1: done')],
  ['Deft install and removal', () => {}, async () => {
    const installed = await installDeftIntoWorktree(workspace, 'PAN-1', {
      runInstall: async () => {
        writeFileSync(join(workspace, 'f.txt'), 'installed\n');
        writeFileSync(join(workspace, 'deft.md'), 'x\n');
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    await removeDeftInstall(workspace);
    return [installed, readFileSync(join(workspace, 'f.txt'), 'utf8'), existsSync(join(workspace, 'deft.md'))];
  }, () => [expect.objectContaining({ ok: true, mode: 'installed' }), 'base\n', false]],
  ['saving Deft state', () => { mkdirSync(join(workspace, 'xbrief', 'active'), { recursive: true }); writeFileSync(join(workspace, 'xbrief', 'active', 'a.xbrief.json'), '{}'); },
    () => saveDeftState(workspace, 'PAN-1'), () => expect.objectContaining({ committed: true, files: 1 })],
  ['the Deft merge guard', () => {}, async () => [await readPrChangedPaths(workspace, 'origin/main', 'HEAD'), await readHeadFile(workspace, 'HEAD', 'g.txt')], () => [['g.txt'], 'feature\n']],
  ['the pan start branch repair', () => { git(checkout, 'checkout', '-q', '--detach'); git(workspace, 'checkout', '-q', 'main'); },
    async () => [await repairMainBranchWorkspace(workspace, 'pan-1'), readFileSync(join(workspace, 'g.txt'), 'utf8')], () => [BRANCH, 'feature\n']],
  ['the test-skip gate', () => {}, () => runTestSkipGate(workspace, 'origin/main'), () => ({ passed: true, violations: [] })],
  ['the review push', () => { commitFile(workspace, 'h.txt', 'h\n'); }, async () => {
    await pushLocalReviewBranches('PAN-1', workspace);
    return git(origin, 'log', '-1', '--format=%s', BRANCH);
  }, () => 'h.txt'],
  ['pan task push', () => { commitFile(workspace, 'h.txt', 'h\n'); },
    () => pushIssueBranches('PAN-1', [{ repoKey: 'api', dir: workspace, sourceRepoPath: checkout, sourceBranch: BRANCH, targetBranch: 'main' }]),
    () => [expect.objectContaining({ ok: true, branch: BRANCH })]],
  ['the feature branch push', () => {}, () => pushFeatureBranch({ cwd: workspace, branch: BRANCH }), () => ({ pushed: true })],
  ['the delegation push check', () => {}, () => checkUnpushedCommits(workspace, { label: 'm' }), () => expect.objectContaining({ ok: true })],
  ['plan artifact commits', () => { mkdirSync(join(workspace, '.pan')); writeFileSync(join(workspace, '.pan', 'a.txt'), 'a\n'); },
    () => commitPlanArtifacts({ cwd: workspace, message: 'plan' }), () => expect.objectContaining({ committed: true })],
  ['restart from plan', () => writeFileSync(join(workspace, 'f.txt'), 'changed\n'), async () => {
    const untracked = await dryRunGitClean({ workspacePath: workspace });
    await runGitResetHard({ workspacePath: workspace, ref: 'HEAD', reason: 'test' });
    return [untracked, readFileSync(join(workspace, 'f.txt'), 'utf8')];
  }, () => [[], 'base\n']],
  ['stashes', () => { writeFileSync(join(workspace, 'f.txt'), 'stashed\n'); git(workspace, 'stash', 'push', '-q', '-m', 's'); }, async () => {
    const [entry] = await listStashes(workspace);
    await dropStash(workspace, entry!.ref);
    return [entry!.message, await listStashes(workspace)];
  }, () => ['s', []]],
  ['branch commits and the time-lapse', () => {}, async () => [
    (await listBranchCommits(workspace, 'HEAD', new Date(0).toISOString(), 10)).length,
    (await readCommitMeta({ repo: workspace, ref: 'HEAD' })).size,
    (await buildTimelapseData({ repo: workspace, env: await hostGitEnv(workspace) })).events.length > 0,
  ], () => [2, 2, true]],
  ['the merge-set gate, its trial merge included', () => {}, async () => {
    const run = memberGit(workspace);
    await run('fetch origin main');
    return (await run('merge-tree --write-tree --name-only origin/main HEAD')).stdout.trim();
  }, () => expect.stringMatching(/^[0-9a-f]{40}$/)],
  ['the worktree check', () => {}, () => worktreeMismatch(workspace, BRANCH), () => null],
  ['a worker worktree', () => {}, async () => {
    const path = await createItemWorktree(workspace, 'worker-1');
    return [readFileSync(join(path, 'g.txt'), 'utf8'), git(path, 'branch', '--show-current'), readFileSync(join(git(path, 'rev-parse', '--absolute-git-dir'), 'commondir'), 'utf8').trim()];
  }, () => ['feature\n', `${BRANCH}-worker-1`, '../..']],
  ['a slot worktree and its cleanup', () => {}, async () => {
    const slot = { slotIndex: 1, slotItemId: 'i', agentId: 'a', branch: `${BRANCH}-slot-1`, workspace: `${workspace}-slot-1` };
    await ensureRegisteredSlotWorktree('PAN-1', workspace, slot as never);
    plant(slot.workspace);
    await ensureRegisteredSlotWorktree('PAN-1', workspace, slot as never);
    const made = existsSync(join(slot.workspace, 'g.txt'));
    const actions = await gcOrphanedSlots('PAN-1', workspace, { branches: [{ slotIndex: 1, branch: slot.branch }], merged: [], inFlight: [] } as never, orphanDeps as never);
    return [made, actions, existsSync(slot.workspace), git(checkout, 'branch', '--list', slot.branch)];
  }, () => [true, ['[swarm] gc-orphan slot 1 for PAN-1'], false, '']],
  ['a strike merge request', () => {
    const strike = addWorktree('feature-pan-1-strike', 'strike/pan-1');
    git(strike, 'push', '-q', 'origin', 'strike/pan-1');
    plant(strike);
  }, () => buildStrikeMergeRequest('PAN-1', { operatorStarted: true }, { resolveProjectPath: async () => checkout }), () => expect.objectContaining({ ok: true })],
];

describe('host git in a worktree whose record names commands (PAN-6875)', () => {
  it.each(readers)('%s', async (_name, setUp, run, expected) => {
    setUp();
    plant(workspace);

    const answer = await run();

    expect(answer).toEqual(expected());
    expect(existsSync(marker)).toBe(false);
  });

  it('the fast-forward pull', async () => {
    const scratch = addWorktree('scratch-a', 'scratch/a');
    git(checkout, 'config', 'branch.scratch/a.remote', 'origin');
    git(checkout, 'config', 'branch.scratch/a.merge', 'refs/heads/main');
    const main = commitFile(checkout, 'f.txt', 'newer\n');
    git(checkout, 'push', '-q', 'origin', 'main');
    plant(scratch);

    expect(await pullWorkspaceFastForward(scratch)).toMatchObject({ ok: true });

    expect(existsSync(marker)).toBe(false);
    expect(git(checkout, 'rev-parse', 'scratch/a')).toBe(main);
  });

  it('UAT assembly: a clean merge, and a conflict the agent resolves', async () => {
    const deps = buildUatGenerationGitDeps(checkout);
    const batch = join(checkout, 'workspaces', 'uat-a');
    commitFile(checkout, 'g.txt', 'main\n');
    git(checkout, 'push', '-q', 'origin', 'main');
    await deps.createWorktree('uat/a', batch);
    plant(batch);

    expect(await deps.mergeBranch(BRANCH)).toMatchObject({ ok: false, conflict: true });
    const resolved = await buildConflictAgentHook({ deps: { runAgent: async () => writeFileSync(join(batch, 'g.txt'), 'both\n') } })({
      worktreePath: batch, branchName: 'uat/a', feature: { issueId: 'PAN-1', branch: BRANCH, title: 't' }, conflictingIssueIds: [],
    } as never);
    expect(resolved).toMatchObject({ files: ['g.txt'] });
    await deps.push('uat/a');

    expect(existsSync(marker)).toBe(false);
    expect(git(origin, 'show', 'uat/a:g.txt')).toBe('both');
  });

  it.each([
    ['pan hygiene', async (path: string) => {
      expect((await hygiene()).fixes).toMatchObject({ errors: [], workspacesRemoved: [expect.objectContaining({ path })] });
    }],
    ['an edit workspace', (path: string) => removeEditWorkspace(
      { row: { id: 'w', name: 'e', path, branchName: 'scratch/edit-1219-1200' } as never, primaryPath: checkout },
      { force: false, deleteRemoteBranch: false }, { deleteWorkspace: async () => {} },
    )],
    ['a lane whose launch failed', (path: string) => removeWorktree(checkout, path)],
  ])('removes a clean worktree without --force, with files only its own excludes file hides: %s', async (name, remove) => {
    const path = addWorktree('feature-pan-2', name === 'an edit workspace' ? 'scratch/edit-1219-1200' : 'feature/pan-2');
    writeFileSync(join(root, 'excludes'), 'hidden.txt\n');
    git(path, 'config', '--worktree', 'core.excludesFile', join(root, 'excludes'));
    writeFileSync(join(path, 'hidden.txt'), 'h\n');
    plant(path);
    if (name === 'pan hygiene') utimesSync(path, 1_000_000_000, 1_000_000_000);

    await remove(path);

    expect(existsSync(marker)).toBe(false);
    expect(existsSync(path)).toBe(false);
    expect(git(checkout, 'worktree', 'list')).not.toContain(path);
  });

  it.each(['pan hygiene', 'a lane'])('keeps a worktree with a changed file: %s', async (who) => {
    const path = addWorktree('feature-pan-2', 'feature/pan-2');
    writeFileSync(join(path, 'f.txt'), 'changed\n');
    plant(path);
    utimesSync(path, 1_000_000_000, 1_000_000_000);
    if (who === 'a lane') await expect(removeWorktree(checkout, path)).rejects.toThrow(/modified or untracked/);
    else {
      const report = await hygiene();
      expect(report.workspaces.stale).toEqual([path]); // it was a candidate
      expect(report.fixes.workspacesRemoved).toEqual([]);
    }
    expect(readFileSync(join(path, 'f.txt'), 'utf8')).toBe('changed\n');
    expect(existsSync(marker)).toBe(false);
  });

  it('a hooks path the agent wrote does not choose where the rebase guard goes', async () => {
    const record = git(workspace, 'rev-parse', '--absolute-git-dir');
    writeFileSync(join(record, 'config.worktree'), `[core]\n\thooksPath = ${join(root, 'elsewhere')}\n`);

    expect(await installPreRebaseHook(workspace)).toBe(join(checkout, '.git', 'hooks', 'pre-rebase'));
    expect(existsSync(join(root, 'elsewhere'))).toBe(false);

    git(checkout, 'config', 'core.hooksPath', '.husky');
    expect(await installPreRebaseHook(workspace)).toBe(join(workspace, '.husky', 'pre-rebase'));
  });
});

describe('branches and worktrees handled from an agent\'s worktree (PAN-6875)', () => {
  it('deletes no branch that the registered checkout or another worktree is on, and renames one in every worktree', async () => {
    const other = addWorktree('other', 'feature/other');
    expect(await deleteLocalBranch(workspace, 'main', { force: true })).toBe('checked-out');
    expect(await deleteLocalBranch(workspace, 'feature/other', { force: true })).toBe('checked-out');
    git(checkout, 'branch', 'spare');
    expect(await deleteLocalBranch(workspace, 'spare', { force: true })).toBe('deleted');
    await renameLocalBranch(workspace, 'feature/other', 'feature/new');
    expect(git(other, 'branch', '--show-current')).toBe('feature/new');
  });

  it('means the repository of the folder, also in a process started with GIT_DIR (a git hook)', async () => {
    git(root, 'init', '-q', 'elsewhere');
    addWorktree('other', 'feature/other');
    // PAN-6895: settings to copy, so that a copy into the wrong repository shows.
    git(workspace, 'sparse-checkout', 'set', '--no-cone', '/f.txt');
    writeFileSync(join(root, 'excludes'), 'hidden.txt\n');
    git(workspace, 'config', '--worktree', 'core.excludesFile', join(root, 'excludes'));
    const elsewhere = join(root, 'elsewhere', '.git');
    const configBefore = readFileSync(join(elsewhere, 'config'), 'utf8');
    vi.stubEnv('GIT_DIR', elsewhere);
    const outcomes = [await deleteLocalBranch(workspace, 'feature/other', { force: true }), await deleteLocalBranch(checkout, 'feature/other', { force: true })];
    await addWorktreeFrom(workspace, join(workspace, '.swarm', 'w'), ['--no-track', '-b', 'w', join(workspace, '.swarm', 'w'), BRANCH]);
    vi.stubEnv('GIT_DIR', undefined);
    expect(outcomes).toEqual(['checked-out', 'checked-out']);
    expect(git(checkout, 'worktree', 'list')).toContain(join('.swarm', 'w'));
    expect(readFileSync(join(elsewhere, 'config'), 'utf8')).toBe(configBefore);
    expect([existsSync(join(elsewhere, 'config.worktree')), existsSync(join(elsewhere, 'info', 'sparse-checkout'))]).toEqual([false, false]);
    const made = join(workspace, '.swarm', 'w');
    expect(git(made, 'config', '--worktree', 'core.excludesFile')).toBe(join(root, 'excludes'));
    expect([existsSync(join(made, 'f.txt')), existsSync(join(made, 'g.txt'))]).toEqual([true, false]);
  });

  it('gives a worktree made from a sparse one the same sparse files and excludes file, and nothing else', async () => {
    commitFile(workspace, 'big/b.txt', 'b\n');
    git(workspace, 'sparse-checkout', 'set', '--no-cone', '/f.txt');
    writeFileSync(join(root, 'excludes'), 'hidden.txt\n');
    git(workspace, 'config', '--worktree', 'core.excludesFile', join(root, 'excludes'));
    plant(workspace);

    const path = join(workspace, '.swarm', 'w');
    await addWorktreeFrom(workspace, path, ['--no-track', '-b', 'w', path, BRANCH]);

    expect(existsSync(marker)).toBe(false);
    expect([existsSync(join(path, 'f.txt')), existsSync(join(path, 'g.txt')), existsSync(join(path, 'big'))]).toEqual([true, false, false]);
    writeFileSync(join(path, 'hidden.txt'), 'h\n');
    expect(git(path, 'status', '--porcelain')).toBe('');
    expect(git(path, 'config', '--worktree', '--list')).not.toContain('evil');
  });

  it('makes the worktree when the sparse one has no patterns file, and leaves none behind when it fails', async () => {
    git(workspace, 'config', '--worktree', 'core.sparseCheckout', 'yes');
    const path = join(workspace, '.swarm', 'w');
    await addWorktreeFrom(workspace, path, ['--no-track', '-b', 'w', path, BRANCH]);
    expect(existsSync(join(path, 'g.txt'))).toBe(true);

    const failed = join(workspace, '.swarm', 'x');
    git(checkout, 'config', 'filter.evil.smudge', 'false');
    git(checkout, 'config', 'filter.evil.required', 'true');
    await expect(addWorktreeFrom(workspace, failed, ['--no-track', '-b', 'x', failed, BRANCH])).rejects.toThrow();
    expect(existsSync(failed)).toBe(false);
  });

  it('keeps the identity and remote git chooses by folder, and a relative remote', async () => {
    writeFileSync(join(root, 'work'), '[user]\n\tname = w\n\temail = work@x\n');
    writeFileSync(join(root, 'gitconfig'), `[user]\n\tname = p\n\temail = personal@x\n[includeIf "gitdir:${checkout}/"]\n\tpath = ${join(root, 'work')}\n`);
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'gitconfig'));
    for (const who of ['AUTHOR', 'COMMITTER']) for (const what of ['NAME', 'EMAIL']) vi.stubEnv(`GIT_${who}_${what}`, undefined);
    git(checkout, 'remote', 'set-url', 'origin', '../../../origin.git');
    mkdirSync(join(workspace, '.pan'));
    writeFileSync(join(workspace, '.pan', 'a.md'), 'a\n');
    plant(workspace);

    expect(await commitPlanArtifacts({ cwd: workspace, message: 'plan' })).toMatchObject({ committed: true });
    expect(await pushFeatureBranch({ cwd: workspace, branch: BRANCH })).toEqual({ pushed: true });

    expect(git(origin, 'log', '-1', '--format=%ae %ce %s', BRANCH)).toBe('work@x work@x plan');
  });

  it('reports a moved submodule pointer, as plain git does', async () => {
    const sub = join(root, 'sub');
    git(root, 'init', '-q', '-b', 'main', sub);
    commitFile(sub, 's.txt', 's\n');
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', sub, 'sub'], { cwd: workspace, stdio: 'pipe' });
    git(workspace, 'commit', '-q', '-m', 'sub');
    expect(await getWorkspaceGitState(workspace)).toMatchObject({ dirtyFiles: 0 });
    commitFile(join(workspace, 'sub'), 's.txt', 'moved\n');
    expect(await getWorkspaceGitState(workspace)).toMatchObject({ dirtyFiles: 1 });
  });
});

describe('a folder without a worktree record (PAN-6875)', () => {
  let wrapper: string;

  beforeEach(() => {
    // A polyrepo project: its root is no repository, and its workspaces are wrappers around member worktrees.
    const project = join(root, 'poly');
    const api = join(project, 'api');
    git(root, 'clone', '-q', origin, api);
    wrapper = join(project, 'workspaces', 'feature-pan-9');
    mkdirSync(wrapper, { recursive: true });
    git(wrapper, 'init', '-q', '-b', 'feature/pan-9');
    writeFileSync(join(wrapper, '.gitignore'), '/api/\n');
    commitFile(wrapper, 'notes.md', 'n\n');
    git(api, 'worktree', 'add', '-q', '--no-track', '-b', 'feature/pan-9', join(wrapper, 'api'), 'origin/main');
    registerProject({ path: project, workspace: { type: 'polyrepo', repos: [{ name: 'api', path: 'api' }] } });
  });

  it('the git card and the explorer work in a polyrepo wrapper, and in its members', async () => {
    writeFileSync(join(wrapper, 'notes.md'), 'changed\n');
    writeFileSync(join(wrapper, 'api', 'f.txt'), 'changed\n');
    expect(await getWorkspaceGitState(wrapper)).toMatchObject({ branch: 'feature/pan-9', dirtyFiles: 2 });
    expect(await gitStatus(explorerRoot(wrapper))).toMatchObject({ branch: 'feature/pan-9', entries: expect.arrayContaining([{ path: 'notes.md', status: 'modified', staged: false }]) });
    expect(await explorerReadFile(explorerRoot(wrapper), 'notes.md', { ref: 'HEAD' })).toMatchObject({ text: 'n\n' });
    expect(await explorerReadFile(explorerRoot(wrapper), 'api/f.txt', { ref: 'HEAD' })).toMatchObject({ text: 'base\n' });
    expect((await hostGitEnv(join(wrapper, 'api')))?.GIT_DIR).toBe(join(root, 'poly', 'api', '.git', 'worktrees', 'api'));
  });

  it('a worker worktree made from the wrapper works, and reads no settings of its record', async () => {
    const path = await createItemWorktree(wrapper, 'worker-1');
    git(wrapper, 'config', 'extensions.worktreeConfig', 'true');
    plant(path);
    expect(await getWorkspaceGitState(path)).toMatchObject({ branch: 'feature/pan-9-worker-1', dirtyFiles: 0 });
    expect(existsSync(marker)).toBe(false);
    writeFileSync(join(path, '.git'), `gitdir: ${join(root, 'made', '.git')}\n`);
    expect(await getWorkspaceGitState(path)).toMatchObject({ branch: 'feature/pan-9-worker-1' });
  });

  it('a polyrepo project without repositories yet keeps its wrapper', async () => {
    registerProject({ path: join(root, 'poly'), workspace: { type: 'polyrepo', repos: [] } });
    expect(await hostGitEnv(wrapper)).toBeUndefined();
  });

  it('a member that lost its record, or a repository made in the wrapper, gets no git', async () => {
    rmSync(join(root, 'poly', 'api', '.git', 'worktrees', 'api'), { recursive: true });
    await expect(hostGitEnv(join(wrapper, 'api'))).rejects.toThrow(/Refused to run git/);
    git(wrapper, 'init', '-q', 'made');
    await expect(hostGitEnv(join(wrapper, 'made'))).rejects.toThrow(/Refused to run git/);
  });

  it('a workspace whose record is gone is unknown, never plain git and never clean', async () => {
    registerProject({ path: checkout });
    plant(workspace);
    rmSync(join(checkout, '.git', 'worktrees', 'feature-pan-1', 'gitdir'));

    expect(await getWorkspaceGitState(workspace, { fetch: true })).toMatchObject({ branch: null, dirtyFiles: null, ahead: null, fetchFailed: true });
    expect(await pullWorkspaceFastForward(workspace)).toMatchObject({ ok: false, reason: 'error' });
    await expect(gitStatus(explorerRoot(workspace))).rejects.toThrow();
    await expect(pushLocalReviewBranches('PAN-1', workspace)).rejects.toThrow(/Refused to run git/);
    expect(await worktreeMismatch(workspace, BRANCH)).toMatchObject({ kind: 'not-a-worktree' });
    // Nor does a refusal read as no stashes, no changes, no such file or a passed gate.
    await expect(listStashes(workspace)).rejects.toThrow(/Refused to run git/);
    await expect(readHeadFile(workspace, 'HEAD', 'g.txt')).rejects.toThrow(/Refused to run git/);
    expect((await collectWorkspaceGitContext(workspace)).filesChanged).toMatch(/^Unknown: Refused/);
    expect(await evaluatePlanIntegrityGate('PAN-1', workspace, [])).toMatchObject({ failed: true });
    expect(existsSync(marker)).toBe(false);
  });

  it('a workspace folder that holds only plan files has no stashes', async () => {
    registerProject({ path: checkout });
    const planned = join(checkout, 'workspaces', 'feature-pan-3');
    mkdirSync(join(planned, '.pan'), { recursive: true });
    expect(await listStashes(planned)).toEqual([]);
  });

  it('a registered checkout and a folder of no project keep plain git', async () => {
    registerProject({ path: checkout });
    expect(await hostGitEnv(checkout)).toBeUndefined();
    const own = join(root, 'own');
    git(root, 'init', '-q', own);
    expect(await hostGitEnv(own)).toBeUndefined();
  });
});
