/**
 * PAN-6944: the work-prompt sections for an issue that spans registered
 * projects. Both builders return '' for an ordinary issue, so its prompt stays
 * byte-identical. A broken membership record throws `IncompleteMembershipError`
 * from `hasRegisteredMembers`; it propagates so the prompt build fails closed.
 */
import { computeWorkspaceRepoRoots, resolveProjectReposForIssue, type WorkspaceRepoRoot } from '../project-repos.js';
import { hasRegisteredMembers } from '../workspace-manager/issue-members.js';
import { issuePushPolicy } from '../projects/push-policy.js';
import { splitProjectOf } from '../projects/issues-repo.js';
import { staysLocalUnsupported } from '../projects/stays-local.js';
import { repoForTaskId, type XBriefPlan } from '../xbrief/types.js';

/** The ordered member roots (home first), or null for an issue that spans no registered projects. */
function memberRoots(issueId: string, homeWorkspacePath: string): WorkspaceRepoRoot[] | null {
  if (!issueId || !hasRegisteredMembers(issueId)) return null;
  return computeWorkspaceRepoRoots(resolveProjectReposForIssue(issueId), issueId, homeWorkspacePath);
}

/** The member-projects table and its rules, or '' for an ordinary issue. */
export function buildMemberProjectsContext(issueId: string, homeWorkspacePath: string): string {
  const roots = memberRoots(issueId, homeWorkspacePath);
  if (!roots) return '';
  const lines = [
    '## Member Projects (Spanning Issue)',
    '',
    'This issue spans registered projects. Each member project has its own worktree on its own branch:',
    '',
    '| Project | Worktree | Branch | PR target |',
    '|---------|----------|--------|-----------|',
    ...roots.map((root, index) =>
      `| \`${root.repoKey}\`${index === 0 ? ' (home)' : ''} | \`${root.dir}\` | \`${root.sourceBranch}\` | \`${root.targetBranch}\` |`),
    '',
    '**Rules:**',
    `- Task state stays in the home: run \`pan task\` and keep \`.pan/\` in the home workspace (\`${roots[0]!.dir}\`), never in a member worktree.`,
    '- Commit the changes for an item in the worktree of the repo the item is assigned to (its `repo` field; no `repo` means the home). The Task Checkouts list names it for each item.',
    // PAN-7128: one operator member makes the whole issue operator-push; nobody but the operator pushes then.
    ...[staysLocalUnsupported(issueId)].flatMap((reason) => (reason ? [`- Stop and report this: ${reason}`] : [])), // PAN-8021
    issuePushPolicy(issueId) === 'operator'
      ? '- Do NOT push any member branch: `push_policy` is operator for this issue, so commit locally in each worktree and the operator pushes after `pan done`.'
      : splitProjectOf(issueId)
        ? `- Push the member branches with \`pan task push ${issueId.toUpperCase()}\`, which checks and pushes all of them.` // PAN-8090
        : '- Push each member branch: run `git push` inside every worktree you committed to.',
    '',
  ];
  return lines.join('\n');
}

/** Each plan item next to the checkout its commits go in, or '' for an ordinary issue. */
export function buildTaskCheckoutsContext(issueId: string, homeWorkspacePath: string, plan: Pick<XBriefPlan, 'items'>): string {
  const roots = memberRoots(issueId, homeWorkspacePath);
  if (!roots) return '';
  const byKey = new Map(roots.map((root) => [root.repoKey, root]));
  const home = roots[0]!;
  const lines = ['## Task Checkouts', ''];
  for (const item of plan.items) {
    const key = repoForTaskId(plan, item.id) ?? home.repoKey;
    const root = byKey.get(key);
    lines.push(root
      ? `- \`${item.id}\` (${item.title}) → \`${root.dir}\` (${root.repoKey}${root === home ? ', home' : ''})`
      : `- \`${item.id}\` (${item.title}) → repo \`${key}\` is not a member of this issue; stop and report it`);
  }
  return lines.join('\n');
}
