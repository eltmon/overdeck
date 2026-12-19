/**
 * PAN-3965: one full-suite run per push, on CI.
 *
 * A CI-configured project's verification gate runs no test gate on the host —
 * asserted through the verification artifact's gate list — while
 * `verification.tests: local` keeps the local test run.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockFindProject, mockRunQualityGates, mockGateBody, mockGetPrFacts, mockEvaluateTestSkipGate } = vi.hoisted(() => ({
  mockFindProject: vi.fn(),
  mockRunQualityGates: vi.fn(),
  mockGateBody: vi.fn(),
  mockGetPrFacts: vi.fn(async () => ({ merged: false, open: true, exists: true })),
  mockEvaluateTestSkipGate: vi.fn(async () => ({ failed: false, evidence: '' })),
}));

// PAN-4624: the issue-to-project lookup is null (standalone layout) except in
// the polyrepo describe, which points it at a two-repo project.
const { mockResolveProjectFromIssue, mockGetProjectSync } = vi.hoisted(() => ({
  mockResolveProjectFromIssue: vi.fn((): unknown => null),
  mockGetProjectSync: vi.fn((): unknown => null),
}));

// PAN-6772: head snapshots read through the registered git dir; each fixture repository is its own
// registered checkout here.
vi.mock('../../../../src/lib/git/trusted-git-env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/git/trusted-git-env.js')>();
  const own = (_issueId: string, root: { dir: string }) => actual.trustedGitEnv(root.dir, root.dir);
  const { resolveWorkspaceRepoRoots } = await import('../../../../src/lib/project-repos.js');
  const trustedRoots = async (issueId: string, workspacePath: string) => {
    const roots = resolveWorkspaceRepoRoots(issueId, workspacePath);
    return Promise.all(roots.map(async (root) => ({ ...root, gitEnv: await own(issueId, root) })));
  };
  return {
    ...actual,
    workspaceRootGitEnv: own,
    resolveTrustedWorkspaceRepoRoots: trustedRoots,
    workspacePathGitEnv: async (issueId: string, workspacePath: string) =>
      (await trustedRoots(issueId, workspacePath)).find((root) => root.dir === workspacePath)?.gitEnv,
  };
});

vi.mock('../../../../src/lib/projects.js', () => ({
  findProjectByPath: mockFindProject,
  resolveProjectFromIssueSync: mockResolveProjectFromIssue,
  getProjectSync: mockGetProjectSync,
}));

vi.mock('../../../../src/lib/cloister/validation.js', () => ({
  DEFAULT_GATES: {
    typecheck: { command: 'npm run typecheck' },
    lint: { command: 'npm run lint' },
    test: { command: 'npx vitest run --changed {{CHANGED_BASE}}' },
  },
  // Stand-in for the real gate runner: every gate it is handed "passes" unless
  // its body returns false, and the result list is exactly the gates that would
  // have run on the host. Like the real one, it asks `shouldStop` before each
  // gate and stops after a failed required gate (PAN-4531).
  runQualityGates: async (gates: Record<string, unknown>, path: unknown, phase: unknown, opts?: { shouldStop?: () => Promise<boolean> }) => {
    mockRunQualityGates(gates, path, phase, opts);
    const results = [];
    for (const name of Object.keys(gates)) {
      if (await opts?.shouldStop?.()) break;
      const passed = mockGateBody(name) !== false;
      results.push({ name, passed, required: true, output: '', durationMs: 1 });
      if (!passed) break;
    }
    return results;
  },
}));

vi.mock('../../../../src/lib/cloister/pr-facts.js', () => ({
  getPrFacts: mockGetPrFacts,
}));
vi.mock('../../../../src/lib/cloister/test-skip-run.js', () => ({
  evaluateTestSkipGate: mockEvaluateTestSkipGate,
}));
vi.mock('../../../../src/lib/cloister/plan-integrity-run.js', () => ({
  evaluatePlanIntegrityGate: vi.fn(async () => ({ failed: false, evidence: '' })),
}));
vi.mock('../../../../src/lib/cloister/verification-check-run.js', () => ({
  postVerificationCheckRun: vi.fn(async () => null),
}));
vi.mock('../../../../src/lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn() }));
vi.mock('../../../../src/lib/cloister/feedback-target.js', () => ({
  resolveIssueFeedbackTarget: vi.fn(async () => ({ needsYou: true, reason: 'no agent in this test' })),
  surfaceIssueFeedbackNeedsYou: vi.fn(async () => undefined),
}));
const { mockSetAgentPaused, mockStopAgent } = vi.hoisted(() => ({
  mockSetAgentPaused: vi.fn(),
  mockStopAgent: vi.fn(),
}));
vi.mock('../../../../src/lib/agents.js', () => ({
  clearAgentPaused: vi.fn(() => Effect.void),
  getAgentState: vi.fn(() => null),
  messageAgent: vi.fn(async () => ({ delivered: true, queuedToMail: false })),
  setAgentPaused: (...args: unknown[]) => { mockSetAgentPaused(...args); return Effect.void; },
  stopAgent: (...args: unknown[]) => { mockStopAgent(...args); return Effect.void; },
}));
vi.mock('../../../../src/lib/cloister/feedback-writer.js', () => ({
  writeFeedbackFile: vi.fn(async () => ({ success: true, filePath: '/tmp/feedback.md' })),
}));
vi.mock('../../../../src/lib/telemetry/pipeline.js', () => ({ capturePipelineStageForIssue: vi.fn() }));
vi.mock('../../../../src/lib/github-app.js', () => ({ postOverdeckTestsStatus: vi.fn(async () => undefined) }));
vi.mock('../../../../src/lib/xbrief/acceptance-criteria.js', () => ({ getXBriefACStatus: vi.fn(() => null) }));
vi.mock('../../../../src/lib/work/done-preflight.js', () => ({ checkIncompletePlanItems: vi.fn(async () => []) }));

import { runVerificationForIssueInProcess } from '../../../../src/lib/cloister/verification-runner.js';
import { ciVerdictHead8 } from '../../../../src/lib/cloister/verified-head.js';
import { ciTestGateVerdict } from '../../../../src/lib/cloister/verification-decided-stop.js';
import type { HeadAnchor } from '../../../../src/lib/git-utils.js';
import { pushLocalReviewBranches } from '../../../../src/lib/cloister/review-branch-push.js';
import { readVerificationArtifact, writeVerificationArtifact } from '../../../../src/lib/cloister/verification-artifact.js';
import { readPipelineJournal } from '../../../../src/lib/cloister/pipeline-journal.js';
import {
  findPullRequestTestJob,
  isCiTestCheckName,
  isCiTestRollupCheck,
  isDaggerCloudTestCheck,
  resolveVerificationTestsMode,
  resolveVerificationTestsModeDecision,
  selectLocalVerificationGates,
  targetMergeSkipLimit,
  type WorkflowFile,
} from '../../../../src/lib/cloister/verification-tests-mode.js';

/** A CI workflow with a `test` job on pull requests (the shape of this repo's ci.yml). */
const PR_TEST_WORKFLOW = `name: CI
on:
  push:
    branches: [main]
  pull_request:
    branches: [main]
jobs:
  lint:
    runs-on: ubuntu-latest
    steps: [{ run: npm run lint }]
  test:
    runs-on: ubuntu-latest
    needs: [lint]
    steps: [{ run: npm test }]
`;

/** lexerra's docs workflow: path-filtered, no test job. */
const DOCS_WORKFLOW = `name: docs
on:
  pull_request:
    paths: ['docs/**']
jobs:
  links:
    runs-on: ubuntu-latest
    steps: [{ run: lychee docs }]
`;

const RELEASE_WORKFLOW = `name: release
on:
  push:
    tags: ['v*']
  workflow_dispatch:
jobs:
  test:
    runs-on: ubuntu-latest
    steps: [{ run: npm test }]
`;

const SCHEDULED_TEST_WORKFLOW = `name: nightly
on:
  schedule:
    - cron: '0 3 * * *'
jobs:
  tests:
    runs-on: ubuntu-latest
    steps: [{ run: npm test }]
`;

const PROJECT_GATES = {
  typecheck: { command: 'npm run typecheck' },
  lint: { command: 'npm run lint' },
  test: { command: 'npx vitest run --changed {{CHANGED_BASE}}' },
};

let workspacePath: string;

function project(verification?: { tests?: 'ci' | 'local' }) {
  return {
    name: 'Overdeck',
    path: workspacePath,
    github_repo: 'eltmon/overdeck',
    // Polyrepo skips the dependency install the runner does for a monorepo.
    workspace: { type: 'polyrepo', default_branch: 'main' },
    quality_gates: PROJECT_GATES,
    ...(verification ? { verification } : {}),
  };
}

async function verify() {
  return runVerificationForIssueInProcess(
    'PAN-3965', workspacePath, { isRemote: false }, 'test', { syncTargetBranch: false, skipPlanChecklist: true },
  );
}

describe('verification gate with tests on CI (PAN-3965)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    workspacePath = mkdtempSync(join(tmpdir(), 'pan-3965-verify-'));
  });

  afterEach(() => {
    rmSync(workspacePath, { recursive: true, force: true });
  });

  it('a CI-configured project runs typecheck and lint only; the artifact names test as deferred to CI', async () => {
    mockFindProject.mockReturnValue(project({ tests: 'ci' }));

    const outcome = await verify();

    expect(outcome).toEqual({ outcome: 'passed' });
    const gatesRun = Object.keys(mockRunQualityGates.mock.calls[0]![0] as Record<string, unknown>);
    expect(gatesRun).toEqual(['typecheck', 'lint']);
    const artifact = readVerificationArtifact(workspacePath);
    expect(artifact?.gates.map((gate) => gate.name)).toEqual(['typecheck', 'lint']);
    expect(artifact?.deferredToCi).toEqual(['test']);
    // Review of #3993: the artifact says where the test gate ran, and why.
    expect(artifact?.testsMode).toEqual({ mode: 'ci', reason: 'verification.tests: ci in projects.yaml' });
    expect(readPipelineJournal(workspacePath).map((entry) => entry.type)).toEqual(['verification.started', 'verification.passed']);
  });

  it('a GitHub project whose only workflow is not a PR test job keeps the local test gate, and says why', async () => {
    mkdirSync(join(workspacePath, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(workspacePath, '.github', 'workflows', 'docs.yml'), DOCS_WORKFLOW);
    mockFindProject.mockReturnValue(project());

    await verify();

    const gatesRun = Object.keys(mockRunQualityGates.mock.calls[0]![0] as Record<string, unknown>);
    expect(gatesRun).toEqual(['typecheck', 'lint', 'test']);
    const artifact = readVerificationArtifact(workspacePath);
    expect(artifact?.deferredToCi).toBeUndefined();
    expect(artifact?.testsMode).toEqual({
      mode: 'local',
      reason: expect.stringContaining('no GitHub Actions workflow runs a test job'),
    });
  });

  it('a GitHub project with a PR-triggered test job defers the test gate to CI', async () => {
    mkdirSync(join(workspacePath, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(workspacePath, '.github', 'workflows', 'ci.yml'), PR_TEST_WORKFLOW);
    mockFindProject.mockReturnValue(project());

    await verify();

    const gatesRun = Object.keys(mockRunQualityGates.mock.calls[0]![0] as Record<string, unknown>);
    expect(gatesRun).toEqual(['typecheck', 'lint']);
    expect(readVerificationArtifact(workspacePath)?.testsMode).toEqual({
      mode: 'ci',
      reason: '.github/workflows/ci.yml runs test job "test" on pull requests',
    });
  });

  it('verification.tests: local still runs the test gate on the host', async () => {
    mockFindProject.mockReturnValue(project({ tests: 'local' }));

    await verify();

    const gatesRun = Object.keys(mockRunQualityGates.mock.calls[0]![0] as Record<string, unknown>);
    expect(gatesRun).toEqual(['typecheck', 'lint', 'test']);
    const artifact = readVerificationArtifact(workspacePath);
    expect(artifact?.gates.map((gate) => gate.name)).toEqual(['typecheck', 'lint', 'test']);
    expect(artifact?.deferredToCi).toBeUndefined();
  });

  it('an unknown project keeps the default gates, test included', async () => {
    mockFindProject.mockReturnValue(null);

    await verify();

    const gatesRun = Object.keys(mockRunQualityGates.mock.calls[0]![0] as Record<string, unknown>);
    expect(gatesRun).toEqual(['typecheck', 'lint', 'test']);
  });
});

describe('a head whose CI test job is already red (PAN-3965)', () => {
  let head8: string;

  beforeEach(() => {
    vi.clearAllMocks();
    workspacePath = mkdtempSync(join(tmpdir(), 'pan-3965-verify-red-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: workspacePath, encoding: 'utf-8' }).trim();
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    head8 = git('rev-parse', '--short=8', 'HEAD');
    mockFindProject.mockReturnValue(project({ tests: 'ci' }));
    // The CI relay recorded this head's red test job.
    writeVerificationArtifact(workspacePath, 'PAN-3965', [{ name: 'test', passed: false, required: true, output: 'CI red', durationMs: 0 }], {
      ranAt: '2026-09-23T00:00:00.000Z', head8, via: 'ci',
    });
  });

  afterEach(() => {
    rmSync(workspacePath, { recursive: true, force: true });
  });

  it('re-requesting review on the same head fails test and counts against the same budget', async () => {
    const outcome = await verify();

    // One CI failure already recorded at this head + this run = 2 on `test` → no progress → pause.
    expect(outcome).toEqual({ outcome: 'failed', failedCheck: 'test', cycleCount: 2, maxCycles: 3 });
    // PAN-4531: the head was known red before the run, so no local gate ran.
    expect(mockEvaluateTestSkipGate).not.toHaveBeenCalled();
    expect(mockRunQualityGates).not.toHaveBeenCalled();
    const artifact = readVerificationArtifact(workspacePath);
    expect(artifact?.notRun).toEqual(['typecheck', 'lint']);
    expect(artifact?.gates.find((gate) => gate.name === 'test')?.output)
      .toBe(`The CI test job already failed on this head (${head8}). Fix it and push a new commit; see .pan/feedback/ for the CI failure details.`);
    // PAN-6178: the head CI judged, which a later green re-run is matched against.
    expect(artifact?.ciTestHead).toBe(head8);
    expect(mockSetAgentPaused).toHaveBeenCalledWith('agent-pan-3965', expect.stringContaining('verification stuck after 2/3'), true);
    expect(mockStopAgent).toHaveBeenCalledWith('agent-pan-3965');
    expect(readPipelineJournal(workspacePath).at(-1)).toMatchObject({
      type: 'verification.failed',
      data: { failedCheck: 'test', cycleCount: 2 },
    });
  });

  it('PAN-6178: the same head\'s CI test job re-run green reads as the newest result, so re-verifying passes', async () => {
    writeVerificationArtifact(workspacePath, 'PAN-3965', [{ name: 'test', passed: true, required: true, output: '', durationMs: 0 }], {
      ranAt: '2026-09-23T00:10:00.000Z', head8, via: 'ci',
    });

    expect(await verify()).toEqual({ outcome: 'passed' });
    expect(readVerificationArtifact(workspacePath)?.ciTestHead).toBeUndefined();
  });

  it('a local-mode project ignores CI results and passes on its own gates', async () => {
    mockFindProject.mockReturnValue(project({ tests: 'local' }));

    expect(await verify()).toEqual({ outcome: 'passed' });
  });

  it('PAN-4527: verifying a new head B uses B\'s CI result, not the earlier head A\'s', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: workspacePath, encoding: 'utf-8' }).trim();
    // The agent committed B after A's CI test job failed, and CI passed on B.
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'fix');
    writeVerificationArtifact(workspacePath, 'PAN-3965', [{ name: 'test', passed: true, required: true, output: 'CI green', durationMs: 0 }], {
      ranAt: '2026-09-23T00:10:00.000Z', head8: git('rev-parse', '--short=8', 'HEAD'), via: 'ci',
    });

    expect(await verify()).toEqual({ outcome: 'passed' });
  });
});

describe('a run whose outcome is decided mid-run (PAN-4531)', () => {
  let head8: string;

  beforeEach(() => {
    vi.clearAllMocks();
    workspacePath = mkdtempSync(join(tmpdir(), 'pan-4531-verify-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: workspacePath, encoding: 'utf-8' }).trim();
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    head8 = git('rev-parse', '--short=8', 'HEAD');
    mockFindProject.mockReturnValue(project({ tests: 'ci' }));
  });

  afterEach(() => {
    mockGetPrFacts.mockImplementation(async () => ({ merged: false, open: true, exists: true }));
    rmSync(workspacePath, { recursive: true, force: true });
  });

  it('CI turning red during a gate stops the run before the next gate; it fails at test', async () => {
    // A post_push gate never runs in pre-push verification, so it is not "not run" either.
    mockFindProject.mockReturnValue({ ...project({ tests: 'ci' }), quality_gates: { ...PROJECT_GATES, smoke: { command: 'true', phase: 'post_push' } } });
    mockGateBody.mockImplementationOnce(() => {
      writeVerificationArtifact(workspacePath, 'PAN-3965', [{ name: 'test', passed: false, required: true, output: 'CI red', durationMs: 0 }], {
        ranAt: '2026-09-23T00:00:00.000Z', head8, via: 'ci',
      });
    });

    const outcome = await verify();

    expect(outcome).toMatchObject({ outcome: 'failed', failedCheck: 'test' });
    expect(mockGateBody.mock.calls.map(([name]) => name)).toEqual(['typecheck']);
    expect(readVerificationArtifact(workspacePath)?.notRun).toEqual(['lint']);
  });

  it('the PR merging during a gate stops the run before the next gate with the merged skip', async () => {
    mockGateBody.mockImplementationOnce(() => {
      mockGetPrFacts.mockImplementation(async () => ({ merged: true, open: false, exists: true }));
    });

    const outcome = await verify();

    expect(outcome).toMatchObject({ outcome: 'skipped' });
    expect(mockGateBody.mock.calls.map(([name]) => name)).toEqual(['typecheck']);
  });

  it('with CI passed or unknown, every gate runs as before', async () => {
    expect(await verify()).toEqual({ outcome: 'passed' });
    expect(mockGateBody.mock.calls.map(([name]) => name)).toEqual(['typecheck', 'lint']);
  });
});

describe('a red head whose verification merges the target branch in (PAN-4527)', () => {
  let root: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = mkdtempSync(join(tmpdir(), 'pan-4527-verify-sync-'));
    const origin = join(root, 'origin.git');
    const upstream = join(root, 'upstream');
    workspacePath = join(root, 'workspace');
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf-8' }).trim();
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    execFileSync('git', ['clone', '-q', origin, upstream], { stdio: 'ignore' });
    git(upstream, 'checkout', '-q', '-b', 'main');
    git(upstream, 'commit', '-q', '--allow-empty', '-m', 'base');
    git(upstream, 'push', '-q', 'origin', 'main');
    execFileSync('git', ['clone', '-q', origin, workspacePath], { stdio: 'ignore' });
    git(workspacePath, 'config', 'user.name', 't');
    git(workspacePath, 'config', 'user.email', 't@t');
    git(workspacePath, 'checkout', '-q', '-b', 'feature/pan-3965');
    git(workspacePath, 'commit', '-q', '--allow-empty', '-m', 'work');
    // main moves on, so the verification's sync makes a local merge commit.
    git(upstream, 'commit', '-q', '--allow-empty', '-m', 'other PR');
    git(upstream, 'push', '-q', 'origin', 'main');
    mockFindProject.mockReturnValue(project({ tests: 'ci' }));
    writeVerificationArtifact(workspacePath, 'PAN-3965', [{ name: 'test', passed: false, required: true, output: 'CI red', durationMs: 0 }], {
      ranAt: '2026-09-23T00:00:00.000Z', head8: git(workspacePath, 'rev-parse', '--short=8', 'HEAD'), via: 'ci',
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('still fails test: the sync merge commit is the launch head, whose CI job is red', async () => {
    const outcome = await runVerificationForIssueInProcess(
      'PAN-3965', workspacePath, { isRemote: false }, 'test', { skipPlanChecklist: true },
    );

    expect(outcome).toMatchObject({ outcome: 'failed', failedCheck: 'test' });
    // The sync really did move HEAD to a merge commit.
    expect(execFileSync('git', ['rev-list', '--parents', '-n', '1', 'HEAD'], { cwd: workspacePath, encoding: 'utf-8' }).trim().split(' ')).toHaveLength(3);
  });

  it('PAN-4531: an agent commit during a gate supersedes the run before the next gate', async () => {
    mockFindProject.mockReturnValue(project({ tests: 'local' }));
    mockGateBody.mockImplementationOnce(() => {
      execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'agent fix'], { cwd: workspacePath });
    });

    const outcome = await runVerificationForIssueInProcess(
      'PAN-3965', workspacePath, { isRemote: false }, 'test', { skipPlanChecklist: true },
    );

    expect(outcome).toMatchObject({ outcome: 'deferred', superseded: { to: execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], { cwd: workspacePath, encoding: 'utf-8' }).trim() } });
    expect(mockGateBody.mock.calls.map(([name]) => name)).toEqual(['typecheck']);
    expect(readPipelineJournal(workspacePath).map((entry) => entry.type)).toEqual(['verification.started']);
  });

  it('PAN-4531: an agent commit during a gate that fails supersedes the failure', async () => {
    mockFindProject.mockReturnValue(project({ tests: 'local' }));
    mockGateBody.mockImplementationOnce(() => {
      execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'agent fix'], { cwd: workspacePath });
      return false;
    });

    const outcome = await runVerificationForIssueInProcess(
      'PAN-3965', workspacePath, { isRemote: false }, 'test', { skipPlanChecklist: true },
    );

    expect(outcome).toMatchObject({ outcome: 'deferred', superseded: { to: execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], { cwd: workspacePath, encoding: 'utf-8' }).trim() } });
    expect(mockGateBody.mock.calls.map(([name]) => name)).toEqual(['typecheck']);
    expect(readPipelineJournal(workspacePath).map((entry) => entry.type)).toEqual(['verification.started']);
  });
});

describe('the verified head is the PR head CI is already testing (PAN-6113)', () => {
  let root: string;
  let origin: string;
  let upstream: string;
  let prHead: string;
  const BRANCH = 'feature/pan-3965';
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf-8' }).trim();
  const commitFile = (cwd: string, file: string, content: string) => {
    writeFileSync(join(cwd, file), content);
    git(cwd, 'add', file);
    git(cwd, 'commit', '-q', '-m', `edit ${file}`);
  };
  const verifyWithSync = () => runVerificationForIssueInProcess(
    'PAN-3965', workspacePath, { isRemote: false }, 'test', { skipPlanChecklist: true },
  );
  const changedBase = () => (mockRunQualityGates.mock.calls[0]![3] as { placeholders: { CHANGED_BASE: string } }).placeholders.CHANGED_BASE;

  beforeEach(() => {
    vi.clearAllMocks();
    root = mkdtempSync(join(tmpdir(), 'pan-6113-verify-'));
    origin = join(root, 'origin.git');
    upstream = join(root, 'upstream');
    workspacePath = join(root, 'workspace');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    execFileSync('git', ['clone', '-q', origin, upstream], { stdio: 'ignore' });
    git(upstream, 'checkout', '-q', '-b', 'main');
    commitFile(upstream, 'shared.txt', 'base\n');
    git(upstream, 'push', '-q', 'origin', 'main');
    execFileSync('git', ['clone', '-q', origin, workspacePath], { stdio: 'ignore' });
    git(workspacePath, 'config', 'user.name', 't');
    git(workspacePath, 'config', 'user.email', 't@t');
    git(workspacePath, 'checkout', '-q', '-b', BRANCH);
    commitFile(workspacePath, 'feature.txt', 'work\n');
    git(workspacePath, 'push', '-q', 'origin', BRANCH);
    prHead = git(workspacePath, 'rev-parse', 'HEAD');
    // The registered checkout holds the workflow; `true install` keeps the dependency step instant.
    mkdirSync(join(upstream, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(upstream, '.github', 'workflows', 'ci.yml'), PR_TEST_WORKFLOW);
    mockFindProject.mockReturnValue({ ...project(), path: upstream, package_manager: 'true' });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const moveMain = (file = 'other.txt') => {
    commitFile(upstream, file, 'main moved\n');
    git(upstream, 'push', '-q', 'origin', 'main');
  };

  it('makes no merge commit for a PR that merges cleanly, so the review push moves nothing', async () => {
    const base = git(upstream, 'rev-parse', 'main');
    moveMain();

    await expect(verifyWithSync()).resolves.toEqual({ outcome: 'passed' });
    await pushLocalReviewBranches('PAN-3965', workspacePath);

    expect(git(workspacePath, 'rev-parse', 'HEAD')).toBe(prHead);
    expect(git(origin, 'rev-parse', BRANCH)).toBe(prHead);
    expect(readPipelineJournal(workspacePath).at(-1)).toMatchObject({ type: 'verification.passed', data: { head: prHead.slice(0, 8) } });
    // main is not in the tree, so a gate that diffs two-dot must start at the merge base.
    expect(changedBase()).toBe(base);
  });

  it('still fails the sync check on a conflict with the target branch', async () => {
    commitFile(workspacePath, 'shared.txt', 'mine\n');
    moveMain('shared.txt');

    await expect(verifyWithSync()).resolves.toMatchObject({ outcome: 'failed', failedCheck: 'sync-target-branch' });
    expect(mockRunQualityGates).not.toHaveBeenCalled();
  });

  it('merges when the branch is further behind than verification.max_commits_behind', async () => {
    mockFindProject.mockReturnValue({ ...project(), path: upstream, package_manager: 'true', verification: { max_commits_behind: 1 } });
    moveMain();
    moveMain('another.txt');

    await expect(verifyWithSync()).resolves.toEqual({ outcome: 'passed' });

    expect(git(workspacePath, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3);
    expect(changedBase()).toBe('origin/main');
  });

  it('merges when tests run on the host: nothing else would test the merged tree', async () => {
    mockFindProject.mockReturnValue({ ...project({ tests: 'local' }), path: upstream, package_manager: 'true' });
    moveMain();

    await expect(verifyWithSync()).resolves.toEqual({ outcome: 'passed' });

    expect(git(workspacePath, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3);
  });
});

describe('targetMergeSkipLimit (PAN-6113: only when CI tests the PR merged with its target)', () => {
  const base = { path: '/p', github_repo: 'o/r' };
  const withWorkflow = (content: string) => ({ readWorkflowFiles: () => [{ name: 'ci.yml', content }] });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('allows the default number of commits for a pull_request test job', () => {
    expect(targetMergeSkipLimit(base, withWorkflow(PR_TEST_WORKFLOW))).toBe(50);
    expect(targetMergeSkipLimit({ ...base, verification: { tests: 'ci' } }, withWorkflow(PR_TEST_WORKFLOW))).toBe(50);
  });

  it('never skips when no CI run tests the merged tree', () => {
    const pushOnly = PR_TEST_WORKFLOW.replace('    branches: [main]\n  pull_request:\n    branches: [main]', "    branches: ['feature/**']");
    const targetEvent = PR_TEST_WORKFLOW.replace('pull_request:', 'pull_request_target:');
    const pathFiltered = PR_TEST_WORKFLOW.replace('pull_request:\n', "pull_request:\n    paths: ['src/**']\n");
    const headCheckout = PR_TEST_WORKFLOW.replace('[{ run: npm test }]', '[{ uses: actions/checkout@v4, with: { ref: "${{ github.event.pull_request.head.sha }}" } }, { run: npm test }]');
    for (const workflow of [pushOnly, targetEvent, pathFiltered, headCheckout, DOCS_WORKFLOW]) {
      expect(targetMergeSkipLimit({ ...base, verification: { tests: 'ci' } }, withWorkflow(workflow)), workflow).toBeNull();
    }
    expect(targetMergeSkipLimit({ ...base, verification: { tests: 'local' } }, withWorkflow(PR_TEST_WORKFLOW))).toBeNull();
    expect(targetMergeSkipLimit({ path: '/p', verification: { tests: 'ci' } }, withWorkflow(PR_TEST_WORKFLOW))).toBeNull();
    expect(targetMergeSkipLimit(null, withWorkflow(PR_TEST_WORKFLOW))).toBeNull();
  });

  it('reads verification.max_commits_behind, and ignores an invalid value with a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(targetMergeSkipLimit({ ...base, verification: { max_commits_behind: 0 } }, withWorkflow(PR_TEST_WORKFLOW))).toBe(0);
    expect(targetMergeSkipLimit({ ...base, verification: { max_commits_behind: 5 } }, withWorkflow(PR_TEST_WORKFLOW))).toBe(5);
    expect(warn).not.toHaveBeenCalled();
    expect(targetMergeSkipLimit({ ...base, verification: { max_commits_behind: -1 } }, withWorkflow(PR_TEST_WORKFLOW))).toBe(50);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('a polyrepo workspace whose member repo CI test job is red (PAN-4624)', () => {
  const commit = (cwd: string, message: string) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', message], { cwd });
  const head8 = (cwd: string) => execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], { cwd, encoding: 'utf-8' }).trim();
  const redCi = (head: string) =>
    writeVerificationArtifact(workspacePath, 'PAN-3965', [{ name: 'test', passed: false, required: true, output: 'CI red', durationMs: 0 }], {
      ranAt: '2026-09-23T00:00:00.000Z', head8: head, via: 'ci',
    });
  let fe: string;

  function polyrepoProject() {
    return {
      ...project({ tests: 'ci' }),
      workspace: { type: 'polyrepo', default_branch: 'main', repos: [{ name: 'fe', path: 'fe' }, { name: 'api', path: 'api' }] },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    // A real polyrepo layout: the wrapper repo with two member repos inside it.
    workspacePath = mkdtempSync(join(tmpdir(), 'pan-4624-verify-poly-'));
    fe = join(workspacePath, 'fe');
    const api = join(workspacePath, 'api');
    execFileSync('git', ['init', '-q'], { cwd: workspacePath });
    commit(workspacePath, 'wrapper');
    for (const dir of [fe, api]) {
      mkdirSync(dir);
      execFileSync('git', ['init', '-q'], { cwd: dir });
      commit(dir, `init ${dir}`);
    }
    mockFindProject.mockReturnValue(polyrepoProject());
    mockResolveProjectFromIssue.mockReturnValue({ projectKey: 'poly', projectPath: workspacePath });
    mockGetProjectSync.mockReturnValue(polyrepoProject());
  });

  afterEach(() => {
    mockResolveProjectFromIssue.mockReturnValue(null);
    mockGetProjectSync.mockReturnValue(null);
    rmSync(workspacePath, { recursive: true, force: true });
  });

  it('fails test on the launch head: the verdict is read for the primary member repo head, not the wrapper head', async () => {
    const memberHead = head8(fe);
    expect(memberHead).not.toBe(head8(workspacePath));
    redCi(memberHead);

    const outcome = await verify();

    expect(outcome).toMatchObject({ outcome: 'failed', failedCheck: 'test' });
    expect(mockRunQualityGates).not.toHaveBeenCalled();
    expect(readVerificationArtifact(workspacePath)?.gates.find((gate) => gate.name === 'test')?.output)
      .toBe(`The CI test job already failed on this head (${memberHead}). Fix it and push a new commit; see .pan/feedback/ for the CI failure details.`);
  });

  it('fails test on a moved head: an agent commit in the member repo is the head whose CI verdict counts', async () => {
    mockGateBody.mockImplementationOnce(() => {
      commit(fe, 'agent fix');
      redCi(head8(fe));
    });

    const outcome = await verify();

    expect(outcome).toMatchObject({ outcome: 'failed', failedCheck: 'test' });
    expect(mockGateBody.mock.calls.map(([name]) => name)).toEqual(['typecheck']);
    expect(readVerificationArtifact(workspacePath)?.gates.find((gate) => gate.name === 'test')?.output)
      .toContain(`(${head8(fe)})`);
  });

  it('passes when only the wrapper head has a red CI result', async () => {
    redCi(head8(workspacePath));

    expect(await verify()).toEqual({ outcome: 'passed' });
  });
});

describe('ciTestGateVerdict (PAN-6178: the newest CI result decides)', () => {
  const base = { stoppedCiRed: false, newestCiTestFailed: false, notRunCount: 0, localFailed: false };

  it('a ci-red stop whose head re-ran green is clear when every local gate ran', () => {
    expect(ciTestGateVerdict({ ...base, stoppedCiRed: true })).toBe('clear');
  });

  it('a ci-red stop whose head re-ran green after skipping gates reruns on the same head', () => {
    expect(ciTestGateVerdict({ ...base, stoppedCiRed: true, notRunCount: 1 })).toBe('rerun');
  });

  it('a ci-red stop whose head is still red stays red', () => {
    expect(ciTestGateVerdict({ ...base, stoppedCiRed: true, newestCiTestFailed: true, notRunCount: 1 })).toBe('red');
  });

  it('without a stop, red CI replaces only a clean local run', () => {
    expect(ciTestGateVerdict({ ...base, newestCiTestFailed: true })).toBe('red');
    expect(ciTestGateVerdict({ ...base, newestCiTestFailed: true, localFailed: true })).toBe('clear');
    expect(ciTestGateVerdict(base)).toBe('clear');
  });
});

describe('ciVerdictHead8 (PAN-4624)', () => {
  const sha = (c: string) => c.repeat(40);
  const root = (repoKey: string, isPolyrepo: boolean) => ({ repoKey, dir: `/w/${repoKey}`, sourceBranch: 'feature/x', targetBranch: 'main', isPolyrepo });

  it('keeps the workspace HEAD for a standalone workspace', () => {
    expect(ciVerdictHead8([root('overdeck', false)], sha('a') as HeadAnchor, 'wsheadxx')).toBe('wsheadxx');
  });

  it('reads the primary member repo sha out of a polyrepo anchor', () => {
    const anchor = `fe@${sha('b')} api@${sha('c')}` as HeadAnchor;
    expect(ciVerdictHead8([root('fe', true), root('api', true)], anchor, 'wrapperx')).toBe('bbbbbbbb');
  });

  it('falls back to the workspace HEAD when a polyrepo has no snapshot', () => {
    expect(ciVerdictHead8([root('fe', true), root('api', true)], undefined, 'wrapperx')).toBe('wrapperx');
  });
});

describe('resolveVerificationTestsMode (review of #3993: a PR-triggered test job, not any workflow)', () => {
  const base = { path: '/p', github_repo: 'o/r' };
  const workflowsIn = (files: Record<string, WorkflowFile[]>) => ({
    readWorkflowFiles: (dir: string) => files[dir] ?? [],
  });
  const at = (content: string, name = 'ci.yml'): WorkflowFile[] => [{ name, content }];

  it('is ci when a workflow runs a test job on pull requests', () => {
    expect(resolveVerificationTestsModeDecision(base, workflowsIn({ '/p/.github/workflows': at(PR_TEST_WORKFLOW) }))).toEqual({
      mode: 'ci',
      reason: '.github/workflows/ci.yml runs test job "test" on pull requests',
    });
  });

  it('finds the test job in a polyrepo member repo', () => {
    const polyrepo = { ...base, workspace: { repos: [{ name: 'fe', path: 'fe' }] } } as Parameters<typeof resolveVerificationTestsMode>[0];
    expect(resolveVerificationTestsModeDecision(polyrepo, workflowsIn({ '/p/fe/.github/workflows': at(PR_TEST_WORKFLOW) }))).toEqual({
      mode: 'ci',
      reason: 'fe/.github/workflows/ci.yml runs test job "test" on pull requests',
    });
  });

  it('is local for release, docs, schedule and dispatch workflows (the lexerra case)', () => {
    const files = workflowsIn({
      '/p/.github/workflows': [
        { name: 'docs.yml', content: DOCS_WORKFLOW },
        { name: 'release.yml', content: RELEASE_WORKFLOW },
        { name: 'nightly.yml', content: SCHEDULED_TEST_WORKFLOW },
      ],
    });
    expect(resolveVerificationTestsModeDecision(base, files)).toEqual({
      mode: 'local',
      reason: 'no GitHub Actions workflow runs a test job (a check named test, tests, test-*, test (…)) on pull requests',
    });
  });

  it('is local when the PR workflow\'s test job has a name the matcher does not recognize', () => {
    const unrecognized = `on: pull_request\njobs:\n  unit-tests:\n    runs-on: ubuntu-latest\n    steps: [{ run: npm test }]\n`;
    expect(resolveVerificationTestsMode(base, workflowsIn({ '/p/.github/workflows': at(unrecognized) }))).toBe('local');
  });

  it('is local with no workflows, no GitHub repo, or no project', () => {
    expect(resolveVerificationTestsModeDecision(base, workflowsIn({}))).toEqual({ mode: 'local', reason: 'no GitHub Actions workflows' });
    expect(resolveVerificationTestsModeDecision({ path: '/p' }, workflowsIn({ '/p/.github/workflows': at(PR_TEST_WORKFLOW) })))
      .toEqual({ mode: 'local', reason: 'no github_repo configured' });
    expect(resolveVerificationTestsModeDecision(null)).toEqual({ mode: 'local', reason: 'project not found' });
  });

  it('an explicit key wins over detection', () => {
    expect(resolveVerificationTestsMode({ ...base, verification: { tests: 'local' } }, workflowsIn({ '/p/.github/workflows': at(PR_TEST_WORKFLOW) }))).toBe('local');
    expect(resolveVerificationTestsModeDecision({ path: '/p', verification: { tests: 'ci' } }, workflowsIn({}))).toEqual({
      mode: 'ci',
      reason: 'verification.tests: ci in projects.yaml',
    });
  });

  it('names dagger.toml in the local reason when no workflow qualifies (PAN-4589)', () => {
    expect(resolveVerificationTestsModeDecision(base, { ...workflowsIn({}), fileExists: (p: string) => p === '/p/dagger.toml' }))
      .toEqual({ mode: 'local', reason: 'no GitHub Actions workflows; dagger.toml present; set verification.tests: ci if Dagger Cloud checks are on' });
  });

  it('leaves the reason unchanged with no dagger.toml (PAN-4589)', () => {
    expect(resolveVerificationTestsModeDecision(base, { ...workflowsIn({}), fileExists: () => false }))
      .toEqual({ mode: 'local', reason: 'no GitHub Actions workflows' });
  });

  it('stays ci with the workflow reason when a qualifying workflow exists alongside dagger.toml (PAN-4589)', () => {
    expect(resolveVerificationTestsModeDecision(
      base,
      { ...workflowsIn({ '/p/.github/workflows': at(PR_TEST_WORKFLOW) }), fileExists: (p: string) => p === '/p/dagger.toml' },
    )).toEqual({
      mode: 'ci',
      reason: '.github/workflows/ci.yml runs test job "test" on pull requests',
    });
  });
});

describe('findPullRequestTestJob', () => {
  it('reads the job name, else the id, on pull_request, pull_request_target, and unfiltered or feature-branch pushes', () => {
    expect(findPullRequestTestJob(PR_TEST_WORKFLOW)).toBe('test');
    expect(findPullRequestTestJob('on: [push]\njobs:\n  build:\n    name: Test (${{ matrix.node }})\n')).toBe('Test (${{ matrix.node }})');
    expect(findPullRequestTestJob('on:\n  pull_request_target:\njobs:\n  tests: {}\n')).toBe('tests');
    expect(findPullRequestTestJob('on:\n  push:\n    branches: ["feature/**"]\njobs:\n  test-shard: {}\n')).toBe('test-shard');
    expect(findPullRequestTestJob('on:\n  push:\n    branches-ignore: [main]\njobs:\n  test: {}\n')).toBe('test');
  });

  it('counts a reusable-workflow test job, whose checks are named "test / <inner>" (review of #4017)', () => {
    expect(findPullRequestTestJob('on: pull_request\njobs:\n  test:\n    uses: ./.github/workflows/tests.yml\n')).toBe('test');
    expect(isCiTestCheckName('test / vitest')).toBe(true);
    expect(isCiTestCheckName('lint / test')).toBe(false);
  });

  it('honors pull_request branch filters against the PR base branch (review of #4017)', () => {
    const releaseOnly = 'on:\n  pull_request:\n    branches: ["release/*"]\njobs:\n  test: {}\n';
    expect(findPullRequestTestJob(releaseOnly)).toBeNull();
    expect(findPullRequestTestJob(releaseOnly, 'release/2026')).toBe('test');
    expect(findPullRequestTestJob('on:\n  pull_request:\n    branches-ignore: [main]\njobs:\n  test: {}\n')).toBeNull();
    expect(findPullRequestTestJob('on:\n  pull_request:\n    branches: [main, develop]\njobs:\n  test: {}\n')).toBe('test');
  });

  it('skips a test job whose if: cannot run on a pull request (review of #4017)', () => {
    const pushOnly = "on: [push, pull_request]\njobs:\n  test:\n    if: github.event_name == 'push'\n";
    const mainOnly = "on: pull_request\njobs:\n  test:\n    if: github.ref == 'refs/heads/main'\n";
    const prAllowed = "on: pull_request\njobs:\n  test:\n    if: github.event_name == 'pull_request' || github.event_name == 'push'\n";
    expect(findPullRequestTestJob(pushOnly)).toBeNull();
    expect(findPullRequestTestJob(mainOnly)).toBeNull();
    expect(findPullRequestTestJob(prAllowed)).toBe('test');
  });

  it('ignores pushes the feature branch never makes, and non-test jobs', () => {
    expect(findPullRequestTestJob('on:\n  push:\n    branches: [main]\njobs:\n  test: {}\n')).toBeNull();
    expect(findPullRequestTestJob('on:\n  push:\n    tags: ["v*"]\njobs:\n  test: {}\n')).toBeNull();
    expect(findPullRequestTestJob('on:\n  push:\n    branches: ["*"]\njobs:\n  test: {}\n')).toBeNull();
    expect(findPullRequestTestJob('on: pull_request\njobs:\n  lint: {}\n  build:\n    name: Clean install + server smoke test\n')).toBeNull();
    expect(findPullRequestTestJob('not: [valid')).toBeNull();
  });
});

describe('selectLocalVerificationGates', () => {
  it('drops only the test gate in ci mode', () => {
    expect(selectLocalVerificationGates(PROJECT_GATES, 'ci')).toEqual({
      gates: { typecheck: PROJECT_GATES.typecheck, lint: PROJECT_GATES.lint },
      deferredToCi: ['test'],
    });
  });

  it('keeps every gate in local mode, and defers nothing when there is no test gate', () => {
    expect(selectLocalVerificationGates(PROJECT_GATES, 'local')).toEqual({ gates: PROJECT_GATES, deferredToCi: [] });
    const noTest = { lint: PROJECT_GATES.lint };
    expect(selectLocalVerificationGates(noTest, 'ci')).toEqual({ gates: noTest, deferredToCi: [] });
  });
});

describe('isCiTestCheckName', () => {
  it('matches the test job and its matrix legs, not every check that says "test"', () => {
    expect(isCiTestCheckName('test')).toBe(true);
    expect(isCiTestCheckName('tests')).toBe(true);
    expect(isCiTestCheckName('test (22)')).toBe(true);
    expect(isCiTestCheckName('test-unit')).toBe(true);
    expect(isCiTestCheckName('test-shard (1/4)')).toBe(true);
    expect(isCiTestCheckName('test-e2e')).toBe(true);
    expect(isCiTestCheckName('Clean install + server smoke test')).toBe(false);
    expect(isCiTestCheckName('lint')).toBe(false);
    expect(isCiTestCheckName('testing-tools')).toBe(false);
    expect(isCiTestCheckName(undefined)).toBe(false);
  });
});

describe('isDaggerCloudTestCheck (PAN-4589)', () => {
  const daggerUrl = 'https://dagger.cloud/dagger/checks/github.com/dagger/dagger@abc?check=x';

  it('matches a Dagger Cloud check path whose segment the single-name matcher accepts', () => {
    expect(isDaggerCloudTestCheck('go-client/test', daggerUrl)).toBe(true);
    expect(isDaggerCloudTestCheck('golang/packages/tests/test', daggerUrl)).toBe(true);
    expect(isDaggerCloudTestCheck('vitest/projects/tests/test', daggerUrl)).toBe(true);
    expect(isDaggerCloudTestCheck('test-split/test-llm', daggerUrl)).toBe(true);
  });

  it('rejects a Dagger Cloud check path with no test segment', () => {
    expect(isDaggerCloudTestCheck('python-client/format', daggerUrl)).toBe(false);
    expect(isDaggerCloudTestCheck('helm/lint', daggerUrl)).toBe(false);
    expect(isDaggerCloudTestCheck('engine-lab/wcprof-report-test', daggerUrl)).toBe(false);
  });

  it('rejects a test-named check whose target URL is not Dagger Cloud', () => {
    expect(isDaggerCloudTestCheck('go-client/test', 'https://buildkite.com/o/p/builds/1')).toBe(false);
    expect(isDaggerCloudTestCheck('go-client/test', undefined)).toBe(false);
    expect(isDaggerCloudTestCheck('go-client/test', 'not a url')).toBe(false);
    expect(isDaggerCloudTestCheck('go-client/test', 'http://dagger.cloud/x')).toBe(false);
    expect(isDaggerCloudTestCheck('go-client/test', 'https://dagger.cloud.evil.example/x')).toBe(false);
  });
});

describe('isCiTestRollupCheck (PAN-4589)', () => {
  it('recognizes a check run by name and a commit status by context', () => {
    expect(isCiTestRollupCheck({ name: 'test (22)' })).toBe(true);
    expect(isCiTestRollupCheck({ name: 'lint' })).toBe(false);
    expect(isCiTestRollupCheck({ context: 'test', targetUrl: 'https://buildkite.com/x' })).toBe(true);
    expect(isCiTestRollupCheck({ context: 'go-client/test', targetUrl: 'https://buildkite.com/x' })).toBe(false);
  });
});
