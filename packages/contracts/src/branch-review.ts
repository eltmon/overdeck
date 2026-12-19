// PAN-6703: the branch review view at `/review` diffs a local branch against
// its base (PR-style) without a conversation. These are the wire types of
// `GET /api/diffs/branches` and `GET /api/diffs/review-repos`, and
// `branchReviewPath` builds the page URL for the dashboard and `pan review-branch`.

/** The dashboard pathname of the branch review page. */
export const BRANCH_REVIEW_PATHNAME = "/review";

export type BranchReviewMode = "two-dot" | "three-dot";

export interface ReviewBranchUpstream {
  ref: string;
  ahead: number;
  behind: number;
  gone: boolean;
}

export interface ReviewBranch {
  name: string;
  sha: string;
  subject: string;
  date: string;
  /** Commits ahead of the default base, capped at 1000 (Decision D4). */
  ahead: number;
  aheadCapped: boolean;
  /** Commits ahead of `base` (the parent's index for a stacked branch, else `ahead`). */
  aheadOfBase: number;
  /** Stack parent (Decision D4), or null. */
  parent: string | null;
  /** parent ?? defaultBase.ref */
  base: string;
  upstream: ReviewBranchUpstream | null;
}

export interface ReviewBranchesResponse {
  repoRoot: string;
  defaultBase: { ref: string; sha: string } | null;
  branches: ReviewBranch[];
  truncated: boolean;
}

export interface ReviewRepo {
  name: string;
  path: string;
}

export interface ReviewReposResponse {
  projects: Array<{ key: string; name: string; repos: ReviewRepo[] }>;
}

/** Builds `/review?...`; empty or missing fields are left out of the query. */
export function branchReviewPath(input: {
  project?: string;
  repo?: string;
  base?: string;
  head?: string;
  mode?: BranchReviewMode;
}): string {
  const params = new URLSearchParams();
  if (input.project) params.set("project", input.project);
  if (input.repo) params.set("repo", input.repo);
  if (input.base) params.set("diffBase", input.base);
  if (input.head) params.set("diffHead", input.head);
  if (input.mode) params.set("diffMode", input.mode);
  const query = params.toString();
  return query ? `${BRANCH_REVIEW_PATHNAME}?${query}` : BRANCH_REVIEW_PATHNAME;
}
