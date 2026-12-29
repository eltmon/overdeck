/**
 * PAN-7867: the route of a review dispatch (its mode and reviewer roles), the
 * rule that explains it, and the words for both. Pure.
 *
 * The rule is worked out beside the routing, never in it: `resolveReviewMode`
 * and the `reviewMode` line in `review-agent.ts` decide, this module only
 * explains. So a wrong explanation cannot change a review.
 */
import { formatUsd } from '@overdeck/contracts';

import type { ReviewMode } from '../config-yaml.js';
import { REVIEW_SUB_ROLES, type ReviewSubRole } from './review-monitor.js';

/**
 * Raise this with every change of a rule below, of the default review mode, or
 * of the roles a mode runs. A record then says which policy it was made under.
 */
export const REVIEW_ROUTE_POLICY_VERSION = 1;

/** `deft`: Deft reviews the issue, so Overdeck dispatches no reviewer. */
export type ReviewRouteMode = ReviewMode | 'deft';

/** `combined` is the one reviewer of a quick review; `synthesis` joins the four lanes of a full one. */
export type ReviewRouteRole = 'combined' | 'synthesis' | ReviewSubRole;

export type ReviewRouteRule =
  | 'deft'
  | 'strike'
  | 'request'
  | 'project-config'
  | 'global-config'
  | 'default'
  | 'unknown';

export interface ReviewRouteRuleInput {
  /** The mode the dispatch runs. */
  mode: ReviewRouteMode;
  /** The mode the caller asked for, when it asked for one. */
  requestedMode?: ReviewMode;
  reviewKind?: 'feature' | 'strike';
  /** The config file that sets `roles.review.mode`, or null when none does. */
  configured: { source: 'project' | 'global'; mode: ReviewMode } | null;
}

/** Why the dispatch runs `mode`; the first rule that matches wins. */
export function reviewRouteRule(input: ReviewRouteRuleInput): ReviewRouteRule {
  if (input.mode === 'deft') return 'deft';
  if (input.reviewKind === 'strike') return 'strike';
  if (input.requestedMode) return 'request';
  // The mode that runs when no file sets one (`resolveReviewMode`).
  if (!input.configured) return input.mode === 'quick' ? 'default' : 'unknown';
  if (input.configured.mode !== input.mode) return 'unknown';
  return input.configured.source === 'project' ? 'project-config' : 'global-config';
}

/** The reviewer roles `mode` runs, and those it leaves out. */
export function reviewRouteRoles(mode: ReviewRouteMode): { chosen: ReviewRouteRole[]; skipped: ReviewRouteRole[] } {
  const all: ReviewRouteRole[] = ['combined', ...REVIEW_SUB_ROLES, 'synthesis'];
  const runs = (role: ReviewRouteRole): boolean =>
    mode === 'quick' ? role === 'combined' : mode === 'full' && role !== 'combined';
  return { chosen: all.filter(runs), skipped: all.filter((role) => !runs(role)) };
}

/** What the reviewers of one decision cost. Sums are null, never 0, while nothing with a price is recorded. */
export interface ReviewRouteCost {
  billedUsd: number | null;
  coveredUsd: number | null;
  /** Calls that used tokens but have no price. */
  unpricedCalls: number;
  /** Chosen roles no usage is recorded for. */
  rolesWithoutUsage: ReviewRouteRole[];
}

export interface ReviewRouteOutcome {
  verdict: 'APPROVED' | 'CHANGES_REQUESTED';
  /** When the reviewer gave the verdict; earlier than `verdictAt` when it was held until verification passed. */
  reviewerDoneAt: number;
  verdictAt: number;
  /** One entry per chosen role; null digests for a report that was missing or too large. */
  reports: Array<{ role: ReviewRouteRole; sha256: string | null; bytes: number | null }>;
  prUrl: string | null;
}

/** One recorded routing decision, with its outcome when the run gave a verdict. Times are epoch ms. */
export interface ReviewRouteView {
  id: number;
  issueId: string;
  runId: string | null;
  /** A full SHA, or `repo@sha …` for a polyrepo; null when it could not be read. */
  commitRef: string | null;
  mode: ReviewRouteMode;
  rule: ReviewRouteRule;
  policyVersion: number;
  chosenRoles: ReviewRouteRole[];
  skippedRoles: ReviewRouteRole[];
  /** Plan items the reviewed commits name; null when git could not be read. */
  planItems: string[] | null;
  decidedAt: number;
  outcome: ReviewRouteOutcome | null;
  /** From the decision to the end of the review; null without an outcome. */
  elapsedMs: number | null;
  /** A later decision of the same issue exists. */
  superseded: boolean;
  cost: ReviewRouteCost;
}

const WHY: Record<ReviewRouteRule, string> = {
  deft: 'the issue runs on Deft',
  strike: 'a strike pull request always gets a quick review',
  request: 'this mode was chosen for this run',
  'project-config': 'the project config file sets roles.review.mode',
  'global-config': 'config.yaml sets roles.review.mode',
  default: 'nothing sets roles.review.mode, so the default applies',
  unknown: 'Overdeck could not tell which setting chose it',
};

const ROUTE: Record<ReviewRouteMode, { route: string; skipped: string }> = {
  quick: {
    route: 'quick, one reviewer for correctness, security, performance and requirements',
    skipped: 'the four separate reviewers and the synthesis',
  },
  full: {
    route: 'full, four reviewers (security, correctness, performance, requirements) and a synthesis',
    skipped: 'the combined reviewer',
  },
  none: { route: 'none, no AI review', skipped: 'every reviewer' },
  deft: { route: 'Deft reviews this issue', skipped: 'every Overdeck reviewer' },
};

function minutesText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'less than 1 min';
  if (minutes < 60) return `${minutes} min`;
  return minutes % 60 === 0 ? `${minutes / 60} h` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function costText({ billedUsd, coveredUsd, unpricedCalls, rolesWithoutUsage }: ReviewRouteCost, chosen: readonly ReviewRouteRole[]): string {
  const gaps = [
    ...(rolesWithoutUsage.length === chosen.length ? ['no usage recorded for the reviewers']
      : rolesWithoutUsage.length > 0 ? [`no usage recorded for ${rolesWithoutUsage.join(', ')}`] : []),
    ...(unpricedCalls > 0 ? [unpricedCalls === 1 ? '1 call has no price' : `${unpricedCalls} calls have no price`] : []),
  ].join('; ');
  if (billedUsd === null || coveredUsd === null) return `Cost: not known (${gaps}).`;
  const atLeast = gaps ? 'at least ' : '';
  const sum = coveredUsd === 0 ? formatUsd(billedUsd)
    : billedUsd === 0 ? `${formatUsd(coveredUsd)}, covered by a subscription`
      : `${formatUsd(billedUsd)}, and ${formatUsd(coveredUsd)} covered by a subscription`;
  return `Cost: ${atLeast}${sum}${gaps ? ` (${gaps})` : ''}.`;
}

/** The words for one record. The dashboard and `pan show` print these, and no other place has its own. */
export function describeReviewRoute(view: ReviewRouteView): { decision: string; outcome: string | null } {
  const { route, skipped } = ROUTE[view.mode];
  const { outcome } = view;
  const commit = view.mode !== 'deft' && view.commitRef && /^[0-9a-f]{40,64}$/.test(view.commitRef) ? `, at ${view.commitRef.slice(0, 8)}` : '';
  const reviewed = view.mode === 'quick' || view.mode === 'full';
  const decision = [
    `Review route: ${route}${commit}.`,
    `Why: ${WHY[view.rule]}.`,
    `Skipped: ${skipped}.`,
    `Policy ${view.policyVersion}.`,
    ...(view.planItems?.length ? [`Plan items: ${view.planItems.join(', ')}.`] : []),
    ...(reviewed && !outcome ? [view.superseded ? 'No verdict was recorded.' : 'No verdict yet.'] : []),
  ].join(' ');
  if (!outcome) return { decision, outcome: null };
  const missing = outcome.reports.filter((report) => report.sha256 === null).map((report) => report.role);
  return {
    decision,
    outcome: [
      `${view.mode === 'full' ? 'Full' : 'Quick'} review: ${outcome.verdict === 'APPROVED' ? 'approved' : 'changes requested'} after ${minutesText(outcome.reviewerDoneAt - view.decidedAt)}.`,
      costText(view.cost, view.chosenRoles),
      ...(missing.length > 0 ? [`Reports missing: ${missing.join(', ')}.`] : []),
    ].join(' '),
  };
}
