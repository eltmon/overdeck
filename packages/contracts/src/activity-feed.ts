// Activity feed (PAN-6732): the audience of an Activity row, and the fold that turns stored events
// into what a person reads — one row per issue, plus a few system rows.
//
// Pure and shared. The server projection (activity-feed-projection.ts) applies events to a
// `createActivityFeedFold` and broadcasts each changed row; the client holds the flat rows and calls
// `composeFeed`, because groups and sections depend on the time and the selected project.
//
// Stages come from stage facts (planning.started, issue.statusChanged, agent.created and the
// server-only pipeline.journal), never from Activity message text (D-3). An agent's stop
// moves no stage; it only settles the permission requests that agent left open (PAN-6848). Nothing here is stored.

import { ISSUE_WORDS } from "./issue-words"
import { NO_OPERATOR_DECISION, nextOperatorDecision, type OperatorDecisionState } from "./operator-decision"
import { PHONE_ISSUE_EVENT_LABELS } from "./phone-notifications"

/**
 * Where an Activity row is shown. `feed`: the operator must know. `timeline`: one issue's history.
 * `diagnostic`: debugging only.
 */
export type ActivityAudience = "feed" | "timeline" | "diagnostic"

/** PAN-7259: opens the id of the entry that says why automatic close-out leaves a merged issue open. */
export const CLOSE_OUT_HOLD_ACTIVITY_PREFIX = "auto-close-out-hold:"

/** A row stored before PAN-6732, or with an unknown value, is diagnostic (D-5). */
export function audienceOf(entry: { readonly audience?: unknown } | null | undefined): ActivityAudience {
  const audience = entry?.audience
  return audience === "feed" || audience === "timeline" ? audience : "diagnostic"
}

// ─── Stages ──────────────────────────────────────────────────────────────────

export type FeedStage =
  | "planning"
  | "planned"
  | "working"
  | "in-review"
  | "fixing-checks"
  | "approved"
  | "merged"
  | "closed"
  | "blocked"
  | "could-not-merge"
  | "could-not-start"
  | "planning-failed"
  | "failed"
  | "needs-you"
  | "notice"

/** Style-guide signal: amber = human, blue = machine, purple = specialist, emerald = outcome, red = broken. */
export type FeedSignal = "human" | "machine" | "specialist" | "outcome" | "broken" | "neutral"

/** A stage that is a state of the issue has the word of that state (PAN-8028). The others are events. */
export const FEED_STAGE_META: Readonly<Record<FeedStage, { readonly label: string; readonly signal: FeedSignal }>> = {
  planning: { label: ISSUE_WORDS.planning, signal: "specialist" },
  planned: { label: ISSUE_WORDS.plannedNotStarted, signal: "neutral" },
  working: { label: ISSUE_WORDS.building, signal: "machine" },
  "in-review": { label: ISSUE_WORDS.inReview, signal: "specialist" },
  "fixing-checks": { label: "Fixing checks", signal: "machine" },
  approved: { label: "Approved", signal: "outcome" },
  merged: { label: ISSUE_WORDS.merged, signal: "outcome" },
  closed: { label: ISSUE_WORDS.closed, signal: "outcome" },
  blocked: { label: "Blocked", signal: "neutral" },
  "could-not-merge": { label: "Could not merge", signal: "broken" },
  "could-not-start": { label: "Could not start", signal: "broken" },
  "planning-failed": { label: "Planning failed", signal: "broken" },
  failed: { label: "Failed", signal: "broken" },
  "needs-you": { label: ISSUE_WORDS.needsYou, signal: "human" },
  notice: { label: "Notice", signal: "neutral" },
}

// ─── Rows ────────────────────────────────────────────────────────────────────

export interface FeedTrailStep {
  readonly stage: FeedStage
  readonly at: string
}

export interface FeedIssueRow {
  readonly kind: "issue"
  /** `issue:<ID>` */
  readonly key: string
  readonly issueId: string
  readonly projectKey: string | null
  readonly title: string | null
  readonly stage: FeedStage
  /** One sentence: the newest stage fact, the open question, or the failure. */
  readonly summary: string
  readonly at: string
  /** Oldest first. */
  readonly trail: readonly FeedTrailStep[]
  readonly needsYou: boolean
  readonly prNumber: number | null
  /** The final-failure operation when a same-operation retry is the operator's action. */
  readonly retry: "agent-start" | "complete-planning" | null
  readonly link: string | null
  /** The Activity id of the pinned alert the row shows; absent when it shows something else. */
  readonly alertId?: string
}

/**
 * A system row's family, read from its id prefix (`<prefix>:<rest>`), so producers choose it with
 * the id they already need for same-id replacement (FR-9, FR-10).
 */
export type FeedFamily = "restart" | "harness-update" | "memory" | "cpu" | "process" | "disk" | "cost" | "mcp" | "other"

const FAMILY_BY_ID_PREFIX: Readonly<Record<string, FeedFamily>> = {
  "dashboard-restart": "restart",
  "harness-update": "harness-update",
  "memory-governor": "memory",
  "cpu-governor": "cpu",
  "runaway-process": "process",
  "disk-alert": "disk",
  "cost-alert": "cost",
  "mcp-refusal": "mcp",
}

export function feedFamilyOf(id: string): FeedFamily {
  const prefix = id.slice(0, Math.max(0, id.indexOf(":")))
  return Object.prototype.hasOwnProperty.call(FAMILY_BY_ID_PREFIX, prefix) ? FAMILY_BY_ID_PREFIX[prefix]! : "other"
}

/**
 * The feed slot of a system row; the newest row in a slot replaces or clears the last one.
 *
 * The governor is in one state at a time, and its process forgets the episode id at a restart, so
 * all its reports share one slot. A client that retries a refused MCP request can send dozens in a
 * minute, so refusals share one slot per status (`mcp-refusal:<status>:<unique>`).
 */
function entryKey(id: string, family: FeedFamily): string {
  if (family === "memory" || family === "cpu") return "entry:governor"
  if (family === "mcp") return `entry:${id.split(":").slice(0, 2).join(":")}`
  return `entry:${id}`
}

/** A `feed` Activity row that belongs to no issue. */
export interface FeedEntryRow {
  readonly kind: "entry"
  /** `entry:<activity id>`, or a shared slot (`entryKey`). */
  readonly key: string
  readonly family: FeedFamily
  readonly source: string
  readonly level: string
  readonly message: string
  readonly details: string | null
  readonly at: string
  /** First report of this id: a lasting condition started here. */
  readonly since: string
  readonly needsYou: boolean
  readonly link: string | null
}

/** What the server holds and `activity.feed_row` carries. */
export type FeedRow = FeedIssueRow | FeedEntryRow

export interface FeedGroupRow {
  readonly kind: "group"
  readonly key: string
  readonly stage: FeedStage
  /** Newest first. */
  readonly members: readonly FeedIssueRow[]
  readonly at: string
}

export interface FeedSystemRow {
  readonly kind: "system"
  readonly key: string
  readonly family: FeedFamily
  /** Newest first. */
  readonly items: readonly FeedEntryRow[]
  readonly at: string
}

export interface FeedModel {
  readonly needsYou: readonly FeedRow[]
  readonly rows: readonly (FeedIssueRow | FeedGroupRow)[]
  readonly system: readonly FeedSystemRow[]
}

/** `GET /api/activity/feed` */
export interface ActivityFeedResponse {
  readonly rows: readonly FeedRow[]
}

export interface IssueTimelineItem {
  readonly id: string
  readonly at: string
  readonly kind: "stage" | "activity"
  /** Set when the item is a stage fact that moved the issue. */
  readonly stage: FeedStage | null
  readonly text: string
  readonly details: string | null
  readonly level: string
  readonly source: string | null
  readonly link: string | null
}

/** `GET /api/issues/:id/activity`; `items` newest first, `trail` oldest first. */
export interface IssueActivityResponse {
  readonly issueId: string
  readonly title: string | null
  readonly trail: readonly FeedTrailStep[]
  readonly items: readonly IssueTimelineItem[]
}

// ─── Event reading ───────────────────────────────────────────────────────────

export interface FeedSourceEvent {
  readonly type: string
  readonly timestamp: string
  readonly payload: unknown
}

/** The event types the fold reads; everything else is ignored. */
export const ACTIVITY_FEED_EVENT_TYPES = [
  "activity.entry",
  "pipeline.journal",
  "planning.started",
  "issue.statusChanged",
  "agent.created",
  "agent.stopped",
  "agent.permission_requested",
] as const

export const ACTIVITY_FEED_WINDOW_MS = 24 * 60 * 60 * 1000
/** An issue that needs the operator stays for as long as its events are stored. */
export const ACTIVITY_FEED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const ACTIVITY_FEED_GROUP_WINDOW_MS = 15 * 60 * 1000
const GROUP_MIN = 3
const MAX_ISSUE_ROWS = 500
const MAX_ENTRY_ROWS = 200
const MAX_TRAIL = 20
const MAX_TEXT = 2000

type Rec = Record<string, unknown>

function rec(value: unknown): Rec {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {}
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null
}

function sentence(value: string): string {
  const text = value.replace(/\s+/g, " ").trim()
  if (text === "") return text
  const capped = text.length > 400 ? `${text.slice(0, 399).trimEnd()}…` : text
  return /[.!?…:]$/.test(capped) ? capped : `${capped}.`
}

/** A question as an issue's row words it. */
export function feedQuestionText(question: string): string {
  return sentence(question)
}

/** `PR #12`, `PR opened on owner/repo#12`; a bare `#12` may be an issue, so it never counts. */
function prNumberIn(text: string | null): number | null {
  const match = text ? /\bPR (?:#|\w+ on \S+#)(\d+)/.exec(text) : null
  return match ? Number(match[1]) : null
}

/**
 * Drop the leading `<ID>` and the `(<title…>)` the event store stamps after it, plus a
 * `needs you:` lead-in: the row already shows all three.
 */
export function feedSentence(message: string, issueId: string): string {
  let rest = message.trim()
  if (rest.toUpperCase().startsWith(issueId) && !/[\w-]/.test(rest.charAt(issueId.length))) {
    rest = rest.slice(issueId.length).trimStart()
    if (rest.startsWith("(")) {
      let depth = 0
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "(") depth++
        else if (rest[i] === ")" && --depth === 0) {
          rest = rest.slice(i + 1).trimStart()
          break
        }
      }
    }
    rest = rest.replace(/^[:—–-]\s*/, "").replace(/^needs you:\s*/i, "")
  }
  return sentence(rest === "" ? message : rest.charAt(0).toUpperCase() + rest.slice(1))
}

interface JournalEntry {
  readonly type: string
  readonly at: string
  readonly source: string | null
  readonly data: Rec
}

function journalEntry(event: FeedSourceEvent): JournalEntry | null {
  const entry = rec(rec(event.payload).entry)
  const type = str(entry.type)
  if (!type) return null
  return { type, at: str(entry.at) ?? event.timestamp, source: str(entry.source), data: rec(entry.data) }
}

function eventIssueId(event: FeedSourceEvent): string | null {
  return str(rec(event.payload).issueId)?.toUpperCase() ?? null
}

/** The start of an issue's own work agent (`agent-<issue>`, no role suffix), or null. */
function workAgentStart(event: FeedSourceEvent, issueId: string): string | null {
  const payload = rec(event.payload)
  if (payload.agentId !== `agent-${issueId.toLowerCase()}`) return null
  return str(rec(payload.agent).startedAt) ?? event.timestamp
}

// ─── Fold ────────────────────────────────────────────────────────────────────

interface Alert {
  readonly id: string
  readonly message: string
  readonly level: string
  readonly at: string
  readonly needsYou: boolean
  readonly link: string | null
}

interface IssueState {
  readonly issueId: string
  stage: FeedStage | null
  summary: string
  at: string
  trail: FeedTrailStep[]
  prNumber: number | null
  /** `agent.created` is re-emitted at every dashboard restart with the same startedAt. */
  workAgentStartedAt: string | null
  planningStartedAt: string | null
  /** The next `issue.statusChanged` is the one finishing the plan reports, not a reset. */
  planJustFinished: boolean
  /** The open question, by the one rule of `operator-decision.ts`. */
  decision: OperatorDecisionState
  escalation: { text: string; at: string } | null
  alerts: Map<string, Alert>
}

/**
 * The Activity id of an agent that could not be resumed, or could not be given its message. The
 * agent's next resume reports its success under the same id, which clears the row.
 */
export function agentResumeFailureId(agentId: string): string {
  return `agent-resume-failure:${agentId}`
}

const PERMISSION_REQUEST_PREFIX = "permission-request:"

/** PAN-7274: a review, browser test, CodeRabbit or CI report that no agent received. */
export const UNDELIVERED_FEEDBACK_ID_PREFIX = "feedback-undelivered:"
/** The same for the local checks. Rows raised before PAN-7274 have this id too, so they can be cleared. */
export const UNDELIVERED_VERIFICATION_ID_PREFIX = "verification-feedback-undelivered:"
/** An order-book item that the Flywheel did not start (`flywheel-startable:<ID>`, PAN-6956). */
export const FLYWHEEL_STARTABLE_ID_PREFIX = "flywheel-startable:"

/** Alerts that starting the issue's work agent settles, and whose row offers that start (PAN-7274). */
const NEEDS_AGENT_PREFIXES = [UNDELIVERED_FEEDBACK_ID_PREFIX, UNDELIVERED_VERIFICATION_ID_PREFIX, FLYWHEEL_STARTABLE_ID_PREFIX]

/**
 * What the row wants an agent for, so that it offers Start agent beside its link: `feedback` that
 * nobody received, or `work` that nobody began. Null for every other row.
 */
export function rowNeedsAgentFor(row: Pick<FeedIssueRow, "alertId">): "feedback" | "work" | null {
  if (!NEEDS_AGENT_PREFIXES.some((prefix) => row.alertId?.startsWith(prefix) === true)) return null
  return row.alertId?.startsWith(FLYWHEEL_STARTABLE_ID_PREFIX) ? "work" : "feedback"
}

/** Why an issue's work agent does not run. A newer start of the same issue proves each of them is over. */
const START_ALERT_PREFIXES = [
  "final-failure:agent-start:",
  "agent-start-dirty-workspace:",
  "agent-spawn-held-disk-low:",
  ...NEEDS_AGENT_PREFIXES,
]

/** Stages a newly started work agent moves on from; in any other stage it is a resume, not news. */
const BEFORE_WORK: ReadonlySet<FeedStage | null> = new Set<FeedStage | null>([
  null,
  "planning",
  "planned",
  "could-not-start",
])

/** Journal entries that can arrive late, after the issue merged or closed, and must not reopen it. */
const IGNORED_WHEN_DONE: ReadonlySet<string> = new Set([
  "verification.passed",
  "verification.failed",
  "review.verdict",
  "merge.failed",
  "merge.completed",
  "blocked.declared",
  "blocked.woken",
  "handoff.abandoned",
  "review.stall-escalated",
  "conflict.repair-escalated",
  "verification.deferral-escalated",
  "planning.finalized",
])

function prName(state: IssueState): string {
  return state.prNumber === null ? "the PR" : `PR #${state.prNumber}`
}

function isDone(state: IssueState): boolean {
  return state.stage === "merged" || state.stage === "closed"
}

/** Move an issue to `stage`. A repeat of the current stage and sentence is not news and keeps its time. */
function moveTo(state: IssueState, stage: FeedStage, summary: string, at: string): boolean {
  const hadAttention = state.escalation !== null || state.alerts.size > 0
  state.escalation = null
  state.alerts.clear()
  if (state.stage === stage && state.summary === summary) return hadAttention
  if (state.stage !== stage) {
    state.trail = [...state.trail, { stage, at }].slice(-MAX_TRAIL)
  }
  state.stage = stage
  state.summary = summary
  state.at = at > state.at ? at : state.at
  return true
}

/** Apply one journal entry. True when the stage, the attention or the open question changed. */
function applyJournal(state: IssueState, entry: JournalEntry): boolean {
  const asked = state.decision.open
  // Before the stage: a late merge of a merged issue moves no stage, but can still end a question.
  state.decision = nextOperatorDecision(state.decision, { ...entry, issueId: state.issueId })
  const staged = applyJournalStage(state, entry)
  return staged || state.decision.open !== asked
}

function applyJournalStage(state: IssueState, entry: JournalEntry): boolean {
  const { type, at, data } = entry
  if (type === "planning.finalized") state.planJustFinished = true
  if (isDone(state) && IGNORED_WHEN_DONE.has(type)) return false

  const pr = typeof data.prNumber === "number" ? data.prNumber : prNumberIn(str(data.note) ?? str(data.reason))
  if (pr !== null) state.prNumber = pr

  switch (type) {
    case "planning.finalized":
      return moveTo(state, "planned", "Planning finished.", at)
    case "handoff.started":
      return moveTo(state, "working", "Work agent started.", at)
    case "blocked.woken":
      return state.stage === "blocked" && moveTo(state, "working", "The blocker finished and the work agent resumed.", at)
    case "review.requested":
    case "verification.started": {
      if (state.stage === "in-review") {
        // The same request seen twice (review.requested, then verification.started).
        const cleared = state.escalation !== null || state.alerts.size > 0
        state.escalation = null
        state.alerts.clear()
        return cleared
      }
      const again = state.trail.some((step) => step.stage === "in-review")
      const name = prName(state)
      const summary = again
        ? `Review requested again on ${name}.`
        : state.prNumber === null
          ? "PR opened, review requested."
          : `${name} opened, review requested.`
      return moveTo(state, "in-review", summary, at)
    }
    case "verification.passed":
      return state.stage === "in-review" && moveTo(state, "in-review", `Verification passed on ${prName(state)}.`, at)
    case "verification.failed": {
      const check = str(data.failedCheck)
      return moveTo(
        state,
        "fixing-checks",
        `Checks failed on ${prName(state)}${check ? ` (${check})` : ""}. The failure went back to the work agent.`,
        at,
      )
    }
    case "review.verdict":
      return str(data.verdict)?.toUpperCase() === "APPROVED"
        ? moveTo(state, "approved", "Review approved.", at)
        : moveTo(state, "working", "Review asked for changes.", at)
    case "merge.completed":
      return moveTo(state, "merged", `${state.prNumber === null ? "The PR" : prName(state)} merged.`, at)
    case "merge.failed":
      return moveTo(state, "could-not-merge", sentence(`Merge failed: ${str(data.reason) ?? "no reason recorded"}`), at)
    case "blocked.declared": {
      const blockers = Array.isArray(data.blockers) ? data.blockers.filter((b) => typeof b === "string") : []
      return moveTo(state, "blocked", blockers.length > 0 ? `Blocked by ${blockers.join(", ")}.` : "Blocked.", at)
    }
    case "handoff.abandoned": {
      if (data.outcome !== "gave-up") return false
      const tries = typeof data.attempt === "number" && data.attempt > 0 ? ` after ${data.attempt} tries` : ""
      const why = str(data.error) ?? str(data.reason)
      return moveTo(state, "could-not-start", sentence(`The work agent could not start${tries}${why ? `: ${why}` : ""}`), at)
    }
    // `merge.refusal-escalated` is left out on purpose: the state of the issue makes its entry in "Needs you" and ends it.
    // An entry made here would stay after a cancel or a new attempt (PAN-7580).
    case "review.stall-escalated":
    case "conflict.repair-escalated":
    case "verification.deferral-escalated":
      state.escalation = { text: `${PHONE_ISSUE_EVENT_LABELS[type]}.`, at }
      return true
    default:
      return false
  }
}

function retryOf(alertId: string): FeedIssueRow["retry"] {
  if (alertId.startsWith("final-failure:agent-start:")) return "agent-start"
  if (alertId.startsWith("final-failure:complete-planning:")) return "complete-planning"
  return null
}

function alertStage(alert: Alert): FeedStage {
  const retry = retryOf(alert.id)
  if (retry === "agent-start") return "could-not-start"
  if (retry === "complete-planning") return "planning-failed"
  if (alert.needsYou) return "needs-you"
  return alert.level === "error" ? "failed" : "notice"
}

function newest<T extends { at: string }>(items: Iterable<T>): T | null {
  let best: T | null = null
  for (const item of items) if (best === null || item.at >= best.at) best = item
  return best
}

export interface ActivityFeedFoldOptions {
  readonly resolveTitle?: (issueId: string) => string | null | undefined
  readonly resolveProject?: (issueId: string) => string | null | undefined
}

export interface ActivityFeedFold {
  /** Apply one event (oldest first). Returns the key of the row it changed, or null. */
  apply(event: FeedSourceEvent): string | null
  /** The row for a key, or null when it no longer shows. */
  row(key: string): FeedRow | null
  rows(): FeedRow[]
  /** Take rows older than the window, or past the caps, out of the feed. Returns their keys. */
  prune(now: number, windowMs?: number): string[]
}

export function createActivityFeedFold(options: ActivityFeedFoldOptions = {}): ActivityFeedFold {
  const issues = new Map<string, IssueState>()
  const entries = new Map<string, FeedEntryRow>()
  /**
   * Issues whose row aged out. Their state stays for the retention period, so an issue that merged on
   * Monday and closes on Wednesday reads the same as after a restart, which folds the whole period.
   */
  const hidden = new Set<string>()

  /** Who asked, by the Activity id of the permission row: the rows themselves do not name the agent. */
  const permissionAskers = new Map<string, { agentId: string; issueId: string | null }>()

  const stateFor = (issueId: string): IssueState => {
    const known = issues.get(issueId)
    if (known) return known
    const created: IssueState = {
      issueId,
      stage: null,
      summary: "",
      at: "",
      trail: [],
      prNumber: null,
      workAgentStartedAt: null,
      planningStartedAt: null,
      planJustFinished: false,
      decision: NO_OPERATOR_DECISION,
      escalation: null,
      alerts: new Map(),
    }
    issues.set(issueId, created)
    return created
  }

  const issueRow = (state: IssueState): FeedIssueRow | null => {
    const question = state.decision.open
    const pinned = newest([...state.alerts.values()].filter((alert) => alert.needsYou))
    const notice = newest([...state.alerts.values()].filter((alert) => !alert.needsYou))
    const base = {
      kind: "issue" as const,
      key: `issue:${state.issueId}`,
      issueId: state.issueId,
      projectKey: options.resolveProject?.(state.issueId) ?? null,
      title: str(options.resolveTitle?.(state.issueId)),
      trail: state.trail,
      prNumber: state.prNumber,
      retry: null,
      link: null,
    }
    if (pinned) {
      return {
        ...base,
        stage: alertStage(pinned),
        summary: feedSentence(pinned.message, state.issueId),
        at: pinned.at,
        needsYou: true,
        retry: retryOf(pinned.id),
        link: pinned.link,
        alertId: pinned.id,
      }
    }
    if (question) {
      return { ...base, stage: "needs-you", summary: feedQuestionText(question.question), at: question.askedAt, needsYou: true }
    }
    if (state.escalation) {
      return { ...base, stage: "needs-you", summary: state.escalation.text, at: state.escalation.at, needsYou: true }
    }
    if (notice) {
      return {
        ...base,
        stage: alertStage(notice),
        summary: feedSentence(notice.message, state.issueId),
        at: notice.at,
        needsYou: false,
        link: notice.link,
      }
    }
    if (state.stage === null) return null
    // A start that gave up needs a person even when its final-failure row was never delivered.
    const gaveUp = state.stage === "could-not-start"
    return {
      ...base,
      stage: state.stage,
      summary: state.summary,
      at: state.at,
      needsYou: gaveUp,
      retry: gaveUp ? "agent-start" : null,
    }
  }

  const applyActivity = (event: FeedSourceEvent): string | null => {
    const payload = rec(event.payload)
    const id = str(payload.id)
    const message = str(payload.message)
    if (!id || !message) return null
    const feed = audienceOf(payload) === "feed"
    if (!feed) permissionAskers.delete(id)
    // Its request event is always stored first, so no asker means that the agent stopped in between (PAN-6854).
    else if (id.startsWith(PERMISSION_REQUEST_PREFIX) && !permissionAskers.has(id)) return null
    const issueId = eventIssueId(event)
    const family = feedFamilyOf(id)

    if (issueId && family === "other") {
      if (!feed) {
        const state = issues.get(issueId)
        return state?.alerts.delete(id) ? `issue:${issueId}` : null
      }
      stateFor(issueId).alerts.set(id, {
        id,
        message,
        level: str(payload.level) ?? "info",
        at: event.timestamp,
        needsYou: payload.needsYou === true,
        link: str(payload.link),
      })
      return `issue:${issueId}`
    }

    const key = entryKey(id, family)
    if (!feed) return entries.delete(key) ? key : null
    entries.set(key, {
      kind: "entry",
      key,
      family,
      source: str(payload.source) ?? "dashboard",
      level: str(payload.level) ?? "info",
      message,
      details: typeof payload.details === "string" ? payload.details.slice(0, MAX_TEXT) : null,
      at: event.timestamp,
      since: entries.get(key)?.since ?? event.timestamp,
      needsYou: payload.needsYou === true,
      link: str(payload.link),
    })
    return key
  }

  /** The operator started the issue over: nothing about the old attempt is pending or current. */
  const reset = (issueId: string, at: string): boolean => {
    const state = issues.get(issueId)
    if (!state) return false
    const shown = issueRow(state) !== null
    state.decision = NO_OPERATOR_DECISION
    state.alerts.clear()
    Object.assign(state, { stage: null, summary: "", at, trail: [], prNumber: null, planningStartedAt: null, escalation: null })
    return shown
  }

  /** Take an Activity row out, whether it is an issue's alert or a system row. Returns the row's key. */
  const clearActivity = (id: string, issueId: string | null): string | null => {
    if (issueId !== null && issues.get(issueId)?.alerts.delete(id)) return `issue:${issueId}`
    const key = `entry:${id}`
    return entries.delete(key) ? key : null
  }

  /** A stopped agent waits for no answer. The read model drops its requests on the same event (PAN-6848). */
  const applyPermission = (event: FeedSourceEvent): string | null => {
    const payload = rec(event.payload)
    const agentId = str(payload.agentId)
    if (!agentId) return null
    if (event.type === "agent.permission_requested") {
      const requestId = str(payload.requestId)
      if (requestId) permissionAskers.set(`${PERMISSION_REQUEST_PREFIX}${requestId}`, { agentId, issueId: eventIssueId(event) })
      return null
    }
    let changed: string | null = null
    for (const [id, asker] of permissionAskers) {
      if (asker.agentId !== agentId) continue
      permissionAskers.delete(id)
      changed = clearActivity(id, asker.issueId) ?? changed
    }
    return changed
  }

  const applyStage = (event: FeedSourceEvent, issueId: string): boolean => {
    switch (event.type) {
      case "planning.started": {
        const state = stateFor(issueId)
        state.planningStartedAt = event.timestamp
        return moveTo(state, "planning", "Planning started.", event.timestamp)
      }
      case "issue.statusChanged": {
        const { canonicalStatus, status, ticketStatusKept } = rec(event.payload)
        const known = issues.get(issueId)
        const finishedPlan = status === "Planned" || known?.planJustFinished === true
        if (known) known.planJustFinished = false
        // Finishing a plan also reports `todo`, under the tracker's own name for it; any other is a reset or an abort.
        if (canonicalStatus === "todo") return !finishedPlan && reset(issueId, event.timestamp)
        if (canonicalStatus !== "done" && canonicalStatus !== "canceled") return false
        const state = stateFor(issueId)
        state.decision = NO_OPERATOR_DECISION
        if (canonicalStatus === "canceled") return moveTo(state, "closed", "Canceled.", event.timestamp)
        const merged = state.trail.some((step) => step.stage === "merged")
        const summary = merged ? `${state.prNumber === null ? "The PR" : prName(state)} merged ${ticketStatusKept ? "and Overdeck closed it out." : "and the issue is closed."}` : "Closed."
        return moveTo(state, "closed", summary, event.timestamp)
      }
      case "agent.created": {
        const startedAt = workAgentStart(event, issueId)
        if (!startedAt) return false
        const state = stateFor(issueId)
        if (state.workAgentStartedAt === startedAt) return false
        state.workAgentStartedAt = startedAt
        // An old agent re-announced after a restart says nothing about a newer failure.
        // The issue's other agents, such as its reviewer, can still have a failed resume of their own.
        const resumeFailure = agentResumeFailureId(`agent-${issueId.toLowerCase()}`)
        const refusals = [...state.alerts.values()].filter(
          (alert) => alert.id === resumeFailure || START_ALERT_PREFIXES.some((p) => alert.id.startsWith(p)),
        )
        if (refusals.some((alert) => startedAt < alert.at)) return false
        // A resume past Working moves no stage, but it does prove the start works again.
        for (const alert of refusals) state.alerts.delete(alert.id)
        const cleared = refusals.length > 0
        if (!BEFORE_WORK.has(state.stage)) return cleared
        if (state.planningStartedAt !== null && startedAt < state.planningStartedAt) return cleared
        if ((state.stage === "could-not-start" || state.stage === null) && startedAt < state.at) return cleared
        return moveTo(state, "working", "Work agent started.", startedAt)
      }
      case "pipeline.journal": {
        const entry = journalEntry(event)
        return entry !== null && applyJournal(stateFor(issueId), entry)
      }
      default:
        return false
    }
  }

  const rowFor = (key: string): FeedRow | null => {
    if (!key.startsWith("issue:")) return entries.get(key) ?? null
    const state = issues.get(key.slice("issue:".length))
    return state ? issueRow(state) : null
  }

  const rows = (): FeedRow[] => {
    const all: FeedRow[] = [...entries.values()]
    for (const state of issues.values()) {
      if (hidden.has(state.issueId)) continue
      const row = issueRow(state)
      if (row) all.push(row)
    }
    return all.sort(byNewest)
  }

  const applyEvent = (event: FeedSourceEvent): string | null => {
    if (event.type === "activity.entry") return applyActivity(event)
    if (event.type === "agent.stopped" || event.type === "agent.permission_requested") return applyPermission(event)
    const issueId = eventIssueId(event)
    return issueId && applyStage(event, issueId) ? `issue:${issueId}` : null
  }

  return {
    apply(event) {
      const key = applyEvent(event)
      if (key?.startsWith("issue:")) hidden.delete(key.slice("issue:".length))
      return key
    },
    row: rowFor,
    rows,
    prune(now, windowMs = ACTIVITY_FEED_WINDOW_MS) {
      const removed: string[] = []
      const counts = { issue: 0, entry: 0 }
      for (const row of rows()) {
        const max = row.kind === "issue" ? MAX_ISSUE_ROWS : MAX_ENTRY_ROWS
        if (isCurrent(row, now, windowMs) && ++counts[row.kind] <= max) continue
        removed.push(row.key)
        if (row.kind === "issue") hidden.add(row.issueId)
        else entries.delete(row.key)
      }
      const oldest = new Date(now - Math.max(windowMs, ACTIVITY_FEED_RETENTION_MS)).toISOString()
      for (const issueId of hidden) {
        if ((issues.get(issueId)?.at ?? "") >= oldest) continue
        issues.delete(issueId)
        hidden.delete(issueId)
      }
      return removed
    },
  }
}

const CONDITION_FAMILIES: ReadonlySet<FeedFamily> = new Set<FeedFamily>(["memory", "cpu", "disk"])

/**
 * A machine condition is reported once and cleared by its producer when it ends, also when that
 * process restarted in between (PAN-6848). No report for a day means that it still lasts. A runaway
 * process is not one: its row clears when the process exits, not when it calms down.
 */
function isLastingCondition(row: FeedEntryRow): boolean {
  return CONDITION_FAMILIES.has(row.family) || row.key === "entry:supervisor-unreachable"
}

/** Issue rows that need the operator, and machine conditions, outlive the day; a red `main` stays until its patrol clears it (PAN-7478). */
function isCurrent(row: FeedRow, now: number, windowMs: number): boolean {
  const stays = row.kind === "issue" ? row.needsYou : isLastingCondition(row)
  const keepMs = stays ? Math.max(windowMs, ACTIVITY_FEED_RETENTION_MS) : windowMs
  return row.key.startsWith("entry:red-main:") || row.at >= new Date(now - keepMs).toISOString()
}

function byNewest(a: { at: string; key: string }, b: { at: string; key: string }): number {
  return a.at === b.at ? a.key.localeCompare(b.key) : a.at < b.at ? 1 : -1
}

// ─── View ────────────────────────────────────────────────────────────────────

export interface ComposeFeedOptions {
  readonly now: number
  /** Null or absent: every project. System rows show only then (FR-11). */
  readonly projectKey?: string | null
  readonly windowMs?: number
  readonly groupWindowMs?: number
}

function localDay(iso: string): string {
  const date = new Date(iso)
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

/** A stage that arrives in bursts. A close with no merge behind it is a bulk close-out, not an outcome. */
function burstStage(row: FeedIssueRow): "planning" | "planned" | "closed" | null {
  if (row.stage === "planning" || row.stage === "planned") return row.stage
  return row.stage === "closed" && !row.trail.some((step) => step.stage === "merged") ? "closed" : null
}

/** FR-5: 3+ issues that entered the same burst stage within the window become one row. */
function groupQuietStages(rows: readonly FeedIssueRow[], windowMs: number): (FeedIssueRow | FeedGroupRow)[] {
  const out: (FeedIssueRow | FeedGroupRow)[] = rows.filter((row) => burstStage(row) === null)
  for (const stage of ["planning", "planned", "closed"] as const) {
    const pending = rows.filter((row) => burstStage(row) === stage).sort(byNewest).reverse()
    while (pending.length > 0) {
      const start = Date.parse(pending[0]!.at)
      const end = pending.findIndex((row) => Date.parse(row.at) - start > windowMs)
      const burst = pending.splice(0, end === -1 ? pending.length : end)
      if (burst.length < GROUP_MIN) {
        out.push(...burst)
        continue
      }
      const members = burst.reverse()
      out.push({ kind: "group", key: `group:${stage}:${members[members.length - 1]!.at}`, stage, members, at: members[0]!.at })
    }
  }
  return out.sort(byNewest)
}

/** FR-10: restarts and tool updates are one row per day; every other entry is its own row. */
function collapseSystem(entries: readonly FeedEntryRow[]): FeedSystemRow[] {
  const byKey = new Map<string, FeedEntryRow[]>()
  for (const entry of entries) {
    const daily = entry.family === "restart" || entry.family === "harness-update"
    const key = daily ? `system:${entry.family}:${localDay(entry.at)}` : `system:${entry.key}`
    byKey.set(key, [...(byKey.get(key) ?? []), entry])
  }
  return [...byKey].map(([key, group]) => {
    const items = [...group].sort(byNewest)
    return { kind: "system" as const, key, family: items[0]!.family, items, at: items[0]!.at }
  }).sort(byNewest)
}

export function composeFeed(rows: Iterable<FeedRow>, options: ComposeFeedOptions): FeedModel {
  const windowMs = options.windowMs ?? ACTIVITY_FEED_WINDOW_MS
  const project = options.projectKey ?? null
  const shown = [...rows].filter(
    (row) => isCurrent(row, options.now, windowMs) && (project === null || (row.kind === "issue" && row.projectKey === project)),
  )
  const quiet = shown.filter((row) => !row.needsYou)
  return {
    needsYou: shown.filter((row) => row.needsYou).sort(byNewest),
    rows: groupQuietStages(
      quiet.filter((row): row is FeedIssueRow => row.kind === "issue"),
      options.groupWindowMs ?? ACTIVITY_FEED_GROUP_WINDOW_MS,
    ),
    system: collapseSystem(quiet.filter((row): row is FeedEntryRow => row.kind === "entry")),
  }
}

/** Fold a whole history (oldest first) into the view. */
export function foldActivityFeed(
  events: Iterable<FeedSourceEvent>,
  options: ActivityFeedFoldOptions & ComposeFeedOptions,
): FeedModel {
  const fold = createActivityFeedFold(options)
  for (const event of events) fold.apply(event)
  return composeFeed(fold.rows(), options)
}

// ─── Issue timeline ──────────────────────────────────────────────────────────

/** Journal entries with no stage sentence of their own. Unlisted types fall back to their name. */
const JOURNAL_TEXT: Readonly<Record<string, string>> = {
  "verification.passed": "Verification passed.",
  "verification.started": "Verification started.",
  "verification.deferral-escalated": "Checks could not run and need you.",
  "planning.finalized": "Planning finished.",
  "review.requested": "Review requested.",
  "review.dispatched": "Review agent started.",
  "review.stall-escalated": "Review stalled and needs you.",
  "handoff.requested": "Work agent start requested.",
  "handoff.deferred": "The work agent could not start yet. Overdeck will try again.",
  "handoff.retried": "Overdeck tried to start the work agent again.",
  "feedback.delivered": "Review feedback reached the work agent.",
  "feedback.undelivered": "Feedback did not reach a work agent.",
  "feedback.waiting": "Feedback waits until memory is free.",
  "feedback.held": "Review feedback is held until the current check ends.",
  "feedback.followup_filed": "A follow-up issue was filed for the remaining review comments.",
  "feedback.followup_settled": "All review comments were settled before the merge.",
  "conflict.repair-requested": "Overdeck asked the work agent to fix a merge conflict.",
  "conflict.repair-escalated": "Conflict repair needs you.",
  "merge.repair-requested": "Overdeck asked the work agent to merge main, because GitHub refused the merge.",
  "blocked.woken": "The blocker finished.",
  "merge.attempted": "Merge started.",
  "operator.decision-answered": "The question was answered.",
  "operator.decision-withdrawn": "The question was withdrawn.",
  "workspace.adopted": "Overdeck took over the pull request.",
  "workspace.adoption-failed": "Overdeck could not take over the pull request.",
  "stack.reclaimed": "The idle workspace stack was stopped.",
  "stack.restored": "The workspace stack was started again.",
  "close-out.deploy-observed": "The merge was seen in a deployed build.",
}

function journalText(type: string): string {
  const known = JOURNAL_TEXT[type]
  if (known) return known
  const words = type.replace(/[._-]+/g, " ").trim()
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}.`
}

/** One issue's history from its stored events (oldest first): stage facts plus feed and timeline rows. */
export function buildIssueTimeline(
  issueId: string,
  events: Iterable<FeedSourceEvent>,
): { trail: readonly FeedTrailStep[]; items: readonly IssueTimelineItem[] } {
  const id = issueId.toUpperCase()
  const fold = createActivityFeedFold()
  const items = new Map<string, IssueTimelineItem>()
  let trail: readonly FeedTrailStep[] = []
  let index = 0
  for (const event of events) {
    if (eventIssueId(event) !== id) continue
    index++
    if (event.type === "activity.entry") {
      const payload = rec(event.payload)
      const rowId = str(payload.id) ?? `activity:${index}`
      const message = str(payload.message)
      fold.apply(event)
      // A diagnostic row that reuses an id clears the feed, but what it cleared did happen.
      if (!message || audienceOf(payload) === "diagnostic") continue
      items.delete(rowId)
      items.set(rowId, {
        id: rowId,
        at: event.timestamp,
        kind: "activity",
        stage: null,
        text: feedSentence(message, id),
        details: typeof payload.details === "string" ? payload.details.slice(0, MAX_TEXT) : null,
        level: str(payload.level) ?? "info",
        source: str(payload.source),
        link: str(payload.link),
      })
      continue
    }

    const changed = fold.apply(event) !== null
    const row = fold.row(`issue:${id}`)
    const issue = row?.kind === "issue" ? row : null
    const moved = changed && issue !== null && issue.trail !== trail
    if (issue) trail = issue.trail
    const entry = event.type === "pipeline.journal" ? journalEntry(event) : null
    const wasReset = changed && issue === null && event.type === "issue.statusChanged"
    // A non-journal fact that moved nothing (a resume re-emit, a label change) is not history.
    if (!moved && !entry && !wasReset) continue
    const at = entry?.at ?? (event.type === "agent.created" ? (workAgentStart(event, id) ?? event.timestamp) : event.timestamp)
    const key = `fact:${index}`
    items.set(key, {
      id: key,
      at,
      kind: "stage",
      stage: moved ? (trail[trail.length - 1]?.stage ?? null) : null,
      // A journal entry can change a row that words something else, such as an open question or an alert:
      // the row's sentence is about this entry only when their times are equal (PAN-7594).
      text: wasReset
        ? "The issue was reset."
        : changed && issue && (!entry || issue.at === at)
          ? issue.summary
          : journalText(entry?.type ?? event.type),
      details: entry ? (str(entry.data.error) ?? str(entry.data.reason) ?? str(entry.data.note) ?? str(entry.data.answer) ?? str(entry.data.summary)) : null,
      level: "info",
      source: entry?.source ?? null,
      link: null,
    })
  }
  return { trail, items: [...items.values()].reverse().sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? 1 : -1)) }
}
