import { describe, expect, it, vi } from 'vitest';

import type { ProjectConfig } from '../../projects.js';
import type { TrustedScenario } from '../../xbrief/factory-cases.js';
import {
  assessRequiredEvidence,
  decideAcceptanceMerge,
  formatEvidenceRefusal,
  resolveAcceptanceMergeMode,
  type EvidenceHead,
  type EvidencePolicy,
  type RequiredCriterion,
  type ResolvedMergeMode,
} from '../factory-proof.js';
import { writeReceipt, type AcceptanceReceipt } from '../factory-receipts.js';
import {
  acceptanceMergeRefusal,
  loadEvidencePolicy,
  readAcceptanceMergeDecision,
  type AcceptanceMergeDeps,
} from '../factory-proof-load.js';
import type { WorkspaceRepoRoot } from '../../project-repos.js';

vi.mock('../factory-receipts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../factory-receipts.js')>();
  return { ...actual, writeReceipt: vi.fn(actual.writeReceipt) };
});

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const OLD = 'c'.repeat(40);
const DIGEST = `sha256:${'d'.repeat(64)}`;

const scenario: TrustedScenario = {
  id: 'login-retry',
  title: 'Login retries',
  version: '1',
  expected: 'the retry succeeds',
  owner: 'qa',
  criticality: 'high',
  environment: 'node',
  runner: { path: 'scenarios/login-retry.mjs' },
};

function criterion(subItemId = 'item-1.ac1', itemId = 'item-1'): RequiredCriterion {
  return {
    itemId,
    subItemId,
    scenarioId: scenario.id,
    resolution: { status: 'pinned', scenario, digest: DIGEST, baseCommit: OLD },
  };
}

function policy(required: RequiredCriterion[] = [criterion()]): EvidencePolicy {
  return { status: 'loaded', projectKey: 'overdeck', issueId: 'PAN-1', required };
}

let sequence = 0;
function receipt(overrides: Partial<AcceptanceReceipt> = {}): AcceptanceReceipt {
  sequence += 1;
  return {
    version: 1,
    evaluationId: `ev-${sequence}`,
    projectKey: 'overdeck',
    issueId: 'PAN-1',
    criterion: { itemId: 'item-1', subItemId: 'item-1.ac1' },
    scenarioId: scenario.id,
    scenarioDigest: DIGEST,
    environment: 'node',
    scenario,
    commit: A,
    repoKey: 'overdeck',
    baseCommit: OLD,
    outcome: 'pass',
    observations: [],
    fixtures: null,
    evaluator: { kind: 'process', interpreter: 'node', runnerPath: null, runnerBlob: null, timeoutMs: 1000, exitCode: 0, durationMs: 5 },
    startedAt: '2026-12-14T00:00:00.000Z',
    finishedAt: '2026-12-14T00:00:01.000Z',
    evidence: { uri: 'overdeck-evidence://x', files: [], dropped: [] },
    ...overrides,
  };
}

const head = (sha: string | null): EvidenceHead[] => [{ repoKey: null, sha }];
const enforce: ResolvedMergeMode = { mode: 'enforce', evaluationEnabled: true };
const observe: ResolvedMergeMode = { mode: 'observe', evaluationEnabled: true };

function project(acceptance?: Record<string, unknown>): ProjectConfig {
  return {
    name: 'overdeck',
    path: '/repo',
    ...(acceptance ? { verification: { acceptance } } : {}),
  } as ProjectConfig;
}

describe('proof applies the configured behavior', () => {
  it('a pass at commit A cannot authorize head B: stale green is refused under enforce', () => {
    const pass = receipt({ commit: A });
    const assessment = assessRequiredEvidence(policy(), head(B), [pass]);
    expect(assessment.status).toBe('unsatisfied');
    expect(assessment.criteria[0]).toMatchObject({ status: 'stale', reason: 'other-head', evaluationId: pass.evaluationId, commit: A });
    expect(assessment.criteria[0]?.detail).toBe(`newest receipt ${pass.evaluationId} is at ${A.slice(0, 12)}`);
    expect(decideAcceptanceMerge(enforce, assessment, head(B)).ok).toBe(false);
  });

  it('a pass at the reviewed head with the trusted digest and environment satisfies', () => {
    const assessment = assessRequiredEvidence(policy(), head(A), [receipt({ commit: A })]);
    expect(assessment).toMatchObject({ status: 'satisfied', blockers: [] });
    expect(decideAcceptanceMerge(enforce, assessment, head(A))).toEqual({ mode: 'enforce', ok: true, assessment });
  });

  it('a pass at the head for an older scenario version or another environment is stale', () => {
    const olderDigest = receipt({ scenarioDigest: `sha256:${'e'.repeat(64)}` });
    const otherEnv = receipt({ environment: 'browser' });
    for (const r of [olderDigest, otherEnv]) {
      const assessment = assessRequiredEvidence(policy(), head(A), [r]);
      expect(assessment.criteria[0]).toMatchObject({ status: 'stale', reason: 'other-scenario-version' });
    }
  });

  it('no receipt at all is missing', () => {
    const assessment = assessRequiredEvidence(policy(), head(A), []);
    expect(assessment.criteria[0]).toMatchObject({ status: 'missing', reason: 'no-receipt' });
  });

  it('observe reports an unsatisfied assessment without refusing; enforce refuses with the same reason', () => {
    const assessment = assessRequiredEvidence(policy(), head(B), []);
    const observed = decideAcceptanceMerge(observe, assessment, head(B));
    const enforced = decideAcceptanceMerge(enforce, assessment, head(B));
    const reason = `acceptance evidence is unsatisfied at ${B.slice(0, 12)}: item-1/item-1.ac1 missing (no-receipt)`;
    expect(observed).toMatchObject({ mode: 'observe', ok: true, reason });
    expect(enforced).toMatchObject({ mode: 'enforce', ok: false, reason });
    expect(formatEvidenceRefusal(enforce, assessment, head(B))).toBe(reason);
  });

  it('on retry the newest receipt at the same key wins in either order', () => {
    const older = { finishedAt: '2026-12-14T00:00:01.000Z' };
    const newer = { finishedAt: '2026-12-14T00:05:00.000Z' };
    const failThenPass = [receipt({ outcome: 'fail', reason: 'assertion-failed', ...older }), receipt({ outcome: 'pass', ...newer })];
    expect(assessRequiredEvidence(policy(), head(A), failThenPass).criteria[0]?.status).toBe('passed');
    // Order in the list does not matter, only finishedAt.
    expect(assessRequiredEvidence(policy(), head(A), [...failThenPass].reverse()).criteria[0]?.status).toBe('passed');
    const passThenFail = [receipt({ outcome: 'pass', ...older }), receipt({ outcome: 'fail', reason: 'timeout', ...newer })];
    expect(assessRequiredEvidence(policy(), head(A), passThenFail).criteria[0]).toMatchObject({ status: 'failed', reason: 'timeout' });
    const failNoReason = [receipt({ outcome: 'fail', ...newer })];
    expect(assessRequiredEvidence(policy(), head(A), failNoReason).criteria[0]).toMatchObject({ status: 'failed', reason: 'assertion-failed' });
  });

  it('an unknown evaluator outcome is unknown with its reason', () => {
    const r = receipt({ outcome: 'unknown', reason: 'evaluator-unavailable', detail: 'spawn failed' });
    const assessment = assessRequiredEvidence(policy(), head(A), [r]);
    expect(assessment.criteria[0]).toMatchObject({ status: 'unknown', reason: 'evaluator-unavailable', detail: 'spawn failed' });
    expect(decideAcceptanceMerge(enforce, assessment, head(A)).reason).toBe(
      `acceptance evidence is unsatisfied at ${A.slice(0, 12)}: item-1/item-1.ac1 unknown (evaluator-unavailable)`,
    );
  });

  it('an unknown scenario resolution is unknown even when a pass exists', () => {
    const changed: RequiredCriterion = {
      ...criterion(),
      resolution: { status: 'unknown', scenarioId: scenario.id, reason: 'changed', detail: 'pinned x differs from current y' },
    };
    const assessment = assessRequiredEvidence(policy([changed]), head(A), [receipt()]);
    expect(assessment.criteria[0]).toMatchObject({ status: 'unknown', reason: 'scenario-changed', detail: 'pinned x differs from current y' });
    const notPinned: RequiredCriterion = {
      ...criterion(),
      resolution: { status: 'unknown', scenarioId: scenario.id, reason: 'not-pinned', detail: 'no scenarioDigest' },
    };
    expect(assessRequiredEvidence(policy([notPinned]), head(A), [receipt()]).criteria[0]).toMatchObject({
      status: 'unknown',
      reason: 'scenario-not-pinned',
    });
  });

  it('a mixed batch counts only receipts of the policy project and issue', () => {
    const receipts = [
      receipt({ issueId: 'PAN-2' }),
      receipt({ projectKey: 'other' }),
      receipt({ projectKey: 'other', issueId: 'PAN-2' }),
    ];
    expect(assessRequiredEvidence(policy(), head(A), receipts).criteria[0]?.status).toBe('missing');
    // Issue IDs compare upper-cased.
    expect(assessRequiredEvidence(policy(), head(A), [...receipts, receipt({ issueId: 'pan-1' })]).criteria[0]?.status).toBe('passed');
  });

  it('partial multi-repo success: a pass at api@A and a pass at web@OLD with heads api@A, web@B', () => {
    const heads: EvidenceHead[] = [
      { repoKey: 'api', sha: A },
      { repoKey: 'web', sha: B },
    ];
    const required = [criterion('item-1.ac1'), criterion('item-1.ac2')];
    const receipts = [
      receipt({ repoKey: 'api', commit: A }),
      receipt({ repoKey: 'web', commit: OLD, criterion: { itemId: 'item-1', subItemId: 'item-1.ac2' } }),
      // A pass at A recorded for repo web does not match head api@A for this criterion's repo binding.
      receipt({ repoKey: 'web', commit: A, criterion: { itemId: 'item-1', subItemId: 'item-1.ac2' }, finishedAt: '2026-12-13T00:00:00.000Z' }),
    ];
    const assessment = assessRequiredEvidence(policy(required), heads, receipts);
    expect(assessment.status).toBe('unsatisfied');
    expect(assessment.criteria.map((c) => c.status)).toEqual(['passed', 'stale']);
    expect(assessment.blockers).toHaveLength(1);
    expect(formatEvidenceRefusal(enforce, assessment, heads)).toBe(
      `acceptance evidence is unsatisfied at api@${A.slice(0, 12)}, web@${B.slice(0, 12)}: item-1/item-1.ac2 stale (other-head)`,
    );
  });

  it('an empty required set is satisfied; an unknown head or unavailable policy is unavailable', () => {
    expect(assessRequiredEvidence(policy([]), head(null), []).status).toBe('satisfied');
    const noHead = assessRequiredEvidence(policy(), head(null), [receipt()]);
    expect(noHead).toMatchObject({ status: 'unavailable', reason: 'no-head' });
    expect(decideAcceptanceMerge(enforce, noHead, head(null)).reason).toBe(
      'acceptance evidence is unavailable at no head: no-head (the reviewed head is not known)',
    );
    const unavailable = assessRequiredEvidence(
      { status: 'unavailable', reason: 'no-workspace', detail: 'workspace is missing' },
      head(A),
      [receipt()],
    );
    expect(unavailable).toEqual({ status: 'unavailable', criteria: [], blockers: [], reason: 'no-workspace', detail: 'workspace is missing' });
    expect(decideAcceptanceMerge(observe, unavailable, head(A)).ok).toBe(true);
    expect(decideAcceptanceMerge(enforce, unavailable, head(A)).ok).toBe(false);
  });

  it('a refusal shows at most five blockers, then the count of the rest', () => {
    const required = Array.from({ length: 7 }, (_, i) => criterion(`item-1.ac${i + 1}`));
    const assessment = assessRequiredEvidence(policy(required), head(A), []);
    const text = formatEvidenceRefusal(enforce, assessment, head(A));
    expect(text).toBe(
      `acceptance evidence is unsatisfied at ${A.slice(0, 12)}: ` +
        [1, 2, 3, 4, 5].map((i) => `item-1/item-1.ac${i} missing (no-receipt)`).join('; ') +
        '; and 2 more',
    );
  });

  it('resolves the mode table, leaving unchanged projects disabled', () => {
    expect(resolveAcceptanceMergeMode(null)).toEqual({ mode: 'disabled', evaluationEnabled: false });
    expect(resolveAcceptanceMergeMode(project())).toEqual({ mode: 'disabled', evaluationEnabled: false });
    expect(resolveAcceptanceMergeMode(project({}))).toEqual({ mode: 'disabled', evaluationEnabled: false });
    expect(resolveAcceptanceMergeMode(project({ enabled: false }))).toEqual({ mode: 'disabled', evaluationEnabled: false });
    expect(resolveAcceptanceMergeMode(project({ enabled: true }))).toEqual({ mode: 'observe', evaluationEnabled: true });
    expect(resolveAcceptanceMergeMode(project({ enabled: true, merge: 'observe' }))).toEqual({ mode: 'observe', evaluationEnabled: true });
    expect(resolveAcceptanceMergeMode(project({ enabled: false, merge: 'observe' }))).toEqual({ mode: 'observe', evaluationEnabled: false });
    expect(resolveAcceptanceMergeMode(project({ enabled: true, merge: 'enforce' }))).toEqual({ mode: 'enforce', evaluationEnabled: true });
    expect(resolveAcceptanceMergeMode(project({ merge: 'enforce' }))).toEqual({ mode: 'enforce', evaluationEnabled: false });
    expect(resolveAcceptanceMergeMode(project({ enabled: true, merge: 'enforced' }))).toEqual({
      mode: 'enforce',
      invalidValue: 'enforced',
      evaluationEnabled: true,
    });
  });

  it('enforce adds the invalid-value and evaluation-off suffixes to the refusal', () => {
    const assessment = assessRequiredEvidence(policy(), head(A), []);
    const mode = resolveAcceptanceMergeMode(project({ merge: 'enforced' }));
    expect(formatEvidenceRefusal(mode, assessment, head(A))).toBe(
      `acceptance evidence is unsatisfied at ${A.slice(0, 12)}: item-1/item-1.ac1 missing (no-receipt)` +
        '; verification.acceptance.merge has the invalid value "enforced"; treated as enforce' +
        '; acceptance checks are off (verification.acceptance.enabled is not true), so no receipt is being recorded',
    );
  });
});

const SPEC_PATH = '.pan/specs/2026-12-14-PAN-1-y.xbrief.json';

function specJson(subItems: Array<Record<string, unknown>>): string {
  return JSON.stringify({
    xBRIEFInfo: { version: '0.8' },
    plan: { id: 'pan-1', title: 'x', status: 'running', items: [{ id: 'item-1', title: 'Item', status: 'pending', subItems }] },
  });
}

const pinnedSpec = specJson([
  { id: 'item-1.ac1', title: 'AC', status: 'pending', metadata: { kind: 'acceptance_criterion', scenario: scenario.id, scenarioDigest: DIGEST } },
  { id: 'item-1.ac2', title: 'AC without scenario', status: 'pending', metadata: { kind: 'acceptance_criterion' } },
]);

const root = (overrides: Partial<WorkspaceRepoRoot> = {}): WorkspaceRepoRoot => ({
  repoKey: 'overdeck',
  dir: '/ws/feature-pan-1',
  sourceBranch: 'feature/pan-1',
  targetBranch: 'main',
  isPolyrepo: false,
  ...overrides,
});

function loaderDeps(acceptance: Record<string, unknown> | undefined, overrides: Partial<AcceptanceMergeDeps> = {}) {
  const deps = {
    resolveProject: vi.fn(() => ({ projectKey: 'overdeck', project: project(acceptance) })),
    workspacePath: vi.fn(() => '/ws/feature-pan-1'),
    exists: vi.fn(async () => true),
    repoRoots: vi.fn(() => [root()]),
    planHome: vi.fn(() => '/ws/feature-pan-1'),
    planReference: vi.fn(async () => ({ kind: 'trailer' as const, sha: 'REF', specPaths: [SPEC_PATH], notes: [] })),
    git: vi.fn(async (_cwd: string, args: string[]) => {
      if (args[0] === 'show' && args[1] === `REF:${SPEC_PATH}`) return pinnedSpec;
      throw new Error(`unexpected git ${args.join(' ')}`);
    }),
    loadManifest: vi.fn(async () => ({
      status: 'loaded' as const,
      baseRef: 'origin/main',
      baseCommit: OLD,
      manifest: { version: 1 as const, entries: [{ scenario, digest: DIGEST }] },
    })),
    listReceipts: vi.fn(async () => [] as AcceptanceReceipt[]),
    realpath: vi.fn(async (path: string) => path),
    log: vi.fn(),
    ...overrides,
  };
  return deps;
}

describe('proof preserves state on refusal or retry', () => {
  it('a repeated refusal returns the same text with the same reads and never writes a receipt', async () => {
    const deps = loaderDeps({ enabled: true, merge: 'enforce' });
    const first = await acceptanceMergeRefusal('PAN-1', head(B), {}, deps);
    const second = await acceptanceMergeRefusal('PAN-1', head(B), {}, deps);
    const expected = `Cannot merge: acceptance evidence is unsatisfied at ${B.slice(0, 12)}: item-1/item-1.ac1 missing (no-receipt)`;
    expect(first).toBe(expected);
    expect(second).toBe(expected);
    expect(deps.listReceipts).toHaveBeenCalledTimes(2);
    expect(deps.listReceipts).toHaveBeenCalledWith('overdeck', 'PAN-1');
    expect(deps.log).toHaveBeenCalledTimes(2);
    expect(deps.log).toHaveBeenLastCalledWith(
      `[merge] PAN-1 acceptance evidence (enforce): ${expected.slice('Cannot merge: '.length)}`,
    );
    expect(vi.mocked(writeReceipt)).not.toHaveBeenCalled();
  });

  it('observe logs the unsatisfied assessment but never refuses', async () => {
    const deps = loaderDeps({ enabled: true });
    expect(await acceptanceMergeRefusal('PAN-1', head(B), {}, deps)).toBeNull();
    expect(deps.log).toHaveBeenCalledTimes(1);
    expect(deps.log.mock.calls[0]?.[0]).toMatch(/^\[merge\] PAN-1 acceptance evidence \(observe\): acceptance evidence is unsatisfied/);
  });

  it('a satisfied enforce merge proceeds without a log line', async () => {
    const deps = loaderDeps({ enabled: true, merge: 'enforce' }, { listReceipts: vi.fn(async () => [receipt({ commit: B })]) });
    expect(await acceptanceMergeRefusal('PAN-1', head(B), {}, deps)).toBeNull();
    expect(deps.log).not.toHaveBeenCalled();
  });

  it('control: a project without verification.acceptance reads nothing and returns null', async () => {
    const deps = loaderDeps(undefined);
    expect(await acceptanceMergeRefusal('PAN-1', head(B), {}, deps)).toBeNull();
    expect(await readAcceptanceMergeDecision('PAN-1', head(B), {}, deps)).toEqual({ mode: 'disabled', ok: true });
    for (const dep of [deps.workspacePath, deps.exists, deps.planReference, deps.git, deps.loadManifest, deps.listReceipts, deps.log]) {
      expect(dep).not.toHaveBeenCalled();
    }
  });

  it('reads required criteria from the reference spec, never the workspace copy', async () => {
    const deps = loaderDeps({ enabled: true, merge: 'enforce' });
    const { policy, projectKey } = await loadEvidencePolicy('pan-1', {}, deps);
    expect(projectKey).toBe('overdeck');
    expect(policy).toEqual({
      status: 'loaded',
      projectKey: 'overdeck',
      issueId: 'PAN-1',
      required: [
        {
          itemId: 'item-1',
          subItemId: 'item-1.ac1',
          scenarioId: scenario.id,
          resolution: { status: 'pinned', scenario, digest: DIGEST, baseCommit: OLD },
        },
      ],
    });
    expect(deps.planReference).toHaveBeenCalledWith('/ws/feature-pan-1', 'pan-1', 'origin/main');
    expect(deps.git).toHaveBeenCalledTimes(1);
    expect(deps.git.mock.calls.some(([, args]) => String(args[1]).startsWith('HEAD:'))).toBe(false);
  });

  it('an unpinned reference is unknown/not-pinned', async () => {
    const unpinned = specJson([{ id: 'item-1.ac1', title: 'AC', status: 'pending', metadata: { kind: 'acceptance_criterion', scenario: scenario.id } }]);
    const deps = loaderDeps({ enabled: true, merge: 'enforce' }, { git: vi.fn(async () => unpinned) });
    const decision = await readAcceptanceMergeDecision('PAN-1', head(A), {}, deps);
    expect(decision.assessment?.criteria[0]).toMatchObject({ status: 'unknown', reason: 'scenario-not-pinned' });
    expect(decision.ok).toBe(false);
  });

  it('a git failure resolves to unavailable/plan-unreadable, refused under enforce', async () => {
    const deps = loaderDeps({ enabled: true, merge: 'enforce' }, { git: vi.fn(async () => { throw new Error('git show failed'); }) });
    const decision = await readAcceptanceMergeDecision('PAN-1', head(A), {}, deps);
    expect(decision).toMatchObject({
      mode: 'enforce',
      ok: false,
      assessment: { status: 'unavailable', reason: 'plan-unreadable', detail: 'git show failed' },
    });
    expect(decision.reason).toBe(`acceptance evidence is unavailable at ${A.slice(0, 12)}: plan-unreadable (git show failed)`);
    expect(deps.listReceipts).not.toHaveBeenCalled();
  });

  it('a manifest loader failure resolves to unavailable/manifest-unavailable', async () => {
    const deps = loaderDeps({ enabled: true, merge: 'enforce' }, { loadManifest: vi.fn(async () => { throw new Error('boom'); }) });
    const decision = await readAcceptanceMergeDecision('PAN-1', head(A), {}, deps);
    expect(decision.assessment).toMatchObject({ status: 'unavailable', reason: 'manifest-unavailable', detail: 'boom' });
  });

  it('a polyrepo root or a separate plan home is unavailable/unsupported-layout', async () => {
    const poly = loaderDeps({ enabled: true, merge: 'enforce' }, { repoRoots: vi.fn(() => [root({ isPolyrepo: true })]) });
    expect((await readAcceptanceMergeDecision('PAN-1', head(A), {}, poly)).assessment).toMatchObject({
      status: 'unavailable',
      reason: 'unsupported-layout',
    });
    const separate = loaderDeps({ enabled: true, merge: 'enforce' }, { planHome: vi.fn(() => '/plans/home') });
    expect((await readAcceptanceMergeDecision('PAN-1', head(A), {}, separate)).assessment).toMatchObject({
      status: 'unavailable',
      reason: 'unsupported-layout',
    });
  });

  it('a null plan reference is satisfied without reading receipts', async () => {
    const deps = loaderDeps({ enabled: true, merge: 'enforce' }, { planReference: vi.fn(async () => null) });
    const decision = await readAcceptanceMergeDecision('PAN-1', head(A), {}, deps);
    expect(decision).toMatchObject({ mode: 'enforce', ok: true, assessment: { status: 'satisfied' } });
    expect(deps.listReceipts).not.toHaveBeenCalled();
    expect(deps.loadManifest).not.toHaveBeenCalled();
  });

  it('a missing workspace is unavailable/no-workspace', async () => {
    const deps = loaderDeps({ enabled: true, merge: 'enforce' }, { exists: vi.fn(async () => false) });
    const decision = await readAcceptanceMergeDecision('PAN-1', head(A), {}, deps);
    expect(decision).toMatchObject({ ok: false, assessment: { status: 'unavailable', reason: 'no-workspace' } });
    expect(deps.planReference).not.toHaveBeenCalled();
  });

  it('a strike reads the feature-<id>-strike worktree; a planless strike requires nothing', async () => {
    const deps = loaderDeps({ enabled: true, merge: 'enforce' }, { planReference: vi.fn(async () => null) });
    const decision = await readAcceptanceMergeDecision('PAN-1', head(A), { strike: true }, deps);
    expect(deps.exists).toHaveBeenCalledWith('/ws/feature-pan-1-strike');
    expect(deps.repoRoots).toHaveBeenCalledWith('PAN-1', '/ws/feature-pan-1-strike');
    expect(decision).toMatchObject({ ok: true, assessment: { status: 'satisfied' } });
    expect(deps.listReceipts).not.toHaveBeenCalled();
  });

  it('a throwing or empty project resolution is disabled', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const throwing = loaderDeps({ merge: 'enforce' }, { resolveProject: vi.fn(() => { throw new Error('projects.yaml unreadable'); }) });
      expect(await readAcceptanceMergeDecision('PAN-1', head(A), {}, throwing)).toEqual({ mode: 'disabled', ok: true });
      expect(warn).toHaveBeenCalledTimes(1);
      const none = loaderDeps({ merge: 'enforce' }, { resolveProject: vi.fn(() => null) });
      expect(await readAcceptanceMergeDecision('PAN-1', head(A), {}, none)).toEqual({ mode: 'disabled', ok: true });
      expect(none.workspacePath).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('documented worked example (PAN-6514 docs)', () => {
  it('a fix pushed after the last receipts is refused with the documented text', () => {
    const fixHead = `e4b7c19a3f20${'0'.repeat(28)}`;
    const intake = (overrides: Partial<AcceptanceReceipt>) =>
      receipt({ criterion: { itemId: 'intake', subItemId: 'intake.ac1' }, ...overrides });
    const receipts = [
      intake({ commit: `9d2f41c0${'1'.repeat(32)}`, outcome: 'fail', reason: 'assertion-failed', finishedAt: '2026-12-14T10:02:11.004Z' }),
      intake({ commit: `51be07aa${'2'.repeat(32)}`, outcome: 'pass', finishedAt: '2026-12-14T09:40:57.311Z' }),
    ];
    const heads = head(fixHead);
    const decision = decideAcceptanceMerge(enforce, assessRequiredEvidence(policy([criterion('intake.ac1', 'intake')]), heads, receipts), heads);
    // Byte-identical to features/issue-pipeline.mdx and docs/PIPELINE-GATES.md.
    expect(`Cannot merge: ${decision.reason}`).toBe(
      'Cannot merge: acceptance evidence is unsatisfied at e4b7c19a3f20: intake/intake.ac1 stale (other-head)',
    );
  });
});
