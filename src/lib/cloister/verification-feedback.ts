import { issuePushPolicy } from '../projects/push-policy.js';
import { issueStaysLocal } from '../projects/stays-local.js';

/** PAN-7128: only the operator pushes an operator-push issue's branch, so its agent commits locally and reruns pan done. */
const operatorPush = (issueId: string): boolean => issuePushPolicy(issueId) === 'operator';

/** Why the agent commits locally. PAN-8021: nobody pushes for a project that stays on this computer. */
const localCommitReason = (issueId: string): string =>
  issueStaysLocal(issueId) ? 'this project stays on this computer: nothing is pushed' : 'push_policy is operator: only the operator pushes';

/** PAN-8021: ends a feedback text that tells every other project to push; empty for those. */
export const staysLocalNote = (issueId: string): string => issueStaysLocal(issueId)
  ? `\n\nThis project stays on this computer, so push nothing. Commit the fixes, then run \`pan done ${issueId} -c "<summary>"\`: it takes the place of every push, \`pan review request\` and /rebase-and-submit named above.`
  : '';

export function buildFinalFailureInstructions(issueId: string): string {
  return `## NEEDS-YOU: Verification stuck

Automatic verification paused after repeated failures so it does not keep spending cycles on the same failing gate.

${operatorPush(issueId)
    ? `Fix every reported failure, commit the corrections locally (${localCommitReason(issueId)}), then run \`pan done ${issueId} -c "<summary>"\`. ${issueStaysLocal(issueId)
      ? 'That command starts verification and the review again.'
      : 'That command opens a new push wait, and verification runs again on what the operator pushes.'}`
    : `Fix every reported failure, commit and push the corrections, then run \`pan done ${issueId} -c "<summary>"\`. That command resets verification and returns the latest commit to the normal review, test, and merge pipeline.`} If you cannot complete the fixes, report the concrete blocker for operator help.`;
}

export function buildAcFailureInstructions(issueId: string): string {
  if (operatorPush(issueId)) {
    return `## REQUIRED: Complete all acceptance criteria BEFORE resubmitting

1. Review the incomplete AC above
2. Implement the missing requirements and write tests
3. Commit each finished item locally with the trailer \`Item: <item-id>\` (${localCommitReason(issueId)})
4. Record each finished item and its criteria with \`pan task done ${issueId} <item-id> <item-id>.ac1 …\` — it checks the \`Item:\` trailer on the issue branch; never hand-edit spec or continue files
5. ONLY THEN run pan done ${issueId} -c "Completed acceptance criteria"

Do NOT resubmit until all AC are completed.`;
  }
  return `## REQUIRED: Complete all acceptance criteria BEFORE resubmitting

1. Review the incomplete AC above
2. Implement the missing requirements and write tests
3. Commit each finished item with the trailer \`Item: <item-id>\` and push the feature branch
4. Record each finished item and its criteria with \`pan task done ${issueId} <item-id> <item-id>.ac1 …\` — it checks the pushed \`Item:\` trailer; never hand-edit spec or continue files
5. ONLY THEN resubmit: pan review request ${issueId} -m "Completed acceptance criteria"

Do NOT resubmit until all AC are completed.`;
}

/** PAN-7128: the next step after the checklist-completion check lists incomplete ids. */
export function incompleteItemsNextStep(issueId: string, itemIds: readonly string[]): string {
  return operatorPush(issueId)
    ? `Give every listed id its own \`Item: <id>\` body line on a local commit, then close them all in one call: \`pan task done ${issueId} ${itemIds.join(' ')}\`. Then run \`pan done ${issueId}\`.`
    : `Give every listed id its own \`Item: <id>\` body line on a pushed commit, then close them all in one call: \`pan task done ${issueId} ${itemIds.join(' ')}\`. Then resubmit the review request.`;
}
