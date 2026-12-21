/**
 * PAN-6944 verify-per-member: an issue that spans registered projects runs
 * each member's own checks in its own worktree against its own head, and
 * publishes one verdict: one failed run artifact (one cycle), one feedback
 * file whose failure lines name the member and head, and per-member results in
 * the merge set and the journal.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileAsync = promisify(execFile);

type Config = {
  name: string;
  path: string;
  verification?: { tests?: 'ci' | 'local' };
  quality_gates?: Record<string, { command: string; required?: boolean }>;
};

const state = vi.hoisted(() => ({
  registry: {} as Record<string, Config>,
  roots: [] as Array<Record<string, unknown>>,
  mergeSet: null as null | { issueId: string; repos: Array<{ repoKey: string; repoVerification: string }> },
  feedback: [] as Array<{ markdownBody: string; summary: string }>,
}));

vi.mock('../../src/lib/projects.js', () => ({
  findProjectByPath: () => state.registry.service ?? null,
  resolveProjectFromIssueSync: () => null,
  getProjectSync: (key: string) => state.registry[key] ?? null,
}));

vi.mock('../../src/lib/workspace-manager/issue-members.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/workspace-manager/issue-members.js')>();
  return {
    ...actual,
    requireMemberConfig: (key: string) => {
      const config = state.registry[key];
      if (!config) throw new Error(`member ${key} is not a registered project`);
      return config;
    },
  };
});

vi.mock('../../src/lib/project-repos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/project-repos.js')>();
  return { ...actual, resolveWorkspaceRepoRoots: () => state.roots };
});

vi.mock('../../src/lib/git/trusted-git-env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/git/trusted-git-env.js')>();
  return {
    ...actual,
    workspaceRootGitEnv: (_issueId: string, root: { dir: string }) => actual.trustedGitEnv(root.dir, root.dir),
    workspacePathGitEnv: (_issueId: string, dir: string) => actual.trustedGitEnv(dir, dir),
  };
});

vi.mock('../../src/lib/merge-set.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/merge-set.js')>();
  return {
    ...actual,
    ensureMergeSetForIssue: () => state.mergeSet,
    upsertMergeSet: (set: typeof state.mergeSet) => { state.mergeSet = set; },
  };
});

vi.mock('../../src/lib/cloister/feedback-writer.js', () => ({
  writeFeedbackFile: vi.fn(async (opts: { markdownBody: string; summary: string }) => {
    state.feedback.push(opts);
    return { success: true, filePath: '/feedback/verification.md' };
  }),
}));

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
vi.mock('../../src/lib/projects/launch-env.js', () => ({ projectLaunchEnv: vi.fn(async () => ({})) }));
vi.mock('../../src/lib/cloister/pr-facts.js', () => ({ getPrFacts: vi.fn(async () => ({ merged: false })) }));
vi.mock('../../src/lib/cloister/feedback-target.js', () => ({
  resolveIssueFeedbackTarget: vi.fn(async () => ({ reason: 'no agent in this test' })),
  surfaceIssueFeedbackNeedsYou: vi.fn(async () => undefined),
}));
vi.mock('../../src/lib/agents.js', () => ({
  getAgentState: vi.fn(() => null),
  messageAgent: vi.fn(async () => ({ delivered: false })),
  clearAgentPaused: vi.fn(),
  setAgentPaused: vi.fn(),
  stopAgent: vi.fn(),
}));
vi.mock('../../src/lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn() }));
vi.mock('../../src/lib/cloister/verification-check-run.js', () => ({
  VERIFICATION_CHECK_RUN_NAME: 'overdeck/verification',
  postVerificationCheckRun: vi.fn(async () => null),
}));
vi.mock('../../src/lib/telemetry/pipeline.js', () => ({ capturePipelineStageForIssue: vi.fn() }));
vi.mock('../../src/lib/cloister/verification-worker-supervisor.js', () => ({
  isVerificationWorkerActive: vi.fn(() => false),
  markVerificationWorkerAdmissionPhase: vi.fn(),
  runSupervisedVerification: vi.fn(),
}));
vi.mock('../../src/lib/workspace/stack-restore.js', () => ({ restoreReclaimedStack: vi.fn(async () => undefined) }));
vi.mock('../../src/lib/cloister/plan-integrity-run.js', () => ({
  evaluatePlanIntegrityGate: vi.fn(async () => ({ failed: false, evidence: '' })),
}));
vi.mock('../../src/lib/xbrief/acceptance-criteria.js', () => ({ getXBriefACStatus: vi.fn(() => null) }));

const { runVerificationForIssueInProcess } = await import('../../src/lib/cloister/verification-runner.js');
const { writeVerificationArtifact } = await import('../../src/lib/cloister/verification-artifact.js');
const { readVerificationCycleState } = await import('../../src/lib/cloister/verification-cycles.js');
const { pipelineJournalPath } = await import('../../src/lib/cloister/pipeline-journal.js');

const issueId = 'SVC-42';
let base: string;
let home: string;
let serviceDir: string;
let deployDir: string;
let markers: string;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  return (await execFileAsync('git', args, { cwd, encoding: 'utf8', env })).stdout.trim();
}

/** A repo on `feature/svc-42` with one implementation commit over `origin/main`. */
async function makeRepo(dir: string, file: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  await git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'base\n');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-q', '-m', 'base');
  await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  await git(dir, 'checkout', '-q', '-b', 'feature/svc-42');
  writeFileSync(join(dir, file), 'change\n');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-q', '-m', 'change');
  return git(dir, 'rev-parse', 'HEAD');
}

const memberRoot = (repoKey: string, dir: string) => ({
  repoKey, dir, sourceBranch: 'feature/svc-42', targetBranch: 'main', isPolyrepo: false, layout: 'members',
});

/** A gate that records the directory it ran in, then exits with `code`. */
const markerGate = (name: string, code = 0) => ({ command: `sh -c 'pwd > ${join(markers, name)}; exit ${code}'` });

function run() {
  return runVerificationForIssueInProcess(issueId, home, { isRemote: false }, 'test', {
    syncTargetBranch: false,
    skipPlanChecklist: true,
  });
}

function failedRunArtifacts(): string[] {
  const dir = join(home, '.overdeck', 'verification');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => {
    const artifact = JSON.parse(readFileSync(join(dir, name), 'utf-8')) as { outcome: string; via?: string };
    return artifact.outcome === 'failed' && artifact.via !== 'ci';
  });
}

function journal(): Array<{ type: string; data?: Record<string, unknown> }> {
  const path = pipelineJournalPath(home);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
}

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'member-verification-')));
  home = join(base, 'projects', 'service', 'workspaces', 'feature-svc-42');
  serviceDir = home;
  deployDir = join(base, 'projects', 'service', 'workspaces', '.members', 'deploy', 'feature-svc-42');
  markers = join(base, 'markers');
  mkdirSync(markers, { recursive: true });
  state.registry = {
    service: {
      name: 'service',
      path: join(base, 'projects', 'service'),
      verification: { tests: 'local' },
      quality_gates: { test: markerGate('service-test') },
    },
    deploy: {
      name: 'deploy',
      path: join(base, 'projects', 'deploy'),
      verification: { tests: 'ci' },
      quality_gates: { lint: markerGate('deploy-lint'), test: markerGate('deploy-test') },
    },
  };
  state.roots = [memberRoot('service', serviceDir), memberRoot('deploy', deployDir)];
  state.mergeSet = {
    issueId,
    repos: [
      { repoKey: 'service', repoVerification: 'pending' },
      { repoKey: 'deploy', repoVerification: 'pending' },
    ],
  };
  state.feedback = [];
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('member verification (PAN-6944)', () => {
  it('two check configurations and one red CI', async () => {
    await makeRepo(serviceDir, 'service.ts');
    const deployHead = await makeRepo(deployDir, 'deploy.yaml');
    // deploy's CI test job is red on its own head; service has no CI record.
    writeVerificationArtifact(home, issueId, [{ name: 'test', passed: false, required: true, output: 'red', durationMs: 0 }], {
      ranAt: '2026-12-20T00:00:00.000Z', head8: deployHead.slice(0, 8), via: 'ci', updateLatest: false,
    });

    const outcome = await run();

    expect(outcome).toMatchObject({ outcome: 'failed', cycleCount: 1 });
    // Each member ran its own commands in its own worktree; deploy's test gate is its CI job.
    expect(readFileSync(join(markers, 'service-test'), 'utf-8').trim()).toBe(serviceDir);
    expect(readFileSync(join(markers, 'deploy-lint'), 'utf-8').trim()).toBe(deployDir);
    expect(existsSync(join(markers, 'deploy-test'))).toBe(false);

    expect(state.feedback).toHaveLength(1);
    const lines = state.feedback[0]!.markdownBody.split('\n');
    expect(lines).toContain(`deploy@${deployHead.slice(0, 8)}:test — The CI test job of deploy already failed on ${deployHead.slice(0, 8)}. Fix it and push a new commit to deploy.`);
    expect(lines.filter((line) => line.startsWith('service@'))).toEqual([]);

    expect(state.mergeSet!.repos).toEqual([
      { repoKey: 'service', repoVerification: 'passed' },
      { repoKey: 'deploy', repoVerification: 'failed' },
    ]);
    const failed = journal().find((entry) => entry.type === 'verification.failed');
    expect(failed?.data?.members).toEqual([
      expect.objectContaining({ project: 'service', passed: true, checks: [{ check: 'test', passed: true }] }),
      expect.objectContaining({ project: 'deploy', head: deployHead, passed: false, checks: [{ check: 'lint', passed: true }, { check: 'test', passed: false }] }),
    ]);
  }, 60_000);

  it('missing root cannot pass', async () => {
    await makeRepo(serviceDir, 'service.ts');

    const outcome = await run();

    expect(outcome).toMatchObject({ outcome: 'failed' });
    expect(existsSync(join(markers, 'service-test'))).toBe(false);
    expect(journal().some((entry) => entry.type === 'verification.passed')).toBe(false);
    expect(state.mergeSet!.repos).toEqual([
      { repoKey: 'service', repoVerification: 'pending' },
      { repoKey: 'deploy', repoVerification: 'failed' },
    ]);
    expect(state.feedback).toHaveLength(1);
    expect(state.feedback[0]!.markdownBody.split('\n')).toContain(
      `deploy@unknown:member-root — The worktree of member deploy is missing or unreadable at ${deployDir}`,
    );
  }, 60_000);

  it('one run over two members counts one cycle', async () => {
    const serviceHead = await makeRepo(serviceDir, 'service.ts');
    await makeRepo(deployDir, 'deploy.yaml');
    state.registry.service!.quality_gates = { test: markerGate('service-test', 1) };
    state.registry.deploy!.quality_gates = { lint: markerGate('deploy-lint', 1) };

    const outcome = await run();

    expect(outcome).toMatchObject({ outcome: 'failed', cycleCount: 1 });
    expect(failedRunArtifacts()).toHaveLength(1);
    expect(readVerificationCycleState(home, serviceHead.slice(0, 8)).cycleCount).toBe(1);
    expect(state.feedback).toHaveLength(1);
    const lines = state.feedback[0]!.markdownBody.split('\n');
    expect(lines.filter((line) => /^(service|deploy)@[0-9a-f]{8}:/.test(line))).toHaveLength(2);
  }, 60_000);
});
