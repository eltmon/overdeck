// User turns of a conversation timeline (PAN-5295 D2-5, moved to contracts by
// PAN-5852 so the server's fork eligibility and the timeline use one grouping). Pure.

export interface TurnMessage {
  readonly id: string
  readonly role: "user" | "assistant" | "system"
  readonly createdAt: string
}

function timeOf(message: TurnMessage): number {
  const time = Date.parse(message.createdAt)
  return Number.isNaN(time) ? 0 : time
}

/** User turns of `messages` (sorted by createdAt; 'user' starts a turn, 'system' does not end one). */
export function userTurns(messages: ReadonlyArray<TurnMessage>): Array<{ anchorId: string; assistantIds: string[] }> {
  // Array.prototype.sort is stable, so messages with equal times keep their order.
  const sorted = [...messages].sort((a, b) => timeOf(a) - timeOf(b))
  const turns: Array<{ anchorId: string; assistantIds: string[] }> = []
  let current: string[] = []
  const close = (): void => {
    if (current.length > 0) turns.push({ anchorId: current[current.length - 1]!, assistantIds: current })
    current = []
  }
  for (const message of sorted) {
    if (message.role === "user") close()
    else if (message.role === "assistant") current.push(message.id)
  }
  close()
  return turns
}

/** Row fields that mark a row the dashboard added locally, not one the server parsed. */
export interface ServerRowCandidate {
  readonly id: string
  readonly deliveryState?: string
  readonly commandResult?: unknown
}

const LOCAL_ROW_ID_PREFIXES = ["optimistic-", "failed-", "command-result-", "scheduled-"] as const

/**
 * PAN-5852 D-6: the id of the last row that came from the server's parse — skipping
 * optimistic echoes, failed sends, `/pan` command results, scheduled and held rows —
 * or null when there is none. The client sends it as `expectedLastRowId`; the server
 * compares it with the same function over its own parse, so a changed transcript is
 * refused as stale.
 */
export function lastServerRowId(rows: ReadonlyArray<ServerRowCandidate>): string | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!
    if (LOCAL_ROW_ID_PREFIXES.some((prefix) => row.id.startsWith(prefix))) continue
    if (row.commandResult !== undefined) continue
    if (row.deliveryState === "held" || row.deliveryState === "scheduled") continue
    return row.id
  }
  return null
}
