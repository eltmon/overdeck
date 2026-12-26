/**
 * The planning state of an issue, read from its workspace: whether it has a
 * plan, whether planning is finished, and its task counts. Moved out of
 * `issue-data-service.ts`, which refreshes and serves it.
 */
import { Effect } from 'effect';
import { existsSync } from 'fs';
import { stat } from 'fs/promises';
import { join } from 'path';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { findPlan, readWorkspacePlan } from '../../../lib/xbrief/io.js';
import type { XBriefDocument } from '../../../lib/xbrief/types.js';

/**
 * Compute task progress counts from a cached plan document.
 * Exported for testing.
 */
export function computeTaskCounts(doc: XBriefDocument | null): { completed: number; total: number } | null {
  const items = doc?.plan?.items ?? [];
  if (items.length === 0) return null;
  return { completed: items.filter((i) => i.status === 'completed').length, total: items.length };
}

/**
 * Compute planning-state for an issue via cheap filesystem checks.
 *
 * `isPlanningComplete()` resolves and parses the workspace's xBRIEF plan
 * file. Calling it for every issue on every getSnapshot — which happens once
 * per WS-RPC bootstrap and then every emitted snapshot — would do 870+ sync
 * disk reads per call and starve the dashboard event loop until WS clients
 * timeout. Cache by plan-file mtime so the read happens at most once per file
 * change.
 */
interface PlanningStateCacheEntry {
  result: {
    hasPlan: boolean;
    hasTasks: boolean;
    planningComplete: boolean;
    workspacePath: string;
    taskCounts: { completed: number; total: number } | null;
  };
  planMtimeMs: number; // -1 when no plan file existed at compute time
  continueMtimeMs: number; // -1 when no continue.json existed at compute time
}
const planningStateCache = new Map<string, PlanningStateCacheEntry>();

export const planningStateRefreshInFlight = new Set<string>();
const PLANNING_FINISHED_STATUSES = new Set(['proposed', 'approved', 'pending', 'running', 'completed', 'blocked']);

export function getCachedPlanningState(identifier: string): {
  hasPlan: boolean;
  hasTasks: boolean;
  planningComplete: boolean;
  workspacePath: string;
  taskCounts: { completed: number; total: number } | null;
} {
  try {
    const hit = planningStateCache.get(identifier)?.result;
    if (hit) return hit;
    const resolved = resolveProjectFromIssueSync(identifier);
    const projectPath = resolved?.projectPath ?? '';
    if (!projectPath) {
      return { hasPlan: false, hasTasks: false, planningComplete: false, workspacePath: '', taskCounts: null };
    }
    const workspacePath = join(projectPath, 'workspaces', `feature-${identifier.toLowerCase()}`);
    return { hasPlan: false, hasTasks: false, planningComplete: false, workspacePath, taskCounts: null };
  } catch {
    return { hasPlan: false, hasTasks: false, planningComplete: false, workspacePath: '', taskCounts: null };
  }
}

export async function refreshPlanningState(identifier: string): Promise<boolean> {
  if (planningStateRefreshInFlight.has(identifier)) return false;
  planningStateRefreshInFlight.add(identifier);
  try {
    const resolved = resolveProjectFromIssueSync(identifier);
    const projectPath = resolved?.projectPath ?? '';
    if (!projectPath) return updatePlanningStateCache(identifier, {
      result: { hasPlan: false, hasTasks: false, planningComplete: false, workspacePath: '', taskCounts: null },
      planMtimeMs: -1,
      continueMtimeMs: -1,
    });

    const issueLower = identifier.toLowerCase();
    const workspacePath = join(projectPath, 'workspaces', `feature-${issueLower}`);
    if (!existsSync(workspacePath)) {
      return updatePlanningStateCache(identifier, {
        result: { hasPlan: false, hasTasks: false, planningComplete: false, workspacePath, taskCounts: null },
        planMtimeMs: -1,
        continueMtimeMs: -1,
      });
    }

    const planPath = await Effect.runPromise(findPlan(workspacePath));
    let planMtimeMs = -1;
    if (planPath) {
      try {
        planMtimeMs = (await stat(planPath)).mtimeMs;
      } catch {
        planMtimeMs = -1;
      }
    }

    const continuePath = join(workspacePath, '.pan', 'continue.json');
    let continueMtimeMs = -1;
    try {
      continueMtimeMs = (await stat(continuePath)).mtimeMs;
    } catch {
      continueMtimeMs = -1;
    }

    const cached = planningStateCache.get(identifier);
    if (cached && cached.planMtimeMs === planMtimeMs && cached.continueMtimeMs === continueMtimeMs && cached.result.workspacePath === workspacePath) {
      return false;
    }

    const doc = planPath ? await Effect.runPromise(readWorkspacePlan(workspacePath)) : null;
    const planningComplete = doc?.plan?.status ? PLANNING_FINISHED_STATUSES.has(doc.plan.status) : false;
    const taskCounts = computeTaskCounts(doc);
    return updatePlanningStateCache(identifier, {
      result: { hasPlan: planPath !== null, hasTasks: planningComplete, planningComplete, workspacePath, taskCounts },
      planMtimeMs,
      continueMtimeMs,
    });
  } catch {
    return updatePlanningStateCache(identifier, {
      result: { hasPlan: false, hasTasks: false, planningComplete: false, workspacePath: '', taskCounts: null },
      planMtimeMs: -1,
      continueMtimeMs: -1,
    });
  } finally {
    planningStateRefreshInFlight.delete(identifier);
  }
}

function updatePlanningStateCache(identifier: string, entry: PlanningStateCacheEntry): boolean {
  const prev = planningStateCache.get(identifier);
  const changed = !prev
    || prev.planMtimeMs !== entry.planMtimeMs
    || prev.continueMtimeMs !== entry.continueMtimeMs
    || JSON.stringify(prev.result) !== JSON.stringify(entry.result);
  planningStateCache.set(identifier, entry);
  return changed;
}
