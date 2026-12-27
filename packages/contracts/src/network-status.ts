/**
 * PAN-7396: what `GET /api/network/status` answers. Every time is epoch milliseconds.
 */
export interface NetworkDataMode {
  /** `network.data_mode` in the global config. */
  setting: "auto" | "normal" | "low"
  /** Low-data mode is on: background requests are not sent. */
  low: boolean
  /** Why it is on (`iPhone hotspot`, `metered connection`, `set in the config`); null while it is off. */
  reason: string | null
}

/** A host the dashboard's own process cannot reach. The Deacon is a separate process with its own view. */
export interface NetworkOutage {
  host: string
  since: number
  /** When the next request to it goes out. */
  retryAt: number
}

/** How current the dashboard's GitHub data is. */
export interface NetworkGitHubStatus {
  lastPulseAt: number | null
  nextPulseAt: number | null
  /** Until the first pulse after a start: when GitHub last confirmed what is shown from disk. Absent when nothing was saved. */
  savedAt?: number
  /** Why the last pulse got no answer at all; null when it did. */
  failure: { reason: string; since: number } | null
  /** Keyed by `owner/name`, in lower case. */
  repositories: Record<string, { confirmedAt: number | null; failure: { reason: string; since: number } | null }>
}

export type HeldStartKind = "agent" | "flywheel" | "review" | "handoff" | "stack" | "download"

/** One thing a start in low-data mode did not do by itself. */
export interface HeldStartItem {
  kind: HeldStartKind
  id: string
  /** For the operator, such as `Work agent for PAN-12`. */
  label: string
  issueId: string | null
}

/**
 * The dashboard started in low-data mode and holds automatic resumes, stack
 * rebuilds and downloads. It stays set until the operator resumes them, also
 * after the link stops being metered. `items` grows during the first minutes,
 * and is empty while nothing needed holding.
 */
export interface HeldStart {
  since: number
  /** Why the start was in low-data mode. */
  reason: string
  items: HeldStartItem[]
}

/**
 * PAN-7438: what one start of the dashboard asked GitHub: the requests of the server and its Deacon in the
 * first 5 minutes. Every number but `otherCommands` counts HTTP requests, or connections.
 */
export interface GitHubStartReport {
  startedAt: number
  /** When counting ended: 5 minutes after the start, or the stop of the server. Null while it runs. */
  endedAt: number | null
  /** The most looks a start should send. */
  limit: number
  /** False: the limit only reports. */
  enforced: boolean
  /** The looks: what nobody asked for and no piece of work needed. Without `work`, from an older server, it is all automatic requests. */
  automatic: number
  /** The reads of close-outs, reviews, merges and other work. An older server does not say it. */
  work?: number
  writes: number
  /** Requests for what a person or an agent did. */
  deliberate: number
  connections: number
  /** Looks the limit refused, or would have refused. */
  refused: number
  /** Requests that did not pass the door. */
  outsideDoor: number
  /** `gh` commands of other processes (agents, `pan`), from the ledger. Null while the start runs. */
  otherCommands: number | null
  /** A `gh` did not say how many requests it sent. */
  estimated: boolean
  callers: GitHubStartCaller[]
  /** Absent in a line of an older server (PAN-7648). */
  looks?: GitHubLooks
}

/**
 * PAN-7648: the looks of the start, or of one hour after it. While the limit only counts, `made` and the gaps are what it
 * would do: a refused look is tried once more at the time it was told.
 */
export interface GitHubLooks {
  startedAt: number
  /** Null while the period runs. */
  endedAt: number | null
  /** Requests of looks. Trying again is the same look. */
  wanted: number
  /** Those that had a place. */
  made: number
  /** Looks that found no place at first. */
  refused: number
  /** The longest time from a refusal to the next place of the same caller. */
  longestGapMs: number
  /** Whose that was; null without a gap. */
  longestGapCaller: string | null
  callers: GitHubLooksCaller[]
}

export interface GitHubLooksCaller {
  caller: string
  from: "server" | "deacon"
  wanted: number
  refused: number
  longestGapMs: number
}

export interface GitHubStartCaller {
  caller: string
  from: "server" | "deacon"
  automatic: number
  work?: number
  writes: number
  deliberate: number
  connections: number
  refused: number
}

export interface NetworkStatus {
  dataMode: NetworkDataMode
  /** Empty while every host answers. */
  outages: NetworkOutage[]
  /** Null while no GitHub reader runs (a peer dashboard, or `github_reader.mode: off`). */
  gitHub: NetworkGitHubStatus | null
  /** Null when nothing is held: a normal start, or the operator resumed it. */
  held: HeldStart | null
  /** What this start asked GitHub. Absent from an older server; null in a peer dashboard. */
  gitHubStart?: GitHubStartReport | null
  /** The last full hour after the start, or the running one while there is none. Null in the start and in a peer dashboard (PAN-7648). */
  gitHubHour?: GitHubLooks | null
}

/** `POST /api/network/resume-held`: 202 with this, or 409 `{ error, code: "nothing-held" }`. */
export interface ResumeHeldResult {
  resumed: true
  /** What was listed as held; it now runs through its normal path. */
  items: HeldStartItem[]
}

/** `HeldStart.reason` after a start without any network. */
export const NO_NETWORK_REASON = 'no network';
