/**
 * Requests of the Start an issue dialog (PAN-6887). Creating uses plain
 * `fetch`, never a React Query mutation: the default mutation options retry
 * network errors, and a retried create can make a second issue.
 */
import {
  projectIssuesPath, projectIssueTrackerPath,
  type CreateProjectIssueRequest, type CreateProjectIssueResponse, type ProjectIssueTrackerView, type ProjectTrackerName,
} from '@overdeck/contracts'
import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport'

export const TRACKER_LABELS: Record<ProjectTrackerName, string> = {
  github: 'GitHub', linear: 'Linear', gitlab: 'GitLab', rally: 'Rally', jira: 'Jira',
}

export const issueTrackerQueryKey = (projectKey: string | undefined) => ['project-issue-tracker', projectKey] as const

export async function fetchIssueTracker(projectKey: string): Promise<ProjectIssueTrackerView> {
  const res = await fetch(projectIssueTrackerPath(projectKey))
  if (!res.ok) throw new Error('Failed to read the project tracker')
  return await res.json() as ProjectIssueTrackerView
}

/** Whether to offer creating an issue. Until the tracker is known the answer is yes; the server refuses what it cannot do. */
export function canCreateIssue(tracker: ProjectIssueTrackerView | undefined): boolean {
  return tracker === undefined || tracker.status === 'ready'
}

export type CreateIssueResult =
  | ({ kind: 'created' } & CreateProjectIssueResponse)
  /** Nothing was created. */
  | { kind: 'failed'; message: string }
  /** The issue may exist, so only a person may send the request again. */
  | { kind: 'uncertain' }

/** The answers that prove nothing was created, with the sentence to show. `create-failed` brings its own. */
const REFUSALS = new Map<string, string>(Object.entries({
  'invalid-body': 'The server could not read the request. Reload the page and try again.',
  'invalid-title': 'The title must have 1 to 256 characters.',
  'invalid-description': 'The description can have at most 65,536 characters.',
  'unknown-project': 'This project is no longer registered in Overdeck.',
  'unsupported-tracker': "GitLab issues can't be created from Overdeck.",
  'no-tracker': 'No tracker is connected to this project.',
  'no-team': 'No tracker is connected to this project.',
  'tracker-auth': 'The tracker needs an API key. Add it in Settings.',
}))

export async function createProjectIssue(projectKey: string, body: CreateProjectIssueRequest): Promise<CreateIssueResult> {
  let headers: Record<string, string>
  try {
    headers = await dashboardMutationJsonHeaders()
  } catch {
    return { kind: 'failed', message: 'Could not reach the dashboard. Nothing was created.' }
  }
  let res: Response
  let data: { issueId?: unknown; url?: unknown; error?: unknown; message?: unknown } | null
  try {
    res = await fetch(projectIssuesPath(projectKey), { method: 'POST', headers, body: JSON.stringify(body) })
    data = await res.json().catch(() => null)
  } catch {
    return { kind: 'uncertain' }
  }
  if (res.ok && typeof data?.issueId === 'string' && typeof data.url === 'string') {
    return { kind: 'created', issueId: data.issueId, url: data.url }
  }
  if (res.status === 401 || res.status === 403) return { kind: 'failed', message: 'You are not allowed to create issues here.' }
  if (!res.ok && typeof data?.error === 'string') {
    if (data.error === 'create-failed') {
      return { kind: 'failed', message: typeof data.message === 'string' && data.message ? data.message : 'The tracker refused the issue.' }
    }
    const message = REFUSALS.get(data.error)
    if (message) return { kind: 'failed', message }
  }
  return { kind: 'uncertain' }
}

export type ConnectGithubResult =
  | { kind: 'connected'; view: ProjectIssueTrackerView }
  /** The repository or the project entry is no longer what the person saw. */
  | { kind: 'changed' }
  | { kind: 'failed' }

/** Accept the offer to keep the project's issues in `githubRepo`. */
export async function connectGithubIssues(projectKey: string, githubRepo: string): Promise<ConnectGithubResult> {
  try {
    const headers = await dashboardMutationJsonHeaders()
    const res = await fetch(projectIssueTrackerPath(projectKey), { method: 'POST', headers, body: JSON.stringify({ githubRepo }) })
    if (res.ok) return { kind: 'connected', view: await res.json() as ProjectIssueTrackerView }
    return { kind: res.status === 409 ? 'changed' : 'failed' }
  } catch {
    return { kind: 'failed' }
  }
}
