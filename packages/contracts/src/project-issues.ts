/**
 * PAN-6887: create an issue in a project's own tracker, and what the Start an
 * issue dialog needs to know about that tracker.
 */

/** `POST /api/projects/:projectKey/issues`. */
export interface CreateProjectIssueRequest {
  title: string
  description?: string
}

export interface CreateProjectIssueResponse {
  issueId: string
  url: string
}

export const PROJECT_ISSUE_TITLE_MAX_CHARS = 256
export const PROJECT_ISSUE_DESCRIPTION_MAX_CHARS = 65_536

export type ProjectTrackerName = "github" | "linear" | "gitlab" | "rally" | "jira"

/** `GET /api/projects/:projectKey/issue-tracker`. */
export type ProjectIssueTrackerView =
  | { status: "ready"; tracker: ProjectTrackerName; issuesUrl: string | null }
  | { status: "unsupported"; tracker: "gitlab" }
  | { status: "suggest-github"; githubRepo: string }
  | { status: "unavailable"; tracker: ProjectTrackerName | null; reason: "no-tracker" | "no-team" | "tracker-auth" }

export const projectIssuesPath = (projectKey: string) => `/api/projects/${encodeURIComponent(projectKey)}/issues`
export const projectIssueTrackerPath = (projectKey: string) =>
  `/api/projects/${encodeURIComponent(projectKey)}/issue-tracker`
