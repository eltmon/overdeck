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

export interface NetworkStatus {
  dataMode: NetworkDataMode
  /** Empty while every host answers. */
  outages: NetworkOutage[]
  /** Null while no GitHub reader runs (a peer dashboard, or `github_reader.mode: off`). */
  gitHub: NetworkGitHubStatus | null
  /** Null when nothing is held: a normal start, or the operator resumed it. */
  held: HeldStart | null
}

/** `POST /api/network/resume-held`: 202 with this, or 409 `{ error, code: "nothing-held" }`. */
export interface ResumeHeldResult {
  resumed: true
  /** What was listed as held; it now runs through its normal path. */
  items: HeldStartItem[]
}

/** `HeldStart.reason` after a start without any network. */
export const NO_NETWORK_REASON = 'no network';
