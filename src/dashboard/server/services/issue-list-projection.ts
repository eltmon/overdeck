/**
 * PAN-6485: list-level projection for issues served by `GET /api/issues` and
 * the ReadModel WebSocket snapshot. Cuts multi-kilobyte markdown descriptions
 * to a 512-character prefix and sets `descriptionTruncated: true`, matching
 * `stripSnapshotForCache` and `useIssueRecord` (PAN-6446). Single-issue reads
 * (`GET /api/issues/:id`) and `?includeDescriptions=1` bypass this projection.
 */

export const LIST_DESCRIPTION_LIMIT = 512;

export function projectIssueForList<T>(issue: T): T {
  if (!issue || typeof issue !== 'object') return issue;
  const description = (issue as { description?: unknown }).description;
  if (typeof description !== 'string' || description.length <= LIST_DESCRIPTION_LIMIT) {
    return issue;
  }
  return {
    ...(issue as Record<string, unknown>),
    description: description.slice(0, LIST_DESCRIPTION_LIMIT),
    descriptionTruncated: true,
  } as T;
}

export function projectIssuesForList<T>(issues: readonly T[]): T[] {
  return issues.map((issue) => projectIssueForList(issue));
}
