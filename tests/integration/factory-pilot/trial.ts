/**
 * PAN-6523: the software factory pilot's opt-in trial. See
 * docs/PIPELINE-GATES.md, "Software factory pilot (PAN-6523)". Test-only:
 * no product code, route, CLI verb or UI (D-1). Assignment never calls
 * Math.random — it uses an inline seeded mulberry32 PRNG (D-7) so the same
 * candidates and seed always produce the same manifest.
 */
import type { DeliveryAttempt } from '@overdeck/contracts';

export type TrialComplexity = 'trivial' | 'simple' | 'medium';
export type TrialArm = 'factory' | 'control';

export interface TrialCandidate {
  issueId: string;
  projectKey: string;
  complexity: TrialComplexity;
}

export interface TrialAssignment {
  issueId: string;
  projectKey: string;
  complexity: TrialComplexity;
  arm: TrialArm;
}

export interface TrialManifest {
  v: 1;
  seed: number;
  projects: string[];
  costCapUsd: number;
  windowDays: 7;
  assignments: TrialAssignment[];
}

export type TrialManifestRejectReason = 'wrong-count' | 'duplicate-issue' | 'not-opted-in' | 'not-low-risk' | 'odd-block';

export interface CreateTrialManifestInput {
  candidates: readonly TrialCandidate[];
  projects: readonly string[];
  costCapUsd: number;
}

const TRIAL_COMPLEXITIES: readonly TrialComplexity[] = ['trivial', 'simple', 'medium'];

/** Inline mulberry32: deterministic, seeded, never Math.random (D-7). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next(): number {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates shuffle driven by the given PRNG, so the result is reproducible. */
function shuffle<T>(items: readonly T[], rng: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const swap = result[i]!;
    result[i] = result[j]!;
    result[j] = swap;
  }
  return result;
}

/**
 * D-10: exactly 20 candidates, unique ids, every projectKey opted in, every
 * complexity one of the three low-risk tiers, and every complexity block an
 * even size. Each block is shuffled with the seeded PRNG and alternated
 * factory/control so every block splits evenly and the arms are 10 and 10.
 * Checks run in the order below; nothing throws.
 */
export function createTrialManifest(
  input: CreateTrialManifestInput,
  seed: number,
): { ok: true; manifest: TrialManifest } | { ok: false; reason: TrialManifestRejectReason } {
  const { candidates, projects, costCapUsd } = input;

  if (candidates.length !== 20) return { ok: false, reason: 'wrong-count' };

  const seenIds = new Set<string>();
  for (const candidate of candidates) {
    if (seenIds.has(candidate.issueId)) return { ok: false, reason: 'duplicate-issue' };
    seenIds.add(candidate.issueId);
  }

  const projectSet = new Set(projects);
  for (const candidate of candidates) {
    if (!projectSet.has(candidate.projectKey)) return { ok: false, reason: 'not-opted-in' };
  }

  for (const candidate of candidates) {
    if (!TRIAL_COMPLEXITIES.includes(candidate.complexity)) return { ok: false, reason: 'not-low-risk' };
  }

  const byComplexity = new Map<TrialComplexity, TrialCandidate[]>();
  for (const candidate of candidates) {
    const block = byComplexity.get(candidate.complexity) ?? [];
    block.push(candidate);
    byComplexity.set(candidate.complexity, block);
  }
  for (const block of byComplexity.values()) {
    if (block.length % 2 !== 0) return { ok: false, reason: 'odd-block' };
  }

  const rng = mulberry32(seed);
  const assignments: TrialAssignment[] = [];
  for (const complexity of TRIAL_COMPLEXITIES) {
    const block = byComplexity.get(complexity);
    if (!block) continue;
    const shuffled = shuffle(block, rng);
    shuffled.forEach((candidate, index) => {
      assignments.push({
        issueId: candidate.issueId,
        projectKey: candidate.projectKey,
        complexity: candidate.complexity,
        arm: index % 2 === 0 ? 'factory' : 'control',
      });
    });
  }

  return {
    ok: true,
    manifest: { v: 1, seed, projects: [...projects], costCapUsd, windowDays: 7, assignments },
  };
}

/** Re-checks shape and the 10/10 split on untrusted (e.g. persisted) input; never throws. */
export function validateTrialManifest(raw: unknown): { ok: true; manifest: TrialManifest } | { ok: false; reason: 'malformed' } {
  const malformed = { ok: false, reason: 'malformed' as const };
  if (typeof raw !== 'object' || raw === null) return malformed;
  const record = raw as Record<string, unknown>;

  if (record['v'] !== 1) return malformed;
  if (typeof record['seed'] !== 'number') return malformed;
  const projectsField = record['projects'];
  if (!Array.isArray(projectsField) || !projectsField.every((p) => typeof p === 'string')) return malformed;
  if (typeof record['costCapUsd'] !== 'number') return malformed;
  if (record['windowDays'] !== 7) return malformed;
  const assignmentsField = record['assignments'];
  if (!Array.isArray(assignmentsField)) return malformed;

  const projectSet = new Set(projectsField as string[]);
  const assignments: TrialAssignment[] = [];
  let factoryCount = 0;
  let controlCount = 0;
  for (const entry of assignmentsField) {
    if (typeof entry !== 'object' || entry === null) return malformed;
    const a = entry as Record<string, unknown>;
    if (typeof a['issueId'] !== 'string') return malformed;
    if (typeof a['projectKey'] !== 'string' || !projectSet.has(a['projectKey'])) return malformed;
    if (!TRIAL_COMPLEXITIES.includes(a['complexity'] as TrialComplexity)) return malformed;
    if (a['arm'] !== 'factory' && a['arm'] !== 'control') return malformed;
    if (a['arm'] === 'factory') factoryCount += 1;
    else controlCount += 1;
    assignments.push({
      issueId: a['issueId'],
      projectKey: a['projectKey'],
      complexity: a['complexity'] as TrialComplexity,
      arm: a['arm'],
    });
  }

  if (factoryCount !== 10 || controlCount !== 10) return malformed;

  return {
    ok: true,
    manifest: {
      v: 1,
      seed: record['seed'] as number,
      projects: [...(projectsField as string[])],
      costCapUsd: record['costCapUsd'] as number,
      windowDays: 7,
      assignments,
    },
  };
}

/**
 * One observed fact about a trial assignment, recorded outside the manifest.
 * Every field but issueId is optional; a missing timestamp or escape flag
 * means unknown, never a default of "did not happen" (D-9).
 */
export interface TrialObservation {
  issueId: string;
  reviewRecordedAt?: number;
  evidenceRevealedAt?: number;
  safetyReviewAt?: number;
  releasedAt?: number;
  criticalEscape?: boolean;
}

export interface ProtocolViolation {
  issueId: string;
  rule: 'review-before-reveal' | 'safety-before-release';
}

export interface TrialArmScorecard {
  observed: number;
  medianReviewMinutes: number | null;
  totalCostUsd: number | null;
  criticalEscapes: number;
}

export interface TrialScorecard {
  decision: 'stopped' | 'insufficient-data' | 'hold' | 'expand';
  arms: { factory: TrialArmScorecard; control: TrialArmScorecard };
  pending: string[];
  violations: ProtocolViolation[];
}

const TRIAL_OBSERVATION_WINDOW_MS = 7 * 86_400_000;

/** D-5: cost of an attempt; unpriced events mean the cost is unknown, never zero. */
function attemptCostUsd(attempt: DeliveryAttempt): number | null {
  if (attempt.cost.unpricedEvents > 0) return null;
  return attempt.cost.cashUsd + attempt.cost.planUsd + attempt.cost.unknownUsd;
}

/** Even-count median is the mean of the two middle values. */
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/** D-11: an assignment is observed once its attempt is settled and, if merged, outside the window. */
function isObservedAttempt(attempt: DeliveryAttempt, now: number): boolean {
  if (attempt.outcome === 'in-flight') return false;
  if (attempt.mergedAt == null) return true;
  return now - attempt.mergedAt >= TRIAL_OBSERVATION_WINDOW_MS;
}

interface ArmRecord {
  reviewMinutes: number | null;
  cost: number | null;
  criticalEscape: boolean;
}

function summarizeArm(records: readonly ArmRecord[]): TrialArmScorecard {
  const reviewValues = records.map((r) => r.reviewMinutes);
  const hasUnknownReview = reviewValues.some((v) => v == null);
  const costValues = records.map((r) => r.cost);
  const hasUnknownCost = costValues.some((v) => v == null);
  return {
    observed: records.length,
    medianReviewMinutes: records.length > 0 && !hasUnknownReview ? median(reviewValues as number[]) : null,
    totalCostUsd: records.length > 0 && !hasUnknownCost ? (costValues as number[]).reduce((sum, value) => sum + value, 0) : null,
    criticalEscapes: records.filter((r) => r.criticalEscape).length,
  };
}

/**
 * D-8 decision rule, checked in order: a critical escape stops the trial; a
 * protocol violation, a pending assignment, an unknown review/cost measure,
 * or any observed assignment with no explicit true/false `criticalEscape`
 * (D-9: missing means unknown, never a silent "did not happen") means there
 * is not enough data; otherwise the factory arm must beat the control arm by
 * at least 20% median review effort, stay within the cost cap and show zero
 * critical escapes to expand, else the trial holds.
 */
export function scoreTrial(
  manifest: TrialManifest,
  attempts: readonly DeliveryAttempt[],
  observations: readonly TrialObservation[],
  now: number,
): TrialScorecard {
  const attemptByIssue = new Map(attempts.map((a) => [a.issueId, a] as const));
  const observationByIssue = new Map(observations.map((o) => [o.issueId, o] as const));

  const pending: string[] = [];
  const violations: ProtocolViolation[] = [];
  const factoryRecords: ArmRecord[] = [];
  const controlRecords: ArmRecord[] = [];
  let anyCriticalEscape = false;
  let anyUnknownMeasure = false;
  let anyUnknownEscape = false;

  for (const assignment of manifest.assignments) {
    const attempt = attemptByIssue.get(assignment.issueId);
    if (!attempt || !isObservedAttempt(attempt, now)) {
      pending.push(assignment.issueId);
      continue;
    }

    const observation = observationByIssue.get(assignment.issueId);
    // D-9: a missing escape flag is unknown, never a silent "did not happen" — expansion
    // requires every observed assignment to carry an explicit true/false.
    if (observation?.criticalEscape === undefined) anyUnknownEscape = true;
    const criticalEscape = observation?.criticalEscape === true;
    if (criticalEscape) anyCriticalEscape = true;

    const cost = attemptCostUsd(attempt);
    if (attempt.reviewMinutes == null || cost == null) anyUnknownMeasure = true;

    const record: ArmRecord = { reviewMinutes: attempt.reviewMinutes, cost, criticalEscape };
    if (assignment.arm === 'factory') factoryRecords.push(record);
    else controlRecords.push(record);

    if (assignment.arm === 'control') {
      const revealedAfterReview =
        observation?.reviewRecordedAt != null &&
        observation.evidenceRevealedAt != null &&
        observation.reviewRecordedAt <= observation.evidenceRevealedAt;
      if (!revealedAfterReview) violations.push({ issueId: assignment.issueId, rule: 'review-before-reveal' });
    }

    if (observation?.releasedAt != null) {
      const safetyBeforeRelease = observation.safetyReviewAt != null && observation.safetyReviewAt < observation.releasedAt;
      if (!safetyBeforeRelease) violations.push({ issueId: assignment.issueId, rule: 'safety-before-release' });
    }
  }

  const arms = { factory: summarizeArm(factoryRecords), control: summarizeArm(controlRecords) };

  let decision: TrialScorecard['decision'];
  if (anyCriticalEscape) {
    decision = 'stopped';
  } else if (violations.length > 0 || pending.length > 0 || anyUnknownMeasure || anyUnknownEscape) {
    decision = 'insufficient-data';
  } else if (
    arms.factory.medianReviewMinutes != null &&
    arms.control.medianReviewMinutes != null &&
    arms.factory.medianReviewMinutes <= 0.8 * arms.control.medianReviewMinutes &&
    arms.factory.totalCostUsd != null &&
    arms.factory.totalCostUsd <= manifest.costCapUsd
  ) {
    decision = 'expand';
  } else {
    decision = 'hold';
  }

  return { decision, arms, pending, violations };
}

export function formatScorecard(scorecard: TrialScorecard): string {
  const lines: string[] = [`Decision: ${scorecard.decision}`];
  for (const arm of ['factory', 'control'] as const) {
    const a = scorecard.arms[arm];
    lines.push(
      `${arm}: observed ${a.observed}, medianReviewMinutes ${a.medianReviewMinutes ?? 'unknown'}, totalCostUsd ${a.totalCostUsd ?? 'unknown'}, criticalEscapes ${a.criticalEscapes}`,
    );
  }
  lines.push(`Pending: ${scorecard.pending.join(', ')}`);
  const totalObserved = scorecard.arms.factory.observed + scorecard.arms.control.observed;
  if (totalObserved === 0) {
    lines.push('No effectiveness claim: no observed trial data.');
  }
  return lines.join('\n');
}
