/**
 * Delivery metrics (PAN-6519): the wire shape of GET /api/projects/:projectKey/delivery-metrics.
 *
 * One DeliveryAttempt is one issue of one project with delivery activity inside the reporting
 * window. The server (src/dashboard/server/services/delivery-attempts.ts) builds attempts from git
 * merges, review_run_records, cost_events, release records and the append-only delivery_facts
 * and delivery_timelines tables; the dashboard folds them (deriveDeliveryMetrics in components/factory-metrics.tsx) for
 * Work → Analytics. The server answers from the last answer it kept (PAN-7371,
 * src/dashboard/server/services/delivery-metrics-store.ts). A null measure means unknown or unavailable, never zero.
 *
 * Runtime-dependency-free: types and two path helpers only.
 */

export type DeliveryOutcome =
  | "verified"
  | "merged-unverified"
  /** Merged, with no verdict on record from before fact capture began: approval unknown. */
  | "merged-review-unknown"
  | "cancelled"
  | "closed-merge-not-found"
  | "abandoned"
  | "in-flight"
export const DELIVERY_WINDOW_DAYS = [7, 30, 90] as const
export type DeliveryWindowDays = (typeof DELIVERY_WINDOW_DAYS)[number]

/** Window spend split by account kind: API key (cash), plan account (estimate) or unknown. */
export interface DeliveryCost {
  cashUsd: number
  planUsd: number
  unknownUsd: number
  unpricedEvents: number
}

/** PAN-7338: the nine steps of a merged pull request, in the order that decides overlaps. */
export const DELIVERY_STEPS = [
  "reviewer",
  "model",
  "tool",
  "gateRunning",
  "gateWaiting",
  "ciRunning",
  "runnerWait",
  "reviewWait",
  "still",
] as const
export type DeliveryStep = (typeof DELIVERY_STEPS)[number]
/** `pipeline`: a planner, work or strike agent built it. `conversation`: a conversation did. */
export type DeliveryWay = "pipeline" | "conversation"

/** One merged pull request (delivery_timelines). Milliseconds; null = unknown, never zero. */
export interface DeliveryTimeline {
  prNumber: number
  way: DeliveryWay
  /** First author activity; null = unknown. */
  startedAt: number | null
  /** First activity of a work or strike agent; null for a conversation. */
  workStartedAt: number | null
  openedAt: number
  mergedAt: number
  /** gateRunning + gateWaiting; known even when their split is not. */
  gateMs: number | null
  steps: Record<DeliveryStep, number | null>
}

export interface DeliveryAttempt {
  /** Upper-case issue id. */
  issueId: string
  projectKey: string
  /** Workflow pin id, 'unpinned' or 'unknown'. */
  workflow: string
  /** Null = not deployed or no release verification. */
  environment: string | null
  /** Tracker createdAt in ms; null = missing timestamp. */
  requestedAt: number | null
  /** Oldest activity in the window, ms. */
  firstActivityAt: number
  /** Newest activity anywhere, ms. */
  lastActivityAt: number
  mergedAt: number | null
  outcome: DeliveryOutcome
  firstVerdict: "APPROVED" | "CHANGES_REQUESTED" | null
  /** Count of 'dispatched' review run rows. */
  reviewRuns: number
  /** Null = before capture start. */
  interventions: number | null
  /** Null = unknown effort. */
  reviewMinutes: number | null
  reopensAfterMerge: number | null
  /** Null = no release verification. */
  regressions: number | null
  rollbacks: number | null
  cost: DeliveryCost
  /** Merged pull requests in the window, oldest first; absent from an older server. */
  timelines?: DeliveryTimeline[]
}

/** A source the builder could not read; the fields it feeds are unknown for this response. */
export type DeliverySourceName = "merges" | "tracker" | "release"

export type DeliveryMetricsResponse =
  | {
      status: "ready"
      projectKey: string
      days: DeliveryWindowDays
      startMs: number
      endMs: number
      nowMs: number
      captureStartedAt: number | null
      releaseVerification: boolean
      truncated: boolean
      /** Sources that could not be read: merges (git), tracker, release (release store). */
      unavailableSources: DeliverySourceName[]
      attempts: DeliveryAttempt[]
      /** PAN-7371: newer numbers are being worked out; ask again. Absent from an older server, like the next two. */
      refreshing?: boolean
      /** The last refresh failed, so these numbers stay as old as `nowMs` says. */
      refreshFailed?: boolean
      /** Merged pull requests of the project whose timeline is still to be built. */
      timelinesPending?: number
    }
  /** PAN-7371: no numbers yet; the server is working them out. */
  | { status: "building"; projectKey: string }
  | { status: "unavailable"; projectKey: string; reason: "unsupported-layout" }

export const deliveryMetricsPath = (projectKey: string) =>
  `/api/projects/${encodeURIComponent(projectKey)}/delivery-metrics`
export const reviewActivityPath = (projectKey: string) =>
  `${deliveryMetricsPath(projectKey)}/review-activity`
