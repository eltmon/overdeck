import { describe, expect, it } from 'vitest';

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
import type { AcceptanceReceipt } from '../factory-receipts.js';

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
