/**
 * PAN-6144 — a planner rests at a live prompt after finalize (skipKill, PAN-3338),
 * and that rest is not a question. complete-planning journals `planning.finalized`
 * after a successful finalize; enrichment asks plannerHasHandedOff before raising
 * the PAN-2765 turn-end item. Evidence must postdate the planner's CURRENT launch,
 * so a resumed or replanning planner still raises its prose question. Any read
 * failure answers false (the item keeps showing).
 */
import { appendPipelineEntry, readPipelineJournal } from '../cloister/pipeline-journal.js';
import type { AgentState } from '../agents/agent-state-read.js';

type LaunchFields = Pick<AgentState, 'startedAt' | 'launchStartedAt' | 'lastResumeAt'>;
type PlannerFacts = Pick<AgentState, 'id' | 'issueId' | 'workspace'> & LaunchFields;

export interface PlannerHandoffDeps {
  getAgentState: (agentId: string) => LaunchFields | null | undefined;
  readJournal?: typeof readPipelineJournal;
}

/** Latest of startedAt / launchStartedAt / lastResumeAt in epoch ms, or null when none parses. */
export function launchMs(state: Partial<LaunchFields>): number | null {
  const times = [state.startedAt, state.launchStartedAt, state.lastResumeAt]
    .map((value) => (typeof value === 'string' ? Date.parse(value) : Number.NaN))
    .filter((value) => Number.isFinite(value));
  return times.length > 0 ? Math.max(...times) : null;
}

/** Journal a successful finalize. Called once by completePlanningForIssue (FR-6). */
export function recordPlanningFinalized(workspacePath: string, issueId: string, agentId: string): void {
  appendPipelineEntry(workspacePath, {
    type: 'planning.finalized',
    issueId: issueId.toUpperCase(),
    source: 'complete-planning',
    data: { agentId },
  });
}

function finalizedSince(planner: PlannerFacts, since: number, deps: PlannerHandoffDeps): boolean {
  if (!planner.workspace) return false;
  try {
    return (deps.readJournal ?? readPipelineJournal)(planner.workspace).some((e) => (
      e.type === 'planning.finalized'
      && e.issueId.toUpperCase() === planner.issueId.toUpperCase()
      && (e.data?.agentId === undefined || e.data.agentId === planner.id)
      && Date.parse(e.at) >= since
    ));
  } catch {
    return false;
  }
}

function workLaunchedSince(issueId: string, since: number, deps: PlannerHandoffDeps): boolean {
  try {
    const work = deps.getAgentState(`agent-${issueId.toLowerCase()}`);
    const t = work ? launchMs(work) : null;
    return t !== null && t >= since;
  } catch {
    return false;
  }
}

export async function plannerHasHandedOff(planner: PlannerFacts, deps: PlannerHandoffDeps): Promise<boolean> {
  const since = launchMs(planner);
  if (since === null || !planner.issueId) return false;
  return finalizedSince(planner, since, deps) || workLaunchedSince(planner.issueId, since, deps);
}
