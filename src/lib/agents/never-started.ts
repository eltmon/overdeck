/**
 * PAN-6792: is a work agent "never started"?
 *
 * A work or strike agent is never started when its pane is up but its harness
 * has never received a turn: the kickoff was not delivered and nothing is
 * still trying to deliver it. The case that motivated this: a dashboard
 * reload SIGKILLed the `pan start --local` process that was mid-kickoff (it
 * runs in the dashboard's systemd unit), after the paste and before Enter.
 * `state.json` stayed `starting` with `kickoffDelivered: false`, the pane stayed
 * live and idle, and every health read called the agent healthy for 14 hours.
 *
 * The evidence, all of which must hold:
 *
 * 1. role `work` or `strike`, `kickoffDelivered === false`, status `starting`
 *    or `running`;
 * 2. the launch (spawn, or the latest resume) is at least
 *    `NEVER_STARTED_AFTER_MS` old — longer than the worst case of the spawn's
 *    own two transcript-confirmed kickoff attempts;
 * 3. no start holds the agent's start claim (`isAgentStartInFlight`), so a
 *    slow but live launcher is never raced;
 * 4. no session transcript was written since that launch: the harness writes
 *    it on the first turn, so its absence is the "transcript resolution:
 *    failed" evidence read as a verdict. The resolver falls back to an older
 *    session's file when the current one is missing, so a file whose mtime
 *    predates the launch does not count.
 *
 * The pure half (`isKickoffOverdue`) feeds the dashboard health classifier,
 * which takes no filesystem input; the async half feeds `pan show --health`
 * and the deacon routine that resubmits the kickoff
 * (src/lib/cloister/never-started-recovery.ts).
 */
import type { AgentState } from './agent-state-read.js';

/** A kickoff still undelivered this long after launch is never going to arrive on its own. */
export const NEVER_STARTED_AFTER_MS = 5 * 60_000;

/** The persisted fields the verdict reads; loose types so the health classifier's own record fits. */
export interface KickoffEvidence {
  role?: string;
  status?: string;
  kickoffDelivered?: boolean;
  startedAt?: string;
  launchStartedAt?: string;
  lastResumeAt?: string;
}

/** The launch time the kickoff clock runs from: the latest of spawn, launch and resume. */
export function launchedAtMs(state: KickoffEvidence): number | null {
  const times = [state.startedAt, state.launchStartedAt, state.lastResumeAt]
    .map((value) => Date.parse(value ?? ''))
    .filter((value) => Number.isFinite(value));
  return times.length === 0 ? null : Math.max(...times);
}

/** Conditions 1 and 2: the persisted record says the kickoff is overdue. Pure. */
export function isKickoffOverdue(state: KickoffEvidence, nowMs: number): boolean {
  if (state.role !== 'work' && state.role !== 'strike') return false;
  if (state.kickoffDelivered !== false) return false;
  if (state.status !== 'starting' && state.status !== 'running') return false;
  const launchedAt = launchedAtMs(state);
  return launchedAt !== null && nowMs - launchedAt >= NEVER_STARTED_AFTER_MS;
}

/**
 * True when the agent's resolved session transcript was written at or after
 * `sinceMs`. An older session's file (the resolver's fallback when the
 * current session has none) is not this launch's turn.
 */
export async function hasTranscriptSince(agentId: string, workspace: string, sinceMs: number): Promise<boolean> {
  const { resolveJsonlPath } = await import('./transcript-resolver.js');
  const path = await resolveJsonlPath(agentId, workspace);
  if (path === null) return false;
  const { stat } = await import('node:fs/promises');
  return (await stat(path)).mtimeMs >= sinceMs;
}

export interface NeverStartedDeps {
  isStartInFlight: (agentId: string) => Promise<boolean>;
  /** True when a session transcript was written at or after `sinceMs` (the launch). */
  hasTranscript: (agentId: string, workspace: string, sinceMs: number) => Promise<boolean>;
}

const defaultDeps: NeverStartedDeps = {
  isStartInFlight: async (agentId) => (await import('./start-claim.js')).isAgentStartInFlight(agentId),
  hasTranscript: hasTranscriptSince,
};

/**
 * All four conditions. A probe that throws answers "not never started": a
 * reader that cannot see the evidence must not trigger a resubmit.
 */
export async function isNeverStarted(
  state: KickoffEvidence & Pick<AgentState, 'id' | 'workspace'>,
  nowMs: number,
  overrides: Partial<NeverStartedDeps> = {},
): Promise<boolean> {
  if (!isKickoffOverdue(state, nowMs)) return false;
  const deps = { ...defaultDeps, ...overrides };
  try {
    if (await deps.isStartInFlight(state.id)) return false;
    // isKickoffOverdue already required a launch time.
    return !(await deps.hasTranscript(state.id, state.workspace, launchedAtMs(state)!));
  } catch {
    return false;
  }
}

/** One sentence for health output and Needs-you items. */
export function neverStartedReason(state: KickoffEvidence, nowMs: number): string {
  const launchedAt = launchedAtMs(state);
  const minutes = launchedAt === null ? null : Math.round((nowMs - launchedAt) / 60_000);
  return `Never started: the kickoff was not delivered${minutes === null ? '' : ` ${minutes} min after launch`}`
    + ' and the session has no transcript';
}
