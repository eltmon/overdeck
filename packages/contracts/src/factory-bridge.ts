/**
 * Delegation commands (PAN-6506): the provider-neutral boundary between a signed provider event and
 * what a machine runs. The connect Worker verifies, authorizes and seals the provider body
 * (PAN-6140); the machine opens it and calls decodeDelegation (PAN-6146), which reads the body
 * through a per-provider adapter. Identity (provider, installation, actor) and capabilities stay
 * separate from the project tracker: a command's subject names a tracker issue, which can live in a
 * different tool than the one that sent the request.
 *
 * Consumers: the machine-side intake (PAN-6146) decodes and executes commands; Slack's connect
 * Worker route (PAN-6141) reads Slack payloads through readSlackEvent and emits envelope v2. GitHub
 * (PAN-6507) never passes through the Worker: `factory-github.ts` builds its v2 envelope on the
 * machine, from a body the local webhook route verified with the operator's own App secret. Rally
 * (PAN-6509) has no Worker route either: the dashboard reads Rally discussion posts itself and builds
 * envelope v2 on the machine.
 * Jira (PAN-6508) never passes through the Worker either: a Jira automation rule posts ids to a
 * trigger, and `factory-jira.ts` builds its command on the machine from what it reads back from
 * Jira, so a `jira` envelope is unrecognized.
 * Google Chat (PAN-7672) events reach the Worker, which forwards a body rebuilt without Google's
 * tokens; ./google-chat holds the one reader of that body.
 *
 * Runtime-dependency-free: the connect Worker imports contract files by relative path, so this file
 * imports nothing but ./chat-files, ./chat-quotes, ./delegation-ledger, ./tracker-issue-ref and ./google-chat, and never the effect package, Node APIs or the connect
 * frames module (which imports DelegationProvider from here instead).
 */

import { chatFileFacts, slackFileFacts, type ChatFileFacts } from "./chat-files"
import { slackQuoteFacts, type ChatQuoteFacts } from "./chat-quotes"
import type { DelegationAuditEntry, DelegationLedger, DelegationRejectionCode } from "./delegation-ledger"
import { googleChatThreadKey, googleChatWords, readGoogleChatEvent } from "./google-chat"
import { parseTrackerIssueMention, type TrackerIssueMention } from "./tracker-issue-ref"

export { EMPTY_DELEGATION_LEDGER } from "./delegation-ledger"
export type { DelegationAuditEntry, DelegationLedger, DelegationRejectionCode }

/** Version of the DelegationCommand shape (`v` field). */
export const DELEGATION_COMMAND_VERSION = 1
export const DELEGATION_PROVIDERS = ["linear", "slack", "github", "rally", "jira", "google-chat"] as const
export type DelegationProvider = (typeof DELEGATION_PROVIDERS)[number]
export const DELEGATION_ACTIONS = ["start", "stop", "steer", "answer", "progress"] as const
export type DelegationAction = (typeof DELEGATION_ACTIONS)[number]
/** `progress` is outbound only: the machine builds it; no provider event decodes to it. */
export type InboundDelegationAction = Exclude<DelegationAction, "progress">
/** Same value as INTEGRATION_BODY_MAX_BYTES in the connect contract (tested). */
export const DELEGATION_BODY_MAX_CHARS = 262_144
/** 2 × INTEGRATION_HOLD_MS: a held event is re-sent for 24 h, so a key is kept for 48 h (tested). */
export const DELEGATION_DEDUPE_MS = 172_800_000

/** Mirrors TrackerType in src/lib/tracker/interface.ts (contracts cannot import src/lib). */
export type DelegationSubjectTracker = "linear" | "github" | "gitlab" | "rally" | "jira"
/** The tracker issue a command is about; independent of the provider that sent it. */
export interface DelegationSubject {
  readonly tracker: DelegationSubjectTracker
  readonly ref: string
  readonly url: string | null
}
/** Where the machine posts replies and progress for a command. */
export type DelegationReplyAddress =
  | { readonly kind: "linear-agent-session"; readonly sessionId: string }
  | { readonly kind: "slack-thread"; readonly channel: string; /** Null when this machine starts a new message (PAN-8348). */ readonly threadTs: string | null }
  | { readonly kind: "github-issue"; readonly repository: string; readonly number: number }
  /** PAN-6509: a post in the discussion of the Rally artifact `artifactRef` (`/hierarchicalrequirement/123`). */
  | { readonly kind: "rally-discussion"; readonly artifactRef: string }
  | { readonly kind: "jira-issue"; readonly site: string; readonly issueKey: string }
  /** PAN-7672: ids of `spaces/<space>/threads/<thread>`; `thread` is null when Google named none. `direct`: a direct message.
   *  `opensThread`: a message of a space that is no reply in a thread; absent also in what was stored before PAN-7990. */
  | { readonly kind: "google-chat-thread"; readonly space: string; readonly thread: string | null; readonly direct: boolean; readonly opensThread?: true }
/** Per-action opt-in. Absent or false means unavailable (FR-1). */
export type DelegationCapabilities = { readonly [A in InboundDelegationAction]?: boolean }

/** What the machine knows about the installation it opened the envelope for. */
export interface DelegationInstall {
  readonly provider: DelegationProvider
  readonly installationId: string
  /** Absent or false means unavailable (FR-1). */
  readonly capabilities?: DelegationCapabilities
  /** The Overdeck project this installation maps to, when one is configured; else null. */
  readonly project?: string | null
  /** When present, only these provider user ids may act (D-8). */
  readonly allowedActorIds?: readonly string[]
  /** GitHub only (PAN-6507): the App's slug and the login whose assignment starts work. */
  readonly github?: { readonly mention: string; readonly assignee: string | null }
}

interface DelegationCommandBase extends ChatFileFacts, ChatQuoteFacts {
  readonly v: 1
  readonly provider: DelegationProvider
  readonly installationId: string
  /** id = provider event id; deliveryId = the envelope eventId (Worker UUID). */
  readonly event: { readonly id: string; readonly deliveryId: string; readonly receivedAt: number }
  readonly actorId: string
  readonly project: string | null
  readonly subject: DelegationSubject | null
  readonly sessionId: string | null
  readonly replyTo: DelegationReplyAddress
  /** The name of the place, for the owner's card (PAN-7881). */
  readonly placeName?: string
  /** Linear only: the comments that hold the words, so no prompt shows them before the owner approved them (PAN-7937). */
  readonly commentIds?: readonly string[]
}
export type DelegationCommand =
  | (DelegationCommandBase & { readonly action: "start"; readonly text?: string; readonly context?: string })
  | (DelegationCommandBase & { readonly action: "stop" })
  | (DelegationCommandBase & { readonly action: "steer"; readonly text: string })
  | (DelegationCommandBase & { readonly action: "answer"; readonly text: string })
  | (DelegationCommandBase & {
      readonly action: "progress"
      readonly state: "working" | "question" | "pull-request" | "done" | "failed"
      readonly text: string
      readonly url: string | null
    })

/** Version 2 of the sealed integration-event plaintext, for every provider (Linear keeps v1). */
export interface DelegationEnvelopeV2 {
  readonly v: 2
  readonly eventId: string
  readonly provider: DelegationProvider
  readonly installationId: string
  /** Unix milliseconds. */
  readonly receivedAt: number
  readonly actorId: string
  /**
   * The verified webhook body as UTF-8 JSON text. For a Slack button click it is the JSON of the
   * form's `payload` field (PAN-6141 D-7). For Google Chat it is the body googleChatForwardBody
   * built from the verified one, without Google's tokens (PAN-7672 D-6).
   */
  readonly body: string
}

export type DelegationDecodeResult =
  | { readonly ok: true; readonly command: DelegationCommand; readonly disposition: "run" | "dashboard" }
  | { readonly ok: false; readonly code: DelegationRejectionCode; readonly deliveryId: string | null }

export type DelegationEffect =
  | { readonly kind: "run"; readonly command: DelegationCommand }
  | { readonly kind: "dashboard"; readonly command: DelegationCommand }

/** Capabilities default to unavailable: only an explicit `true` makes an action available. */
export function capabilityOf(install: DelegationInstall, action: InboundDelegationAction): "available" | "unavailable" {
  return install.capabilities?.[action] === true ? "available" : "unavailable"
}

// ---------------------------------------------------------------------------------------------
// decodeDelegation (PRD steps 1-10). Provider bodies are third-party text: they are bounded before
// JSON.parse and never logged.

type Obj = Readonly<Record<string, unknown>>
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
/** A 1-64 character id string (envelope ids). */
function isShortId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 64
}
function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null
}
/** A string that is non-empty after trimming, trimmed; otherwise null. */
function trimmedText(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** A whole message that asks to stop, in GitHub and Google Chat. */
const STOP_WORD = /^stop[.!]?$/i

/** What a provider adapter reads from a verified body. */
type DelegationFacts = {
  readonly installationId: string
  readonly actorId: string
  readonly eventId: string
  readonly subject: DelegationSubject | null
  readonly sessionId: string | null
  readonly replyTo: DelegationReplyAddress
  readonly placeName?: string
  readonly commentIds?: readonly string[]
} & ChatFileFacts & ChatQuoteFacts & (
  | { readonly action: "start"; readonly text?: string; readonly context?: string }
  | { readonly action: "stop" }
  | { readonly action: "steer"; readonly text: string }
  | { readonly action: "answer"; readonly text: string }
)

/** The non-empty ids in `values`, each once, as a field of a command; no field when there are none. */
function commentIdsField(values: readonly unknown[]): { readonly commentIds?: readonly string[] } {
  const commentIds = [...new Set(values.filter((id) => nonEmpty(id) !== null) as string[])]
  return commentIds.length > 0 ? { commentIds } : {}
}

/**
 * Linear AgentSessionEvent adapter: `created` starts, `prompted` steers or stops (D-7). A `created`
 * start carries the comment that opened the session (`text`, a mention's `@Overdeck …`) and Linear's
 * `promptContext` (`context`), each only when non-empty after trimming (PAN-6149 D-1). `session.comment` is the
 * root of the thread, which can be a comment of somebody else than the creator.
 */
function linearFacts(body: Obj, kind: "created" | "prompted"): DelegationFacts | null {
  const installationId = nonEmpty(body["organizationId"])
  const session = body["agentSession"]
  if (installationId === null || !isObj(session)) return null
  const sessionId = nonEmpty(session["id"])
  if (sessionId === null) return null
  const issue = session["issue"]
  const identifier = isObj(issue) ? nonEmpty(issue["identifier"]) : null
  const subject: DelegationSubject | null =
    isObj(issue) && identifier !== null
      ? { tracker: "linear", ref: identifier, url: typeof issue["url"] === "string" ? issue["url"] : null }
      : null
  const common = { installationId, subject, sessionId, replyTo: { kind: "linear-agent-session", sessionId } } as const
  if (kind === "created") {
    const actorId = nonEmpty(session["creatorId"])
    if (actorId === null) return null
    const comment = session["comment"]
    const text = isObj(comment) ? trimmedText(comment["body"]) : null
    const context = trimmedText(body["promptContext"])
    const isOfAnother = isObj(comment) && nonEmpty(comment["userId"]) !== null && comment["userId"] !== actorId
    return {
      ...common,
      actorId,
      eventId: `created:${sessionId}`,
      action: "start",
      ...(text !== null ? { text } : {}),
      ...(context !== null ? { context } : {}),
      ...commentIdsField([isObj(comment) && !isOfAnother ? comment["id"] : null, session["sourceCommentId"]]),
    }
  }
  const activity = body["agentActivity"]
  if (!isObj(activity)) return null
  const activityId = nonEmpty(activity["id"])
  const actorId = nonEmpty(activity["userId"])
  if (activityId === null || actorId === null) return null
  const eventId = `prompted:${activityId}`
  if (activity["signal"] === "stop") return { ...common, actorId, eventId, action: "stop" }
  const content = activity["content"]
  const text = isObj(content) && typeof content["body"] === "string" ? content["body"] : ""
  return { ...common, actorId, eventId, action: "steer", text, ...commentIdsField([activity["sourceCommentId"]]) }
}

/** Slack's `<url>` and `<url|label>` link syntax. */
const SLACK_LINK = /<([^<>|]+)(?:\|[^<>]*)?>/g

/** The first GitHub or Linear issue link in Slack message text, as a tracker subject. */
function slackSubject(text: string): DelegationSubject | null {
  for (const match of text.matchAll(SLACK_LINK)) {
    const url = match[1]!
    const ref = parseTrackerIssueMention(url)
    if (ref !== null) return trackerSubject(ref, url)
  }
  return null
}

function trackerSubject(ref: TrackerIssueMention, url: string): DelegationSubject {
  return ref.tracker === "github"
    ? { tracker: "github", ref: `${ref.repository}#${ref.number}`, url }
    : { tracker: "linear", ref: ref.identifier, url }
}

// ---------------------------------------------------------------------------------------------
// Slack (PAN-6141): one reader for every verified Slack payload. The connect Worker authorizes and
// routes with it, and the machine decodes with it, so the two cannot disagree about who acted,
// where, or what the event is (D-2).

/** Where a Slack event came from: a mention, a direct message, a plain thread reply, or a button click. */
export type SlackEventSource = "mention" | "dm" | "thread" | "action"

/** What one verified Slack payload says. The connect Worker and the machine read it through the same function. */
export interface SlackInbound {
  readonly source: SlackEventSource
  readonly teamId: string
  readonly actorId: string
  readonly channel: string
  /** The thread root when the event is inside a thread; else null. */
  readonly threadTs: string | null
  /** The thread replies go to: `threadTs`, or the message's own ts. */
  readonly rootTs: string
  /** `msg:<channel>:<ts>` or `act:<channel>:<message ts>:<action ts>` (PAN-6141 D-4). */
  readonly eventId: string
  /** Message text as Slack sent it, or the clicked button's value. */
  readonly text: string
}

const SLACK_CHANNEL_RE = /^[A-Z0-9]{1,32}$/
const SLACK_TS_RE = /^\d{1,16}\.\d{1,12}$/
const SLACK_THREAD_KEY_RE = /^([A-Z0-9]{1,32})-(\d{1,16})_(\d{1,12})$/
/** Team and user ids: the id shape the install Durable Object stores. */
const SLACK_ID_RE = /^[0-9A-Za-z_-]{1,64}$/
/** Message subtypes that are still a person's own new message; every other subtype is not work. */
const SLACK_MESSAGE_SUBTYPES: readonly unknown[] = [undefined, "file_share", "thread_broadcast"]
const SLACK_THREAD_CHANNEL_TYPES: readonly unknown[] = ["channel", "group", "mpim"]

/** `C1` + `1700000000.000100` → `C1-1700000000_000100`; null when either part is malformed (D-5). */
export function slackThreadKey(channel: string, ts: string): string | null {
  if (typeof channel !== "string" || typeof ts !== "string" || !SLACK_CHANNEL_RE.test(channel) || !SLACK_TS_RE.test(ts)) return null
  return `${channel}-${ts.replace(".", "_")}`
}

/** The inverse; null for anything slackThreadKey does not produce. */
export function parseSlackThreadKey(key: string): { readonly channel: string; readonly ts: string } | null {
  if (typeof key !== "string") return null
  const match = SLACK_THREAD_KEY_RE.exec(key)
  return match === null ? null : { channel: match[1]!, ts: `${match[2]!}.${match[3]!}` }
}

function slackId(value: unknown): string | null {
  return typeof value === "string" && SLACK_ID_RE.test(value) ? value : null
}
function slackChannel(value: unknown): string | null {
  return typeof value === "string" && SLACK_CHANNEL_RE.test(value) ? value : null
}
function slackTs(value: unknown): string | null {
  return typeof value === "string" && SLACK_TS_RE.test(value) ? value : null
}

/** An Events API `event_callback`: a mention, a direct message, or a reply in a channel thread. */
function readSlackMessage(body: Obj): SlackInbound | null {
  const teamId = slackId(body["team_id"])
  const event = body["event"]
  if (teamId === null || !isObj(event)) return null
  if (event["bot_id"] !== undefined || !SLACK_MESSAGE_SUBTYPES.includes(event["subtype"])) return null
  const actorId = slackId(event["user"])
  const channel = slackChannel(event["channel"])
  const ts = slackTs(event["ts"])
  const text = event["text"]
  if (actorId === null || channel === null || ts === null || typeof text !== "string") return null
  const rawThreadTs = event["thread_ts"]
  const threadTs = rawThreadTs === undefined ? null : slackTs(rawThreadTs)
  if (rawThreadTs !== undefined && threadTs === null) return null
  let source: SlackEventSource
  if (event["type"] === "app_mention") source = "mention"
  else if (event["type"] !== "message") return null
  else if (event["channel_type"] === "im") source = "dm"
  else if (SLACK_THREAD_CHANNEL_TYPES.includes(event["channel_type"]) && threadTs !== null) source = "thread"
  else return null
  return { source, teamId, actorId, channel, threadTs, rootTs: threadTs ?? ts, eventId: `msg:${channel}:${ts}`, text }
}

/** An interactivity `block_actions` payload whose first action carries a value (D-6). */
function readSlackAction(body: Obj): SlackInbound | null {
  const team = body["team"]
  const user = body["user"]
  const channelObj = body["channel"]
  const container = body["container"]
  const message = body["message"]
  const actions = body["actions"]
  if (!isObj(team) || !isObj(user) || !isObj(channelObj) || !isObj(container) || !Array.isArray(actions)) return null
  const action: unknown = actions[0]
  if (!isObj(action)) return null
  const teamId = slackId(team["id"])
  const actorId = slackId(user["id"])
  const channel = slackChannel(channelObj["id"])
  const messageTs = slackTs(container["message_ts"])
  const actionTs = slackTs(action["action_ts"])
  if (teamId === null || actorId === null || channel === null || messageTs === null || actionTs === null) return null
  const selected = action["selected_option"]
  const value = nonEmpty(action["value"]) ?? (isObj(selected) ? nonEmpty(selected["value"]) : null)
  if (value === null) return null
  const rawThreadTs = isObj(message) ? message["thread_ts"] : undefined
  const threadTs = rawThreadTs === undefined ? null : slackTs(rawThreadTs)
  if (rawThreadTs !== undefined && threadTs === null) return null
  return {
    source: "action",
    teamId,
    actorId,
    channel,
    threadTs,
    rootTs: threadTs ?? messageTs,
    eventId: `act:${channel}:${messageTs}:${actionTs}`,
    text: value,
  }
}

/**
 * Null for a payload that is not work for Overdeck. Pure; never throws. Bot messages, edits, joins
 * and other message subtypes, a top-level channel message without a mention, an organization-wide
 * payload (`team: null`) and a click without a value are all null (PRD PAN-6141 section 6.1).
 */
export function readSlackEvent(body: unknown): SlackInbound | null {
  if (!isObj(body)) return null
  if (body["type"] === "event_callback") return readSlackMessage(body)
  if (body["type"] === "block_actions") return readSlackAction(body)
  return null
}

/**
 * Slack adapter, a map over readSlackEvent. A mention, and a top-level direct message, start work
 * (also inside a thread: only the machine knows whether work already runs there, D-3); a reply
 * without a mention steers; a button click is an answer whose text is the button's value (D-6). The
 * session is the thread key (D-5).
 */
function slackFacts(body: Obj): DelegationFacts | null {
  const inbound = readSlackEvent(body)
  if (inbound === null) return null
  const sessionId = slackThreadKey(inbound.channel, inbound.rootTs)
  if (sessionId === null) return null
  const common = {
    installationId: inbound.teamId,
    actorId: inbound.actorId,
    eventId: inbound.eventId,
    subject: inbound.source === "action" ? null : slackSubject(inbound.text),
    sessionId,
    replyTo: { kind: "slack-thread", channel: inbound.channel, threadTs: inbound.rootTs },
  } as const
  if (inbound.source === "action") return { ...common, action: "answer", text: inbound.text }
  const starts = inbound.source === "mention" || (inbound.source === "dm" && inbound.threadTs === null)
  const event = isObj(body["event"]) ? body["event"] : {}
  return { ...common, ...slackFileFacts(event["files"]), ...slackQuoteFacts(event["attachments"]), action: starts ? "start" : "steer", text: inbound.text }
}

/** The first GitHub or Linear issue link among the words of Google Chat's plain message text. */
function googleChatSubject(text: string): DelegationSubject | null {
  for (const url of googleChatWords(text)) {
    const ref = parseTrackerIssueMention(url)
    if (ref !== null) return trackerSubject(ref, url)
  }
  return null
}

/**
 * Google Chat adapter (PAN-7672), a map over readGoogleChatEvent. A mention starts work, also inside
 * a thread: only the machine knows whether work already runs there (D-12). A reply in a direct
 * message's thread steers, any other direct message starts, and a click on a card is an answer. A
 * message that is only "stop" stops (PAN-7718 D-3). A start carries the message it quotes as `quote`
 * (PAN-8023); a reply in a direct message's thread can only quote its own thread, so its quote is dropped.
 *
 * A message names no connection, so there is nothing to compare with the envelope's; a click carries
 * the connection its card belongs to.
 */
function googleChatFacts(body: Obj, install: DelegationInstall): DelegationFacts | null {
  const inbound = readGoogleChatEvent(body)
  if (inbound === null) return null
  const opensThread = inbound.source !== "action" && !inbound.direct && !inbound.threadReply
  const common = {
    installationId: inbound.install ?? install.installationId,
    actorId: inbound.actorId,
    eventId: inbound.eventId,
    subject: inbound.source === "action" ? null : googleChatSubject(inbound.text),
    sessionId: googleChatThreadKey(inbound.space, inbound.thread),
    replyTo: { kind: "google-chat-thread", space: inbound.space, thread: inbound.thread, direct: inbound.direct, ...(opensThread ? { opensThread } : {}) },
    text: inbound.text,
    ...(inbound.spaceName !== null ? { placeName: inbound.spaceName } : {}),
  } as const
  if (inbound.source === "action") return { ...common, action: "answer" }
  if (STOP_WORD.test(inbound.text.trim())) return { ...common, action: "stop" }
  const asked = { ...common, ...chatFileFacts(inbound.files, inbound.fileRefs) }
  if (inbound.direct && inbound.threadReply) return { ...asked, action: "steer" }
  return { ...asked, action: "start", ...(inbound.quote !== null ? { quote: inbound.quote } : {}) }
}

/** A line that opens a fenced code block, alone or as a list item's first content. */
const FENCE_OPEN = /^(\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)*)(`{3,}(?=[^`]*$)|~{3,})/
/** A block quote line, alone or inside a list item. */
const QUOTE_LINE = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)*>/
const FENCE_CLOSE = /^(\s*)(`{3,}|~{3,})\s*$/

/**
 * One paragraph without its HTML comments and, unless `keepCode`, its code spans, each replaced by
 * a space. `open` is true when a comment starts in the paragraph and does not end there.
 */
function stripInline(text: string, keepCode: boolean): { readonly text: string; readonly open: boolean } {
  // Backtick runs by length, so finding a span's closing run never rescans the text.
  const runs = new Map<number, number[]>()
  for (const run of text.matchAll(/`+/g)) {
    const length = run[0].length
    const starts = runs.get(length)
    if (starts) starts.push(run.index)
    else runs.set(length, [run.index])
  }
  const cursor = new Map<number, number>()
  let out = ""
  let kept = 0
  let at = 0
  while (at < text.length) {
    const char = text[at]
    if (char === "\\") {
      at += 2
    } else if (char === "`") {
      let end = at
      while (text[end] === "`") end++
      const length = end - at
      const starts = runs.get(length) ?? []
      let next = cursor.get(length) ?? 0
      while (next < starts.length && starts[next]! < end) next++
      cursor.set(length, next)
      const close = starts[next]
      if (close !== undefined && !keepCode) {
        out += `${text.slice(kept, at)} `
        kept = close + length
      }
      at = close === undefined ? end : close + length
    } else if (char === "<" && text.startsWith("<!--", at)) {
      out += `${text.slice(kept, at)} `
      const close = text.indexOf("-->", at + 4)
      if (close === -1) return { text: out, open: true }
      kept = close + 3
      at = kept
    } else {
      at++
    }
  }
  return { text: out + text.slice(kept), open: false }
}

/**
 * The commenter's own words: no quotes, code or HTML comments (D-9). Line-based, linear time.
 *
 * A quote runs to the next blank line, as GitHub renders lazy continuation lines. An unclosed fence
 * or comment runs to the end: where Markdown is ambiguous this removes text, because a missed
 * mention costs one more comment while a wrong one starts an agent from quoted text. Indented code
 * is kept, because it looks the same as a paragraph inside a list item.
 */
export function githubOwnWords(text: string): string {
  return ownText(text, false)
}

/** `githubOwnWords`, with the code the commenter wrote when `keepCode`. */
function ownText(text: string, keepCode: boolean): string {
  const paragraphs: string[] = []
  let paragraph: string[] = []
  let quoted = false
  let commented = false
  let fence: { readonly char: string; readonly length: number; readonly indent: number } | null = null
  /** Ends the current paragraph; false when it leaves a comment open, which hides the rest. */
  const flush = (): boolean => {
    if (paragraph.length === 0) return true
    const stripped = stripInline(paragraph.join("\n"), keepCode)
    paragraph = []
    const own = stripped.text.trim()
    if (own.length > 0) paragraphs.push(own)
    return !stripped.open
  }

  for (const raw of text.split(/\r\n|\n|\r/)) {
    let line = raw
    if (fence !== null) {
      if (keepCode) paragraphs[paragraphs.length - 1] += `\n${line}`
      const close = FENCE_CLOSE.exec(line)
      if (close && close[2]![0] === fence.char && close[2]!.length >= fence.length && close[1]!.length <= fence.indent + 3) fence = null
      continue
    }
    if (!commented && /^\s*<!--/.test(line)) {
      if (!flush()) return paragraphs.join("\n\n")
      commented = true
      quoted = false
      line = line.slice(line.indexOf("<!--") + 4)
    }
    if (commented) {
      const close = line.indexOf("-->")
      if (close === -1) continue
      commented = false
      line = line.slice(close + 3)
    }
    if (line.trim() === "") {
      quoted = false
      if (!flush()) return paragraphs.join("\n\n")
      continue
    }
    const opened = FENCE_OPEN.exec(line)
    if (opened) {
      if (!flush()) return paragraphs.join("\n\n")
      quoted = false
      fence = { char: opened[2]![0]!, length: opened[2]!.length, indent: opened[1]!.length }
      if (keepCode) paragraphs.push(line)
      continue
    }
    if (!quoted && QUOTE_LINE.test(line)) {
      if (!flush()) return paragraphs.join("\n\n")
      quoted = true
    }
    if (!quoted) paragraph.push(line)
  }
  flush()
  return paragraphs.join("\n\n")
}

/** GitHub ids are JSON numbers; a missing or odd one is null, never the text "undefined". */
function githubId(value: unknown): string | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? String(value) : null
}

/** A comment Overdeck itself wrote: one of its markers, or the note `pan done` posts as the operator (D-10). */
function isOverdeckComment(text: string): boolean {
  return text.includes("<!-- overdeck") || text.trimStart().startsWith("🤖 **Agent completed work:**")
}

/** `text` without every mention of `slug`. */
function withoutMentions(text: string, slug: string): string {
  const escaped = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return text.replace(new RegExp(`(?<![\\w@/.-])@${escaped}(?:\\[bot\\])?(?![\\w-])`, "gi"), "")
}

/**
 * What `body` asks for, or null when its own words do not mention `slug`. Code cannot hold the
 * mention, but it is part of the request: without it "rename `a` to `b`" would reach the agent as
 * "rename to", and "stop `npm run dev`" would stop the agent.
 */
export function githubRequest(body: unknown, slug: string): string | null {
  if (typeof body !== "string" || isOverdeckComment(body)) return null
  const words = githubOwnWords(body)
  return withoutMentions(words, slug) === words ? null : withoutMentions(ownText(body, true), slug).trim()
}

/**
 * GitHub webhook adapter (PAN-6507 D-8): a new issue comment or a new issue that mentions the App,
 * or an assignment to the configured login, is a request; a comment that says only `stop` stops.
 * Edits, pull request comments, bots and Overdeck's own comments are never delegations.
 */
function githubFacts(body: Obj, install: DelegationInstall): DelegationFacts | null {
  const { action, installation, repository, issue, sender, comment } = body
  const github = install.github
  if (github === undefined || github.mention === "" || !isObj(installation) || !isObj(repository) || !isObj(issue) || !isObj(sender)) return null
  if (sender["type"] !== "User" || (issue["pull_request"] !== undefined && issue["pull_request"] !== null)) return null
  const installationId = githubId(installation["id"])
  const fullName = nonEmpty(repository["full_name"])
  const issueId = githubId(issue["id"])
  const number = issue["number"]
  if (installationId === null || fullName === null || issueId === null || githubId(number) === null) return null
  const ref = `${fullName}#${number as number}`
  const common = {
    installationId,
    subject: { tracker: "github", ref, url: nonEmpty(issue["html_url"]) },
    sessionId: ref.toLowerCase(),
    replyTo: { kind: "github-issue", repository: fullName, number: number as number },
  } as const

  if (comment !== undefined) {
    if (action !== "created" || !isObj(comment) || !isObj(comment["user"])) return null
    const commentId = githubId(comment["id"])
    const actorId = githubId(comment["user"]["id"])
    const text = githubRequest(comment["body"], github.mention)
    if (commentId === null || actorId === null || text === null) return null
    const facts = { ...common, actorId, eventId: `comment:${commentId}` }
    if (STOP_WORD.test(text)) return { ...facts, action: "stop" }
    return { ...facts, action: "start", ...(text !== "" ? { text } : {}) }
  }
  if (action === "opened") {
    const actorId = isObj(issue["user"]) ? githubId(issue["user"]["id"]) : null
    const text = githubRequest(issue["body"], github.mention)
    if (actorId === null || text === null) return null
    return { ...common, actorId, eventId: `opened:${issueId}`, action: "start", ...(text !== "" ? { text } : {}) }
  }
  if (action === "assigned") {
    const actorId = githubId(sender["id"])
    const updatedAt = nonEmpty(issue["updated_at"])
    const login = isObj(body["assignee"]) ? nonEmpty(body["assignee"]["login"]) : null
    if (actorId === null || updatedAt === null || login === null || login.toLowerCase() !== github.assignee?.toLowerCase()) return null
    return { ...common, actorId, eventId: `assigned:${issueId}:${updatedAt}`, action: "start" }
  }
  return null
}

/** A Rally ObjectID: digits only. */
const RALLY_OBJECT_ID = /^\d{1,20}$/
const RALLY_FORMATTED_ID = /^(?:F|US|DE|TA|TC)\d+$/
const RALLY_ARTIFACT_REF = /^\/(?:portfolioitem\/)?[a-z]+\/\d+$/

/**
 * Rally discussion adapter (PAN-6509). Rally commands are not received from a provider: the
 * machine reads a discussion post with the operator's own API key and builds this body itself, so
 * it carries ids and the command verb only, never post text. `start` starts, `stop` stops, and any
 * other verb is a steer with empty text (the machine answers it with a dashboard link).
 */
function rallyFacts(body: Obj): DelegationFacts | null {
  const installationId = nonEmpty(body["workspaceId"])
  const post = body["post"]
  const user = body["user"]
  const artifact = body["artifact"]
  const verb = body["verb"]
  if (installationId === null || !RALLY_OBJECT_ID.test(installationId) || !isObj(post) || !isObj(user) || !isObj(artifact) || typeof verb !== "string") return null
  const postId = nonEmpty(post["id"])
  const actorId = nonEmpty(user["id"])
  const ref = nonEmpty(artifact["ref"])
  const formattedId = nonEmpty(artifact["formattedId"])
  const url = artifact["url"]
  if (postId === null || !RALLY_OBJECT_ID.test(postId) || actorId === null || !RALLY_OBJECT_ID.test(actorId)) return null
  if (ref === null || !RALLY_ARTIFACT_REF.test(ref) || formattedId === null || !RALLY_FORMATTED_ID.test(formattedId)) return null
  if (url !== undefined && url !== null && typeof url !== "string") return null
  const common = {
    installationId,
    actorId,
    eventId: `post:${postId}`,
    subject: { tracker: "rally", ref: formattedId, url: typeof url === "string" ? url : null },
    sessionId: ref,
    replyTo: { kind: "rally-discussion", artifactRef: ref },
  } as const
  if (verb === "start") return { ...common, action: "start" }
  if (verb === "stop") return { ...common, action: "stop" }
  return { ...common, action: "steer", text: "" }
}

/** Reads a verified body through the provider's adapter. In v2 a Linear body with agentActivity is a prompt. */
function factsOf(body: Obj, install: DelegationInstall, kind: "created" | "prompted" | null): DelegationFacts | null {
  switch (install.provider) {
    case "linear":
      return linearFacts(body, kind ?? (isObj(body["agentActivity"]) ? "prompted" : "created"))
    case "slack":
      return slackFacts(body)
    case "github":
      return githubFacts(body, install)
    case "rally":
      return rallyFacts(body)
    case "google-chat":
      return googleChatFacts(body, install)
    case "jira":
      // Jira events arrive through a trigger; factory-jira.ts builds the command itself (PAN-6508).
      return null
  }
}

function reject(code: DelegationRejectionCode, deliveryId: string | null): DelegationDecodeResult {
  return { ok: false, code, deliveryId }
}

/**
 * Decode one opened integration-event envelope into a delegation command for `install`. Every
 * failure is an explicit rejection; an accepted command whose action the install lacks gets
 * disposition 'dashboard' (D-10), so nothing runs without an opt-in.
 */
export function decodeDelegation(frame: unknown, install: DelegationInstall): DelegationDecodeResult {
  // 1. A plain object.
  if (!isObj(frame)) return reject("malformed", null)
  const deliveryId = typeof frame["eventId"] === "string" ? frame["eventId"] : null
  // 2. A known envelope version.
  const version = frame["v"]
  if (version !== 1 && version !== 2) return reject("unsupported_version", deliveryId)
  // 3. Envelope fields.
  const eventId = frame["eventId"]
  const receivedAt = frame["receivedAt"]
  const actorId = frame["actorId"]
  const body = frame["body"]
  if (
    typeof eventId !== "string" ||
    !UUID_V4.test(eventId) ||
    typeof receivedAt !== "number" ||
    !Number.isSafeInteger(receivedAt) ||
    receivedAt < 0 ||
    !isShortId(actorId) ||
    typeof body !== "string" ||
    body.length > DELEGATION_BODY_MAX_CHARS
  ) {
    return reject("malformed", deliveryId)
  }
  let provider: DelegationProvider
  let installationId: string
  // v1 only: the Linear event kind and the session the Worker read from the body.
  let v1: { readonly kind: "created" | "prompted"; readonly sessionId: string } | null = null
  if (version === 1) {
    const kind = frame["kind"]
    const sessionId = frame["sessionId"]
    const workspaceId = frame["workspaceId"]
    if (frame["provider"] !== "linear" || !isShortId(workspaceId) || (kind !== "created" && kind !== "prompted") || !isShortId(sessionId)) {
      return reject("malformed", deliveryId)
    }
    provider = "linear"
    installationId = workspaceId
    v1 = { kind, sessionId }
  } else {
    const named = frame["provider"]
    if (typeof named !== "string" || !(DELEGATION_PROVIDERS as readonly string[]).includes(named)) {
      return reject("unknown_provider", deliveryId)
    }
    const envelopeInstallation = frame["installationId"]
    if (!isShortId(envelopeInstallation)) return reject("malformed", deliveryId)
    provider = named as DelegationProvider
    installationId = envelopeInstallation
  }
  // 4. The envelope names this installation.
  if (provider !== install.provider || installationId !== install.installationId) return reject("cross_install", deliveryId)
  // 5. The body is a JSON object.
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return reject("malformed", deliveryId)
  }
  if (!isObj(parsed)) return reject("malformed", deliveryId)
  // 6. The provider adapter (step 4 made the envelope's provider the install's).
  const facts = factsOf(parsed, install, v1?.kind ?? null)
  if (facts === null) return reject("unrecognized_event", deliveryId)
  // 7. The body names this installation (and, for v1, the envelope's session).
  if (facts.installationId !== install.installationId) return reject("cross_install", deliveryId)
  if (v1 !== null && facts.sessionId !== v1.sessionId) return reject("malformed", deliveryId)
  // 8. The authorized actor is the body's actor.
  if (facts.actorId !== actorId) return reject("spoofed_actor", deliveryId)
  // 9. The machine's optional allowlist.
  if (install.allowedActorIds !== undefined && !install.allowedActorIds.includes(actorId)) {
    return reject("actor_not_allowed", deliveryId)
  }
  // 10. The command.
  const base = {
    v: DELEGATION_COMMAND_VERSION,
    provider,
    installationId,
    event: { id: facts.eventId, deliveryId: eventId, receivedAt },
    actorId,
    project: install.project ?? null,
    subject: facts.subject,
    sessionId: facts.sessionId,
    replyTo: facts.replyTo,
    ...(facts.placeName !== undefined ? { placeName: facts.placeName } : {}),
    ...(facts.commentIds !== undefined ? { commentIds: facts.commentIds } : {}),
    ...chatFileFacts(facts.files, facts.fileRefs),
    ...(facts.quote !== undefined ? { quote: facts.quote } : {}),
  } as const
  const command: DelegationCommand =
    facts.action === "steer"
      ? { ...base, action: "steer", text: facts.text }
      : facts.action === "answer"
        ? { ...base, action: "answer", text: facts.text }
        : facts.action === "start"
          ? {
              ...base,
              action: "start",
              ...(facts.text !== undefined ? { text: facts.text } : {}),
              ...(facts.context !== undefined ? { context: facts.context } : {}),
            }
          : { ...base, action: facts.action }
  return { ok: true, command, disposition: capabilityOf(install, facts.action) === "available" ? "run" : "dashboard" }
}

// ---------------------------------------------------------------------------------------------
// Command identity and codec: the machine persists commands as JSON text and reads them back after
// a restart, so parsing re-validates every field and keeps only the known ones.

/** The dedupe key: one provider event of one installation, namespaced by provider (FR-2). */
export function delegationKey(command: DelegationCommand): string {
  return `${command.provider}:${command.installationId}:${command.event.id}`
}

export function encodeDelegationCommand(command: DelegationCommand): string {
  return JSON.stringify(command)
}

const SUBJECT_TRACKERS: readonly string[] = ["linear", "github", "gitlab", "rally", "jira"]
const PROGRESS_STATES: readonly string[] = ["working", "question", "pull-request", "done", "failed"]

function stringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string"
}

function subjectOf(value: unknown): DelegationSubject | null | undefined {
  if (value === null) return null
  if (!isObj(value)) return undefined
  const { tracker, ref, url } = value
  if (typeof tracker !== "string" || !SUBJECT_TRACKERS.includes(tracker) || nonEmpty(ref) === null || !stringOrNull(url)) return undefined
  return { tracker: tracker as DelegationSubjectTracker, ref: ref as string, url }
}

function replyToOf(value: unknown): DelegationReplyAddress | undefined {
  if (!isObj(value)) return undefined
  if (value["kind"] === "linear-agent-session") {
    const sessionId = nonEmpty(value["sessionId"])
    return sessionId === null ? undefined : { kind: "linear-agent-session", sessionId }
  }
  if (value["kind"] === "slack-thread") {
    const channel = nonEmpty(value["channel"])
    const threadTs = nonEmpty(value["threadTs"])
    return channel === null || threadTs === null ? undefined : { kind: "slack-thread", channel, threadTs }
  }
  if (value["kind"] === "github-issue") {
    const repository = nonEmpty(value["repository"])
    const number = value["number"]
    if (repository === null || typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return undefined
    return { kind: "github-issue", repository, number }
  }
  if (value["kind"] === "rally-discussion") {
    const artifactRef = nonEmpty(value["artifactRef"])
    return artifactRef === null ? undefined : { kind: "rally-discussion", artifactRef }
  }
  if (value["kind"] === "jira-issue") {
    const site = nonEmpty(value["site"])
    const issueKey = nonEmpty(value["issueKey"])
    return site === null || issueKey === null ? undefined : { kind: "jira-issue", site, issueKey }
  }
  if (value["kind"] === "google-chat-thread") {
    const space = nonEmpty(value["space"])
    const { thread, direct, opensThread } = value
    if (space === null || !stringOrNull(thread) || typeof direct !== "boolean" || googleChatThreadKey(space, thread) === null) return undefined
    return { kind: "google-chat-thread", space, thread, direct, ...(opensThread === true ? { opensThread } : {}) }
  }
  return undefined
}

function commandOf(value: Obj): DelegationCommand | null {
  const provider = value["provider"]
  const installationId = nonEmpty(value["installationId"])
  const event = value["event"]
  const actorId = nonEmpty(value["actorId"])
  const project = value["project"]
  const subject = subjectOf(value["subject"])
  const sessionId = value["sessionId"]
  const replyTo = replyToOf(value["replyTo"])
  if (
    typeof provider !== "string" ||
    !(DELEGATION_PROVIDERS as readonly string[]).includes(provider) ||
    installationId === null ||
    !isObj(event) ||
    actorId === null ||
    !stringOrNull(project) ||
    subject === undefined ||
    !stringOrNull(sessionId) ||
    replyTo === undefined
  ) {
    return null
  }
  const eventId = nonEmpty(event["id"])
  const deliveryId = nonEmpty(event["deliveryId"])
  const receivedAt = event["receivedAt"]
  if (eventId === null || deliveryId === null || typeof receivedAt !== "number" || !Number.isSafeInteger(receivedAt) || receivedAt < 0) {
    return null
  }
  const base = {
    v: DELEGATION_COMMAND_VERSION,
    provider: provider as DelegationProvider,
    installationId,
    event: { id: eventId, deliveryId, receivedAt },
    actorId,
    project,
    subject,
    sessionId,
    replyTo,
    ...commentIdsField(Array.isArray(value["commentIds"]) ? value["commentIds"] : []),
  } as const
  const action = value["action"]
  const text = value["text"]
  switch (action) {
    case "start": {
      const context = value["context"]
      return {
        ...base,
        action,
        ...(typeof text === "string" ? { text } : {}),
        ...(typeof context === "string" ? { context } : {}),
      }
    }
    case "stop":
      return { ...base, action }
    case "steer":
    case "answer":
      return typeof text === "string" ? { ...base, action, text } : null
    case "progress": {
      const state = value["state"]
      const url = value["url"]
      if (typeof state !== "string" || !PROGRESS_STATES.includes(state) || typeof text !== "string" || !stringOrNull(url)) return null
      return { ...base, action, state: state as "working" | "question" | "pull-request" | "done" | "failed", text, url }
    }
    default:
      return null
  }
}

/** Read a persisted command. A different command version is 'unsupported_version'; anything else invalid is 'malformed'. */
export function parseDelegationCommand(
  text: string,
): { readonly ok: true; readonly command: DelegationCommand } | { readonly ok: false; readonly code: "unsupported_version" | "malformed" } {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, code: "malformed" }
  }
  if (!isObj(value)) return { ok: false, code: "malformed" }
  if (value["v"] !== DELEGATION_COMMAND_VERSION) return { ok: false, code: "unsupported_version" }
  const command = commandOf(value)
  return command === null ? { ok: false, code: "malformed" } : { ok: true, command }
}

// ---------------------------------------------------------------------------------------------
// The ledger: a command runs at most once per provider event, and every decision is audited with
// ids and outcomes only. Pure: it never mutates its input and returns new objects.

/**
 * Apply one decode result at `now`: prune entries older than DELEGATION_DEDUPE_MS, then record a
 * rejection, a duplicate or a new command. Only a new accepted command yields an effect, of the
 * kind its disposition names ('run', or 'dashboard' when the install lacks the capability).
 */
export function applyDelegation(
  ledger: DelegationLedger,
  result: DelegationDecodeResult,
  now: number,
): { readonly ledger: DelegationLedger; readonly effects: readonly DelegationEffect[] } {
  const cutoff = now - DELEGATION_DEDUPE_MS
  const seen: Record<string, number> = {}
  for (const [key, at] of Object.entries(ledger.seen)) if (at > cutoff) seen[key] = at
  const audit = ledger.audit.filter((entry) => entry.at > cutoff)

  if (!result.ok) {
    audit.push({ at: now, key: null, deliveryId: result.deliveryId, outcome: "rejected", code: result.code })
    return { ledger: { seen, audit }, effects: [] }
  }
  const key = delegationKey(result.command)
  const deliveryId = result.command.event.deliveryId
  if (Object.hasOwn(seen, key)) {
    audit.push({ at: now, key, deliveryId, outcome: "duplicate", code: null })
    return { ledger: { seen, audit }, effects: [] }
  }
  seen[key] = now
  audit.push({ at: now, key, deliveryId, outcome: result.disposition, code: null })
  return { ledger: { seen, audit }, effects: [{ kind: result.disposition, command: result.command }] }
}
