// PAN-4383 / PAN-7594: which question of an issue is open. Nothing stores "open"; it is worked out from
// the issue's pipeline journal. This is the one rule: `src/lib/cloister/operator-decision.ts` reduces a
// whole journal with it, and the Activity feed applies it one journal entry at a time.
//
// Clearing rule: the most recent `operator.decision-requested` entry is open
// until a later `operator.decision-answered` or `operator.decision-withdrawn`
// entry carries the same `questionId`, or a later `verification.started`
// entry shows `pan done` ran. A newer request supersedes an older one. A
// question asked while the merge was refused is about that merge, so
// `merge.completed` ends it too (PAN-7580); any other question stays, because
// an epic can merge a part of it while a question about the rest is open.

export interface OperatorDecision {
  questionId: string
  issueId: string
  agentId: string
  question: string
  options: string[]
  context?: string
  askedAt: string
}

/** The part of a journal entry the rule reads. */
export interface OperatorDecisionEntry {
  readonly type: string
  readonly at: string
  readonly issueId: string
  readonly data?: Readonly<Record<string, unknown>>
}

export interface OperatorDecisionState {
  readonly open: OperatorDecision | null
  /** A `merge.failed` since the last merge or verification. */
  readonly mergeRefused: boolean
  /** The open question was asked while the merge was refused. */
  readonly aboutMerge: boolean
}

export const NO_OPERATOR_DECISION: OperatorDecisionState = { open: null, mergeRefused: false, aboutMerge: false }

function decisionFromRequest(entry: OperatorDecisionEntry): OperatorDecision | null {
  const data = entry.data
  if (!data) return null
  const { questionId, agentId, question, options, context } = data
  if (typeof questionId !== "string" || typeof question !== "string") return null
  if (!Array.isArray(options) || !options.every((o) => typeof o === "string")) return null
  return {
    questionId,
    issueId: entry.issueId,
    agentId: typeof agentId === "string" ? agentId : "",
    question,
    options: options as string[],
    ...(typeof context === "string" ? { context } : {}),
    askedAt: entry.at,
  }
}

/** The state after one journal entry (oldest first). `open` keeps its identity unless the entry changes it. */
export function nextOperatorDecision(state: OperatorDecisionState, entry: OperatorDecisionEntry): OperatorDecisionState {
  switch (entry.type) {
    case "merge.failed":
      return { ...state, mergeRefused: true }
    case "merge.completed":
      return { open: state.aboutMerge ? null : state.open, mergeRefused: false, aboutMerge: false }
    case "operator.decision-requested": {
      const open = decisionFromRequest(entry)
      return open ? { ...state, open, aboutMerge: state.mergeRefused } : state
    }
    case "operator.decision-answered":
    case "operator.decision-withdrawn":
      return state.open && entry.data?.questionId === state.open.questionId
        ? { ...state, open: null, aboutMerge: false }
        : state
    case "verification.started":
      return NO_OPERATOR_DECISION
    default:
      return state
  }
}
