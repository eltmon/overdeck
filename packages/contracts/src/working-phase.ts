// Whether a conversation's transcript implies a turn in progress (moved from the
// dashboard's workingPhase.ts by PAN-5852 D-5, so the server's rewind busy test and
// the client's working indicator use one function). Pure.
import type { ChatMessage, WorkLogEntry } from "./rpc"

/**
 * How long after the newest transcript activity a conversation may still count
 * as "working" — bounds false positives from stale tails (PAN-1635 pattern).
 */
export const TURN_STALL_MS = 4 * 60_000

/**
 * PAN-5633: labels of the error rows parsers write when a turn ends without a reply —
 * Codex and Prime `Turn failed`, Prime `Turn aborted`, ACP `Prompt failed` / `Prompt stalled`.
 * Failed tool rows (Claude, ACP) are also tone 'error' but come mid-turn, so they are not listed.
 */
export const TURN_END_ERROR_LABELS: ReadonlySet<string> = new Set(["Turn failed", "Turn aborted", "Prompt failed", "Prompt stalled"])

type WorkingMessage = Pick<ChatMessage, "role" | "createdAt" | "completedAt" | "localCommand">
type WorkingLogEntry = Pick<WorkLogEntry, "tone" | "label" | "createdAt">

/**
 * Whether the conversation's transcript implies the agent is mid-turn.
 *
 * Two signals, in priority order:
 *  1. Message shape (Claude-style streaming): the last message is a user
 *     prompt, or an assistant turn that has no `completedAt` yet. Recency-
 *     guarded so a stale tail can't spin forever.
 *  2. Work-log gap (Codex-style, PAN-3770): harnesses that append COMPLETE
 *     messages mid-turn narrate ("Checking...") before running tools, so tool
 *     activity newer than the last message means the turn continues even
 *     though the transcript tail looks completed. Also recency-guarded.
 */
export function isConversationWorking(
  sessionAlive: boolean,
  messages: ReadonlyArray<WorkingMessage>,
  workLog: ReadonlyArray<WorkingLogEntry>,
  nowMs: number = Date.now(),
): boolean {
  if (!sessionAlive) return false
  const lastMsg = messages[messages.length - 1]
  const lastWork = workLog[workLog.length - 1]
  // Startup: nothing on record yet.
  if (!lastMsg && !lastWork) return true

  const msgTs = Date.parse(lastMsg?.completedAt || lastMsg?.createdAt || "")
  const msgRecent = !lastMsg || Number.isNaN(msgTs) || nowMs - msgTs < TURN_STALL_MS
  // PAN-5633: a turn-end error row at or after the last message ends the turn,
  // even though the last message is the user's.
  if (lastWork?.tone === "error" && TURN_END_ERROR_LABELS.has(lastWork.label)) {
    const errorTs = Date.parse(lastWork.createdAt || "")
    if (!Number.isNaN(errorTs) && (!lastMsg || Number.isNaN(msgTs) || errorTs >= msgTs)) return false
  }
  // PAN-5690 review: a rendered built-in/local command (e.g. `/effort high`) is a
  // completed turn on its own — it starts no model turn — so it must not read as
  // an open prompt the way a real sent message does.
  if (msgRecent && ((lastMsg?.role === "user" && !lastMsg.localCommand) || (lastMsg?.role === "assistant" && !lastMsg.completedAt))) {
    return true
  }

  if (!lastWork) return false
  const workTs = Date.parse(lastWork.createdAt || "")
  if (Number.isNaN(workTs) || nowMs - workTs >= TURN_STALL_MS) return false
  // No message to compare against, or an unparseable one: fresh tool activity
  // alone counts as working.
  if (!lastMsg || Number.isNaN(msgTs)) return true
  return workTs >= msgTs
}
