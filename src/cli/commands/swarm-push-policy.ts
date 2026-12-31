/**
 * PAN-7128: `pan swarm`, `pan swarm dispatch` and `pan swarm reset` push and merge slot branches
 * through origin, so they refuse an operator-push issue before any worktree exists. A private ticket
 * is refused too: its plan is not in the code repository (PAN-8090). Split out of
 * swarm.ts, which sits at the file-size ceiling.
 */
import chalk from 'chalk';

import { splitWorkflowRefusal } from '../../lib/projects/plan-place.js';
import { operatorPushWorkflowRefusal } from '../../lib/projects/push-policy.js';

/** True, after printing the refusal, when the issue's project sets `push_policy: operator` or `issues_repo`. */
export function refusedForOperatorPush(issueId: string, out: { error: (line: string) => void }): boolean {
  const refusal = operatorPushWorkflowRefusal(issueId) ?? splitWorkflowRefusal(issueId);
  if (refusal) out.error(chalk.red(refusal));
  return refusal !== null;
}
