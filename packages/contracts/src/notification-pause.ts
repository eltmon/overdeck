// The machine-wide notification pause (PAN-6264 WI-1).
//
// One pause silences every notification channel (push, browser, spoken) on this machine for every
// device. `NotificationPauseStatus` is the wire shape every reader gets; `NotificationPauseRequest`
// is what a client posts. `notificationPauseUntil` turns a duration choice into an absolute instant
// using the same rule the phone app's per-phone pause already uses (PAN-5019 D-6).

/** `paused: false` always has `until: null`. */
export interface NotificationPauseStatus {
  readonly paused: boolean
  /** ISO-8601 instant the pause ends, or null: paused until resumed (or not paused). */
  readonly until: string | null
}

export type NotificationPauseChoice = "hour" | "morning" | "indefinite"

export type NotificationPauseRequest =
  | { readonly paused: false }
  | { readonly paused: true; readonly until: string | null }

/** D-3: the furthest a timed pause may end from now. */
export const NOTIFICATION_PAUSE_MAX_MS = 31 * 24 * 60 * 60 * 1000

/** PAN-5019 D-6 rule: hour = now + 1 h; morning = next 08:00 local strictly after now; indefinite = null. */
export function notificationPauseUntil(choice: NotificationPauseChoice, now: Date): string | null {
  if (choice === "indefinite") return null
  if (choice === "hour") return new Date(now.getTime() + 60 * 60 * 1000).toISOString()
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 8, 0, 0, 0)
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
  return next.toISOString()
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Validates a POST body at `nowMs`. */
export function parseNotificationPauseRequest(
  body: unknown,
  nowMs: number,
): { readonly ok: true; readonly request: NotificationPauseRequest } | { readonly ok: false; readonly error: string } {
  if (!isPlainObject(body) || typeof body.paused !== "boolean") {
    return { ok: false, error: 'Body must be { "paused": false } or { "paused": true, "until": <ISO time> | null }' }
  }
  if (body.paused === false) {
    return { ok: true, request: { paused: false } }
  }
  const until = body.until
  if (until === null || until === undefined) {
    return { ok: true, request: { paused: true, until: null } }
  }
  if (typeof until !== "string" || Number.isNaN(Date.parse(until))) {
    return { ok: false, error: "until must be an ISO-8601 time" }
  }
  const untilMs = Date.parse(until)
  if (untilMs <= nowMs) {
    return { ok: false, error: "until must be in the future" }
  }
  if (untilMs - nowMs > NOTIFICATION_PAUSE_MAX_MS) {
    return { ok: false, error: "until must be at most 31 days ahead" }
  }
  return { ok: true, request: { paused: true, until: new Date(untilMs).toISOString() } }
}
