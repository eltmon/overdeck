import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';

// W1 deleted src/lib/state-read-home.ts and src/lib/state-home.ts; W3 deletes
// the record plane and the mirror syncs that import them. They are still on
// this module's import chain in this tree, so stub the importers rather than
// loading them. Every entry here disappears once W3 lands.
vi.mock('../../../../../lib/remote-workspace.js', () => ({}));
vi.mock('../../../../../lib/remote/remote-agents.js', () => ({}));
vi.mock('../../../../../lib/overdeck/planning-promotion.js', () => ({}));
vi.mock('../../../../../lib/overdeck/conversation-retrospective.js', () => ({}));
vi.mock('../../../../../lib/cloister/flywheel.js', () => ({}));
vi.mock('../../../../../lib/agents/spawn.js', () => ({ spawnRun: vi.fn(), spawnAgent: vi.fn(), spawnRunPromise: vi.fn() }));
vi.mock('../../../../../lib/agents.js', () => ({ transitionIssueToInReview: vi.fn(), spawnRun: vi.fn() }));

// PAN-5881: resolveWorkspaceRepoRoots defaults to the single-repo fallback
// (one root at the workspace path) so the pre-existing single-repo tests
// below are unaffected; polyrepo tests override it per-case to exercise the
// member-aware dirty check.
vi.mock('../../../../../lib/project-repos.js', () => ({
  resolveWorkspaceRepoRoots: vi.fn((issueId: string, workspacePath: string) => [
    {
      repoKey: issueId.toLowerCase(),
      dir: workspacePath,
      sourceBranch: `feature/${issueId.toLowerCase()}`,
      targetBranch: 'main',
      isPolyrepo: false,
    },
  ]),
}));

import { reReviewGuardError } from '../review-pipeline.js';
import {
  getDirtyWorkspaceErrorForReviewRequest,
  getDirtyWorkspaceErrorForReviewRequestStatus,
  getResumeDispatchTreeReason,
  readLocalTreeStatus,
} from '../review-dirty-check.js';
import { hasChangesBeyondContinueFile, porcelainLinePaths } from '../../../../../lib/cloister/bookkeeping-paths.js';
import { clearFeedbackFiles } from '../../../../../lib/cloister/feedback-writer.js';
import { resolveWorkspaceRepoRoots } from '../../../../../lib/project-repos.js';

function initGitRepo(dir: string): void {
  const git = (args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf-8' });
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'test']);
  git(['config', 'commit.gpgsign', 'false']);
}

describe('getDirtyWorkspaceErrorForReviewRequestStatus', () => {
  const workspacePath = '/tmp/workspaces/feature-pan-2167';

  it('returns null when status is clean', () => {
    expect(getDirtyWorkspaceErrorForReviewRequestStatus('', workspacePath)).toBeNull();
    expect(getDirtyWorkspaceErrorForReviewRequestStatus('   \n', workspacePath)).toBeNull();
  });

  // PAN-3917: there is no state plane in the workspace any more. `.pan/` is
  // tracked repo content the agent commits itself, so uncommitted `.pan/`
  // files are the agent's own work and the reviewer would not see them.
  it('treats uncommitted .pan/ plan artifacts as dirt', () => {
    const status = [
      ' M .pan/continues/pan-2167.xbrief.json',
      '?? .pan/drafts/min-911.md',
    ].join('\n');

    const error = getDirtyWorkspaceErrorForReviewRequestStatus(status, workspacePath);
    expect(error).toContain('uncommitted changes');
    expect(error).toContain(workspacePath);
  });

  it('returns the dirty workspace error when status contains a source file', () => {
    const status = ' M src/foo.ts';

    const error = getDirtyWorkspaceErrorForReviewRequestStatus(status, workspacePath);
    expect(error).toContain('uncommitted changes');
    expect(error).toContain('git status');
  });
});

// PAN-4690: review dispatch used to rewrite the tracked continue file's
// feedback[] without committing it, so deacon-lite's re-request of the
// undispatched review was refused by this guard on every tick.
describe('re-request guard after a review dispatch clears feedback (PAN-4690)', () => {
  it('passes for a workspace whose committed continue file has feedback[]', async () => {
    const root = mkdtempSync(join(tmpdir(), 'review-pipeline-dirty-gate-'));
    const workspacePath = join(root, 'workspaces', 'feature-pan-4690');
    const git = (args: string[]) => execFileSync('git', args, { cwd: workspacePath, encoding: 'utf-8' });
    try {
      mkdirSync(join(workspacePath, '.pan', 'continues'), { recursive: true });
      git(['init', '-q']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'test']);
      git(['config', 'commit.gpgsign', 'false']);
      writeFileSync(join(workspacePath, '.pan', 'continues', 'PAN-4690.xbrief.json'), `${JSON.stringify({
        version: '1',
        issueId: 'PAN-4690',
        created: '2026-11-01T07:00:00.000Z',
        updated: '2026-11-01T07:20:00.000Z',
        gitState: {},
        decisions: [],
        hazards: [],
        resumePoint: null,
        sessionHistory: [],
        feedback: [{ seq: 1, specialist: 'ci-monitor', outcome: 'failed', timestamp: '2026-11-01T07:10:00.000Z', markdownBody: '# CI red' }],
      }, null, 2)}\n`);
      git(['add', '.']);
      git(['commit', '-q', '-m', 'seed']);

      await clearFeedbackFiles(workspacePath);

      await expect(reReviewGuardError('PAN-4690', workspacePath, { isRemote: false }, null)).resolves.toBeNull();

      // Control: the guard is live — the pre-fix rewrite of feedback[] is refused.
      writeFileSync(join(workspacePath, '.pan', 'continues', 'PAN-4690.xbrief.json'), '{"feedback": []}\n');
      await expect(reReviewGuardError('PAN-4690', workspacePath, { isRemote: false }, null))
        .resolves.toMatchObject({ error: 'working tree is dirty' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// PAN-5881: a polyrepo workspace path is the wrapper directory, which is
// never a git repository — the dirty check must look at the member repo
// roots `resolveWorkspaceRepoRoots` resolves, not the wrapper itself.
describe('getDirtyWorkspaceErrorForReviewRequest polyrepo member check (PAN-5881)', () => {
  it('dispatches when the wrapper is not a repo but every member is clean', async () => {
    const wrapper = mkdtempSync(join(tmpdir(), 'review-pipeline-polyrepo-clean-'));
    const apiDir = join(wrapper, 'api');
    const feDir = join(wrapper, 'fe');
    try {
      mkdirSync(apiDir, { recursive: true });
      mkdirSync(feDir, { recursive: true });
      initGitRepo(apiDir);
      initGitRepo(feDir);
      writeFileSync(join(apiDir, 'README.md'), 'api\n');
      writeFileSync(join(feDir, 'README.md'), 'fe\n');
      execFileSync('git', ['add', '.'], { cwd: apiDir });
      execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: apiDir });
      execFileSync('git', ['add', '.'], { cwd: feDir });
      execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: feDir });

      const members = [
        { repoKey: 'api', dir: apiDir, sourceBranch: 'feature/min-poly', targetBranch: 'main', isPolyrepo: true },
        { repoKey: 'fe', dir: feDir, sourceBranch: 'feature/min-poly', targetBranch: 'main', isPolyrepo: true },
      ];
      vi.mocked(resolveWorkspaceRepoRoots).mockReturnValueOnce(members).mockReturnValueOnce(members);

      // Fail-closed (resume) mode: a check of the wrapper itself would fail
      // here, because the wrapper is not a git repository.
      await expect(
        getDirtyWorkspaceErrorForReviewRequest('MIN-POLY-1', wrapper, readLocalTreeStatus, { failClosed: true }),
      ).resolves.toBeNull();
      await expect(getResumeDispatchTreeReason('MIN-POLY-1', wrapper, readLocalTreeStatus)).resolves.toBeNull();
    } finally {
      rmSync(wrapper, { recursive: true, force: true });
    }
  });

  it('declines and names the dirty member when one member repo has uncommitted changes', async () => {
    const wrapper = mkdtempSync(join(tmpdir(), 'review-pipeline-polyrepo-dirty-'));
    const apiDir = join(wrapper, 'api');
    const feDir = join(wrapper, 'fe');
    try {
      mkdirSync(apiDir, { recursive: true });
      mkdirSync(feDir, { recursive: true });
      initGitRepo(apiDir);
      initGitRepo(feDir);
      writeFileSync(join(apiDir, 'README.md'), 'api\n');
      execFileSync('git', ['add', '.'], { cwd: apiDir });
      execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: apiDir });
      writeFileSync(join(feDir, 'src.ts'), 'export const x = 1;\n');
      execFileSync('git', ['add', '.'], { cwd: feDir });
      execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: feDir });
      // fe gets a tracked, uncommitted change after both members are seeded
      // (a new untracked file would be invisible to `-uno`).
      writeFileSync(join(feDir, 'src.ts'), 'export const x = 2;\n');

      const members = [
        { repoKey: 'api', dir: apiDir, sourceBranch: 'feature/min-poly', targetBranch: 'main', isPolyrepo: true },
        { repoKey: 'fe', dir: feDir, sourceBranch: 'feature/min-poly', targetBranch: 'main', isPolyrepo: true },
      ];
      vi.mocked(resolveWorkspaceRepoRoots).mockReturnValueOnce(members).mockReturnValueOnce(members);

      const error = await getDirtyWorkspaceErrorForReviewRequest('MIN-POLY-2', wrapper, readLocalTreeStatus);
      expect(error).toContain('uncommitted changes');
      expect(error).toContain(feDir);
      // The resumed dispatch journals one line: the member and its state.
      await expect(getResumeDispatchTreeReason('MIN-POLY-2', wrapper, readLocalTreeStatus))
        .resolves.toBe(`uncommitted changes in ${feDir}`);
    } finally {
      rmSync(wrapper, { recursive: true, force: true });
    }
  });

  it('fails closed with an accurate reason when a member repo is unreadable', async () => {
    const wrapper = mkdtempSync(join(tmpdir(), 'review-pipeline-polyrepo-unreadable-'));
    const apiDir = join(wrapper, 'api');
    // `docs` is never initialized as a git repo — mirrors a member whose
    // worktree went missing or never materialized.
    const docsDir = join(wrapper, 'docs');
    try {
      mkdirSync(apiDir, { recursive: true });
      mkdirSync(docsDir, { recursive: true });
      initGitRepo(apiDir);
      writeFileSync(join(apiDir, 'README.md'), 'api\n');
      execFileSync('git', ['add', '.'], { cwd: apiDir });
      execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: apiDir });

      const members = [
        { repoKey: 'api', dir: apiDir, sourceBranch: 'feature/min-poly', targetBranch: 'main', isPolyrepo: true },
        { repoKey: 'docs', dir: docsDir, sourceBranch: 'feature/min-poly', targetBranch: 'main', isPolyrepo: true },
      ];
      // The roots are resolved three times below — queue the member list for each call.
      vi.mocked(resolveWorkspaceRepoRoots)
        .mockReturnValueOnce(members).mockReturnValueOnce(members).mockReturnValueOnce(members);

      // Non-resume path (failClosed=false): an unreadable member is skipped,
      // so with every readable member clean the request is not refused.
      const nonResumeError = await getDirtyWorkspaceErrorForReviewRequest('MIN-POLY-3', wrapper, readLocalTreeStatus);
      expect(nonResumeError).toBeNull();

      // Resume path (failClosed=true): the unreadable member is named, not
      // folded into a generic "uncommitted changes" message.
      const resumeError = await getDirtyWorkspaceErrorForReviewRequest('MIN-POLY-3', wrapper, readLocalTreeStatus, { failClosed: true });
      expect(resumeError).toContain('Could not read the working tree');
      expect(resumeError).toContain(docsDir);
      expect(resumeError).not.toContain('uncommitted changes');

      const reason = await getResumeDispatchTreeReason('MIN-POLY-3', wrapper, readLocalTreeStatus);
      expect(reason).toMatch(new RegExp(`^could not read the working tree at ${docsDir}: .*not a git repository`));
      expect(reason).not.toContain('\n');
    } finally {
      rmSync(wrapper, { recursive: true, force: true });
    }
  });

  it('fails closed with a reason, not a throw, when the repo roots cannot be resolved', async () => {
    const boom = () => { throw new Error('projects.yaml unreadable'); };
    vi.mocked(resolveWorkspaceRepoRoots).mockImplementationOnce(boom).mockImplementationOnce(boom);

    await expect(getDirtyWorkspaceErrorForReviewRequest('MIN-POLY-4', '/no/such/wrapper', readLocalTreeStatus))
      .resolves.toBeNull();
    await expect(getResumeDispatchTreeReason('MIN-POLY-4', '/no/such/wrapper', readLocalTreeStatus))
      .resolves.toBe('could not read the working tree at /no/such/wrapper: could not resolve its repo roots: projects.yaml unreadable');
  });
});

// PAN-5925: requests Overdeck makes itself judge each `git status --porcelain`
// path and skip only the issue's own continue file, the one tracked file
// Overdeck leaves uncommitted.
describe('hasChangesBeyondContinueFile (PAN-5925)', () => {
  const has = (status: string) => hasChangesBeyondContinueFile(status, 'PAN-6033');

  it('passes the exact PAN-6033 status: an unstaged continue-file entry with its leading status space', () => {
    expect(has(' M .pan/continues/PAN-6033.xbrief.json\n')).toBe(false);
    expect(has(' M .pan/continues/PAN-6033.xbrief.json')).toBe(false);
    expect(has('M  .pan/continues/PAN-6033.xbrief.json\r\n')).toBe(false);
    expect(hasChangesBeyondContinueFile(' M .pan/continues/PAN-6033.xbrief.json', 'pan-6033')).toBe(false);
    expect(has('')).toBe(false);
  });

  it('blocks a code change, alone or mixed with the continue file', () => {
    expect(has(' M src/foo.ts')).toBe(true);
    expect(has(' M .pan/continues/PAN-6033.xbrief.json\n M src/foo.ts\n')).toBe(true);
  });

  it('blocks every other .pan/ path: specs, drafts, skills, context, another issue\'s continue file', () => {
    expect(has(' M .pan/specs/2026-12-05-PAN-6033-x.xbrief.json')).toBe(true);
    expect(has(' M .pan/drafts/pan-6033.md')).toBe(true);
    expect(has(' M .pan/skills/x/SKILL.md')).toBe(true);
    expect(has(' M .pan/context/project.md')).toBe(true);
    expect(has(' M .overdeck/memory/fact.md')).toBe(true);
    expect(has(' M .pan/continues/PAN-1.xbrief.json')).toBe(true);
  });

  it('judges both sides of a rename', () => {
    expect(has('R  .pan/continues/PAN-6033.xbrief.json -> .pan/continues/PAN-6033.xbrief.json')).toBe(false);
    expect(has('R  .pan/continues/PAN-6033.xbrief.json -> src/a.ts')).toBe(true);
    expect(has('R  src/a.ts -> .pan/continues/PAN-6033.xbrief.json')).toBe(true);
  });

  it('unquotes git-quoted paths', () => {
    expect(has(' M ".pan/continues/PAN-6033.xbrief.json"')).toBe(false);
    expect(has(' M "src/caf\\303\\251.ts"')).toBe(true);
  });

  it('blocks conflicts and anything it cannot parse', () => {
    expect(has('UU .pan/continues/PAN-6033.xbrief.json')).toBe(true);
    expect(has('AA .pan/continues/PAN-6033.xbrief.json')).toBe(true);
    expect(has('garbage')).toBe(true);
    expect(has('R  .pan/continues/PAN-6033.xbrief.json')).toBe(true);
    expect(has(' M ".pan/continues/bad\\q.json"')).toBe(true);
    expect(has(' M ".pan/continues/unterminated')).toBe(true);
  });

  it('porcelainLinePaths returns each path a line names', () => {
    expect(porcelainLinePaths(' M .pan/continues/PAN-1.xbrief.json')).toEqual(['.pan/continues/PAN-1.xbrief.json']);
    expect(porcelainLinePaths('R  old.ts -> new.ts')).toEqual(['old.ts', 'new.ts']);
    expect(porcelainLinePaths('C  ".pan/a b.md" -> .pan/c.md')).toEqual(['.pan/a b.md', '.pan/c.md']);
    expect(porcelainLinePaths(' M ".pan/caf\\303\\251 \\"x\\".md"')).toEqual(['.pan/café "x".md']);
    expect(porcelainLinePaths('x')).toBeNull();
  });
});

describe('Overdeck-initiated tree checks skip only the continue file; the agent door does not (PAN-5925)', () => {
  const workspacePath = '/tmp/workspaces/feature-pan-6033';
  const incident = ' M .pan/continues/PAN-6033.xbrief.json\n';
  const reader = (status: string) => async () => status;

  it('the resumed dispatch passes the PAN-6033 status', async () => {
    await expect(getResumeDispatchTreeReason('PAN-6033', workspacePath, reader(incident))).resolves.toBeNull();
  });

  it('the resumed dispatch still declines a spec edit', async () => {
    await expect(getResumeDispatchTreeReason('PAN-6033', workspacePath, reader(`${incident} M .pan/specs/2026-12-05-PAN-6033-x.xbrief.json\n`)))
      .resolves.toBe(`uncommitted changes in ${workspacePath}`);
  });

  it('the resumed dispatch still declines code dirt, alone or mixed', async () => {
    await expect(getResumeDispatchTreeReason('PAN-6033', workspacePath, reader(' M src/a.ts\n')))
      .resolves.toBe(`uncommitted changes in ${workspacePath}`);
    await expect(getResumeDispatchTreeReason('PAN-6033', workspacePath, reader(`${incident} M src/a.ts\n`)))
      .resolves.toBe(`uncommitted changes in ${workspacePath}`);
  });

  it('the resumed dispatch still fails closed on an unreadable tree', async () => {
    const failing = async () => { throw Object.assign(new Error('git failed'), { stderr: 'fatal: not a git repository\n' }); };
    await expect(getResumeDispatchTreeReason('PAN-6033', workspacePath, failing))
      .resolves.toBe(`could not read the working tree at ${workspacePath}: fatal: not a git repository`);
  });

  it("the door is strict by default and skips only the continue file when asked", async () => {
    await expect(getDirtyWorkspaceErrorForReviewRequest('PAN-6033', workspacePath, reader(incident)))
      .resolves.toContain('uncommitted changes');
    await expect(getDirtyWorkspaceErrorForReviewRequest('PAN-6033', workspacePath, reader(incident), { ignoreContinueFile: true }))
      .resolves.toBeNull();
    await expect(getDirtyWorkspaceErrorForReviewRequest('PAN-6033', workspacePath, reader(`${incident} M src/a.ts\n`), { ignoreContinueFile: true }))
      .resolves.toContain('uncommitted changes');
    await expect(getDirtyWorkspaceErrorForReviewRequest('PAN-6033', workspacePath, reader(' M .pan/specs/s.xbrief.json\n'), { ignoreContinueFile: true }))
      .resolves.toContain('uncommitted changes');
  });

  it('names the code-dirty member of a polyrepo whose other member has only continue-file dirt', async () => {
    const members = [
      { repoKey: 'api', dir: '/w/api', sourceBranch: 'feature/min-poly', targetBranch: 'main', isPolyrepo: true },
      { repoKey: 'fe', dir: '/w/fe', sourceBranch: 'feature/min-poly', targetBranch: 'main', isPolyrepo: true },
    ];
    vi.mocked(resolveWorkspaceRepoRoots).mockReturnValueOnce(members).mockReturnValueOnce(members);
    const continueDirt = ' M .pan/continues/MIN-POLY-5.xbrief.json\n';
    const byDir = async (dir: string) => (dir === '/w/api' ? continueDirt : ' M src/app.tsx\n');

    await expect(getResumeDispatchTreeReason('MIN-POLY-5', '/w', byDir)).resolves.toBe('uncommitted changes in /w/fe');
    await expect(getResumeDispatchTreeReason('MIN-POLY-5', '/w', async () => continueDirt)).resolves.toBeNull();
  });

  it('reads a real repo: a modified, tracked continue file is not dirt; a modified source file is', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-dirty-bookkeeping-'));
    try {
      initGitRepo(dir);
      mkdirSync(join(dir, '.pan', 'continues'), { recursive: true });
      writeFileSync(join(dir, '.pan', 'continues', 'PAN-6033.xbrief.json'), '{}\n');
      writeFileSync(join(dir, 'index.ts'), 'export {};\n');
      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: dir });
      writeFileSync(join(dir, '.pan', 'continues', 'PAN-6033.xbrief.json'), '{"sessionHistory":[{"reason":"resume"}]}\n');

      await expect(getResumeDispatchTreeReason('PAN-6033', dir, readLocalTreeStatus)).resolves.toBeNull();

      writeFileSync(join(dir, 'index.ts'), 'export const x = 1;\n');
      await expect(getResumeDispatchTreeReason('PAN-6033', dir, readLocalTreeStatus)).resolves.toBe(`uncommitted changes in ${dir}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
