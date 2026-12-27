// Phone notification categories and preferences (PAN-5019 WI-1).
//
// Shared by the server (filtering a push before it is sent) and the phone app (Settings, local
// storage, and the preferences it sends to each paired machine). `muted` lists only the categories
// a phone does NOT want: a category unknown to an older phone defaults on, and an older machine
// parsing a newer phone's list drops categories it does not recognize.

export type PhoneNotificationCategory = "question" | "plan" | "permission" | "finished" | "failed" | "stopped"

export const PHONE_NOTIFICATION_CATEGORIES: readonly PhoneNotificationCategory[] = [
  "question",
  "plan",
  "permission",
  "finished",
  "failed",
  "stopped",
]

export interface PhoneNotificationPreferences {
  readonly v: 1
  /** null: not paused. `until: null`: paused until turned back on. `until`: ISO-8601 instant. */
  readonly pause: null | { readonly until: string | null }
  /** Categories this phone does not want. Unlisted categories are on. */
  readonly muted: readonly PhoneNotificationCategory[]
}

export const DEFAULT_PHONE_NOTIFICATION_PREFERENCES: PhoneNotificationPreferences = {
  v: 1,
  pause: null,
  muted: [],
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parsePause(value: unknown): null | { until: string | null } | undefined {
  if (value === null) return null
  if (!isPlainObject(value)) return undefined
  const until = value.until
  if (until === null) return { until: null }
  if (typeof until !== "string" || Number.isNaN(Date.parse(until))) return undefined
  return { until }
}

/** Null for anything that is not a v1 prefs object; drops unknown/duplicate `muted` entries; never throws. */
export function parsePhoneNotificationPreferences(value: unknown): PhoneNotificationPreferences | null {
  if (!isPlainObject(value)) return null
  if (value.v !== 1) return null
  const pause = parsePause(value.pause)
  if (pause === undefined) return null
  const rawMuted: unknown = value.muted
  if (!Array.isArray(rawMuted)) return null
  const muted = PHONE_NOTIFICATION_CATEGORIES.filter((category) => rawMuted.includes(category))
  return { v: 1, pause, muted }
}

/** What a phone puts in a prefs box for one machine (PAN-5022 D-3, D-4). */
export interface PhonePrefsRelayPlaintext {
  readonly v: 1
  readonly clientId: string
  readonly environmentId: string
  readonly revision: number
  readonly prefs: PhoneNotificationPreferences
}

const RELAY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** Null unless `v === 1`, `clientId` and `environmentId` are lowercase UUID v4 strings, `revision` is a safe integer ≥ 1 and `prefs` parses; never throws. */
export function parsePhonePrefsRelayPlaintext(value: unknown): PhonePrefsRelayPlaintext | null {
  if (!isPlainObject(value)) return null
  if (value.v !== 1) return null
  const { clientId, environmentId, revision } = value
  if (typeof clientId !== "string" || !RELAY_UUID_RE.test(clientId)) return null
  if (typeof environmentId !== "string" || !RELAY_UUID_RE.test(environmentId)) return null
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) return null
  const prefs = parsePhoneNotificationPreferences(value.prefs)
  if (prefs === null) return null
  return { v: 1, clientId, environmentId, revision, prefs }
}

/** Whether a notification of `category` may go to a phone with `prefs` at `nowMs` (D-3). */
export function notificationAllowed(
  prefs: PhoneNotificationPreferences | null,
  category: PhoneNotificationCategory | "summary" | "test",
  nowMs: number,
): boolean {
  if (prefs === null) return true
  if (category === "test") return true
  if (prefs.pause !== null && (prefs.pause.until === null || Date.parse(prefs.pause.until) > nowMs)) return false
  if (category === "summary") return true
  return !prefs.muted.includes(category)
}

/** What an issue notification reports (PAN-5219 D-3): `stopped` plus the notifying pipeline-journal entry types. */
export type PhoneIssueEvent =
  | "stopped"
  | "verification.started"
  | "merge.completed"
  | "merge.failed"
  | "review.stall-escalated"
  | "conflict.repair-escalated"
  | "merge.refusal-escalated"
  | "verification.deferral-escalated"

export const PHONE_ISSUE_EVENT_LABELS: Readonly<Record<PhoneIssueEvent, string>> = {
  stopped: "Agent stopped responding",
  "verification.started": "Work finished; verification started",
  "merge.completed": "Merged",
  "merge.failed": "Merge failed",
  "review.stall-escalated": "Review stalled and needs you",
  "conflict.repair-escalated": "Conflict repair needs you",
  "merge.refusal-escalated": "A merge is stuck and needs you",
  "verification.deferral-escalated": "Checks could not run and need you",
}

/** The kind when `value` is a known event, else null; never throws. */
export function parsePhoneIssueEvent(value: unknown): PhoneIssueEvent | null {
  // hasOwnProperty, not Object.hasOwn: the frontend compiles contracts with lib ES2020.
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(PHONE_ISSUE_EVENT_LABELS, value)
    ? (value as PhoneIssueEvent)
    : null
}

/** `/m/pipeline?issue=<id>[&event=<kind>&at=<iso>]`: the phone issue sheet (PAN-5219 D-1). */
export function phoneIssueSheetPath(issueId: string, event?: { kind: PhoneIssueEvent; at: string } | null): string {
  const params = new URLSearchParams({ issue: issueId })
  if (event) {
    params.set("event", event.kind)
    params.set("at", event.at)
  }
  return `/m/pipeline?${params.toString()}`
}
