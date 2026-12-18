/**
 * PAN-6514: the acceptance evidence decision for the merge doors.
 *
 * Role: judge whether the acceptance receipts PAN-6513 recorded
 * (factory-receipts.ts) prove every required scenario of an issue at the head
 * being merged, and turn that judgement into a merge decision under the
 * project's mode (`verification.acceptance.merge`): `disabled` does nothing,
 * `observe` reports and never refuses, `enforce` refuses unless satisfied.
 * The loader (factory-proof-load.ts) reads the inputs; this module only
 * decides.
 *
 * Trust rule (D-2, D-3): the required criteria come from the issue's
 * finalized plan, never from the workspace copy the work agent can edit, and
 * each reference is resolved against the trusted scenario manifest at the
 * base branch. A receipt counts only when its scenario digest and environment
 * equal the trusted resolution, so a receipt for an older scenario version is
 * stale.
 *
 * Head rule (D-1): evidence must be at the reviewed head (the head the merge
 * approval names, one per repo for a polyrepo merge set), never at the
 * server's post-rebase target commit. A pass at any other commit is stale:
 * stale green never authorizes a new head. A newer receipt at the same key
 * always wins over an older one; receipts are never rewritten.
 *
 * This module is pure: no file, process or network I/O.
 */

import type { ProjectConfig } from '../projects.js';
import type { ScenarioResolution } from '../xbrief/factory-cases.js';
import type { AcceptanceReceipt } from './factory-receipts.js';

export type AcceptanceMergeMode = 'disabled' | 'observe' | 'enforce';

export interface ResolvedMergeMode {
  mode: AcceptanceMergeMode;
  /** Set when `verification.acceptance.merge` holds a value other than observe/enforce (D-7). */
  invalidValue?: string;
  /** `verification.acceptance.enabled === true`: receipts are being recorded. */
  evaluationEnabled: boolean;
}

/** D-3: a reference without a `scenarioDigest` pin cannot be matched to a receipt. */
export type NotPinnedResolution = { status: 'unknown'; scenarioId: string; reason: 'not-pinned'; detail: string };

export interface RequiredCriterion {
  itemId: string;
  subItemId: string;
  scenarioId: string;
  resolution: ScenarioResolution | NotPinnedResolution;
}

export type EvidencePolicy =
  | { status: 'loaded'; projectKey: string; issueId: string; required: RequiredCriterion[] }
  | {
      status: 'unavailable';
      reason: 'no-project' | 'no-workspace' | 'unsupported-layout' | 'plan-unreadable' | 'manifest-unavailable';
      detail: string;
    };

export interface EvidenceHead {
  /** null = the single repo of the issue; matches a receipt of any repoKey. */
  repoKey: string | null;
  sha: string | null;
}

export type CriterionEvidenceStatus = 'passed' | 'missing' | 'stale' | 'unknown' | 'failed';

export interface CriterionEvidence {
  itemId: string;
  subItemId: string;
  scenarioId: string;
  status: CriterionEvidenceStatus;
  reason?: string;
  detail?: string;
  evaluationId?: string;
  commit?: string;
}

export interface EvidenceAssessment {
  status: 'satisfied' | 'unsatisfied' | 'unavailable';
  criteria: CriterionEvidence[];
  blockers: CriterionEvidence[];
  reason?: string;
  detail?: string;
}

export interface AcceptanceMergeDecision {
  mode: AcceptanceMergeMode;
  ok: boolean;
  assessment?: EvidenceAssessment;
  reason?: string;
}

/** Blockers printed in a refusal before `; and N more` (D-11). */
export const MAX_REFUSAL_BLOCKERS = 5;

/** D-7: the merge mode of a project. An unknown present value fails closed to `enforce`. */
export function resolveAcceptanceMergeMode(project: ProjectConfig | null): ResolvedMergeMode {
  const acceptance = project?.verification?.acceptance;
  const evaluationEnabled = acceptance?.enabled === true;
  const merge: unknown = acceptance?.merge;
  if (merge === 'enforce') return { mode: 'enforce', evaluationEnabled };
  if (merge === 'observe') return { mode: 'observe', evaluationEnabled };
  if (merge !== undefined) {
    const invalidValue = typeof merge === 'string' ? merge : String(JSON.stringify(merge));
    return { mode: 'enforce', invalidValue, evaluationEnabled };
  }
  return { mode: evaluationEnabled ? 'observe' : 'disabled', evaluationEnabled };
}

function finishedAtMs(receipt: AcceptanceReceipt): number {
  const ms = Date.parse(receipt.finishedAt);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

/** Newest by `finishedAt`; on a tie the earlier entry in the list wins (listReceipts is newest first). */
function newest(receipts: readonly AcceptanceReceipt[]): AcceptanceReceipt | undefined {
  let best: AcceptanceReceipt | undefined;
  for (const receipt of receipts) {
    if (!best || finishedAtMs(receipt) > finishedAtMs(best)) best = receipt;
  }
  return best;
}

function atHead(receipt: AcceptanceReceipt, heads: readonly EvidenceHead[]): boolean {
  return heads.some((head) => head.sha !== null && head.sha === receipt.commit && (head.repoKey === null || head.repoKey === receipt.repoKey));
}

function judgeCriterion(
  criterion: RequiredCriterion,
  ownReceipts: readonly AcceptanceReceipt[],
  heads: readonly EvidenceHead[],
): CriterionEvidence {
  const base = { itemId: criterion.itemId, subItemId: criterion.subItemId, scenarioId: criterion.scenarioId };
  const resolution = criterion.resolution;
  // D-4 rule 1: an unknown resolution is never proven, whatever the receipts say.
  if (resolution.status === 'unknown') {
    return { ...base, status: 'unknown', reason: `scenario-${resolution.reason}`, detail: resolution.detail };
  }
  if (resolution.status === 'none') {
    return { ...base, status: 'unknown', reason: 'scenario-none', detail: 'the criterion has no scenario reference' };
  }
  const forCriterion = ownReceipts.filter(
    (receipt) => receipt.criterion.itemId === criterion.itemId && receipt.criterion.subItemId === criterion.subItemId,
  );
  const matching = forCriterion.filter(
    (receipt) =>
      atHead(receipt, heads) &&
      receipt.scenarioDigest === resolution.digest &&
      receipt.environment === resolution.scenario.environment,
  );
  // D-4 rule 2: nothing at the head for this scenario version.
  const decisive = newest(matching);
  if (!decisive) {
    const latest = newest(forCriterion);
    if (!latest) return { ...base, status: 'missing', reason: 'no-receipt' };
    const reason = atHead(latest, heads) ? 'other-scenario-version' : 'other-head';
    return {
      ...base,
      status: 'stale',
      reason,
      detail: `newest receipt ${latest.evaluationId} is at ${latest.commit.slice(0, 12)}`,
      evaluationId: latest.evaluationId,
      commit: latest.commit,
    };
  }
  // D-4 rule 3: the newest matching receipt decides.
  const found = { evaluationId: decisive.evaluationId, commit: decisive.commit };
  switch (decisive.outcome) {
    case 'pass':
      return { ...base, status: 'passed', ...found };
    case 'fail':
      return { ...base, status: 'failed', reason: decisive.reason ?? 'assertion-failed', ...withDetail(decisive), ...found };
    default:
      return { ...base, status: 'unknown', reason: decisive.reason ?? 'unknown', ...withDetail(decisive), ...found };
  }
}

function withDetail(receipt: AcceptanceReceipt): { detail?: string } {
  return receipt.detail === undefined ? {} : { detail: receipt.detail };
}

/** D-4, D-5: judge every required criterion against the receipts at the reviewed heads. */
export function assessRequiredEvidence(
  policy: EvidencePolicy,
  heads: readonly EvidenceHead[],
  receipts: readonly AcceptanceReceipt[],
): EvidenceAssessment {
  if (policy.status === 'unavailable') {
    return { status: 'unavailable', criteria: [], blockers: [], reason: policy.reason, detail: policy.detail };
  }
  const issueId = policy.issueId.toUpperCase();
  const ownReceipts = receipts.filter(
    (receipt) => receipt.projectKey === policy.projectKey && receipt.issueId.toUpperCase() === issueId,
  );
  const criteria = policy.required.map((criterion) => judgeCriterion(criterion, ownReceipts, heads));
  const blockers = criteria.filter((criterion) => criterion.status !== 'passed');
  if (policy.required.length > 0 && heads.every((head) => head.sha === null)) {
    return { status: 'unavailable', criteria, blockers, reason: 'no-head', detail: 'the reviewed head is not known' };
  }
  return { status: blockers.length === 0 ? 'satisfied' : 'unsatisfied', criteria, blockers };
}

function formatHeads(heads: readonly EvidenceHead[]): string {
  if (heads.length === 0 || heads.every((head) => head.sha === null)) return 'no head';
  return heads
    .map((head) => `${head.repoKey === null ? '' : `${head.repoKey}@`}${head.sha === null ? 'no head' : head.sha.slice(0, 12)}`)
    .join(', ');
}

function formatBlocker(blocker: CriterionEvidence): string {
  const reason = blocker.reason === undefined ? '' : ` (${blocker.reason})`;
  return `${blocker.itemId}/${blocker.subItemId} ${blocker.status}${reason}`;
}

/** D-11: the refusal (or report) text; the merge doors prefix it with `Cannot merge: `. */
export function formatEvidenceRefusal(mode: ResolvedMergeMode, assessment: EvidenceAssessment, heads: readonly EvidenceHead[]): string {
  const state = assessment.status === 'unavailable' ? 'unavailable' : 'unsatisfied';
  let body: string;
  if (assessment.status === 'unavailable') {
    body = `${assessment.reason ?? 'unavailable'}${assessment.detail === undefined ? '' : ` (${assessment.detail})`}`;
  } else {
    const shown = assessment.blockers.slice(0, MAX_REFUSAL_BLOCKERS).map(formatBlocker).join('; ');
    const more = assessment.blockers.length - MAX_REFUSAL_BLOCKERS;
    body = more > 0 ? `${shown}; and ${more} more` : shown;
  }
  const parts = [`acceptance evidence is ${state} at ${formatHeads(heads)}: ${body}`];
  if (mode.invalidValue !== undefined) {
    parts.push(`verification.acceptance.merge has the invalid value "${mode.invalidValue}"; treated as enforce`);
  }
  if (mode.mode === 'enforce' && !mode.evaluationEnabled) {
    parts.push('acceptance checks are off (verification.acceptance.enabled is not true), so no receipt is being recorded');
  }
  return parts.join('; ');
}

/** D-7, D-10: observe never refuses; enforce refuses unless the assessment is satisfied. */
export function decideAcceptanceMerge(
  mode: ResolvedMergeMode,
  assessment: EvidenceAssessment,
  heads: readonly EvidenceHead[],
): AcceptanceMergeDecision {
  const ok = mode.mode !== 'enforce' || assessment.status === 'satisfied';
  if (assessment.status === 'satisfied') return { mode: mode.mode, ok, assessment };
  return { mode: mode.mode, ok, assessment, reason: formatEvidenceRefusal(mode, assessment, heads) };
}
