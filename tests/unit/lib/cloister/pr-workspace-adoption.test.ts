import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/lib/pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));

import { readPipelineJournal } from '../../../../src/lib/cloister/pipeline-journal.js';
import { restorePreWorktreeMetadata, stagePreWorktreeMetadata } from '../../../../src/lib/workspace-manager/worktree-ops.js';
import { workspaceNeedsSetup } from '../../../../src/lib/workspace-manager/setup-marker.js';
import { seedSharedPrefix } from '../../../helpers/shared-prefix.js';
import {
  adoptionRefusalFix,
  adoptPrWorkspace,
  preflightPrAdoption,
  type AdoptionDeps,
  type AdoptionRefusal,
} from '../../../../src/lib/cloister/pr-workspace-adoption.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function commit(cwd: string, file: string, message: string): void {
  writeFileSync(join(cwd, file), `${message}\n`);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-m', message);
}

const BRANCH = 'feature/pan-1';

describe('adoptPrWorkspace (PAN-4605)', () => {
  let tempDir: string;
  let primary: string;
  let canonical: string;
  let headSha: string;
  let mainSha: string;
  let gitCalls: string[][];
  let createWorkspace: ReturnType<typeof vi.fn<AdoptionDeps['createWorkspace']>>;

  const recordingGit: AdoptionDeps['git'] = async (args, cwd) => {
    gitCalls.push([...args]);
    return execFileSync('git', [...args], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  };

  function deps(overrides: Partial<AdoptionDeps> = {}): Partial<AdoptionDeps> {
    return {
      git: recordingGit,
      createWorkspace,
      resolveProject: () => ({ projectPath: primary, projectName: 'demo', polyrepo: false }),
      ...overrides,
    };
  }

  function pr(overrides: Partial<{ headRef: string; headSha: string | undefined }> = {}) {
    return { issueId: 'PAN-1', number: 7, headRef: BRANCH, headSha, repo: 'acme/demo', ...overrides };
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pan-4605-adopt-'));
    const origin = join(tempDir, 'origin.git');
    const author = join(tempDir, 'author');
    primary = join(tempDir, 'primary');
    canonical = join(primary, 'workspaces', 'feature-pan-1');
    gitCalls = [];

    git(tempDir, 'init', '--bare', '-b', 'main', origin);
    git(tempDir, 'clone', origin, author);
    git(author, 'config', 'user.email', 'test@example.com');
    git(author, 'config', 'user.name', 'Test User');
    git(author, 'checkout', '-b', 'main');
    commit(author, 'README.md', 'initial');
    git(author, 'push', 'origin', 'main');
    mainSha = git(author, 'rev-parse', 'HEAD');
    git(author, 'checkout', '-b', BRANCH);
    commit(author, 'feature.txt', 'feature work');
    git(author, 'push', 'origin', BRANCH);
    headSha = git(author, 'rev-parse', 'HEAD');

    git(tempDir, 'clone', origin, primary);
    git(primary, 'config', 'user.email', 'test@example.com');
    git(primary, 'config', 'user.name', 'Test User');

    // Like the real createWorkspace: a metadata-only canonical dir (a refusal's
    // journal, PAN-5932) is staged around the new worktree and merged back.
    createWorkspace = vi.fn<AdoptionDeps['createWorkspace']>(async () => {
      const staged = stagePreWorktreeMetadata(canonical);
      git(primary, 'worktree', 'add', canonical, BRANCH);
      restorePreWorktreeMetadata(staged, canonical);
      return { success: true, workspacePath: canonical, errors: [] };
    });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('adopts the PR head into a new workspace when the local branch is absent', async () => {
    const outcome = await adoptPrWorkspace(pr(), deps());

    expect(outcome).toEqual({ adopted: true, workspacePath: canonical });
    expect(git(canonical, 'rev-parse', 'HEAD')).toBe(headSha);
    const journal = readPipelineJournal(canonical);
    expect(journal.at(-1)).toMatchObject({
      type: 'workspace.adopted', issueId: 'PAN-1', source: 'pr-adoption', data: { prNumber: 7, headSha, repo: 'acme/demo' },
    });
  });

  it('refuses when the branch is checked out in another worktree and never creates a workspace', async () => {
    const hoff = join(tempDir, 'hoff');
    git(primary, 'worktree', 'add', hoff, BRANCH);

    const outcome = await adoptPrWorkspace(pr(), deps());

    expect(outcome).toMatchObject({ adopted: false, reason: 'checked-out-elsewhere', worktreePath: hoff });
    expect(outcome.adopted === false && outcome.fix).toContain(`git -C ${hoff} switch --detach`);
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  // PAN-5932: a refused adoption journals `workspace.adoption-failed` at the moment of the
  // refusal, in a metadata-only canonical dir that the next workspace creation stages.
  it('journals a checked-out-elsewhere refusal, and a later adoption keeps the entry', async () => {
    const hoff = join(tempDir, 'hoff-journal');
    git(primary, 'worktree', 'add', hoff, BRANCH);

    await adoptPrWorkspace(pr(), deps());

    const refused = readPipelineJournal(canonical);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      type: 'workspace.adoption-failed', issueId: 'PAN-1', source: 'pr-adoption',
      data: { prNumber: 7, reason: 'checked-out-elsewhere' },
    });
    expect(workspaceNeedsSetup(canonical)).toBe(true);

    git(primary, 'worktree', 'remove', hoff);
    await expect(adoptPrWorkspace(pr(), deps())).resolves.toEqual({ adopted: true, workspacePath: canonical });
    expect(readPipelineJournal(canonical).map((entry) => entry.type)).toEqual(['workspace.adoption-failed', 'workspace.adopted']);
  });

  it('journals refusals after preflight (head-moved, local-branch-diverged) in the canonical dir', async () => {
    await adoptPrWorkspace(pr({ headSha: mainSha }), deps());
    git(primary, 'checkout', '-b', BRANCH, mainSha);
    commit(primary, 'local.txt', 'unpushed local work');
    git(primary, 'checkout', 'main');
    await adoptPrWorkspace(pr(), deps());

    expect(readPipelineJournal(canonical).map((entry) => entry.data?.['reason'])).toEqual(['head-moved', 'local-branch-diverged']);
  });

  it('journals create-failed when createWorkspace fails before any worktree exists', async () => {
    createWorkspace.mockImplementation(async () => ({ success: false, workspacePath: canonical, errors: ['worktree add failed'] }));

    await expect(adoptPrWorkspace(pr(), deps())).resolves.toMatchObject({ adopted: false, reason: 'create-failed' });
    expect(readPipelineJournal(canonical).at(-1)).toMatchObject({
      type: 'workspace.adoption-failed', data: { reason: 'create-failed', detail: 'worktree add failed' },
    });
  });

  it('journals an unexpected createWorkspace error before rejecting', async () => {
    createWorkspace.mockRejectedValue(new Error('disk full'));

    await expect(adoptPrWorkspace(pr(), deps())).rejects.toThrow('disk full');
    expect(readPipelineJournal(canonical).at(-1)).toMatchObject({
      type: 'workspace.adoption-failed', data: { reason: 'create-failed', detail: 'disk full' },
    });
  });

  // PAN-4785: the worktree refusal needs no network, so it comes before any fetch.
  it('refuses checked-out-elsewhere before fetching', async () => {
    const hoff = join(tempDir, 'hoff-prefetch');
    git(primary, 'worktree', 'add', hoff, BRANCH);

    await expect(adoptPrWorkspace(pr({ headSha: mainSha }), deps())).resolves.toMatchObject({ reason: 'checked-out-elsewhere' });
    expect(gitCalls.some((args) => args[0] === 'fetch')).toBe(false);
  });

  it('refuses when origin is not at the PR head and never creates a workspace', async () => {
    const outcome = await adoptPrWorkspace(pr({ headSha: mainSha }), deps());

    expect(outcome).toMatchObject({ adopted: false, reason: 'head-moved' });
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it('fast-forwards a local branch that is an ancestor of the PR head, then adopts', async () => {
    git(primary, 'branch', '--no-track', BRANCH, mainSha);

    const outcome = await adoptPrWorkspace(pr(), deps());

    expect(outcome).toEqual({ adopted: true, workspacePath: canonical });
    expect(git(primary, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(headSha);
    expect(git(canonical, 'rev-parse', 'HEAD')).toBe(headSha);
  });

  it('refuses a local branch with commits not in the PR and leaves it untouched', async () => {
    git(primary, 'checkout', '-b', BRANCH, mainSha);
    commit(primary, 'local.txt', 'unpushed local work');
    const localSha = git(primary, 'rev-parse', 'HEAD');
    git(primary, 'checkout', 'main');

    const outcome = await adoptPrWorkspace(pr(), deps());

    expect(outcome).toMatchObject({ adopted: false, reason: 'local-branch-diverged' });
    expect(outcome.adopted === false && outcome.fix).toContain(`git -C ${primary} log ${headSha}..${BRANCH}`);
    expect(git(primary, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(localSha);
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it('journals create-failed with the resume fix when createWorkspace fails after creating the worktree', async () => {
    createWorkspace.mockImplementation(async () => {
      git(primary, 'worktree', 'add', canonical, BRANCH);
      return { success: false, workspacePath: canonical, errors: ['docker setup failed'] };
    });

    const outcome = await adoptPrWorkspace(pr(), deps());

    expect(outcome).toMatchObject({ adopted: false, reason: 'create-failed', detail: 'docker setup failed', workspacePath: canonical });
    const last = readPipelineJournal(canonical).at(-1);
    expect(last).toMatchObject({ type: 'workspace.adoption-failed', source: 'pr-adoption', data: { prNumber: 7, reason: 'create-failed' } });
    expect(String(last?.data?.['fix'])).toContain('pan workspace create PAN-1');
  });

  it('refuses an unknown head and a non-pipeline branch before touching git', async () => {
    await expect(adoptPrWorkspace(pr({ headSha: undefined }), deps())).resolves.toMatchObject({ adopted: false, reason: 'head-unknown' });
    await expect(adoptPrWorkspace(pr({ headRef: 'strike/pan-1' }), deps())).resolves.toMatchObject({ adopted: false, reason: 'not-feature-branch' });
    expect(gitCalls).toEqual([]);
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it('never pushes, forces, deletes a branch, or removes a worktree (NFR-1)', async () => {
    await expect(adoptPrWorkspace(pr({ headSha: mainSha }), deps())).resolves.toMatchObject({ reason: 'head-moved' });
    const hoff = join(tempDir, 'hoff-guard');
    git(primary, 'worktree', 'add', hoff, BRANCH);
    await expect(adoptPrWorkspace(pr(), deps())).resolves.toMatchObject({ reason: 'checked-out-elsewhere' });
    git(primary, 'worktree', 'remove', hoff);
    git(primary, 'branch', '-f', BRANCH, mainSha);
    await expect(adoptPrWorkspace(pr(), deps())).resolves.toMatchObject({ adopted: true });

    expect(gitCalls.some((args) => args[0] === 'update-ref')).toBe(true);
    for (const args of gitCalls) {
      expect(args).not.toContain('push');
      expect(args).not.toContain('--force');
      expect(args).not.toContain('-D');
      expect(args.slice(0, 2)).not.toEqual(['worktree', 'remove']);
    }
  });

  it('never suggests a destructive git command in any refusal fix', () => {
    const reasons: AdoptionRefusal[] = [
      'not-feature-branch', 'head-unknown', 'no-project', 'no-home', 'polyrepo', 'fetch-failed', 'head-moved',
      'checked-out-elsewhere', 'local-branch-diverged', 'create-failed', 'workspace-head-mismatch',
    ];
    for (const reason of reasons) {
      const fix = adoptionRefusalFix(reason, {
        issueId: 'PAN-1', prNumber: 7, projectPath: '/repo', headRef: 'strike/pan-1', headSha: 'a'.repeat(40),
        localSha: 'b'.repeat(40), detail: 'boom', worktreePath: '/home/me/hoff', workspacePath: '/repo/workspaces/feature-pan-1',
      });
      expect(fix, reason).not.toContain('branch -D');
      expect(fix, reason).not.toContain('-D ');
      expect(fix, reason).not.toContain('--force');
      expect(fix, reason).not.toContain('reset --hard');
    }
  });
});

describe('a ticket without a home (PAN-7807)', () => {
  it('is refused with the projects to choose from, not with "no project owns it"', async () => {
    const cleanup = seedSharedPrefix({ monolith: { issue_prefix: 'ACME', tracker: 'jira' }, analytics: { issue_prefix: 'ACME', tracker: 'jira' } });
    try {
      const pr = { issueId: 'ACME-3', number: 7, headRef: 'feature/acme-3', headSha: 'abc', repo: 'acme/monolith' };
      const fix = expect.stringMatching(/^ACME-3 has no home project\..* monolith and analytics\..* Then run `pan review request ACME-3`\.$/) as string;
      await expect(preflightPrAdoption(pr, { git: async () => '' })).resolves.toMatchObject({ ok: false, refusal: { reason: 'no-home', fix } });
    } finally {
      cleanup();
    }
  });
});

describe('preflightPrAdoption (PAN-4785)', () => {
  const HEAD = 'c'.repeat(40);
  const PR = { issueId: 'PAN-1', number: 7, headRef: 'feature/pan-1', headSha: HEAD, repo: 'acme/demo' };
  // A real directory: refusals journal into `<projectPath>/workspaces/feature-pan-1` (PAN-5932).
  let repo: string;
  let project: { projectPath: string; projectName: string; polyrepo: boolean };
  const porcelain = (extra = '') => `worktree ${repo}\nHEAD ${'d'.repeat(40)}\nbranch refs/heads/main\n${extra}`;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'pan-4785-preflight-'));
    project = { projectPath: repo, projectName: 'demo', polyrepo: false };
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  function fakeGit(listing: string) {
    return vi.fn<AdoptionDeps['git']>(async (args) => (args[1] === 'list' ? listing : ''));
  }

  it('passes a pipeline PR whose branch no other worktree holds, running only worktree prune and list', async () => {
    const git = fakeGit(porcelain());
    await expect(preflightPrAdoption(PR, { git, resolveProject: () => project })).resolves.toEqual({
      ok: true, headSha: HEAD, project, canonical: join(repo, 'workspaces', 'feature-pan-1'),
    });
    expect(git.mock.calls.map(([args]) => args.slice(0, 2))).toEqual([['worktree', 'prune'], ['worktree', 'list']]);
  });

  it('refuses a branch checked out in another worktree, naming it in the fix', async () => {
    const git = fakeGit(porcelain(`\nworktree /home/me/hoff\nHEAD ${HEAD}\nbranch refs/heads/feature/pan-1\n`));
    const answer = await preflightPrAdoption(PR, { git, resolveProject: () => project });
    expect(answer).toMatchObject({ ok: false, refusal: { reason: 'checked-out-elsewhere', worktreePath: '/home/me/hoff' } });
    expect(!answer.ok && answer.refusal.fix).toContain('git -C /home/me/hoff switch --detach');
    // PAN-5932: journaled at the moment of the refusal (PAN-5814 was refused here and journaled nothing).
    expect(readPipelineJournal(join(repo, 'workspaces', 'feature-pan-1'))).toEqual([
      expect.objectContaining({ type: 'workspace.adoption-failed', data: expect.objectContaining({ reason: 'checked-out-elsewhere' }) }),
    ]);
  });

  it('journals a failing git worktree list, then rejects', async () => {
    const git = vi.fn<AdoptionDeps['git']>(async (args) => {
      if (args[1] === 'list') throw new Error('fatal: not a git repository');
      return '';
    });

    await expect(preflightPrAdoption(PR, { git, resolveProject: () => project })).rejects.toThrow('not a git repository');
    expect(readPipelineJournal(join(repo, 'workspaces', 'feature-pan-1'))).toEqual([
      expect.objectContaining({
        type: 'workspace.adoption-failed',
        data: expect.objectContaining({ reason: 'worktree-list-failed', detail: 'fatal: not a git repository', fix: expect.stringContaining(`git -C ${repo} worktree list`) }),
      }),
    ]);
  });

  it('journals nothing for a passing preflight', async () => {
    await preflightPrAdoption(PR, { git: fakeGit(porcelain()), resolveProject: () => project });
    expect(existsSync(join(repo, 'workspaces'))).toBe(false);
  });

  it('refuses the other network-free reasons without touching git', async () => {
    const git = fakeGit(porcelain());
    const cases: Array<[Parameters<typeof preflightPrAdoption>[0], ReturnType<AdoptionDeps['resolveProject']>, AdoptionRefusal]> = [
      [{ ...PR, headRef: 'strike/pan-1' }, project, 'not-feature-branch'],
      [{ ...PR, headSha: undefined }, project, 'head-unknown'],
      [PR, null, 'no-project'],
      [PR, { ...project, polyrepo: true }, 'polyrepo'],
    ];
    for (const [target, resolved, reason] of cases) {
      await expect(preflightPrAdoption(target, { git, resolveProject: () => resolved })).resolves.toMatchObject({ ok: false, refusal: { reason } });
    }
    expect(git).not.toHaveBeenCalled();
  });
});
