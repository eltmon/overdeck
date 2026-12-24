/**
 * PAN-7128 WI-21: the Needs-you rows for operator-push waits.
 *
 * In a project with `push_policy: operator`, `pan done` stops at "ready,
 * waiting for your push" and the derived issue state carries `operatorPush`.
 * Each such issue becomes one blocking decision: the operator pushes (or opens
 * the pull request) next, and the row leaves when the wait closes in the store.
 *
 * The row type is structural (assignable to `Decision`), so this module does
 * not import `useDecisions.ts`, which imports it.
 */
import type { DerivedIssueState, DerivedOperatorPush } from '@overdeck/contracts';

import { formatIssueRef } from './issueLabel';

export const OPERATOR_PUSH_KIND = 'awaitingPush';

export interface OperatorPushDecision {
  id: string;
  source: 'agent';
  label: string;
  issueId: string;
  issueTitle?: string;
  kinds: ReadonlyArray<string>;
  since: string;
  blocking: true;
  operatorPush: DerivedOperatorPush;
}

/** One blocking decision per issue whose derived state carries an operator-push wait. */
export function operatorPushDecisions(
  states: Readonly<Record<string, DerivedIssueState | undefined>>,
  titles: ReadonlyMap<string, string>,
): OperatorPushDecision[] {
  const out: OperatorPushDecision[] = [];
  for (const [issueId, state] of Object.entries(states)) {
    const wait = state?.operatorPush;
    if (!wait) continue;
    const issueTitle = titles.get(issueId);
    out.push({
      id: `operator-push:${issueId}`,
      source: 'agent',
      label: formatIssueRef(issueId, issueTitle) ?? issueId,
      issueId,
      ...(issueTitle ? { issueTitle } : {}),
      kinds: [OPERATOR_PUSH_KIND],
      since: wait.at,
      blocking: true,
      operatorPush: wait,
    });
  }
  return out;
}

/** The command that pushes one repository's issue branch, as `pan done` printed it; `--force` because a squash rewrites it. */
export function operatorPushCommand(repo: DerivedOperatorPush['repos'][number]): string {
  return `git -C ${repo.path} push --force origin HEAD:${repo.branch}`;
}
