/**
 * PAN-6523: evidence invalidation slice. Calls the real evaluateIssueMergeGate
 * (D-2) with MergeGateDeps.acceptanceEvidence built from the real
 * assessRequiredEvidence and decideAcceptanceMerge, over one required
 * criterion and one passing receipt at head A. No file, process or network
 * I/O: facts, guards and the acceptance evidence are all injected, pure
 * values (D-13). merge-gate.ts is never edited. See docs/PIPELINE-GATES.md,
 * "Software factory pilot (PAN-6523)".
 */
import {
  assessRequiredEvidence,
  decideAcceptanceMerge,
  type EvidenceHead,
  type EvidencePolicy,
  type RequiredCriterion,
  type ResolvedMergeMode,
} from '../../../src/lib/cloister/factory-proof.js';
import type { AcceptanceReceipt } from '../../../src/lib/cloister/factory-receipts.js';
import { evaluateIssueMergeGate, type MergeGateDeps } from '../../../src/lib/cloister/merge-gate.js';
import { emptyPrFacts, type PrFacts } from '../../../src/lib/cloister/pr-facts.js';
import type { TrustedScenario } from '../../../src/lib/xbrief/factory-cases.js';
import { redactionSentinel, type PilotSlice, type SliceCheck, type SliceOutcome } from '../factory-pilot.js';

const SENTINEL = redactionSentinel();
const ISSUE_ID = 'PILOT-1';
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const DIGEST = `sha256:${'d'.repeat(64)}`;

const SCENARIO: TrustedScenario = {
  id: 'pilot-scenario',
  title: `Pilot scenario ${SENTINEL}`,
  version: '1',
  expected: `the pilot check passes ${SENTINEL}`,
  owner: 'pilot',
  criticality: 'high',
  environment: 'node',
  runner: { path: 'scenarios/pilot.mjs' },
};

function criterion(): RequiredCriterion {
  return { itemId: 'item-1', subItemId: 'item-1.ac1', scenarioId: SCENARIO.id, resolution: { status: 'pinned', scenario: SCENARIO, digest: DIGEST, baseCommit: HEAD_A } };
}

function policy(): EvidencePolicy {
  return { status: 'loaded', projectKey: 'pilot', issueId: ISSUE_ID, required: [criterion()] };
}

function passingReceiptAtHeadA(): AcceptanceReceipt {
  return {
    version: 1,
    evaluationId: 'pilot-ev-1',
    projectKey: 'pilot',
    issueId: ISSUE_ID,
    criterion: { itemId: 'item-1', subItemId: 'item-1.ac1' },
    scenarioId: SCENARIO.id,
    scenarioDigest: DIGEST,
    environment: 'node',
    scenario: SCENARIO,
    commit: HEAD_A,
    repoKey: 'pilot',
    baseCommit: null,
    outcome: 'pass',
    observations: [],
    fixtures: null,
    evaluator: { kind: 'process', interpreter: 'node', runnerPath: null, runnerBlob: null, timeoutMs: 1000, exitCode: 0, durationMs: 5 },
    startedAt: '2026-12-15T00:00:00.000Z',
    finishedAt: '2026-12-15T00:00:01.000Z',
    evidence: { uri: 'overdeck-evidence://pilot', files: [], dropped: [] },
  };
}

function acceptanceEvidenceDep(mode: ResolvedMergeMode, receipts: readonly AcceptanceReceipt[]): NonNullable<MergeGateDeps['acceptanceEvidence']> {
  return async (_issueId: string, heads: readonly EvidenceHead[]) => decideAcceptanceMerge(mode, assessRequiredEvidence(policy(), heads, receipts), heads);
}

function readyFacts(headSha: string): PrFacts {
  return {
    ...emptyPrFacts(ISSUE_ID),
    forge: 'github',
    exists: true,
    open: true,
    headSha,
    headBranch: `feature/${ISSUE_ID.toLowerCase()}`,
    reviewDecision: 'APPROVED',
    approved: true,
    approvedAtHead: true,
    mergeable: true,
    checks: 'green',
    testChecks: 'green',
    testJobSucceeded: true,
  };
}

function baseDeps(headSha: string, acceptanceEvidence: NonNullable<MergeGateDeps['acceptanceEvidence']>): MergeGateDeps {
  return {
    getFacts: async () => readyFacts(headSha),
    isDeftPipeline: async () => false,
    repoGuards: async () => ({ ok: true }),
    ciTestsRequired: () => false,
    acceptanceEvidence,
  };
}

/** No acceptanceEvidence dep at all: the gate falls through to its real default. */
function baseDepsWithoutAcceptance(headSha: string): MergeGateDeps {
  return {
    getFacts: async () => readyFacts(headSha),
    isDeftPipeline: async () => false,
    repoGuards: async () => ({ ok: true }),
    ciTestsRequired: () => false,
  };
}

const ENFORCE: ResolvedMergeMode = { mode: 'enforce', evaluationEnabled: true };
const OBSERVE: ResolvedMergeMode = { mode: 'observe', evaluationEnabled: true };
const DISABLED: ResolvedMergeMode = { mode: 'disabled', evaluationEnabled: false };

function assertNoSentinelLeak(checks: readonly SliceCheck[]): void {
  for (const check of checks) {
    if (check.detail?.includes(SENTINEL)) throw new Error(`check "${check.name}" leaked the redaction sentinel in its detail`);
  }
}

async function enabledChecks(): Promise<SliceCheck[]> {
  const receipts = [passingReceiptAtHeadA()];

  const atHeadA = await evaluateIssueMergeGate(ISSUE_ID, baseDeps(HEAD_A, acceptanceEvidenceDep(ENFORCE, receipts)));
  const enforceReadyAtEvidenceHead: SliceCheck =
    atHeadA.ready === true && atHeadA.acceptance?.ok === true
      ? { name: 'enforce-ready-at-evidence-head', status: 'pass' }
      : { name: 'enforce-ready-at-evidence-head', status: 'fail', detail: String(atHeadA.ready) };

  const atHeadB = await evaluateIssueMergeGate(ISSUE_ID, baseDeps(HEAD_B, acceptanceEvidenceDep(ENFORCE, receipts)));
  const enforceRefusesNewHead: SliceCheck =
    atHeadB.ready === false && (atHeadB.reason ?? '').includes('stale')
      ? { name: 'enforce-refuses-new-head', status: 'pass' }
      : { name: 'enforce-refuses-new-head', status: 'fail', detail: String(atHeadB.ready) };

  const observeAtHeadB = await evaluateIssueMergeGate(ISSUE_ID, baseDeps(HEAD_B, acceptanceEvidenceDep(OBSERVE, receipts)));
  const observeNeverRefuses: SliceCheck =
    observeAtHeadB.ready === true && observeAtHeadB.acceptance !== undefined
      ? { name: 'observe-never-refuses', status: 'pass' }
      : { name: 'observe-never-refuses', status: 'fail', detail: String(observeAtHeadB.ready) };

  return [enforceReadyAtEvidenceHead, enforceRefusesNewHead, observeNeverRefuses];
}

async function disabledChecks(): Promise<SliceCheck[]> {
  const receipts = [passingReceiptAtHeadA()];
  const disabledAtHeadB = await evaluateIssueMergeGate(ISSUE_ID, baseDeps(HEAD_B, acceptanceEvidenceDep(DISABLED, receipts)));
  // PILOT-1 resolves to no real project, so the gate's real default acceptanceEvidence dep
  // (readAcceptanceMergeDecision) answers disabled on its own, same as the explicit mode above.
  const noAcceptanceDepAtHeadB = await evaluateIssueMergeGate(ISSUE_ID, baseDepsWithoutAcceptance(HEAD_B));

  const disabledModeNoAcceptance: SliceCheck =
    disabledAtHeadB.ready === true &&
    disabledAtHeadB.acceptance === undefined &&
    noAcceptanceDepAtHeadB.ready === disabledAtHeadB.ready &&
    noAcceptanceDepAtHeadB.acceptance === undefined
      ? { name: 'disabled-mode-no-acceptance', status: 'pass' }
      : { name: 'disabled-mode-no-acceptance', status: 'fail', detail: String(disabledAtHeadB.ready) };

  return [disabledModeNoAcceptance];
}

export const evidenceSlice: PilotSlice = {
  name: 'evidence',
  async run(): Promise<SliceOutcome> {
    const enabled = await enabledChecks();
    const disabled = await disabledChecks();
    assertNoSentinelLeak([...enabled, ...disabled]);
    return { slice: 'evidence', enabled, disabled, sideEffects: {} };
  },
};
