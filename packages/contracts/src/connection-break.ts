// Broken connections to Claude (PAN-7651): the sessions whose last turn ended
// because the connection broke, and what Overdeck does about each of them.
//
// Shared by the server (services/connection-break.ts, the `connectionBreaks`
// feed) and the frontend (the rows and the Needs-you decision).

// continuing: Overdeck lets it go on by itself, now or after a pause.
// offline: the same, once the network answers again.
// held: Overdeck or the issue is paused, so nothing is written.
// operator: a conversation of the operator, which Overdeck never writes to.
// gave-up: Overdeck stopped trying.
export type ConnectionBreakState = "continuing" | "offline" | "held" | "operator" | "gave-up"

// Why Overdeck stopped: the connection broke again after every try, the break
// is more than a day old, or no message got the session going.
export type ConnectionBreakReason = "tries" | "old" | "unanswered"

export interface ConnectionBreakEntry {
  // Terminal session: agent id, conv-<name>, conv-flywheel.
  readonly session: string
  // Agent id, or conversation name.
  readonly id: string
  readonly kind: "agent" | "conversation"
  // "PAN-1 work", or the conversation title or name.
  readonly label: string
  readonly issueId: string | null
  // Agents only.
  readonly role: string | null
  // ISO time of the newest error record.
  readonly since: string
  // Continue messages of Overdeck that ended in a new break.
  readonly tries: number
  readonly state: ConnectionBreakState
  // Set for gave-up only.
  readonly reason: ConnectionBreakReason | null
}

export interface ConnectionBreakSnapshot {
  readonly entries: ReadonlyArray<ConnectionBreakEntry>
}

const ROW_TEXT: Record<ConnectionBreakState, string> = {
  continuing: "Connection to Claude broke, goes on by itself",
  offline: "Connection to Claude broke, goes on when the network is back",
  held: "Connection to Claude broke, waits while Overdeck is paused",
  operator: "Connection to Claude broke",
  "gave-up": "Connection to Claude keeps breaking, send a message to try again",
}

// What a row says.
export function connectionBreakText(entry: Pick<ConnectionBreakEntry, "state">): string {
  return ROW_TEXT[entry.state]
}

// Whether the operator can send the message that lets it go on.
export function offersContinue(entry: Pick<ConnectionBreakEntry, "state">): boolean {
  return entry.state === "operator" || entry.state === "gave-up"
}

const GAVE_UP_TEXT: Record<ConnectionBreakReason, string> = {
  tries: "The connection to Claude keeps breaking. Overdeck stopped trying.",
  old: "The connection to Claude broke more than a day ago.",
  unanswered: "The connection to Claude broke, and Overdeck could not get it to go on.",
}

// The sentence in "Needs you" and in the activity feed.
export function connectionBreakSentence(entry: Pick<ConnectionBreakEntry, "reason">): string {
  return `${GAVE_UP_TEXT[entry.reason ?? "tries"]} Open it and send a message to go on.`
}
