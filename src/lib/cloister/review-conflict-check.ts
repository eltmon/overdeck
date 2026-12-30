/** Whether a review has to wait because its branch conflicts with main (moved out of review-agent.ts, PAN-7497). */
import type { ListBranchPullRequests } from '../github-pr-lookup.js';
import { buildRealConflictGateDeps, getCachedConflictGateMergeability, resolveConflictGate } from './conflict-gate.js';
import { getPrFacts } from './pr-facts.js';
import { issueStaysLocal } from '../projects/stays-local.js';

/** Why the review waits, or null. A fresh local probe answers without any read. */
export async function conflictDeferral(issueId: string, workspace: string, listPullRequests: ListBranchPullRequests): Promise<string | null> {
  if (issueStaysLocal(issueId)) return null; // PAN-8021: `pan done` looked for a conflict, and the merge looks again.
  const cached = getCachedConflictGateMergeability(issueId);
  if (cached === 'conflicts') return 'merge conflict with main must be resolved before review dispatch';
  if (cached === 'unknown') return 'mergeability against main could not be verified; deferring review conservatively';
  const gate = await resolveConflictGate(issueId, workspace, 'main', buildRealConflictGateDeps({
    getFacts: (id) => getPrFacts(id, {}, { listPullRequests }),
  }));
  return gate.gated ? gate.reason ?? 'merge conflict must be resolved first' : null;
}
