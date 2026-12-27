/** A GitHub REST issue as the row the dashboard shows. */
import { mapGitHubStateToCanonical } from '../../../core/state-mapping.js';

interface GitHubLogin {
  login: string;
}

/** The parts of GitHub's answer that a row is made of. */
export interface GitHubRestIssue {
  number: number;
  title: string;
  state?: string;
  /** Why a closed issue was closed: `completed`, `not_planned` or `duplicate`. */
  state_reason?: string | null;
  body?: string | null;
  user?: GitHubLogin | null;
  assignee?: GitHubLogin | null;
  assignees?: GitHubLogin[] | null;
  labels?: Array<string | { name?: string }>;
  sub_issues_summary?: { total: number; completed: number };
  html_url: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

const CLOSED_WITHOUT_WORK_REASONS = new Set(['not_planned', 'duplicate']);

export function gitHubIssueRow(issue: GitHubRestIssue, owner: string, repo: string, issuePrefix: string) {
  const labelNames = issue.labels?.map((l) => (typeof l === 'string' ? l : l.name ?? '')) || [];
  const canonicalStatus = mapGitHubStateToCanonical(issue.state || '', labelNames);
  const identifier = `${issuePrefix}-${issue.number}`;

  const firstAssignee = issue.assignees?.[0] || issue.assignee;

  return {
    id: `github-${owner}-${repo}-${issue.number}`,
    identifier,
    title: issue.title,
    description: issue.body || '',
    author: issue.user?.login || '',
    status: canonicalStatus === 'todo' ? 'Todo' :
            canonicalStatus === 'in_progress' ? 'In Progress' :
            canonicalStatus === 'in_review' ? 'In Review' :
            canonicalStatus === 'verifying_on_main' ? 'Verifying' :
            canonicalStatus === 'done' ? 'Done' :
            canonicalStatus === 'backlog' ? 'Backlog' : 'Todo',
    canonicalStatus,
    state: canonicalStatus,
    // PAN-7627: `canonicalStatus` stays `done`, because `canceled` would hide the issue on other pages.
    ...(issue.state === 'closed' && CLOSED_WITHOUT_WORK_REASONS.has(issue.state_reason ?? '') ? { closedWithoutWork: true as const } : {}),
    priority: labelNames.some((l: string) => l.includes('priority') && l.includes('high')) ? 2 :
              labelNames.some((l: string) => l.includes('priority') && l.includes('urgent')) ? 1 :
              labelNames.some((l: string) => l.includes('priority') && l.includes('low')) ? 4 : 3,
    assignee: firstAssignee ? {
      name: firstAssignee.login,
      email: `${firstAssignee.login}@github`,
    } : undefined,
    labels: labelNames,
    ...(issue.sub_issues_summary && issue.sub_issues_summary.total > 0 ? { subIssues: { total: issue.sub_issues_summary.total, completed: issue.sub_issues_summary.completed } } : {}),
    url: issue.html_url,
    createdAt: issue.created_at,
    updatedAt: issue.updated_at,
    completedAt: issue.closed_at,
    project: {
      id: `github-${owner}-${repo}`,
      name: `${owner}/${repo}`,
      color: '#333',
      icon: 'github',
    },
    source: 'github',
    sourceRepo: `${owner}/${repo}`,
  };
}
