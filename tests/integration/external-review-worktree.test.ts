/**
 * PAN-7003: `pan review request <id> --workspace <path>` reviews a worktree that
 * `pan start` did not create, and Overdeck never changes that folder.
 *
 * Real git: a bare remote, a registered clone, and a worktree the operator made
 * on a branch named by the team's convention. It sits at
 * `<projects>/feature-svc-42`, one of the legacy workspace locations teardown
 * looks in, so the cleanup tests fail if the folder guard is missing. The
 * forge, tmux, Herdr, Docker and the reaper's merge verifier are stubbed; the
 * membership record, the merge set and every cleanup path are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../helpers/overdeck-test-db.js';

const execFileAsync = promisify(execFile);

type Project = {
  name: string; path: string; issue_prefix?: string; github_repo?: string;
  quality_gates?: Record<string, { command: string }>;
  workspace?: { type?: 'polyrepo' | 'monorepo'; default_branch?: string; repos?: Array<{ name: string; path: string }> };
};

const state = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));

// PAN-7304: asked once more right before the deletion.
vi.mock('../../src/lib/cloister/issue-closed.js', async (original) => ({
  ...(await original<object>()), confirmClosedForRemoval: async () => null,
}));
vi.mock('../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/projects.js')>()),
  getIssuePrefix: (config: Project) => config.issue_prefix,
  getProjectSync: (key: string) => state.projects[key] ?? null,
  findProjectByPath: (path: string) => Object.values(state.projects).find((project) => path === project.path || path.startsWith(`${project.path}/`)) ?? null,
  listProjectsSync: () => Object.entries(state.projects).map(([key, config]) => ({ key, config })),
  resolveProjectFromIssueSync: (issueId: string) => {
    const prefix = issueId.split('-')[0]!.toUpperCase();
    const entry = Object.entries(state.projects).find(([, config]) => config.issue_prefix === prefix);
    return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
  },
}));
vi.mock('../../src/lib/lifecycle/verify-merged.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/lifecycle/verify-merged.js')>()),
  verifyBranchMergedImpl: async () => ({ step: 'close-out:verify-merged', success: true, skipped: false, details: [] }),
}));
vi.mock('../../src/lib/tmux.js', async (importOriginal) => {
  const { Effect } = await import('effect');
  return {
    ...(await importOriginal<typeof import('../../src/lib/tmux.js')>()),
    listSessionNames: () => Effect.succeed([]),
    sessionExists: () => Effect.succeed(false),
  };
});
vi.mock('../../src/lib/process-cwd.js', () => ({ pidsWithCwdUnder: async () => [] }));
vi.mock('../../src/lib/checkpoint/checkpoint-manager.js', () => ({ pruneCheckpointRefsForAgents: async () => 0 }));
vi.mock('../../src/lib/terminal-backends/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/terminal-backends/launch.js')>()),
  closeIssuePanes: async () => [],
}));
vi.mock('../../src/lib/workspace-manager/docker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/workspace-manager/docker.js')>()),
  teardownWorkspaceDockerByName: async () => ({ networkRemoved: true }),
  stopWorkspaceDocker: async () => ({ steps: [] }),
  getContainersReferencingWorkspacePath: async () => [],
}));
vi.mock('../../src/lib/cloister/advisory-followup-patrol.js', () => ({ flushAdvisoryFollowupsBeforeReap: async () => {} }));
vi.mock('../../src/lib/cloister/merge-verification.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/cloister/merge-verification.js')>()),
  shouldSkipDispatchAsMerged: async () => ({ skip: false }),
}));
// No test here may reach GitHub or revive an agent.
const gh = vi.hoisted(() => ({ comments: [] as string[] }));
vi.mock('../../src/lib/github-quota/run-gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/github-quota/run-gh.js')>()),
  runGh: async (args: string[]) => {
    const body = args.find((arg) => arg.startsWith('body='));
    if (!args.some((arg) => arg.endsWith('/comments')) || !body) throw new Error('gh is stubbed');
    gh.comments.push(body.slice('body='.length));
    return { stdout: '{}', stderr: '' };
  },
}));
vi.mock('../../src/lib/forge.js', async (importOriginal) => {
  const { Effect } = await import('effect');
  return {
    ...(await importOriginal<typeof import('../../src/lib/forge.js')>()),
    discoverArtifact: () => Effect.succeed({ forge: 'github', url: 'https://github.com/acme/service/pull/9', id: '9', created: false }),
  };
});
vi.mock('../../src/lib/cloister/pr-review-verdict.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/cloister/pr-review-verdict.js')>()),
  postReviewVerdict: async () => ({ posted: true, forge: 'github', url: 'https://github.com/acme/service/pull/9', verdict: 'request-changes' }),
}));
vi.mock('../../src/lib/cloister/verdict-caller.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/cloister/verdict-caller.js')>()),
  readAncestorAgentIds: () => [],
}));
vi.mock('../../src/lib/cloister/verification-check-run.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/cloister/verification-check-run.js')>()),
  postVerificationCheckRun: async () => undefined,
}));
vi.mock('../../src/lib/github-app.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/github-app.js')>()),
  postOverdeckTestsStatus: async () => undefined,
}));
vi.mock('../../src/lib/cloister/feedback-target.js', () => ({
  resolveIssueFeedbackTarget: async () => ({ needsYou: true, reason: 'no agent' }),
  surfaceIssueFeedbackNeedsYou: async () => undefined,
}));
// The gates run here at once: the host's admission queue would make the result depend on its load.
vi.mock('../../src/lib/cloister/quality-gate-admission.js', () => ({
  acquireQualityGateAdmission: vi.fn(async () => ({
    admittedAt: '2026-12-20T00:00:00.000Z',
    slot: 0,
    slots: 1,
    recordPeak: async () => undefined,
    release: async () => undefined,
  })),
}));
vi.mock('../../src/lib/system-health/process-tree-rss.js', () => ({
  startPeakRssSampler: vi.fn(() => ({ stop: async () => 0 })),
}));
const spawnRun = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ id: 'agent-svc-42-test' })));
vi.mock('../../src/lib/agents/spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/agents/spawn.js')>()),
  spawnRun,
}));
const prFacts = vi.hoisted(() => ({ open: false, rejectedHead: null as string | null }));
vi.mock('../../src/lib/cloister/pr-facts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/cloister/pr-facts.js')>();
  return { ...actual, getPrFacts: async (issueId: string) => ({ ...actual.emptyPrFacts(issueId), exists: prFacts.open, open: prFacts.open, ...(prFacts.rejectedHead ? { headSha: prFacts.rejectedHead, changesRequested: true, url: 'https://github.com/acme/service/pull/9', forge: 'github' as const } : {}) }) };
});
vi.mock('../../src/lib/sageox/merge-guard.js', () => ({ sageoxMergeGuardForIssue: async () => ({ ok: true }) }));
vi.mock('../../src/lib/cloister/factory-proof-load.js', () => ({ readAcceptanceMergeDecision: async () => ({ mode: 'disabled', ok: true }) }));

const { Effect } = await import('effect');
const { checkExternalReviewWorktree, forgetExternalReviewWorktree, recheckExternalReviewWorktree, recordExternalReviewWorktree } = await import('../../src/lib/workspace-manager/external-review-worktree.js');
const members = await import('../../src/lib/workspace-manager/issue-members.js');
const { preflightMemberConfigs } = await import('../../src/lib/workspace-manager/member-attach.js');
const { resolveWorkspaceRepoRoots } = await import('../../src/lib/project-repos.js');
const { ensureMergeSetForIssue, getMergeSet } = await import('../../src/lib/merge-set.js');
const { getIssueWorkspacePath, getReviewWorkspacePath } = await import('../../src/lib/overdeck/issue-projects.js');
const { resolveReviewTarget } = await import('../../src/lib/cloister/review-target.js');
const { resolveReviewArtifactTargets } = await import('../../src/lib/cloister/review-artifact-targets.js');
const { checkWorkspaceIsWorktree } = await import('../../src/lib/cloister/workspace-worktree-check.js');
const { pushLocalReviewBranches } = await import('../../src/lib/cloister/review-branch-push.js');
const { appendPipelineEntry } = await import('../../src/lib/cloister/pipeline-journal.js');
const { buildRealConflictGateDeps } = await import('../../src/lib/cloister/conflict-gate.js');
const { evaluateIssueMergeGate } = await import('../../src/lib/cloister/merge-gate.js');
const { emptyPrFacts } = await import('../../src/lib/cloister/pr-facts.js');
const { isAutoMergeEligible } = await import('../../src/lib/cloister/auto-merge-eligibility.js');
const { getXBriefACStatus } = await import('../../src/lib/xbrief/acceptance-criteria.js');
const { runVerificationForIssue } = await import('../../src/lib/cloister/verification-runner.js');
const { spawnReviewRoleForIssue } = await import('../../src/lib/cloister/review-agent.js');
const { dispatchTestAgentAndNotify } = await import('../../src/lib/cloister/test-agent-queue.js');
const { doneCommand } = await import('../../src/cli/commands/specialists/done.js');
const { externalReviewPlanPath } = await import('../../src/lib/xbrief/external-review-plan.js');
const { buildReviewContext } = await import('../../src/lib/cloister/review-context.js');
const { readPlanIssueTitle } = await import('../../src/lib/review-artifact-title.js');
const { reapIssueResidue } = await import('../../src/lib/cloister/reap-issue-residue.js');
const { teardownWorkspace } = await import('../../src/lib/lifecycle/teardown-workspace.js');
const { removeHandoffWorktrees } = await import('../../src/lib/lifecycle/handoff-worktree.js');
const { removeWorkspaceDirectory } = await import('../../src/lib/workspace-manager/remove-directory.js');
const { loadIssueStatesForProject } = await import('../../src/lib/overdeck/derived-issue-state.js');

const ISSUE = 'SVC-42';
const BRANCH = 'SVC-42-add-login';
const idle = { workAgentRunning: () => false };

let root: string;
let odb: OverdeckTestDb;
const clone = () => join(root, 'projects', 'service');
const external = () => join(root, 'projects', 'feature-svc-42');

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
}

async function commit(dir: string, file: string): Promise<string> {
  writeFileSync(join(dir, file), `${file}\n`);
  await git(dir, 'add', file);
  await git(dir, 'commit', '-q', '-m', file);
  return git(dir, 'rev-parse', 'HEAD');
}

/** Everything about the folder that is not Overdeck's to change. */
async function snapshot() {
  return {
    head: await git(external(), 'rev-parse', 'HEAD'),
    branch: await git(external(), 'branch', '--show-current'),
    status: await git(external(), 'status', '--porcelain'),
    files: readdirSync(external()).filter((name) => name !== '.overdeck' && name !== '.pan').sort(),
    refs: await git(clone(), 'for-each-ref', '--format=%(refname) %(objectname)', `refs/heads/${BRANCH}`),
  };
}

const record = () => recordExternalReviewWorktree(ISSUE, { path: external() }, idle);

beforeEach(async () => {
  spawnRun.mockClear();
  prFacts.open = false;
  prFacts.rejectedHead = null;
  gh.comments.length = 0;
  vi.stubEnv('npm_config_offline', 'true');
  root = realpathSync(mkdtempSync(join(tmpdir(), 'external-review-')));
  odb = setupOverdeckTestDb();
  vi.stubEnv('OVERDECK_PIPELINE_NOTIFY', 'off');
  for (const [key, value] of Object.entries({ GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' })) vi.stubEnv(key, value);
  const remote = join(root, 'remote.git');
  const seed = join(root, 'seed');
  for (const dir of [remote, seed, join(root, 'projects')]) mkdirSync(dir, { recursive: true });
  await git(remote, 'init', '--bare', '-q', '-b', 'main');
  await git(seed, 'init', '-q', '-b', 'main');
  await commit(seed, 'README.md');
  await git(seed, 'remote', 'add', 'origin', remote);
  await git(seed, 'push', '-q', 'origin', 'main');
  await git(join(root, 'projects'), 'clone', '-q', remote, clone());
  await git(clone(), 'worktree', 'add', '-q', '-b', BRANCH, external(), 'origin/main');
  await commit(external(), 'login.ts');
  state.projects = { service: { name: 'service', path: clone(), issue_prefix: 'SVC', github_repo: 'acme/service' } };
});

afterEach(() => {
  teardownOverdeckTestDb(odb);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('recording the worktree', () => {
  it('defaults the branch to the one checked out, and every review reader follows it', async () => {
    expect(getReviewWorkspacePath(ISSUE)).toBe(getIssueWorkspacePath(ISSUE));
    ensureMergeSetForIssue(ISSUE);

    expect(await record()).toMatchObject({ ok: true, kind: 'external', checkout: { path: external(), branch: BRANCH } });

    expect(getReviewWorkspacePath(ISSUE)).toBe(external());
    expect(resolveReviewTarget(ISSUE)).toEqual({ kind: 'external', workspacePath: external(), branch: BRANCH });
    expect(resolveWorkspaceRepoRoots(ISSUE, external())).toMatchObject([{ dir: external(), sourceBranch: BRANCH }]);
    expect(await checkWorkspaceIsWorktree(ISSUE, external())).toBeNull();
    expect((await resolveReviewArtifactTargets(ISSUE, external())).targets).toMatchObject([{ cwd: external(), sourceBranch: BRANCH }]);
    expect(getMergeSet(ISSUE)?.repos[0]?.sourceBranch).toBe(BRANCH);
    // A later request names no worktree and still reads this one.
    expect(await recheckExternalReviewWorktree(ISSUE)).toMatchObject({ ok: true, checkout: { path: external(), branch: BRANCH } });
    // Everything that merges or cleans up keeps the pipeline workspace path.
    expect(getIssueWorkspacePath(ISSUE)).toBe(join(clone(), 'workspaces', 'feature-svc-42'));
    expect(members.hasRegisteredMembers(ISSUE)).toBe(false);
  });

  it('finds the pull request on the recorded branch for the dashboard rows', async () => {
    await record();
    const row = { number: 9, url: 'https://github.com/acme/service/pull/9', state: 'OPEN', headRefName: BRANCH, headRefOid: 'a'.repeat(40), reviewDecision: 'CHANGES_REQUESTED' };
    const states = await loadIssueStatesForProject(clone(), [ISSUE, 'SVC-43'], {
      panes: [], listPullRequests: async () => [row as never], readBranch: async () => null, readWorkStart: () => null, isDeftPipeline: async () => false,
    });
    expect(states.get(ISSUE)?.pr?.number).toBe(9);
    expect(states.get('SVC-43')?.pr).toBeUndefined();
  });

  it('goes back to the pipeline workspace when that path is passed', async () => {
    await record();
    const pipeline = join(clone(), 'workspaces', 'feature-svc-42');
    await git(clone(), 'worktree', 'add', '-q', '-b', 'feature/svc-42', pipeline, 'origin/main');

    expect(await recordExternalReviewWorktree(ISSUE, { path: pipeline }, idle)).toMatchObject({ ok: true, kind: 'pipeline' });

    expect(members.externalReviewCheckout(ISSUE)).toBeNull();
    expect(members.reviewBranchFor(ISSUE)).toBe('feature/svc-42');
    expect(members.adoptedBranchWorkRefusal(ISSUE)).toBeNull();
  });
});

describe('forgetting the worktree (PAN-7222)', () => {
  it('lets go of it when its pull request ended, and leaves the folder and branch', async () => {
    ensureMergeSetForIssue(ISSUE);
    await record();
    await forgetExternalReviewWorktree(ISSUE, BRANCH);

    expect(members.externalReviewCheckout(ISSUE)).toBeNull();
    expect(members.reviewBranchFor(ISSUE)).toBe('feature/svc-42');
    expect(getMergeSet(ISSUE)?.repos[0]?.sourceBranch).toBe('feature/svc-42');
    expect(await git(external(), 'branch', '--show-current')).toContain(BRANCH);
  });

  it('keeps it when another pull request of the issue ended', async () => {
    await record();
    await forgetExternalReviewWorktree(ISSUE, 'feature/svc-42');
    expect(members.externalReviewCheckout(ISSUE)?.branch).toBe(BRANCH);
  });
});

describe('refusals', () => {
  const reasonFor = async (path: string, branch?: string, issue = ISSUE) => {
    const check = await checkExternalReviewWorktree(issue, { path, ...(branch ? { branch } : {}) }, idle);
    return check.ok ? 'accepted' : check.reason;
  };

  it('names each bad input with its own reason', async () => {
    const other = join(root, 'clone-of-service');
    await git(root, 'clone', '-q', join(root, 'remote.git'), other);
    const otherIssue = join(clone(), 'workspaces', 'feature-svc-7');
    await git(clone(), 'worktree', 'add', '-q', '-b', 'feature/svc-7', otherIssue, 'origin/main');
    const strayPipelineBranch = join(root, 'stray');
    await git(clone(), 'worktree', 'add', '-q', '-b', 'feature/svc-8', strayPipelineBranch, 'origin/main');
    mkdirSync(join(external(), 'src'));

    expect(await reasonFor('projects/feature-svc-42')).toBe('invalid-input');
    expect(await reasonFor(join(root, 'nowhere'))).toBe('missing');
    expect(await reasonFor(external(), undefined, 'NOPE-1')).toBe('no-project');
    expect(await reasonFor(clone())).toBe('primary-checkout');
    expect(await reasonFor(other)).toBe('not-a-worktree');
    expect(await reasonFor(join(external(), 'src'))).toBe('not-a-worktree');
    expect(await reasonFor(otherIssue)).toBe('overdeck-workspace');
    expect(await reasonFor(strayPipelineBranch)).toBe('other-issue');
    expect(await reasonFor(external(), 'main')).toBe('wrong-branch');
    expect(await reasonFor(external(), BRANCH)).toBe('accepted');
  });

  it('refuses a symlink to the primary checkout and a decoy .git', async () => {
    symlinkSync(clone(), join(root, 'link'));
    mkdirSync(join(root, 'decoy'));
    writeFileSync(join(root, 'decoy', '.git'), `gitdir: ${join(clone(), '.git', 'worktrees', 'feature-svc-42')}\n`);
    expect(await reasonFor(join(root, 'link'))).toBe('primary-checkout');
    expect(await reasonFor(join(root, 'decoy'))).toBe('not-a-worktree');
  });

  it('refuses a detached HEAD, the target branch, a polyrepo project and a running work agent', async () => {
    await git(external(), 'switch', '-q', '--detach');
    expect(await reasonFor(external())).toBe('detached');
    await git(clone(), 'switch', '-q', '--detach');
    await git(external(), 'switch', '-q', 'main');
    expect(await reasonFor(external())).toBe('target-branch');
    await git(external(), 'switch', '-q', BRANCH);
    expect(await checkExternalReviewWorktree(ISSUE, { path: external() }, { workAgentRunning: () => true })).toMatchObject({ ok: false, reason: 'agent-running' });
    state.projects.service!.workspace = { type: 'polyrepo', repos: [{ name: 'a', path: 'a' }, { name: 'b', path: 'b' }] };
    expect(await reasonFor(external())).toBe('polyrepo');
  });

  it('refuses a worktree another issue is reviewed from, until it moves to another branch', async () => {
    await record();
    expect(await reasonFor(external(), undefined, 'SVC-43')).toBe('other-issue');
    await git(external(), 'switch', '-q', '-c', 'SVC-43-logout');
    expect(await reasonFor(external(), undefined, 'SVC-43')).toBe('accepted');
  });

  it('refuses a later review when the folder changed branch or is gone, and dispatches nothing', async () => {
    await record();
    await git(external(), 'switch', '-q', '-c', 'something-else');
    expect(await recheckExternalReviewWorktree(ISSUE)).toMatchObject({ ok: false, reason: 'wrong-branch' });
    await git(clone(), 'worktree', 'remove', '--force', external());
    expect(await recheckExternalReviewWorktree(ISSUE)).toMatchObject({ ok: false, reason: 'missing' });
    // A dispatcher that derived the pipeline workspace from the issue id is held at the one spawn door.
    const outcome = await Effect.runPromise(spawnReviewRoleForIssue({ issueId: ISSUE, workspace: '/derived', branch: 'feature/svc-42' }));
    expect(outcome).toMatchObject({ success: false, error: expect.stringContaining('is not an existing folder') });
  });
});

describe('what Overdeck does in a folder it does not own', () => {
  it('verifies it as it stands: no merge of a newer main, no reset to the pushed head, no lockfile', async () => {
    state.projects.service!.quality_gates = { check: { command: 'test -f login.ts' } };
    await record();
    await pushLocalReviewBranches(ISSUE, external());
    expect(await git(clone(), 'ls-remote', 'origin', `refs/heads/${BRANCH}`)).toContain(await git(external(), 'rev-parse', 'HEAD'));
    await commit(join(root, 'seed'), 'newer.md');
    await git(join(root, 'seed'), 'push', '-q', 'origin', 'main');
    await commit(external(), 'unpushed.ts');
    writeFileSync(join(external(), 'package.json'), '{"name":"service","private":true}\n');
    await git(external(), 'add', 'package.json');
    await git(external(), 'commit', '-q', '-m', 'package');
    const before = await snapshot();

    vi.stubEnv('OVERDECK_VERIFICATION_WORKER', '1');
    const outcome = await Effect.runPromise(runVerificationForIssue(ISSUE, external(), { exists: true, isRemote: false, localPath: external() }, 'request-review'));

    expect(outcome).toEqual({ outcome: 'passed' });
    expect(await snapshot()).toEqual(before);
  });

  it('passes a planned issue whose checklist nobody ticked: the plan is still in the branch', async () => {
    state.projects.service!.quality_gates = { check: { command: 'true' } };
    mkdirSync(join(external(), '.pan', 'specs'), { recursive: true });
    writeFileSync(join(external(), '.pan', 'specs', '2026-12-01-SVC-42-login.xbrief.json'), JSON.stringify({
      xBRIEFInfo: { version: '0.8' },
      plan: { id: ISSUE, title: 'Login', status: 'approved', items: [{ id: 'login', title: 'Login form', status: 'pending', subItems: [{ id: 'login.ac1', title: 'The form shows', status: 'pending', metadata: { kind: 'acceptance_criterion' } }] }] },
    }));
    await git(external(), 'add', '.pan');
    await git(external(), 'commit', '-q', '-m', 'plan');
    // The fixture is a plan the gate reads, with one open criterion.
    expect(getXBriefACStatus(external())).toMatchObject({ allCompleted: false, totalPending: 1 });
    await record();

    vi.stubEnv('OVERDECK_VERIFICATION_WORKER', '1');
    expect(await Effect.runPromise(runVerificationForIssue(ISSUE, external(), { exists: true, isRemote: false, localPath: external() }, 'request-review'))).toEqual({ outcome: 'passed' });
  });

  it('runs the test role an approval starts in that worktree, or not at all', async () => {
    prFacts.open = true;
    await record();
    const dispatch = () => Effect.runPromise(dispatchTestAgentAndNotify(ISSUE, join(clone(), 'workspaces', 'feature-svc-42'), 'feature/svc-42'));
    expect((await dispatch()).delivered).toBe(true);
    expect(spawnRun).toHaveBeenCalledWith(ISSUE, 'test', expect.objectContaining({ workspace: external(), allowHost: true, prompt: expect.stringContaining(BRANCH) }));
    await git(external(), 'switch', '-q', '--detach');
    expect((await dispatch()).delivered).toBe(false);
    expect(spawnRun).toHaveBeenCalledTimes(1);
  });

  it('hides its own files, so a second request does not see a dirty tree', async () => {
    await record();
    appendPipelineEntry(external(), { type: 'review.requested', issueId: ISSUE, source: 'pan-review-request' });
    mkdirSync(join(external(), '.pan', 'review'), { recursive: true });
    writeFileSync(join(external(), '.pan', 'review', 'report.md'), 'report\n');
    expect(await git(external(), 'status', '--porcelain')).toBe('');
    expect(await record()).toMatchObject({ ok: true });
  });

  it('starts no work agent there, not even to resolve a conflict', async () => {
    await record();
    const deps = buildRealConflictGateDeps({ spawnRun: spawnRun as never, hasPlan: () => true, emitActivityEntry: vi.fn() as never });
    const answer = await deps.dispatchResolver({ issueId: ISSUE, workspacePath: external(), targetBranch: 'main', mergeability: 'conflicts', reason: 'conflict' } as never);
    expect(answer).toBe('unavailable');
    expect(spawnRun).not.toHaveBeenCalled();
    expect(members.adoptedBranchWorkRefusal(ISSUE)).toContain('does not own');
    const home = { key: 'service', config: state.projects.service as never };
    await expect(preflightMemberConfigs(ISSUE, home, ['service'], {})).rejects.toThrow('cannot span projects');
  });

  it('refuses the merge at the gate, by hand and automatically', async () => {
    const facts = { ...emptyPrFacts(ISSUE), forge: 'github' as const, exists: true, open: true, headSha: 'd'.repeat(40), headBranch: BRANCH, approved: true, approvedAtHead: true, mergeable: true, checks: 'green' as const, testChecks: 'green' as const, testJobSucceeded: true };
    const gate = () => evaluateIssueMergeGate(ISSUE, { getFacts: async () => facts, ciTestsRequired: () => false, isDeftPipeline: async () => false });
    expect((await gate()).ready).toBe(true);
    await record();
    expect(await gate()).toMatchObject({ ready: false, reason: expect.stringContaining('merge its pull request on the forge') });
    const readiness = vi.fn(async () => ({ ready: true }) as never);
    expect(await isAutoMergeEligible(ISSUE, { readiness })).toMatchObject({ eligible: false });
    expect(readiness).not.toHaveBeenCalled();
  });
});

describe('a planned issue in a folder its owner named', () => {
  const named = () => join(root, 'projects', BRANCH);
  const writePlan = (dir: string) => {
    mkdirSync(join(dir, '.pan', 'specs'), { recursive: true });
    writeFileSync(join(dir, '.pan', 'specs', '2026-12-01-SVC-42-login.xbrief.json'), JSON.stringify({
      xBRIEFInfo: { version: '0.8' },
      plan: { id: ISSUE, title: 'Login form', status: 'approved', items: [{ id: 'login', title: 'Login form', status: 'pending', acceptanceCriteria: ['The form shows an error for a wrong password'] }] },
    }));
  };

  beforeEach(async () => {
    await git(clone(), 'worktree', 'move', external(), named());
    expect(await recordExternalReviewWorktree(ISSUE, { path: named() }, idle)).toMatchObject({ ok: true });
  });

  it('gives the reviewer the criteria and the pull request the title, from the branch, the pipeline workspace or main', async () => {
    const pipeline = join(clone(), 'workspaces', 'feature-svc-42');
    for (const holder of [clone(), pipeline, named()]) {
      writePlan(holder);
      expect(externalReviewPlanPath(ISSUE, named())).toBe(join(holder, '.pan', 'specs', '2026-12-01-SVC-42-login.xbrief.json'));
    }
    const manifest = await buildReviewContext({ runId: 'agent-svc-42-review-1', issueId: ISSUE, workspace: named(), branch: BRANCH });
    expect(manifest.acceptanceCriteria.join(' ')).toContain('an error for a wrong password');
    expect(await readPlanIssueTitle(named(), externalReviewPlanPath(ISSUE, named()))).toBe('Login form');
    // Any other workspace keeps its own lookup.
    expect(externalReviewPlanPath(ISSUE, pipeline)).toBeNull();
    expect(externalReviewPlanPath('SVC-43', named())).toBeNull();
  });
});

describe('a blocked verdict', () => {
  it('puts the whole report on the pull request, and its feedback file in the reviewed folder', async () => {
    await record();
    const head = await git(external(), 'rev-parse', 'HEAD');
    const runId = `agent-svc-42-review-${head.slice(0, 8)}`;
    mkdirSync(join(external(), '.pan', 'review', runId), { recursive: true });
    writeFileSync(join(external(), '.pan', 'review', runId, 'review.md'), '# Review\n\nThe login form accepts an empty password.\n');
    prFacts.open = true;
    prFacts.rejectedHead = head;
    for (const [key, value] of [['OVERDECK_AGENT_ID', 'agent-svc-42-review'], ['OVERDECK_ISSUE_ID', ''], ['OVERDECK_SESSION_TYPE', '']]) vi.stubEnv(key!, value!);

    await doneCommand('review', ISSUE, { status: 'blocked', notes: 'one finding', runId });

    expect(gh.comments.join('\n')).toContain('accepts an empty password');
    expect(readdirSync(join(external(), '.overdeck', 'feedback'))).toHaveLength(1);
    // Nothing invents a pipeline workspace for the issue.
    expect(existsSync(getIssueWorkspacePath(ISSUE)!)).toBe(false);
  });
});

describe('close-out and the reapers', () => {
  it('removes the pipeline workspace and leaves the external worktree and both branches alone', async () => {
    await record();
    await pushLocalReviewBranches(ISSUE, external());
    writeFileSync(join(external(), 'notes.txt'), 'not committed\n');
    const pipeline = join(clone(), 'workspaces', 'feature-svc-42');
    const before = await snapshot();
    const ctx = { issueId: ISSUE, projectPath: clone() };

    // With no pipeline workspace, the only folder teardown could find is the external one.
    await Effect.runPromise(teardownWorkspace(ctx, { deleteWorkspace: true, deleteBranches: true }));
    expect(await snapshot()).toEqual(before);

    await git(clone(), 'worktree', 'add', '-q', '-b', 'feature/svc-42', pipeline, 'origin/main');
    await commit(pipeline, 'plan.json');
    // PAN-7304: nobody pushed that commit, and the merged pull request does not hold it.
    const kept = await Effect.runPromise(teardownWorkspace(ctx, { deleteWorkspace: true, deleteBranches: true }));
    expect(kept.find((step) => step.step === 'teardown:work-kept')?.details?.[0]).toContain('that were never pushed');
    expect(existsSync(pipeline)).toBe(true);

    await git(pipeline, 'push', '-q', 'origin', 'feature/svc-42');
    await Effect.runPromise(teardownWorkspace(ctx, { deleteWorkspace: true, deleteBranches: true }));
    await reapIssueResidue(clone(), ISSUE);

    expect(existsSync(pipeline)).toBe(false);
    expect(await snapshot()).toEqual(before);
    expect(await git(clone(), 'ls-remote', 'origin', `refs/heads/${BRANCH}`)).toContain(before.head);
    // The merged pull request says nothing about commits on the pipeline branch.
    expect(await git(clone(), 'for-each-ref', '--format=%(refname:short)', 'refs/heads/feature/svc-42')).toBe('feature/svc-42');
  });

  it('keeps it when it is a clean, pushed handoff worktree or is passed to the directory remover', async () => {
    await pushLocalReviewBranches(ISSUE, external());
    await git(external(), 'push', '-q', 'origin', BRANCH);
    await record();
    const deps = { pidsUnder: async () => [], unarchivedCwds: () => [], processCwd: () => root };

    const [step] = await removeHandoffWorktrees([{ name: 'conv', cwd: external() }], deps);

    expect(step).toMatchObject({ skipped: true, details: [expect.stringContaining('Overdeck does not own it')] });
    await expect(removeWorkspaceDirectory(external())).rejects.toThrow('refusing to remove');
    expect(existsSync(join(external(), 'login.ts'))).toBe(true);
  });

  it('still protects the folder when the record is damaged', async () => {
    await record();
    writeFileSync(members.issueMembersPath(ISSUE), `{"reviewWorktree": "${external()}", broken`);
    expect(members.isExternalReviewWorktree(external())).toBe(true);
    expect(members.isExternalReviewWorktree(clone())).toBe(false);
  });
});
