import { describe, expect, it, vi, type Mock } from 'vitest';

import type { WorkspaceRepoRoot } from '../../project-repos.js';
import type { ProjectConfig } from '../../projects.js';
import type { TrustedManifestResult, TrustedScenario } from '../../xbrief/factory-cases.js';
import type { XBriefDocument } from '../../xbrief/types.js';
import type { AcceptanceReceipt } from '../factory-receipts.js';
import type { EvaluateScenarioInput, EvaluateScenarioResult } from '../factory-runner.js';
import {
  ACCEPTANCE_RUN_BUDGET_MS,
  resolveAcceptanceConfig,
  runAcceptanceAfterVerification,
  runAcceptanceEvaluations,
  type AcceptanceVerificationDeps,
} from '../factory-verification.js';
import type { VerificationRunnerOutcome } from '../verification-types.js';

const WORKSPACE = '/work/feature-pan-1';
const HEAD = 'f'.repeat(40);
const BASE = 'b'.repeat(40);

function scenario(id: string): TrustedScenario {
  return {
    id,
    title: id,
    version: '1',
    expected: 'expected',
    owner: 'qa',
    criticality: 'high',
    environment: 'local',
    runner: { path: `acceptance/${id}.mjs` },
  };
}

const MANIFEST: TrustedManifestResult = {
  status: 'loaded',
  baseRef: 'origin/main',
  baseCommit: BASE,
  manifest: {
    version: 1,
    entries: [
      { scenario: scenario('alpha'), digest: 'sha256:alpha' },
      { scenario: scenario('beta'), digest: 'sha256:beta' },
    ],
  },
};

function ac(id: string, scenarioId?: string, digest?: string) {
  return {
    id,
    title: id,
    status: 'pending',
    metadata: {
      kind: 'acceptance_criterion',
      ...(scenarioId ? { scenario: scenarioId } : {}),
      ...(digest ? { scenarioDigest: digest } : {}),
    },
  };
}

function plan(withRefs = true): XBriefDocument {
  return {
    plan: {
      items: [
        {
          id: 'intake',
          title: 'intake',
          status: 'pending',
          items: withRefs
            ? [ac('intake.ac1', 'alpha', 'sha256:alpha'), ac('intake.ac2'), ac('intake.ac3', 'gamma')]
            : [ac('intake.ac1')],
        },
        { id: 'ui', title: 'ui', status: 'pending', items: withRefs ? [ac('ui.ac1', 'beta', 'sha256:beta')] : [] },
      ],
    },
  } as unknown as XBriefDocument;
}

function project(acceptance?: { enabled?: boolean; timeout_seconds?: number }): ProjectConfig {
  return { name: 'proj', path: WORKSPACE, ...(acceptance ? { verification: { acceptance } } : {}) } as ProjectConfig;
}

function root(overrides: Partial<WorkspaceRepoRoot> = {}): WorkspaceRepoRoot {
  return { repoKey: 'proj', dir: WORKSPACE, sourceBranch: 'feature/pan-1', targetBranch: 'main', isPolyrepo: false, ...overrides };
}

function recordedResult(input: EvaluateScenarioInput, outcome: AcceptanceReceipt['outcome']): EvaluateScenarioResult {
  return {
    status: 'recorded',
    receipt: {
      evaluationId: `eval-${input.criterion.subItemId}`,
      outcome,
      ...(outcome === 'unknown' ? { reason: 'not-pinned' } : {}),
    } as AcceptanceReceipt,
  };
}

type MockDeps = { [K in keyof AcceptanceVerificationDeps]: Mock<AcceptanceVerificationDeps[K]> };

function harness(overrides: Partial<MockDeps> & { config?: ProjectConfig } = {}): MockDeps {
  const { config = project({ enabled: true }), ...depOverrides } = overrides;
  const deps: MockDeps = {
    resolveProject: vi.fn(() => ({ projectKey: 'proj', project: config })),
    readPlan: vi.fn(async () => plan()),
    repoRoots: vi.fn(() => [root()]),
    planHome: vi.fn(() => WORKSPACE),
    git: vi.fn(async () => `${HEAD}\n`),
    loadManifest: vi.fn(async () => MANIFEST),
    evaluate: vi.fn(async (input: EvaluateScenarioInput) => recordedResult(input, 'pass')),
    sweep: vi.fn(async () => 0),
    now: vi.fn(() => 0),
    log: vi.fn(),
    ...depOverrides,
  };
  return deps;
}

const ARGS = { issueId: 'PAN-1', workspacePath: WORKSPACE, isRemote: false, logPrefix: 'verify' };

describe('resolveAcceptanceConfig', () => {
  it('defaults to off and 300 s, and clamps the timeout to 10–1800 s', () => {
    expect(resolveAcceptanceConfig(null)).toEqual({ enabled: false, timeoutMs: 300_000 });
    expect(resolveAcceptanceConfig(project({ enabled: true }))).toEqual({ enabled: true, timeoutMs: 300_000 });
    expect(resolveAcceptanceConfig(project({ enabled: true, timeout_seconds: 5 })).timeoutMs).toBe(10_000);
    expect(resolveAcceptanceConfig(project({ enabled: true, timeout_seconds: 5000 })).timeoutMs).toBe(1_800_000);
    expect(resolveAcceptanceConfig(project({ timeout_seconds: 60 }))).toEqual({ enabled: false, timeoutMs: 60_000 });
  });
});

describe('runAcceptanceEvaluations', () => {
  it('returns disabled without reading the plan, running git, loading the manifest or evaluating', async () => {
    for (const config of [project(), project({ enabled: false }), project({ timeout_seconds: 30 })]) {
      const deps = harness({ config });
      expect(await runAcceptanceEvaluations(ARGS, deps)).toEqual({ status: 'disabled' });
      expect(deps.readPlan).not.toHaveBeenCalled();
      expect(deps.git).not.toHaveBeenCalled();
      expect(deps.loadManifest).not.toHaveBeenCalled();
      expect(deps.evaluate).not.toHaveBeenCalled();
      expect(deps.sweep).not.toHaveBeenCalled();
    }
    const unknownProject = harness({ resolveProject: vi.fn(() => null) });
    expect(await runAcceptanceEvaluations(ARGS, unknownProject)).toEqual({ status: 'disabled' });
    expect(unknownProject.readPlan).not.toHaveBeenCalled();
  });

  it('skips remote workspaces, missing plans, plans without references and unsupported layouts', async () => {
    const remote = harness();
    expect(await runAcceptanceEvaluations({ ...ARGS, isRemote: true }, remote)).toEqual({ status: 'remote-unsupported' });
    expect(remote.readPlan).not.toHaveBeenCalled();
    expect(remote.log).toHaveBeenCalledWith('[verify] acceptance skipped: remote workspaces are not supported');

    const noPlan = harness({ readPlan: vi.fn(async () => null) });
    expect(await runAcceptanceEvaluations(ARGS, noPlan)).toEqual({ status: 'no-plan' });

    const noRefs = harness({ readPlan: vi.fn(async () => plan(false)) });
    expect(await runAcceptanceEvaluations(ARGS, noRefs)).toEqual({ status: 'no-scenarios' });
    expect(noRefs.evaluate).not.toHaveBeenCalled();

    const separatePlanHome = harness({ planHome: vi.fn(() => '/work/plan-home') });
    expect(await runAcceptanceEvaluations(ARGS, separatePlanHome)).toEqual({ status: 'unsupported-layout' });
    expect(separatePlanHome.evaluate).not.toHaveBeenCalled();
    expect(separatePlanHome.git).not.toHaveBeenCalled();

    const polyrepo = harness({ repoRoots: vi.fn(() => [root({ isPolyrepo: true }), root({ repoKey: 'api', dir: '/work/api' })]) });
    expect(await runAcceptanceEvaluations(ARGS, polyrepo)).toEqual({ status: 'unsupported-layout' });
    expect(polyrepo.evaluate).not.toHaveBeenCalled();
  });

  it('evaluates every reference in document order at HEAD, marking an unpinned one not-pinned', async () => {
    const deps = harness({ config: project({ enabled: true, timeout_seconds: 5 }) });
    const summary = await runAcceptanceEvaluations(ARGS, deps);

    expect(deps.git).toHaveBeenCalledWith(WORKSPACE, ['rev-parse', 'HEAD']);
    expect(deps.sweep).toHaveBeenCalledTimes(1);
    expect(deps.loadManifest).toHaveBeenCalledWith(WORKSPACE);
    const calls = deps.evaluate.mock.calls.map(([input]) => input);
    expect(calls.map((c) => c.criterion.subItemId)).toEqual(['intake.ac1', 'intake.ac3', 'ui.ac1']);
    for (const call of calls) {
      expect(call).toMatchObject({
        projectKey: 'proj',
        issueId: 'PAN-1',
        repoKey: 'proj',
        repoRoot: WORKSPACE,
        commit: HEAD,
        timeoutMs: 10_000,
        deadline: ACCEPTANCE_RUN_BUDGET_MS,
      });
      expect(call.forceUnknown).toBeUndefined();
    }
    expect(calls[0].resolution).toMatchObject({ status: 'pinned', digest: 'sha256:alpha', baseCommit: BASE });
    expect(calls[1]).toMatchObject({ scenarioId: 'gamma', scenarioDigest: '', resolution: { status: 'unknown', reason: 'not-pinned' } });
    expect(calls[2].resolution).toMatchObject({ status: 'pinned', digest: 'sha256:beta' });

    expect(summary).toEqual({
      status: 'evaluated',
      commit: HEAD,
      results: [
        { criterion: { itemId: 'intake', subItemId: 'intake.ac1' }, outcome: 'pass', evaluationId: 'eval-intake.ac1' },
        { criterion: { itemId: 'intake', subItemId: 'intake.ac3' }, outcome: 'pass', evaluationId: 'eval-intake.ac3' },
        { criterion: { itemId: 'ui', subItemId: 'ui.ac1' }, outcome: 'pass', evaluationId: 'eval-ui.ac1' },
      ],
    });
    expect(deps.log).toHaveBeenCalledWith('[verify] acceptance intake/intake.ac1 pass (-) eval-intake.ac1');
  });

  it('passes the default and clamped maximum timeouts', async () => {
    const defaults = harness();
    await runAcceptanceEvaluations(ARGS, defaults);
    expect(defaults.evaluate.mock.calls[0][0].timeoutMs).toBe(300_000);

    const long = harness({ config: project({ enabled: true, timeout_seconds: 5000 }) });
    await runAcceptanceEvaluations(ARGS, long);
    expect(long.evaluate.mock.calls[0][0].timeoutMs).toBe(1_800_000);
  });

  it('records budget-exhausted for criteria after the run budget is spent', async () => {
    let clock = 0;
    const deps = harness({
      now: vi.fn(() => clock),
      evaluate: vi.fn(async (input: EvaluateScenarioInput) => {
        clock += ACCEPTANCE_RUN_BUDGET_MS + 1;
        return recordedResult(input, 'pass');
      }),
    });
    await runAcceptanceEvaluations(ARGS, deps);

    const calls = deps.evaluate.mock.calls.map(([input]) => input);
    expect(calls).toHaveLength(3);
    expect(calls[0].forceUnknown).toBeUndefined();
    expect(calls[1].forceUnknown?.reason).toBe('budget-exhausted');
    expect(calls[2].forceUnknown?.reason).toBe('budget-exhausted');
  });

  it('resolves with an error summary when evaluate rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const deps = harness({ evaluate: vi.fn(async () => Promise.reject(new Error('boom'))) });
      await expect(runAcceptanceEvaluations(ARGS, deps)).resolves.toEqual({ status: 'error', message: 'boom' });
    } finally {
      warn.mockRestore();
    }
  });
});

describe('runAcceptanceAfterVerification', () => {
  const request = { issueId: 'PAN-1', workspacePath: WORKSPACE, workspaceInfo: { isRemote: false }, logPrefix: 'verify' };

  it.each<VerificationRunnerOutcome>([
    { outcome: 'failed', failedCheck: 'test', cycleCount: 1, maxCycles: 3 },
    { outcome: 'deferred', reason: 'superseded' },
    { outcome: 'skipped', reason: 'merged' },
    { outcome: 'error', message: 'boom' },
  ])('makes no evaluation calls for outcome $outcome', async (outcome) => {
    const deps = harness();
    await runAcceptanceAfterVerification(outcome, request, deps);
    expect(deps.resolveProject).not.toHaveBeenCalled();
    expect(deps.evaluate).not.toHaveBeenCalled();
  });

  it('runs the evaluations once for passed and resolves even when evaluate rejects', async () => {
    const deps = harness();
    await runAcceptanceAfterVerification({ outcome: 'passed' }, request, deps);
    expect(deps.resolveProject).toHaveBeenCalledTimes(1);
    expect(deps.evaluate).toHaveBeenCalledTimes(3);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const failing = harness({ evaluate: vi.fn(async () => Promise.reject(new Error('boom'))) });
      await expect(runAcceptanceAfterVerification({ outcome: 'passed' }, request, failing)).resolves.toBeUndefined();
      expect(failing.evaluate).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
