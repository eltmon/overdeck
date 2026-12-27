/**
 * PAN-6011: what the top bar's Resume control and the palette's "Review
 * restart recovery…" action need from the restart-recovery offer. It answers
 * while anything is offered, idle conversations too, or a run is in progress,
 * because the palette opens the dialog for those alone. The top bar shows only
 * interrupted work and a run (PAN-7512), as the Needs-you row
 * (backendRestartDecisions) asks only for interrupted work that nobody resumes
 * yet (PAN-7478). lostAt is not part of it, because the server nulls it once a
 * run empties the offer.
 */
import type { BackendRestartCause, BackendRestartRecoverySnapshot } from '@overdeck/contracts';

export interface ResumeOfferRunProgress {
  finished: number;
  total: number;
  waitingForPressure: boolean;
}

export interface ResumeOfferSummary {
  cause: BackendRestartCause;
  lostAt: string | null;
  /** Conversations plus agents still offered. */
  offered: number;
  /** Open conversations a shutdown stopped between turns (PAN-6884). */
  idle: number;
  /** The run in progress, or null when none is running. */
  running: ResumeOfferRunProgress | null;
}

export function resumeOfferSummary(raw: unknown): ResumeOfferSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const snapshot = raw as Partial<BackendRestartRecoverySnapshot>;
  if (!Array.isArray(snapshot.conversations)) return null;
  const agents = Array.isArray(snapshot.agents) ? snapshot.agents : [];
  const offered = snapshot.conversations.length + agents.length;
  const idle = Array.isArray(snapshot.idle) ? snapshot.idle.length : 0;
  const run = snapshot.run ?? null;
  const isRunning = run?.state === 'running';
  if (offered === 0 && idle === 0 && !isRunning) return null;
  return {
    cause: snapshot.cause ?? 'backend-restart',
    lostAt: snapshot.lostAt ?? null,
    offered,
    idle,
    running: isRunning && run
      ? {
          finished: Array.isArray(run.results) ? run.results.length : 0,
          total: (run.conversations?.length ?? 0) + (run.agents?.length ?? 0) + (run.idle?.length ?? 0),
          waitingForPressure: run.waitingForPressure === true,
        }
      : null,
  };
}
