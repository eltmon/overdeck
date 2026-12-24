/**
 * PAN-7128: `pan swarm`, `pan swarm dispatch` and `pan swarm reset` push and merge slot branches
 * through origin, so they refuse an operator-push issue before any worktree exists. Split out of
 * swarm.ts, which sits at the file-size ceiling.
 */
import chalk from 'chalk';

import { operatorPushWorkflowRefusal } from '../../lib/projects/push-policy.js';

/** True, after printing the refusal, when the issue's project sets `push_policy: operator`. */
export function refusedForOperatorPush(issueId: string, out: { error: (line: string) => void }): boolean {
  const refusal = operatorPushWorkflowRefusal(issueId);
  if (refusal) out.error(chalk.red(refusal));
  return refusal !== null;
}
