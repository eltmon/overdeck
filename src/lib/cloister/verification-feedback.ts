export function buildFinalFailureInstructions(issueId: string): string {
  return `## NEEDS-YOU: Verification stuck

Automatic verification paused after repeated failures so it does not keep spending cycles on the same failing gate.

Fix every reported failure, commit and push the corrections, then run \`pan done ${issueId} -c "<summary>"\`. That command resets verification and returns the latest commit to the normal review, test, and merge pipeline. If you cannot complete the fixes, report the concrete blocker for operator help.`;
}

export function buildAcFailureInstructions(issueId: string): string {
  return `## REQUIRED: Complete all acceptance criteria BEFORE resubmitting

1. Review the incomplete AC above
2. Implement the missing requirements and write tests
3. Commit each finished item with the trailer \`Item: <item-id>\` and push the feature branch
4. Record each finished item and its criteria with \`pan task done ${issueId} <item-id> <item-id>.ac1 …\` — it checks the pushed \`Item:\` trailer; never hand-edit spec or continue files
5. ONLY THEN resubmit: pan review request ${issueId} -m "Completed acceptance criteria"

Do NOT resubmit until all AC are completed.`;
}
