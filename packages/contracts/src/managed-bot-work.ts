/**
 * PAN-8191: an issue or a pull request that somebody sent to a managed bot. See docs/managed-bots/work.md.
 *
 * `parseManagedBotWorkTarget` reads what a person points at and nothing else: it does not know a project and asks nobody.
 * The repository is part of what it answers, so the same number in two repositories is never one target.
 */
import { type ParsedPullRequestRef, parsePullRequestRef } from "./pull-request-ref"
import { parseTrackerIssueUrl, type TrackerIssueUrlRef } from "./tracker-issue-ref"

export const MANAGED_BOT_WORK_TARGET_MAX = 2_000
export const MANAGED_BOT_WORK_NOTE_MAX = 4_000
export const MANAGED_BOT_WORK_MAX_COMMENTS = 10
/** All selected comments together. */
export const MANAGED_BOT_WORK_COMMENTS_MAX = 10_000

export type ManagedBotWorkProvider = "github" | "gitlab" | "jira" | "linear" | "rally"

/** What an address or an id names. */
export type ManagedBotWorkRef =
  | { readonly kind: "pull-request"; readonly pullRequest: ParsedPullRequestRef }
  | { readonly kind: "issue"; readonly issue: TrackerIssueUrlRef }
  | { readonly kind: "gitlab-issue"; readonly host: string; readonly repository: string; readonly number: number }
  /** An issue by its Overdeck id. */
  | { readonly kind: "id"; readonly issueId: string }
  /** A row of a GitHub project whose address does not say which issue it is, such as a draft. */
  | { readonly kind: "row-without-issue" }

const PROJECT_ROW_PATH = /^\/(?:orgs|users)\/[\w.-]+\/projects\/\d+(?:\/|$)/i
const GITLAB_ISSUE_PATH = /^\/((?:[\w.-]+\/)+[\w.-]+)\/-\/(?:issues|work_items)\/(\d+)(?:\/|$)/i
const ISSUE_ID = /^(?:[a-z][a-z0-9]*-\d+|[a-z]{1,3}\d+)$/i

function addressOf(text: string): URL | null {
  try {
    const url = new URL(text)
    return url.protocol === "https:" || url.protocol === "http:" ? url : null
  } catch {
    return null
  }
}

/** The issue of a project row: GitHub puts it into the address as `issue=<owner>|<repository>|<number>`. */
function rowIssue(url: URL): ManagedBotWorkRef {
  const [owner = "", repository = "", number = "", ...more] = (url.searchParams.get("issue") ?? "").split("|")
  const issue = more.length === 0 && /^\d+$/.test(number) ? parseTrackerIssueUrl(`https://github.com/${owner}/${repository}/issues/${number}`) : null
  return issue ? { kind: "issue", issue } : { kind: "row-without-issue" }
}

/** Null for a text that names no issue and no pull request. An address of one comment names the issue it is in. */
export function parseManagedBotWorkTarget(input: string): ManagedBotWorkRef | null {
  const text = input.trim()
  if (text === "" || text.length > MANAGED_BOT_WORK_TARGET_MAX) return null
  if (ISSUE_ID.test(text)) return { kind: "id", issueId: text.toUpperCase() }
  const url = addressOf(/^[\w.-]+\.[a-z]{2,}(?::\d+)?\//i.test(text) ? `https://${text}` : text)
  if (!url) return null
  if (url.host.toLowerCase() === "github.com" && PROJECT_ROW_PATH.test(url.pathname)) return rowIssue(url)
  const pullRequest = parsePullRequestRef(url.href)
  if (pullRequest) return { kind: "pull-request", pullRequest }
  const gitlab = GITLAB_ISSUE_PATH.exec(url.pathname)
  if (gitlab) {
    const number = Number(gitlab[2])
    return Number.isSafeInteger(number) && number > 0
      ? { kind: "gitlab-issue", host: url.host.toLowerCase(), repository: gitlab[1]!.toLowerCase(), number }
      : null
  }
  const issue = parseTrackerIssueUrl(url.origin + url.pathname)
  return issue && { kind: "issue", issue }
}

export interface ManagedBotWorkTarget {
  readonly provider: ManagedBotWorkProvider
  readonly kind: "issue" | "pull-request"
  /** `owner/repo#12`, `group/repo!12` or the id of the ticket. */
  readonly ref: string
  readonly url: string | null
}

/**
 * - `change`: an issue of Overdeck stands behind it, so code can be changed through that issue.
 * - `investigate`: none does. The bot reads and reports.
 */
export type ManagedBotWorkMode = "change" | "investigate"

/** One request to a bot to work on something. Its id goes with everything that is done for it. */
export interface ManagedBotWork {
  readonly id: string
  readonly botId: string
  readonly target: ManagedBotWorkTarget
  readonly projectKey: string
  readonly issueId: string | null
  readonly mode: ManagedBotWorkMode
  /** `chat`: the bot works on it in `chatId`. `agent`: work on the issue ran already, and `agentId` was told. */
  readonly route: "chat" | "agent"
  readonly chatId: string | null
  readonly agentId: string | null
  readonly createdAt: string
}

/** The body of `POST /api/managed-bots/:id/work`. */
export interface ManagedBotWorkInput {
  /** The address of the issue or the pull request, or the id of the issue. */
  readonly target: string
  readonly note?: string
  /** Texts of comments the person picked. */
  readonly comments?: readonly string[]
  readonly files?: readonly { readonly name: string; readonly type: string; readonly contentBase64: string }[]
  readonly operationId: string
}

/** Whether one bot can take a target now. */
export interface ManagedBotWorkChoice {
  readonly botId: string
  readonly name: string
  readonly hostId: string
  /** Null for somebody who is not the operator. */
  readonly hostLabel: string | null
  /** Why it cannot be chosen; null when it can. */
  readonly refusal: { readonly code: string; readonly error: string } | null
}

/** The answer of `GET /api/managed-bots/work/targets?target=`. */
export interface ManagedBotWorkChoices {
  readonly target: ManagedBotWorkTarget
  readonly issueId: string | null
  readonly mode: ManagedBotWorkMode
  /** An agent works on the issue now, so a request goes to it. */
  readonly running: boolean
  readonly bots: readonly ManagedBotWorkChoice[]
}
