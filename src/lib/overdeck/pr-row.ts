/** One pull request as a listing prints it, whether `gh` or the local GitHub state made the row. */
import type { CheckRow } from '../ci/checks-rule.js';

export interface GhPrRow {
  number?: number;
  url?: string;
  state?: string;
  mergedAt?: string | null;
  mergeable?: string;
  reviewDecision?: string | null;
  reviewRequests?: unknown[];
  /** `completedAt` is present on check runs; the batch window (PAN-4753) reads it as ready-since. */
  statusCheckRollup?: Array<CheckRow & { completedAt?: string | null }>;
  title?: string;
  headRefName?: string;
  isDraft?: boolean;
  baseRefName?: string;
  updatedAt?: string | null;
  closedAt?: string | null;
  author?: { login?: string } | null;
  headRefOid?: string | null;
  /** Closed listing only (PAN-4753): the merge commit the recent-merges strip names. */
  mergeCommit?: { oid?: string | null } | null;
  /** The lines of the body that can name its ticket (`referenceLinesOf`), '' when there is none. Null or absent: not known. */
  referenceLines?: string | null;
  /** True for a fork's PR, which the settled listings leave out (PAN-6285). */
  isCrossRepository?: boolean;
}
