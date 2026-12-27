// A plan home whose planning files no longer reach its upstream (PAN-7324).
//
// Shared by the server (the drift service, `GET /api/plan-homes/drift` and
// `POST /api/plan-homes/:project/repair`) and the "Needs you" card and phone line.

export interface PlanHomeDrift {
  /** The project's key; the repair route takes it. */
  readonly project: string
  readonly name: string
  readonly branch: string
  readonly upstream: string
  /** Commits with planning files that the upstream lacks. */
  readonly commits: number
  /** ISO time of the oldest of them. */
  readonly since: string
  /** Why the last push stopped; null when that is not known. */
  readonly reason: string | null
}

export interface PlanHomeDriftSnapshot {
  readonly homes: readonly PlanHomeDrift[]
}

/** The answer of the repair route, also when nothing could be repaired. */
export interface PlanHomeRepairResult {
  readonly repaired: boolean
  /** What was pushed, or what stopped it and what to do. */
  readonly message: string
}
