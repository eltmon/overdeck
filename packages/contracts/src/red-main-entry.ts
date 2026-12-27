// The Activity entries about a red default branch (PAN-7272, PAN-7478): how their ids are built, and
// what the project page says from them. The server writes at most one per red run; which one says the state.
import type { FeedEntryRow, FeedRow } from "./activity-feed"

/**
 * `first`: it is being checked again. `repair`: somebody repairs it. `again`: it failed twice and nobody
 * is on it. `unfinished`: nothing checks it again. Only the last two need a person.
 */
export const RED_MAIN_ENTRY_NAMES = ["first", "repair", "again", "unfinished"] as const
export type RedMainEntryName = (typeof RED_MAIN_ENTRY_NAMES)[number]

/** Stored rows carry this id: another spelling would leave them standing after `main` is green. */
export const redMainEntryId = (repo: string, runId: number, name: RedMainEntryName): string => `red-main:${repo}:${runId}:${name}`

export type RedMainWord = "checking" | "repairing" | "stuck"

const WORDS: Readonly<Record<RedMainEntryName, RedMainWord>> = { first: "checking", repair: "repairing", again: "stuck", unfinished: "stuck" }

/** The newest row about a red default branch of this repository, or null. */
export function redMainRow(rows: Iterable<FeedRow>, repo: string): FeedEntryRow | null {
  const prefix = `entry:red-main:${repo}:`.toLowerCase()
  let newest: FeedEntryRow | null = null
  for (const row of rows) {
    if (row.kind === "entry" && row.key.toLowerCase().startsWith(prefix) && (!newest || row.at > newest.at)) newest = row
  }
  return newest
}

/** What is done about the red default branch of this repository; null when no row says that it is red. */
export function redMainWord(rows: Iterable<FeedRow>, repo: string): RedMainWord | null {
  const key = redMainRow(rows, repo)?.key
  const name = RED_MAIN_ENTRY_NAMES.find((candidate) => key?.endsWith(`:${candidate}`))
  return name ? WORDS[name] : null
}
