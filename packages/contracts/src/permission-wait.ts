/**
 * PAN-7057: how long a permission prompt may wait before allowing it needs a
 * second, explicit confirmation, and the words every surface uses for that
 * wait. The server owns the check; the dashboard, `pan` and the MCP tools share
 * these so a prompt's age reads the same everywhere.
 */

/** Allowing a prompt older than this needs a confirmation that names its start time. */
export const LATE_PERMISSION_ANSWER_MS = 60 * 60_000

/** The refusal code of an unconfirmed late approval. */
export const LATE_PERMISSION_ANSWER_CODE = "late-approval-unconfirmed"

/** "under a minute", "45 min", "22 h", "3 d 4 h". */
export function formatPermissionWait(ms: number): string {
  const minutes = Math.floor(Math.max(0, Number.isFinite(ms) ? ms : 0) / 60_000)
  if (minutes < 1) return "under a minute"
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours} h`
  const rest = hours % 24
  return rest === 0 ? `${Math.floor(hours / 24)} d` : `${Math.floor(hours / 24)} d ${rest} h`
}

/** "Waiting for approval, 22 h". Without a readable start time the age is left out. */
export function permissionWaitLabel(since: string | null | undefined, nowMs: number): string {
  const startedMs = since ? Date.parse(since) : Number.NaN
  return Number.isFinite(startedMs)
    ? `Waiting for approval, ${formatPermissionWait(nowMs - startedMs)}`
    : "Waiting for approval"
}

export interface LatePermissionAnswerRefusal {
  readonly error: string
  readonly code: typeof LATE_PERMISSION_ANSWER_CODE
  /** When the prompt started waiting; the confirmation sends this value back. */
  readonly since: string
  readonly ageMs: number
}

/**
 * The refusal for allowing a prompt that has waited too long, or null when the
 * answer may go ahead. `confirmedSince` must repeat the refusal's `since`, so a
 * caller cannot confirm an age it was never shown, and a confirmation for one
 * prompt never covers a later one. Callers never ask this about a denial.
 */
export function latePermissionAnswerRefusal(input: {
  since: string
  nowMs: number
  confirmedSince?: unknown
}): LatePermissionAnswerRefusal | null {
  const ageMs = input.nowMs - Date.parse(input.since)
  if (!(ageMs > LATE_PERMISSION_ANSWER_MS) || input.confirmedSince === input.since) return null
  return {
    error: `This prompt has waited ${formatPermissionWait(ageMs)}. The workspace may have changed since the agent asked. Confirm to allow it anyway, or deny it.`,
    code: LATE_PERMISSION_ANSWER_CODE,
    since: input.since,
    ageMs,
  }
}
