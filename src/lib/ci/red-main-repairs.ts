/**
 * PAN-7272: which issues have an open pull request that repairs a red `main`.
 *
 * The merge route rule sends such a pull request to the per-PR path, because a
 * batch waits until `main` is green. The scheduler, the executor, the batch and
 * the board ask that rule synchronously, so the red-main patrol
 * (`src/dashboard/server/services/red-main.ts`) keeps the answer here. Derived
 * from GitHub at every look; nothing is stored.
 */
const repairs = new Map<string, ReadonlySet<string>>();

/** The repairs of one project; empty when its `main` is green. */
export function setRedMainRepairs(projectKey: string, issueIds: Iterable<string>): void {
  repairs.set(projectKey, new Set([...issueIds].map((id) => id.toUpperCase())));
}

/** False also while the project was not looked at yet; see {@link redMainRepairsKnown}. */
export function isRedMainRepair(issueId: string): boolean {
  const id = issueId.toUpperCase();
  return [...repairs.values()].some((ids) => ids.has(id));
}

export function redMainRepairsKnown(projectKey: string): boolean {
  return repairs.has(projectKey);
}

export function _resetRedMainRepairsForTests(): void {
  repairs.clear();
}
