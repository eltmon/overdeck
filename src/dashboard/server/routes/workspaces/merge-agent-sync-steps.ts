/**
 * PAN-6383: the steps a work agent follows to bring its branch up to date with
 * the target branch after the server could not do it itself.
 *
 * The agent git guard (`src/lib/launcher-git-guard.ts`) refuses `git rebase`
 * and force pushes, so the steps merge instead. `pan sync-main` merges the
 * target and never pushes; on a real conflict it aborts the merge, so the
 * agent merges again and resolves the conflict in the merge commit. The push
 * is a plain fast-forward. `agentPushRefusal` (`merge-agent-push.ts`) accepts
 * such a merge as long as the reviewed commits are unchanged.
 */
export function syncBranchSteps(issueId: string, targetBranch: string): string {
  return [
    `1. Run \`pan sync-main ${issueId}\`. It merges origin/${targetBranch} into your branch and never pushes.`,
    `2. If it reports conflicts, run \`git fetch origin ${targetBranch}\` and \`git merge origin/${targetBranch}\`, resolve each conflict, \`git add\` the files and \`git commit\` the merge. Add, squash, reword or amend no other commit.`,
    '3. Push with a plain `git push origin HEAD`.',
    '',
    'Never run `git rebase` or force-push: the Overdeck git guard refuses both.',
  ].join('\n');
}
