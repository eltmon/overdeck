/**
 * PAN-6519: delivery metrics in Work → Analytics.
 *
 * `deriveDeliveryMetrics` folds the attempts the server builds
 * (`GET /api/projects/:projectKey/delivery-metrics`, one request per project)
 * into totals and one group list per dimension: project, workflow,
 * environment and cohort (the ISO week, UTC, of the request). It is pure, so
 * `DeliveryMetricsPanel` and the anonymized export read the same numbers.
 *
 * Fold rules (PRD "Target fold"): rows are deduplicated by project and
 * upper-case issue id, the first row winning; failed work is cancelled plus
 * abandoned, never `closed-merge-not-found`; request-to-verification uses
 * verified attempts whose request time is known and not after the merge;
 * median and p90 use nearest rank; a rate is null when its denominator is 0,
 * the per-verified cost is null when nothing is verified, and a seven-day
 * count is null when every contributing value is null. A verified merge less
 * than seven days before `nowMs` is observing and left out of the seven-day
 * counts. Null always means unknown, never zero.
 *
 * `ReviewActivityTracker` (mounted by the issue drawer's Changes tab) posts one
 * active review minute (D-9) at each 60-second tick when Experimental
 * features is on, the document is visible and focused, and a key, pointer,
 * wheel or scroll event happened in the last 60 seconds. A 401 or 403 stops
 * posting for the mount; any other failure is dropped and the next tick tries
 * again, with no backlog replay.
 */
import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { reviewActivityPath, type DeliveryAttempt } from '@overdeck/contracts';

import { fetchExperimentalFeaturesEnabled } from '../lib/experimentalFeatures';
import { useProjectResolver } from '../lib/selectors/projectOf';
import { dashboardMutationJsonHeaders } from '../lib/wsTransport';

const DAY_MS = 86_400_000;
const OBSERVATION_MS = 7 * DAY_MS;

export interface DeliveryWindow {
  startMs: number;
  endMs: number;
  nowMs: number;
}

export type DeliveryDimension = 'project' | 'workflow' | 'environment' | 'cohort';
export const DELIVERY_DIMENSIONS: readonly DeliveryDimension[] = ['project', 'workflow', 'environment', 'cohort'];

export interface DeliveryAggregate {
  attempts: number;
  verified: number;
  mergedUnverified: number;
  /** Merged with no verdict on record, before fact capture: approval unknown. */
  mergedReviewUnknown: number;
  failed: number;
  cancelled: number;
  abandoned: number;
  closedMergeNotFound: number;
  inFlight: number;
  requestToVerificationMs: { median: number | null; p90: number | null; measured: number; missingTimestamp: number };
  /** `total` is null when no attempt has recorded minutes (unknown, never 0). */
  reviewMinutes: { total: number | null; medianPerVerified: number | null; unknownEffort: number };
  /** 0..1 */
  firstPassRate: number | null;
  /** 0..1 */
  interventionFreeRate: number | null;
  interventionsUnknown: number;
  sevenDay: {
    observed: number;
    observing: number;
    regressions: number | null;
    reopens: number | null;
    rollbacks: number | null;
    /** Observed attempts with no seven-day count measured at all. */
    notMeasured: number;
  };
  cost: {
    cashUsd: number;
    planUsd: number;
    unknownUsd: number;
    unpricedEvents: number;
    /** Null when there is no verified outcome (zero denominator). */
    perVerified: { cashUsd: number; planUsd: number; unknownUsd: number } | null;
  };
  /** Contributing issues, sorted. */
  issueIds: string[];
}

export interface DeliveryGroup {
  key: string;
  label: string;
  aggregate: DeliveryAggregate;
}

export interface DeliveryMetrics {
  totals: DeliveryAggregate;
  groups: Record<DeliveryDimension, DeliveryGroup[]>;
}

/** Nearest-rank percentile of `values` (0 < p <= 1), or null when empty. */
export function nearestRank(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(1, Math.ceil(p * sorted.length)) - 1];
}

/** The ISO 8601 week (`YYYY-Www`, UTC) of `ms`. */
export function isoWeek(ms: number): string {
  const date = new Date(ms);
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const weekday = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - weekday);
  const yearStart = Date.UTC(day.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((day.getTime() - yearStart) / DAY_MS + 1) / 7);
  return `${day.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

const rate = (hits: number, total: number): number | null => (total === 0 ? null : hits / total);

/** Sum of the non-null values, or null when every value is null (or there is none). */
function sumKnown(values: ReadonlyArray<number | null>): number | null {
  const known = values.filter((value): value is number => value !== null);
  return known.length === 0 ? null : known.reduce((total, value) => total + value, 0);
}

function aggregate(attempts: readonly DeliveryAttempt[], window: DeliveryWindow): DeliveryAggregate {
  const count = (outcome: DeliveryAttempt['outcome']) => attempts.filter((attempt) => attempt.outcome === outcome).length;
  const verified = attempts.filter((attempt) => attempt.outcome === 'verified');
  const cancelled = count('cancelled');
  const abandoned = count('abandoned');

  const durations: number[] = [];
  let missingTimestamp = 0;
  for (const attempt of verified) {
    if (attempt.requestedAt !== null && attempt.mergedAt !== null && attempt.mergedAt >= attempt.requestedAt) {
      durations.push(attempt.mergedAt - attempt.requestedAt);
    } else {
      missingTimestamp += 1;
    }
  }

  const reviewed = attempts.filter((attempt) => attempt.firstVerdict !== null);
  const interventionsKnown = verified.filter((attempt) => attempt.interventions !== null);

  const merged = verified.filter((attempt) => attempt.mergedAt !== null);
  const observed = merged.filter((attempt) => (attempt.mergedAt as number) + OBSERVATION_MS <= window.nowMs);

  const cost = { cashUsd: 0, planUsd: 0, unknownUsd: 0, unpricedEvents: 0 };
  for (const attempt of attempts) {
    cost.cashUsd += attempt.cost.cashUsd;
    cost.planUsd += attempt.cost.planUsd;
    cost.unknownUsd += attempt.cost.unknownUsd;
    cost.unpricedEvents += attempt.cost.unpricedEvents;
  }

  return {
    attempts: attempts.length,
    verified: verified.length,
    mergedUnverified: count('merged-unverified'),
    mergedReviewUnknown: count('merged-review-unknown'),
    failed: cancelled + abandoned,
    cancelled,
    abandoned,
    closedMergeNotFound: count('closed-merge-not-found'),
    inFlight: count('in-flight'),
    requestToVerificationMs: {
      median: nearestRank(durations, 0.5),
      p90: nearestRank(durations, 0.9),
      measured: durations.length,
      missingTimestamp,
    },
    reviewMinutes: {
      total: sumKnown(attempts.map((attempt) => attempt.reviewMinutes)),
      medianPerVerified: nearestRank(
        verified.flatMap((attempt) => (attempt.reviewMinutes === null ? [] : [attempt.reviewMinutes])),
        0.5,
      ),
      unknownEffort: attempts.filter((attempt) => attempt.reviewMinutes === null).length,
    },
    firstPassRate: rate(reviewed.filter((attempt) => attempt.firstVerdict === 'APPROVED').length, reviewed.length),
    interventionFreeRate: rate(interventionsKnown.filter((attempt) => attempt.interventions === 0).length, interventionsKnown.length),
    interventionsUnknown: verified.length - interventionsKnown.length,
    sevenDay: {
      observed: observed.length,
      observing: merged.length - observed.length,
      regressions: sumKnown(observed.map((attempt) => attempt.regressions)),
      reopens: sumKnown(observed.map((attempt) => attempt.reopensAfterMerge)),
      rollbacks: sumKnown(observed.map((attempt) => attempt.rollbacks)),
      notMeasured: observed.filter((attempt) =>
        attempt.regressions === null && attempt.reopensAfterMerge === null && attempt.rollbacks === null).length,
    },
    cost: {
      ...cost,
      perVerified: verified.length === 0
        ? null
        : { cashUsd: cost.cashUsd / verified.length, planUsd: cost.planUsd / verified.length, unknownUsd: cost.unknownUsd / verified.length },
    },
    issueIds: attempts.map((attempt) => attempt.issueId).sort(),
  };
}

/** The group key of attempts with no environment; NUL cannot appear in a configured environment name. */
export const NOT_DEPLOYED_KEY = '\u0000not-deployed';
const UNKNOWN_COHORT = 'unknown';

function groupKey(attempt: DeliveryAttempt, dimension: DeliveryDimension): string {
  switch (dimension) {
    case 'project':
      return attempt.projectKey;
    case 'workflow':
      return attempt.workflow;
    case 'environment':
      return attempt.environment ?? NOT_DEPLOYED_KEY;
    case 'cohort':
      return attempt.requestedAt === null ? UNKNOWN_COHORT : isoWeek(attempt.requestedAt);
  }
}

function groupLabel(key: string, dimension: DeliveryDimension): string {
  if (dimension === 'environment' && key === NOT_DEPLOYED_KEY) return 'Not deployed';
  if (dimension === 'cohort' && key === UNKNOWN_COHORT) return 'Unknown';
  return key;
}

/** Deduplicate by project and upper-case issue id; the first row wins. */
export function dedupeAttempts(attempts: readonly DeliveryAttempt[]): DeliveryAttempt[] {
  const seen = new Set<string>();
  const unique: DeliveryAttempt[] = [];
  for (const attempt of attempts) {
    const key = `${attempt.projectKey}\u0000${attempt.issueId.toUpperCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(attempt);
  }
  return unique;
}

export function deriveDeliveryMetrics(attempts: readonly DeliveryAttempt[], window: DeliveryWindow): DeliveryMetrics {
  const unique = dedupeAttempts(attempts);
  const groups = {} as Record<DeliveryDimension, DeliveryGroup[]>;
  for (const dimension of DELIVERY_DIMENSIONS) {
    const byKey = new Map<string, DeliveryAttempt[]>();
    for (const attempt of unique) {
      const key = groupKey(attempt, dimension);
      byKey.set(key, [...(byKey.get(key) ?? []), attempt]);
    }
    groups[dimension] = [...byKey.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, members]) => ({ key, label: groupLabel(key, dimension), aggregate: aggregate(members, window) }));
  }
  return { totals: aggregate(unique, window), groups };
}

/** The review tracker's tick, and how recent the last input must be to count the minute as active. */
export const REVIEW_TICK_MS = 60_000;
/** A review-minute POST still pending after this is aborted and dropped, so the next tick can send. */
export const REVIEW_POST_TIMEOUT_MS = 20_000;
const ACTIVITY_EVENTS = ['keydown', 'pointerdown', 'wheel', 'scroll'] as const;

/** POST one review minute; the HTTP status, or null when the request failed (dropped, never replayed). */
async function postReviewMinute(projectKey: string, issueId: string): Promise<number | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REVIEW_POST_TIMEOUT_MS);
  let status: number | null = null;
  try {
    const response = await fetch(reviewActivityPath(projectKey), {
      method: 'POST',
      headers: await dashboardMutationJsonHeaders(),
      body: JSON.stringify({ issueId }),
      signal: controller.signal,
    });
    status = response.status;
  } catch {
    // A timeout or a network error: dropped like any other failure.
  }
  clearTimeout(timer);
  return status;
}

/** Posts active human review minutes for `issueId` while mounted (D-9). Renders nothing. */
export function ReviewActivityTracker({ issueId }: { issueId: string }) {
  const projectKey = useProjectResolver().issue(issueId);
  const { data: enabled = false } = useQuery({
    queryKey: ['settings', 'experimental-features'],
    queryFn: fetchExperimentalFeaturesEnabled,
    staleTime: 30_000,
  });

  useEffect(() => {
    if (!enabled || !projectKey) return undefined;
    let lastInputAt = Number.NEGATIVE_INFINITY;
    let refused = false;
    let sending = false;
    const onInput = () => {
      lastInputAt = Date.now();
    };
    for (const type of ACTIVITY_EVENTS) window.addEventListener(type, onInput, { capture: true, passive: true });

    const tick = async () => {
      if (refused || sending) return;
      if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
      if (Date.now() - lastInputAt > REVIEW_TICK_MS) return;
      sending = true;
      const status = await postReviewMinute(projectKey, issueId);
      sending = false;
      if (status === 401 || status === 403) refused = true;
    };
    const timer = setInterval(() => {
      void tick();
    }, REVIEW_TICK_MS);
    return () => {
      clearInterval(timer);
      for (const type of ACTIVITY_EVENTS) window.removeEventListener(type, onInput, { capture: true });
    };
  }, [enabled, projectKey, issueId]);

  return null;
}
