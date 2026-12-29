/**
 * What limits a launch (PAN-6517 D-8): the run budget pinned in the plan, the
 * project's `budget:` block and the running order book that lists the issue.
 * Read from the files at each check, for the launch gate
 * (`factory-limits-gate.ts`) and the reservation sweep (`budget-reconcile.ts`).
 */
import { join } from 'node:path';

import type { OrderBook } from '@overdeck/contracts';

import { listBooks } from '../orders/resolver.js';
import { getProjectPanPaths } from '../pan-dir/paths.js';
import { extractPrefix } from '../issue-id.js';
import { homeOfSharedTicket } from '../project-tracker-type.js';
import { getIssuePrefix, getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import { readWorkflowPin } from '../xbrief/factory-recipes.js';
import { readWorkspacePlanSync } from '../xbrief/io.js';
import type { XBriefDocument } from '../xbrief/types.js';
import { loadCloisterConfigSync } from './config.js';
import {
  type AttemptInput,
  bookScopeKey,
  type BudgetParse,
  type BudgetPeriod,
  parseBookBudget,
  parseProjectBudget,
  parseRunBudget,
  periodStart,
  projectScopeKey,
  runScopeKey,
  type ScopeLimits,
} from './factory-limits.js';
import type { LaunchScope } from './factory-limits-store.js';

export interface GatheredLaunch {
  scopes: LaunchScope[];
  attempt: AttemptInput;
  estimate: number;
}

/** `[budgets] enforce`; while it is off no launch path touches the ledger. */
export function budgetsEnforced(): boolean {
  return loadCloisterConfigSync().budgets?.enforce === true;
}

/** `prefix.field`, or just `prefix` when the whole budget (field `budget`) was unreadable. */
function fieldPath(prefix: string, field: string): string {
  return field === 'budget' ? prefix : `${prefix}.${field}`;
}

/** The run budget pinned by PAN-6516, or the field that made it unreadable. */
function runLimits(planDoc: XBriefDocument | null): BudgetParse<ScopeLimits> {
  if (!planDoc) return { ok: true, limits: {} };
  const pin = readWorkflowPin(planDoc);
  if (pin.status === 'none') return { ok: true, limits: {} };
  if (pin.status === 'invalid') return { ok: false, field: 'plan.metadata.workflow' };
  const resolved: unknown = pin.pin.resolved;
  if (resolved === undefined) return { ok: true, limits: {} };
  if (typeof resolved !== 'object' || resolved === null || Array.isArray(resolved)) return { ok: false, field: 'plan.metadata.workflow.resolved' };
  const budget = (resolved as { budget?: unknown }).budget;
  if (budget === undefined) return { ok: true, limits: {} };
  const parsed = parseRunBudget(budget);
  return parsed.ok ? parsed : { ok: false, field: fieldPath('plan.metadata.workflow.resolved.budget', parsed.field) };
}

/** The period a project's budget block names, for its scope key even when the block is otherwise invalid. */
export function projectBudgetPeriod(raw: unknown): BudgetPeriod {
  const period = typeof raw === 'object' && raw !== null ? (raw as { period?: unknown }).period : undefined;
  return period === 'week' || period === 'month' ? period : 'day';
}

/** The scopes, the attempt and the estimate of one launch, read from the configuration files now. */
export function gatherLaunch(issueId: string, agentId: string, planDoc: XBriefDocument | null, model: string | null, now: number): GatheredLaunch {
  const issue = issueId.toUpperCase();
  const reserve = loadCloisterConfigSync().budgets?.reserve_usd ?? 0;
  if (typeof reserve !== 'number' || !Number.isFinite(reserve) || reserve < 0) {
    throw new Error('budgets.reserve_usd must be a number of at least 0');
  }
  const scopes: LaunchScope[] = [{ kind: 'run', key: runScopeKey(issue), limits: runLimits(planDoc), spend: { kind: 'issue', issueId: issue } }];

  const resolved = resolveProjectFromIssueSync(issue);
  const projectKey = resolved?.projectKey ?? '';
  let bookId: string | undefined;
  if (resolved) {
    const project = getProjectSync(resolved.projectKey);
    if (project?.budget !== undefined) {
      const parsed = parseProjectBudget(project.budget);
      const period = parsed.ok ? parsed.limits.period : projectBudgetPeriod(project.budget);
      scopes.push({
        kind: 'project',
        key: projectScopeKey(resolved.projectKey, period, now),
        limits: parsed.ok ? { ok: true, limits: parsed.limits } : { ok: false, field: fieldPath('budget', parsed.field) },
        spend: {
          kind: 'prefix',
          prefix: getIssuePrefix(project) ?? extractPrefix(issue) ?? issue.split('-')[0]!,
          counts: (id) => {
            const home = homeOfSharedTicket(id);
            return home === undefined || home?.projectKey === resolved.projectKey;
          },
        },
        periodStart: periodStart(period, now),
      });
    }
    const book = listBooks(getProjectPanPaths(resolved.projectPath).panDir)
      .find((candidate: OrderBook) => candidate.status === 'running' && candidate.items.some((item) => item.issue.toUpperCase() === issue));
    if (book) {
      bookId = book.id;
      const parsed = book.settings.budget === undefined ? { ok: true as const, limits: {} } : parseBookBudget(book.settings.budget);
      scopes.push({
        kind: 'book',
        key: bookScopeKey(resolved.projectKey, book.id),
        limits: parsed.ok ? parsed : { ok: false, field: fieldPath('settings.budget', parsed.field) },
        spend: { kind: 'issues', issueIds: book.items.map((item) => item.issue.toUpperCase()) },
      });
    }
  }

  const attempt: AttemptInput = { runKey: runScopeKey(issue), issueId: issue, projectKey, agentId, model };
  if (bookId !== undefined) attempt.bookId = bookId;
  const planUid = planDoc?.plan?.uid;
  if (typeof planUid === 'string') attempt.planUid = planUid;
  return { scopes, attempt, estimate: reserve };
}

/** The same for a delegated launch: its run budget is in the issue workspace's plan, not in a worker's worktree. */
export function gatherDelegated(issueId: string, now: number): GatheredLaunch & { workspace: string } {
  const projectPath = resolveProjectFromIssueSync(issueId.toUpperCase())?.projectPath;
  const workspace = projectPath === undefined ? '' : join(projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);
  return { ...gatherLaunch(issueId, '', workspace === '' ? null : readWorkspacePlanSync(workspace), null, now), workspace };
}
