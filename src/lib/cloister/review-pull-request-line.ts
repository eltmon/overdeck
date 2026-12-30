import { resolveProjectReposForIssue } from '../project-repos.js';
import { issueStaysLocal, targetRefOf } from '../projects/stays-local.js';

/** The line of a reviewer's prompt that says where the pull request is. PAN-8021: a stays-local issue has none. */
export function pullRequestLine(issueId: string, branch: string, prUrl?: string): string {
  if (issueStaysLocal(issueId)) {
    const base = targetRefOf(issueId, resolveProjectReposForIssue(issueId)?.[0]?.targetBranch ?? 'main');
    return `Pull request: none; review git diff ${base}...HEAD. This project stays on this computer: run no gh or glab command, and put everything the author must read into your report.`;
  }
  return prUrl ? `PR: ${prUrl}` : `PR: (resolve via: gh pr view ${branch} --json url)`;
}
