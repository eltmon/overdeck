// Synthetic conversation rows (PAN-5852 D-4): user rows that are not prompts the
// operator typed — fork context blocks, reviewer context, Claude Code slash-command
// records and rows the dashboard holds locally. The timeline renders them as blocks
// or dividers, and Edit from here is never offered on them. Shared so the timeline
// and the server's rewind eligibility agree. Pure.

/** A fork's context seed: a summary fork, or any seed opening with the fork-context marker. */
export function isSummaryForkMessage(text: string): boolean {
  return text.startsWith("## Conversation Summary Fork") ||
    text.includes("**Do not take any action.** This is context from a prior conversation fork")
}

export function isReviewerContextMessage(text: string): boolean {
  return text.startsWith("# Review Context\n")
}

/**
 * PAN-1458: a Claude Code slash-command user message (the literal token Claude Code
 * writes when the user types /clear, /compact, /resume, etc.). The result carries the
 * command name (e.g. '/clear') so the divider can label itself.
 */
export function parseSlashCommandMessage(text: string): { command: string } | null {
  const match = text.trimStart().match(/^<command-name>([^<]+)<\/command-name>/)
  return match ? { command: match[1]! } : null
}

/** Local delivery states whose rows are not transcript prompts. */
const SYNTHETIC_DELIVERY_STATES: ReadonlySet<string> = new Set(["subagent", "scheduled", "held"])

/** True for a user row that is not an operator prompt in the transcript. */
export function isSyntheticUserRow(row: { readonly text: string; readonly deliveryState?: string }): boolean {
  return parseSlashCommandMessage(row.text) !== null ||
    isSummaryForkMessage(row.text) ||
    isReviewerContextMessage(row.text) ||
    (row.deliveryState !== undefined && SYNTHETIC_DELIVERY_STATES.has(row.deliveryState))
}
