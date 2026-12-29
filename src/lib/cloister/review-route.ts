/**
 * PAN-7867: the route of a review dispatch (its mode and reviewer roles) and
 * the rule that explains it. Pure.
 *
 * The rule is worked out beside the routing, never in it: `resolveReviewMode`
 * and the `reviewMode` line in `review-agent.ts` decide, this module only
 * explains. So a wrong explanation cannot change a review.
 */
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
