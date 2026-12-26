/**
 * PAN-7420: issues whose pull request Overdeck has stored as merged. A merge is
 * final, but an issue can get new work after it, so this is a reason to look:
 * the live read before the action decides.
 */
import { readStoredMergedPrs } from '../overdeck/stored-merged-prs.js';
import { resolveProjectFromIssueSync } from '../projects.js';

/** The upper-case ids of those with a stored merge. Costs no request. */
export async function issuesStoredAsMerged(issueIds: readonly string[]): Promise<ReadonlySet<string>> {
  const byProject = new Map<string, string[]>();
  for (const issueId of issueIds) {
    const path = resolveProjectFromIssueSync(issueId)?.projectPath;
    if (path) byProject.set(path, [...byProject.get(path) ?? [], issueId]);
  }
  const found = await Promise.all([...byProject].map(([path, ids]) => readStoredMergedPrs(path, ids)));
  return new Set(found.flatMap((merges) => [...merges.keys()]));
}
