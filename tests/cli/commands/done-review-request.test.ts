/**
 * PAN-3917 (W12): `pan done`'s last step asks the dashboard to start
 * verification and the review convoy — the same request `pan review request`
 * makes. Before this, `pan done` opened the PR, moved the tracker to In Review
 * and stopped: nothing started the review, and the issue sat in review with no
 * reviewer. A dashboard that cannot be reached is a hint, not a failure — the
 * PR and the tracker are already updated, so the agent must not re-run done.
 */
import { Effect } from 'effect';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  requestReviewMock,
  resolveProjectMock,
  findWorkspacePathMock,
  mergeSetMock,
  forgeAdapterMock,
  execFileMock,
  emitActivityMock,
  emitTtsMock,
  exitCliMock,
  loadProjectsMock,
  octokitMock,
} = vi.hoisted(() => ({
  loadProjectsMock: vi.fn((): { projects: Record<string, object> } => ({ projects: {} })),
  octokitMock: { listLabelsOnIssue: vi.fn(), setLabels: vi.fn(), createComment: vi.fn() },
  requestReviewMock: vi.fn(),
  resolveProjectMock: vi.fn(),
  findWorkspacePathMock: vi.fn(),
  mergeSetMock: vi.fn(),
  forgeAdapterMock: vi.fn(),
  execFileMock: vi.fn(),
  emitActivityMock: vi.fn(),
  emitTtsMock: vi.fn(),
  exitCliMock: vi.fn(),
}));
const trackerMocks = vi.hoisted(() => ({
  adoptedKeys: vi.fn((): string[] => []),
  getLinearApiKey: vi.fn(),
}));

vi.mock('../../../src/cli/commands/request-review.js', () => ({
  requestReviewViaDashboard: requestReviewMock,
}));
vi.mock('../../../src/lib/projects.js', () => ({
  resolveProjectFromIssueSync: resolveProjectMock,
  loadProjectsConfigSync: loadProjectsMock,
  getIssuePrefix: (project: { issue_prefix?: string }) => project.issue_prefix,
}));
vi.mock('../../../src/lib/github-quota/octokit-meter.js', () => ({ createMeteredOctokit: () => ({ issues: octokitMock }) }));
vi.mock('../../../src/lib/env-loader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/env-loader.js')>()),
  readOverdeckEnvText: () => 'GITHUB_TOKEN=t\nGITHUB_REPOS=eltmon/overdeck:PAN,eltmon/krux:KRUX\n',
}));
vi.mock('../../../src/lib/lifecycle/archive-planning.js', () => ({
  findWorkspacePath: findWorkspacePathMock,
}));
vi.mock('../../../src/lib/merge-set.js', () => ({
  buildMergeSetForIssue: mergeSetMock,
}));
vi.mock('../../../src/lib/project-repos.js', () => ({
  resolveProjectReposForIssue: () => [{ repoKey: 'main', forge: 'github' }],
}));
// PAN-6702: pan done resolves each root's git dir from the registered checkout before any git runs.
vi.mock('../../../src/lib/git/trusted-git-env.js', () => ({
  resolveTrustedWorkspaceRepoRoots: async () => [{
    repoKey: 'main',
    dir: '/project/workspaces/feature-min-1',
    sourceBranch: 'feature/min-1',
    targetBranch: 'main',
    isPolyrepo: false,
    gitEnv: { GIT_DIR: '/project/.git/worktrees/feature-min-1', GIT_WORK_TREE: '/project/workspaces/feature-min-1' },
  }],
}));
vi.mock('../../../src/lib/forge.js', () => ({
  getForgeAdapter: forgeAdapterMock,
}));
vi.mock('../../../src/lib/activity-logger.js', () => ({
  emitActivityEntry: emitActivityMock,
  emitActivityTts: emitTtsMock,
}));
vi.mock('../../../src/lib/shadow-utils.js', () => ({
  getLinearApiKey: trackerMocks.getLinearApiKey,
}));
vi.mock('../../../src/lib/workspace-manager/issue-members.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/workspace-manager/issue-members.js')>()),
  adoptedMemberKeys: trackerMocks.adoptedKeys,
}));
// The mocked existsSync reports every path as present, so the real tracker
// resolver would try to read a ~/.overdeck.env that does not exist. MIN-1 is
// a Linear issue; pin that (PAN-5152 routes the tracker step by tracker type).
vi.mock('../../../src/lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/tracker-utils.js')>()),
  resolveTrackerType: (issueId: string) => (issueId === 'US100' ? 'rally' : 'linear'),
}));
// commitPendingIssueArtifacts (PAN-4225) runs before the rebase step; the
// mocked fs (existsSync always true) makes it think .pan/continues and
// .pan/specs exist under the fake workspace path, so the real implementation
// would try `git add` in a directory that doesn't exist. This suite is about
// the review-request step, not artifact commits, so treat it as a no-op.
vi.mock('../../../src/lib/overdeck/plan-artifact-commit.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/overdeck/plan-artifact-commit.js')>()),
  commitPendingIssueArtifacts: async () => undefined,
}));
vi.mock('../../../src/cli/commands/done-open-questions.js', () => ({ openQuestionNotice: async () => null })); // PAN-8361: no test asks a real dashboard.
vi.mock('../../../src/cli/exit.js', () => ({
  exitCli: exitCliMock,
}));
vi.mock('fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('fs')>()),
  existsSync: () => true,
}));
vi.mock('ora', () => ({
  default: () => {
    const spinner = {
      text: '',
      start: () => spinner,
      succeed: () => spinner,
      fail: () => spinner,
    };
    return spinner;
  },
}));
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execFile = execFileMock;
  Object.assign(execFile, {
    // `repoHasChanges` reads `git diff --quiet origin/main...HEAD`: a non-zero
    // exit (a rejection) means the branch has commits the target does not.
    [Symbol.for('nodejs.util.promisify.custom')]: (file: string, args: string[]) => (
      file === 'git' && args?.includes('diff')
        ? Promise.reject(new Error('has changes'))
        : Promise.resolve({ stdout: '', stderr: '' })
    ),
  });
  return { ...actual, execFile };
});

import { doneCommand, startReviewPipeline, updateGitHubToInReview } from '../../../src/cli/commands/done.js';

describe('pan done → review request (PAN-3917 W12)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    trackerMocks.adoptedKeys.mockReturnValue([]);
    trackerMocks.getLinearApiKey.mockReturnValue(Effect.succeed(null));
    resolveProjectMock.mockReturnValue({ projectKey: 'min', projectPath: '/project' });
    findWorkspacePathMock.mockReturnValue('/project/workspaces/feature-min-1');
    mergeSetMock.mockReturnValue(null);
    forgeAdapterMock.mockReturnValue({
      forge: 'gitlab',
      createReviewArtifact: async () => ({
        url: 'https://example.com/mr/1',
        id: '1',
        created: true,
      }),
    });
    requestReviewMock.mockResolvedValue({
      kind: 'ok',
      status: 202,
      result: { message: 'Verification started for MIN-1; review will start automatically when it passes' },
    });
  });

  it('asks the dashboard to start the review after the PR and the tracker', async () => {
    await doneCommand('MIN-1', { force: true });

    expect(requestReviewMock).toHaveBeenCalledTimes(1);
    expect(requestReviewMock.mock.calls[0]![0]).toBe('MIN-1');
    expect(exitCliMock).not.toHaveBeenCalled();
  });

  it('leaves a gathered Linear ticket at the status its own workflow gave it (PAN-6979)', async () => {
    trackerMocks.adoptedKeys.mockReturnValue(['web']);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await doneCommand('MIN-1', { force: true });

    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();
    expect(trackerMocks.getLinearApiKey).not.toHaveBeenCalled();
    expect(output).toContain('left its status unchanged');
    expect(requestReviewMock).toHaveBeenCalledTimes(1);
  });

  it('moves an ordinary Linear ticket through the tracker step', async () => {
    await doneCommand('MIN-1', { force: true });
    expect(trackerMocks.getLinearApiKey).toHaveBeenCalled();
  });

  it('asks and writes nothing in Linear for a Rally ticket (PAN-6605)', async () => {
    trackerMocks.getLinearApiKey.mockReturnValue(Effect.succeed('lin_key'));

    await doneCommand('US100', { force: true, comment: 'done' }); // the tracker step
    expect(requestReviewMock.mock.calls[0]![0]).toBe('US100');
    // The closed check, which --force skips. The preflight after it fails here: the workspace does not exist.
    await doneCommand('US100').catch(() => undefined);

    expect(trackerMocks.getLinearApiKey).not.toHaveBeenCalled();
    trackerMocks.getLinearApiKey.mockReturnValue(Effect.succeed(null));
    await doneCommand('MIN-1').catch(() => undefined);
    expect(trackerMocks.getLinearApiKey).toHaveBeenCalled();
  });

  it('an unreachable dashboard prints the hint and still exits 0', async () => {
    requestReviewMock.mockResolvedValue({ kind: 'unreachable', error: 'ECONNREFUSED' });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await doneCommand('MIN-1', { force: true });

    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();

    expect(output).toContain('Review not started (dashboard unreachable): run pan review request MIN-1');
    expect(exitCliMock).not.toHaveBeenCalled();
  });
});

describe('the ticket of pan done (PAN-8020)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    octokitMock.listLabelsOnIssue.mockResolvedValue({ data: [{ name: 'in-progress' }] });
    loadProjectsMock.mockReturnValue({ projects: {} });
  });

  it('labels and comments in the repository of its own prefix', async () => {
    expect(await updateGitHubToInReview('KRUX-5', 'done')).toBe(true);
    const krux = expect.objectContaining({ owner: 'eltmon', repo: 'krux', issue_number: 5 });
    expect(octokitMock.setLabels).toHaveBeenCalledWith(krux);
    expect(octokitMock.createComment).toHaveBeenCalledWith(krux);
  });

  it('keeps its labels when GitHub does not answer the read of them: the write would replace them all', async () => {
    octokitMock.listLabelsOnIssue.mockRejectedValueOnce(Object.assign(new Error('Bad Gateway'), { status: 502, response: {} }));
    expect(await updateGitHubToInReview('KRUX-5', 'done')).toBe(false);
    expect(octokitMock.setLabels).not.toHaveBeenCalled();
    expect(octokitMock.createComment).toHaveBeenCalledTimes(1);
  });

  it('is left alone when it is no GitHub issue', async () => {
    expect(await updateGitHubToInReview('MIN-1', 'done')).toBe(false);
    expect(octokitMock.setLabels).not.toHaveBeenCalled();
  });

  // Every path exists here, so the ticket has a workspace, and it has no mark of the tickets repository.
  it('is refused with --force too when its workspace is older than issues_repo, before anything is pushed', async () => {
    loadProjectsMock.mockReturnValue({ projects: { app: { name: 'App', path: '/project', issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/tickets' } } });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await doneCommand('ABC-12', { force: true });
    expect(error.mock.calls.flat().join(' ')).toContain('its workspace is older than issues_repo of app');
    expect(exitCliMock).toHaveBeenCalledWith(1);
    for (const call of [execFileMock, forgeAdapterMock, requestReviewMock, octokitMock.setLabels]) expect(call).not.toHaveBeenCalled();
  });
});

describe('startReviewPipeline (PAN-3917 W12)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports the dashboard message on success', async () => {
    requestReviewMock.mockResolvedValue({
      kind: 'ok', status: 202, result: { message: 'Verification started for PAN-3705' },
    });

    const result = await startReviewPipeline('PAN-3705');

    expect(result.started).toBe(true);
    expect(result.line).toContain('Verification started for PAN-3705');
  });

  it('a refusal names the reason and the manual command, without failing done', async () => {
    requestReviewMock.mockResolvedValue({
      kind: 'rejected', status: 400, result: { error: 'Workspace has uncommitted changes' },
    });

    const result = await startReviewPipeline('PAN-3705');

    expect(result.started).toBe(false);
    expect(result.line).toContain('Workspace has uncommitted changes');
    expect(result.line).toContain('pan review request PAN-3705');
  });

  it('an unreachable dashboard is a hint, not an error', async () => {
    requestReviewMock.mockResolvedValue({ kind: 'unreachable', error: 'ECONNREFUSED' });

    const result = await startReviewPipeline('PAN-3705');

    expect(result.started).toBe(false);
    expect(result.line).toContain('dashboard unreachable');
    expect(result.line).toContain('pan review request PAN-3705');
  });
});
