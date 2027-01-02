// Terminal-backend restart recovery (PAN-5091): the sessions that were live
// when the terminal backend went down and did not come back with it, and the
// state of the operator's Resume all run. A safe shutdown (PAN-5342) seeds the
// same offer with the agents and mid-turn conversations its drain stopped, plus the
// open conversations it stopped between turns as a separate `idle` list (PAN-6884), and
// an unclean dashboard restart (PAN-5803: host reboot, OOM, power loss) seeds it
// with the sessions active just before the previous run ended.
//
// Shared by the server (services/backend-restart-recovery.ts and its
// /api/backend-restart-recovery routes) and the frontend (the Needs-you card
// and the restart-recovery dialog). Every field added after PAN-5342 is
// optional, so an older client parses a newer snapshot and vice versa.

// What stopped the offered sessions: a terminal-backend restart (PAN-5091),
// `pan shutdown` (PAN-5342), or an unclean end of the previous dashboard run (PAN-5803).
export type BackendRestartCause = "backend-restart" | "shutdown" | "reboot"

// Display facts for one offered session; null when unknown.
export interface BackendRestartItemDetails {
  // Terminal session id: conv-<name> or agent-<issue>.
  readonly session?: string
  readonly projectKey?: string | null
  readonly projectName?: string | null
  readonly harness?: string | null
  readonly model?: string | null
  // ISO time of the session's last transcript activity.
  readonly lastActivityAt?: string | null
}

export interface BackendRestartConversation extends BackendRestartItemDetails {
  readonly name: string
  readonly title: string | null
}

// A work agent the restart or shutdown stopped. Agents are offered for every cause.
export interface BackendRestartAgent extends BackendRestartItemDetails {
  readonly id: string
  readonly issueId: string | null
  readonly label: string
  readonly role?: string | null
}

// A session active before the loss that the offer leaves out, with the reason
// (for example "paused", "held", "stopped on purpose", "ended before the restart").
export interface BackendRestartNotListed {
  readonly id: string
  readonly kind: "conversation" | "agent"
  readonly label: string
  readonly reason: string
}

// What a safe shutdown stopped, counted once when it seeds the offer (PAN-6884).
// `total` is the sum of the other three.
export interface BackendRestartStoppedCounts {
  readonly total: number
  // Agents, mid-turn conversations and the Flywheel.
  readonly interrupted: number
  // Open conversations between turns.
  readonly idle: number
  // Settled conversations between turns: counted, never offered.
  readonly settled: number
}

// A stateless memory reading against the governor's reserves.
export interface BackendRestartPressure {
  readonly band: "ok" | "soft" | "hard"
  readonly availableBytes: number
}

export type BackendRestartResumeOutcome = "resumed" | "already-running" | "skipped" | "failed"

export interface BackendRestartResumeResult {
  // The conversation name, or the agent id for an agent.
  readonly name: string
  readonly outcome: BackendRestartResumeOutcome
  // Why a conversation was skipped or why its resume failed.
  readonly reason?: string
}

export interface BackendRestartResumeRun {
  readonly state: "running" | "done"
  readonly startedAt: string // ISO
  readonly finishedAt: string | null // ISO
  // The conversation name or agent id being resumed now; null between resumes or when done.
  readonly current: string | null
  // True while the run waits for the resource governor (memory, PSI, CPU) to admit the next resume.
  readonly waitingForPressure: boolean
  readonly results: readonly BackendRestartResumeResult[]
  // The conversations and agents the run was started with.
  readonly conversations?: readonly BackendRestartConversation[]
  readonly agents?: readonly BackendRestartAgent[]
  // The idle conversations the run was started with; they resume last (PAN-6884).
  readonly idle?: readonly BackendRestartConversation[]
}

export interface BackendRestartRecoverySnapshot {
  // ISO time the sessions were lost; null when there is nothing to offer.
  readonly lostAt: string | null
  readonly cause: BackendRestartCause
  // The conversations Resume all would resume now.
  readonly conversations: readonly BackendRestartConversation[]
  // The work agents Resume all would resume after the conversations.
  readonly agents: readonly BackendRestartAgent[]
  // Open conversations `pan shutdown` stopped between turns (PAN-6884). By default
  // Resume all leaves them out, as no turn was cut off: a selection names them,
  // and they resume without the resume message. Idle ones alone make no Needs-you row (PAN-7478):
  // only the restart-recovery dialog lists them (PAN-7512).
  readonly idle?: readonly BackendRestartConversation[]
  // Every interrupted session in the offer was answered for, in any browser (PAN-7512). Absent when not.
  readonly answered?: boolean
  // What the shutdown stopped; null for another cause, or with no offer and no run.
  readonly stopped?: BackendRestartStoppedCounts | null
  // The latest Resume all run, or null when none ran since the loss.
  readonly run: BackendRestartResumeRun | null
  // Sessions active before the loss that the offer leaves out, with the reason.
  readonly notListed?: readonly BackendRestartNotListed[]
  // Current memory reading; null when it could not be read.
  readonly pressure?: BackendRestartPressure | null
}
