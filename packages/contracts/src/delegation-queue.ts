// The waiting line of work for one target (PAN-8212).

/** What somebody who waits may know: how long the line is, and never whose work is in it. */
export interface DelegationQueueTicket {
  /** The name of the target. */
  readonly target: string
  /** How many jobs may run there at once. Null is any number. */
  readonly limit: number | null
  readonly active: number
  /** 1 is next. */
  readonly position: number
  readonly queuedAt: string
  /** Then it stops waiting, and nothing is started. */
  readonly deadlineAt: string
}

/** One change of the limit of a target. Changes are never edited or deleted. */
export interface DelegationLimitChange {
  readonly at: string
  readonly revision: number
  /** The name of the operator who made it. */
  readonly author: string
  /** Null is the standard of its kind. */
  readonly limit: number | null
  readonly waitMinutes: number
}
