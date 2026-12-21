/**
 * Work-start gate for agent spawns (PAN-6516 D-12).
 *
 * `spawnClaimedAgent` (`spawn.ts`) is where `pan start`, the Flywheel and the
 * reactive lifecycle dispatch converge. Before it launches a work agent this
 * gate checks that the workspace has a readable xBRIEF (the existing check,
 * same message) and that the plan's workflow, when it needs an operator
 * approval, was started by an operator now or earlier. Slot spawns and the
 * `strike` and `knowledge` roles are not gated: a slot exists only after the
 * issue's own work start passed this gate. The decision itself is
 * `workflowStartRefusal` in `xbrief/factory-recipes.ts`, shared with the HTTP
 * start route.
 *
 * PAN-6983: first, for every role but `knowledge` and slots included, it
 * refuses an issue that tracks adopted PRs on their own branches
 * (`adoptedBranchWorkRefusal`): no Overdeck agent works on one.
 */

import { readWorkspacePlanSync } from '../xbrief/io.js';
import { workflowStartRefusal, type WorkflowStartRefusal } from '../xbrief/factory-recipes.js';
import { getAgentState } from './agent-state-read.js';
import { resolveAgentStartedBy } from './spawn-prep.js';
import { adoptedBranchWorkRefusal } from '../workspace-manager/issue-members.js';

export class WorkflowApprovalRequiredError extends Error {
  constructor(readonly refusal: WorkflowStartRefusal) {
    super(`${refusal.error} ${refusal.hint}`);
    this.name = 'WorkflowApprovalRequiredError';
  }
}

/** Throws when a work start needs a plan it cannot read, or an operator it does not have. */
export function assertWorkStartAllowed(
  input: { issueId: string; role: 'work' | 'strike' | 'knowledge'; workspace: string; slotItemId?: string; startedBy?: string },
  deps: { readPlan?: typeof readWorkspacePlanSync; readAgentState?: typeof getAgentState; adoptedRefusal?: typeof adoptedBranchWorkRefusal } = {},
): void {
  const adopted = input.role === 'knowledge' ? null : (deps.adoptedRefusal ?? adoptedBranchWorkRefusal)(input.issueId);
  if (adopted) throw new Error(adopted);
  if (input.role !== 'work' || input.slotItemId !== undefined) return;
  const doc = (deps.readPlan ?? readWorkspacePlanSync)(input.workspace);
  if (!doc) throw new Error(`The required xBRIEF checklist for ${input.issueId} is missing or unreadable. Run planning before spawning a work agent.`);
  const prior = (deps.readAgentState ?? getAgentState)(`agent-${input.issueId.toLowerCase()}`);
  const refusal = workflowStartRefusal(doc, { issueId: input.issueId, startedBy: resolveAgentStartedBy(input.startedBy), priorStartedBy: prior?.startedBy });
  if (refusal) throw new WorkflowApprovalRequiredError(refusal);
}
