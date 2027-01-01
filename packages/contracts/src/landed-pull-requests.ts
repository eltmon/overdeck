/**
 * Which pull requests a commit on the default branch landed (PAN-7629),
 * read from its subject. Shared by the Flywheel and the project page, so that
 * the two agree on what landed.
 */

export interface LandedPullRequest {
  /** Null only for a merge-train batch, whose subject names issues, not numbers. */
  prNumber: number | null;
  /** Upper case; null when the subject names no issue. */
  issueId: string | null;
}

const SQUASH_RE = /\(#(\d+)\)\s*$/;
const MERGE_BUTTON_RE = /^Merge pull request #(\d+) from (\S+)/;
const MERGE_BATCH_RE = /^Merge UAT batch \S+ \(([^)]*)\)/;
const FEATURE_BRANCH_RE = /\/feature\/([a-z]+-?\d+)$/i;
const ISSUE_ID_RE = /\b[A-Z]+-\d+\b/;

/** The pull requests that the commit with this subject landed; empty for any other commit. */
export function pullRequestsLandedBy(subject: string): LandedPullRequest[] {
  const button = MERGE_BUTTON_RE.exec(subject);
  if (button) {
    const issueId = FEATURE_BRANCH_RE.exec(button[2]!)?.[1]?.toUpperCase() ?? null;
    return [{ prNumber: Number(button[1]), issueId }];
  }

  const batch = MERGE_BATCH_RE.exec(subject);
  if (batch) {
    return batch[1]!
      .split(',')
      .map((id) => id.trim().toUpperCase())
      .filter(Boolean)
      .map((issueId) => ({ prNumber: null, issueId }));
  }

  const squash = SQUASH_RE.exec(subject);
  if (squash) return [{ prNumber: Number(squash[1]), issueId: ISSUE_ID_RE.exec(subject)?.[0] ?? null }];
  return [];
}
