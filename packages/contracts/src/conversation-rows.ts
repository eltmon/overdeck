/**
 * Conversation-row classifiers shared by the dashboard server (`src/lib`) and
 * the frontend (PAN-4301). One rule per question: which rows are singleton
 * runners, and what a lane conversation is doing right now (D10).
 */

/** Singleton runners spawn under their bare id (see src/lib/agents/identity.ts normalizeAgentId). `sequencer-runner` is the legacy global sequencer id (PAN-1999). */
export const SINGLETON_AGENT_IDS: ReadonlySet<string> = new Set(["flywheel-orchestrator", "sequencer-runner"])

/** PAN-1999: one backlog sequencer per project, `sequencer-<projectKey>`. */
export const SEQUENCER_AGENT_ID_PREFIX = "sequencer-"
const PROJECT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

/** The agent id of a project's sequencer; throws for a key that is not a plain project key. */
export function sequencerAgentIdFor(projectKey: string): string {
  if (!PROJECT_KEY_RE.test(projectKey)) throw new Error(`Invalid project key for a sequencer: ${JSON.stringify(projectKey)}`)
  return `${SEQUENCER_AGENT_ID_PREFIX}${projectKey}`
}

/** True for the fixed singleton ids and for every `sequencer-<projectKey>` id. */
export function isSingletonAgentId(id: string): boolean {
  const lower = id.toLowerCase()
  return SINGLETON_AGENT_IDS.has(lower) || lower.startsWith(SEQUENCER_AGENT_ID_PREFIX)
}

export function isSingletonConversation(row: { name: string; issueId?: string | null }): boolean {
  return isSingletonAgentId(row.name) || (row.issueId != null && isSingletonAgentId(row.issueId))
}

export type LaneActivity = "failed-to-start" | "needs-you" | "working" | "idle" | "starting" | "stopped"

/** D10 `starting`: not alive, not ended, created less than this long ago. */
export const LANE_STARTING_GRACE_MS = 3 * 60_000

export interface LaneActivityInput {
  archivedAt?: string | null
  spawnError?: string | null
  status?: "active" | "ended" | string | null
  createdAt: string
  sessionAlive?: boolean
  isWorking?: boolean
  pendingInputCount?: number
}

/** D10, first match wins. */
export function laneActivityOf(row: LaneActivityInput, now: number): LaneActivity {
  if (row.archivedAt != null) return "stopped"
  if (row.spawnError) return "failed-to-start"
  if (row.sessionAlive) {
    if ((row.pendingInputCount ?? 0) > 0) return "needs-you"
    if (row.isWorking) return "working"
    return "idle"
  }
  if (row.status === "active" && now - Date.parse(row.createdAt) < LANE_STARTING_GRACE_MS) return "starting"
  return "stopped"
}
