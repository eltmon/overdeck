/**
 * The open budget holds as the dashboard lists them (PAN-6517), for
 * `GET /api/budgets/holds` and the needs-you feeds (PAN-7177).
 */
import { parseProjectBudget, periodStart } from '../../../lib/cloister/factory-limits.js';
import { projectBudgetPeriod } from '../../../lib/cloister/factory-limits-scopes.js';
import { type HoldRow, listOpenHolds } from '../../../lib/cloister/factory-limits-store.js';
import { getProjectSync } from '../../../lib/projects.js';

/**
 * D-14: a project hold is listed only while its period is current and the
 * project still has a budget block. An unreadable block keeps its holds listed
 * (they still block launches under the fallback period).
 */
export function isListedHold(hold: Pick<HoldRow, 'kind' | 'scopeKey'>, now: number, projectBudget: unknown): boolean {
  if (hold.kind !== 'project') return true;
  if (projectBudget === undefined) return false;
  const parsed = parseProjectBudget(projectBudget);
  const period = parsed.ok ? parsed.limits.period : projectBudgetPeriod(projectBudget);
  const keyDate = hold.scopeKey.slice(hold.scopeKey.lastIndexOf(':') + 1);
  return keyDate >= new Date(periodStart(period, now)).toISOString().slice(0, 10);
}

function wireHold(hold: HoldRow) {
  return {
    id: hold.id,
    issueId: hold.issueId,
    projectKey: hold.projectKey,
    scope: hold.kind,
    scopeKey: hold.scopeKey,
    reason: hold.reason,
    detail: hold.detail,
    createdAt: new Date(hold.createdAt).toISOString(),
  };
}

/** The rows `GET /api/budgets/holds` answers. */
export function listedBudgetHolds() {
  const now = Date.now();
  return listOpenHolds()
    .filter((hold) => isListedHold(hold, now, hold.kind === 'project' ? getProjectSync(hold.projectKey)?.budget : undefined))
    .map(wireHold);
}
