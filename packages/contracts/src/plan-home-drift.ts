// A plan home whose planning files no longer reach its upstream (PAN-7324).
//
// Shared by the server (the drift service, `GET /api/plan-homes/drift` and
// `POST /api/plan-homes/:project/repair`) and the "Needs you" card and phone line.
// `why` and `place` are for the operator and hold no git terms; `details` does.

export interface PlanHomeDrift {
  /** The project's key; the repair route takes it. */
  readonly project: string
  readonly name: string
  readonly branch: string
  readonly upstream: string
  /** Where the files should be, for example "GitHub". */
  readonly place: string
  /** Commits with planning files that the upstream lacks. */
  readonly commits: number
  /** ISO time of the oldest of them. */
  readonly since: string
  /** They hold nothing but the backlog order and order books. */
  readonly onlyOrder: boolean
  /** Why the last push stopped, as the end of a sentence with "because"; null when that is not known. */
  readonly why: string | null
  /** The same with commits and file names. */
  readonly details: string | null
}

export interface PlanHomeDriftSnapshot {
  readonly homes: readonly PlanHomeDrift[]
}

/** The answer of the repair route, also when nothing could be repaired. */
export interface PlanHomeRepairResult {
  readonly repaired: boolean
  /** Why not, as a clause without git terms; null after a repair, and when only the details say it. */
  readonly why: string | null
  /** After a repair: what still needs a look, if anything. */
  readonly details: string | null
}

export function planHomeDriftTitle({ onlyOrder }: Pick<PlanHomeDrift, "onlyOrder">): string {
  return `${onlyOrder ? "Backlog order and order books" : "Planning files"} are only saved on this computer`
}

/** "Since December 20, 189 changes have not reached GitHub", with the date in the reader's time zone. */
export function planHomeDriftFact({ since, commits, place }: Pick<PlanHomeDrift, "since" | "commits" | "place">): string {
  const day = new Date(since).toLocaleDateString("en-US", { month: "long", day: "numeric" })
  return `Since ${day}, ${commits} ${commits === 1 ? "change has" : "changes have"} not reached ${place}`
}
