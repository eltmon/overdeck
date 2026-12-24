/** GET /api/epics/:key, an epic's tickets with their state and pull requests (PAN-7137), and what the operator stored for it (PAN-7138). */
import type { PrReviewState } from "./derived-issue-state"

export type EpicTracker = "jira" | "linear" | "github" | "rally" | "gitlab"
export type EpicTicketStateName =
  | "unknown" | "finished" | "blocked" | "needs-you" | "in-progress" | "merged-not-finished" | "not-started"
export type EpicMatchField = "branch" | "title" | "body" | "commit"

/** A PR that counts for the ticket: Overdeck's own, one adopted for it, or one the operator confirmed. */
export interface EpicPullRequest {
  url: string
  /** "owner/repo", or a GitLab project path. */
  repository: string
  number: number
  title: string | null
  /** `unknown`: the PR is recorded, but could not be read. */
  state: "open" | "merged" | "closed" | "unknown"
  isDraft: boolean
  headRef: string | null
  adopted: boolean
  /** null unless `state` is `open`. */
  checks: "passing" | "failing" | "running" | "unknown" | null
  review: PrReviewState | "unknown" | null
  mergeable: boolean | null
}

/** A PR that names the key only in its body or a commit. */
export interface EpicMention {
  url: string
  repository: string
  number: number
  title: string
  state: "open" | "merged" | "closed"
  headRef: string
  /** Null when the forge gave none. */
  author: string | null
  matchedBy: EpicMatchField[]
}

/** Matched by branch or title. Not answered yet. */
export interface EpicFoundPullRequest extends EpicMention { confirmed: false }

export interface EpicTicket {
  /** `ABC-12`, `US123`, or `owner/repo#12` for a GitHub issue in an unregistered repository. */
  key: string
  title: string
  url: string
  projectKey: string | null
  /** The tracker's own status name. */
  trackerStatus: string | null
  assignee: string | null
  state: EpicTicketStateName
  stateText: string
  agentLive: boolean
  pullRequests: EpicListedPullRequest[]
  /** One of the ticket's own repositories, or its membership record, could not be read. */
  pullRequestsIncomplete: boolean
  found: EpicFoundPullRequest[]
  mentions: EpicMention[]
  leftOut: EpicLeftOutPullRequest[]
  /** The operator's marks. A marked ticket is not in `needed`. */
  optional: { id: number } | null
  replaced: { id: number; by: string } | null
}

export interface EpicPrSearch {
  state: "running" | "done"
  /** Repositories searched, of `total`. */
  done: number
  total: number
  errors: Array<{ repository: string; message: string }>
  /** Keys the search cannot look for (Rally, unregistered GitHub repositories). */
  unsupportedKeys: string[]
}

export interface EpicCounts { total: number; byState: Record<EpicTicketStateName, number> }

/** What an epic says first. `count` is 0 except for `needs-you` and `blocked`. */
export interface EpicSignal { name: "finished" | "needs-you" | "work-finished" | "blocked" | "in-progress"; count: number }

export interface EpicReadResponse {
  key: string
  tracker: EpicTracker
  title: string | null
  url: string | null
  trackerStatus: string | null
  /** Only the tracker decides this. */
  finished: boolean
  children: EpicTicket[] | "unsupported"
  childrenTruncated: boolean
  counts: EpicCounts
  /** `counts` without optional and replaced tickets. */
  needed: EpicCounts
  signal: EpicSignal
  /** The row that keeps the epic in the list of epics. */
  kept: { id: number } | null
  /** Loose PRs that name none of the tickets. */
  attached: EpicAttachedPullRequest[]
  foundCount: number
  prSearch: EpicPrSearch
  /** When the tracker was read, ISO. */
  readAt: string
  stale: boolean
  staleReason?: string
}

/** The body of every answer that is not 200. */
export interface EpicReadError {
  error: string
  /** 502 only: the last good answer, with `stale: true`. */
  lastGood?: EpicReadResponse
}

/** PAN-7138: what the operator stored for an epic. */
export type EpicItemKind = "kept" | "pull-request" | "wait" | "optional" | "replaced" | "confirmed" | "not-this-ticket"
export type EpicWaitUntil = "merged" | "deployed"

/** One stored row. `subject` and `target` are ticket keys or PR refs (`host/owner/repo#12`, GitLab `host/group/project!12`). */
export interface EpicItem {
  id: number
  epicKey: string
  kind: EpicItemKind
  subject: string
  target: string | null
  until: EpicWaitUntil | null
  /** When the operator said "It's deployed", ISO. */
  confirmedAt: string | null
  createdAt: string
}

/** A pull request as it was last read, without its checks and review. */
export interface EpicPullRequestPreview {
  url: string
  repository: string
  number: number
  title: string | null
  author: string | null
  state: "open" | "merged" | "closed" | "unknown"
  isDraft: boolean
  headRef: string | null
  /** The last read failed; this is the state before it. */
  stale: boolean
}

export type EpicWaitStatus = "unknown" | "open" | "closed" | "merged" | "not-deployed" | "deploy-not-visible" | "deployed"

export interface EpicWait {
  id: number
  /** The address of the PR that waits. */
  waitingUrl: string
  /** The PR it waits for. */
  pullRequest: EpicPullRequestPreview
  /** The ticket of that PR: a child it counts for, else a key of a registered project in its title or branch. */
  ticket: string | null
  until: EpicWaitUntil
  done: boolean
  status: EpicWaitStatus
  statusText: string
  confirmedAt: string | null
}

/** A counting PR as an epic lists it. */
export interface EpicListedPullRequest extends EpicPullRequest {
  /** The answer or attachment that made it count; absent for Overdeck's own and adopted ones. */
  itemId?: number
  /** Its last read failed; this is the state before it. */
  stale?: true
  /** It can merge now: open, no draft, mergeable, checks pass, approved on the forge or by Overdeck's merge gate. A wait does not change this. */
  ready?: true
  waits: EpicWait[]
}

/** A found PR the operator said does not belong to the ticket. */
export interface EpicLeftOutPullRequest extends EpicPullRequestPreview { itemId: number }

/** A PR the operator attached to the epic. */
export interface EpicAttachedPullRequest {
  id: number
  author: string | null
  pullRequest: EpicListedPullRequest
  state: EpicTicketStateName
  stateText: string
}

/** One kept epic in GET /api/epics. */
export interface EpicSummary {
  key: string
  /** The `kept` row. */
  id: number
  /** Null until the first read after a restart, like the fields down to `readAt`. */
  title: string | null
  url: string | null
  tracker: EpicTracker | null
  finished: boolean | null
  counts: EpicCounts | null
  needed: EpicCounts | null
  signal: EpicSignal | null
  ticketKeys: string[] | null
  readAt: string | null
  waits: EpicWait[]
}

export interface EpicListResponse { epics: EpicSummary[] }

/** POST /api/epics/:key/items: 201 when a row was created, else 200. */
export interface EpicItemWriteResponse {
  /** Null for a dry run of a new row. */
  item: EpicItem | null
  created: boolean
  /** The PR the row follows. */
  pullRequest: EpicPullRequestPreview | null
}
