/**
 * Reports and stops a worker whose Codex owner turn fails (PAN-6595).
 *
 * The app-server host only logs a failed `turn/completed`; nothing ends the
 * worker or tells its parent. This module writes the `failed` report and
 * stops the worker's own state, so `pan worker wait` and `pan worker list`
 * see it at once instead of the parent waiting on a pane that never answers.
 */
import { Effect } from 'effect';

import { markAgentStoppedState, saveAgentState } from '../agents/agent-state.js';
import { getAgentState, type AgentState } from '../agents/agent-state-read.js';
import { isWorkerId } from '../agents/worker/ids.js';
import { latestWorkerReportAt, writeWorkerReport } from '../agents/worker/report.js';
import type { AppServerMessage } from './app-server-manager.js';

export interface WorkerTurnFailure {
  message: string;
  code: string | null;
}

export interface WorkerTurnObserverDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** `latestWorkerReportAt` by default. */
  latestReportAt?: (id: string) => Promise<number | null>;
  /** `writeWorkerReport` by default. */
  writeReport?: (id: string, report: { status: 'failed'; body: string }) => Promise<number>;
  /** `getAgentState` by default. */
  readState?: (id: string) => AgentState | null;
  /** `Effect.runPromise(saveAgentState(state))` by default. */
  saveState?: (state: AgentState) => Promise<void>;
}

const POLL_INTERVAL_MS = 250;
const MAX_WAIT_MS = 60_000;

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function codeOf(info: unknown): string | null {
  if (typeof info === 'string') return info.length > 0 ? info : null;
  const record = asRecord(info);
  const firstKey = Object.keys(record)[0];
  return firstKey ?? null;
}

/** The failure carried by a `turn/completed` whose status is `failed`, else null. */
export function failedTurn(message: AppServerMessage): WorkerTurnFailure | null {
  if (message.method !== 'turn/completed') return null;
  const turn = asRecord(asRecord(message.params).turn);
  if (turn.status !== 'failed') return null;
  const error = asRecord(turn.error);
  const rawMessage = typeof error.message === 'string' ? error.message : '';
  return { message: rawMessage, code: codeOf(error.codexErrorInfo) };
}

function reportBody(agentId: string, failure: WorkerTurnFailure, state: AgentState | null): string {
  const errorText = failure.message.trim().length > 0 ? failure.message : 'Codex gave no error message.';
  const lines = [`- Error: ${errorText}`];
  if (failure.code !== null) lines.push(`- Code: ${failure.code}`);
  if (state?.model) lines.push(`- Model: ${state.model}`);
  return [
    "Codex ended this worker's turn with an error, so the worker stopped before it finished the brief.",
    '',
    ...lines,
    '',
    `To retry on the same thread, run \`pan tell ${agentId} "<message>"\`. To use another model, start a new worker with \`--model\`.`,
  ].join('\n');
}

/**
 * Undefined when `agentId` is not a worker id, so other agents keep today's
 * behavior. The returned function receives owner-thread notifications only.
 */
export function createWorkerTurnObserver(
  agentId: string,
  stopHost: () => void,
  deps: WorkerTurnObserverDeps = {},
): ((message: AppServerMessage) => void) | undefined {
  if (!isWorkerId(agentId)) return undefined;

  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)));
  const latestReportAt = deps.latestReportAt ?? latestWorkerReportAt;
  const writeReport = deps.writeReport ?? ((id, report) => writeWorkerReport(id, report));
  const readState = deps.readState ?? getAgentState;
  const saveState = deps.saveState ?? ((state: AgentState) => Effect.runPromise(saveAgentState(state)));

  let turnStartedAt = now();
  let handling = false;

  async function waitForNotStarting(): Promise<void> {
    for (let elapsed = 0; elapsed < MAX_WAIT_MS; elapsed += POLL_INTERVAL_MS) {
      let status: AgentState['status'] | undefined;
      try {
        status = readState(agentId)?.status;
      } catch {
        return;
      }
      if (status !== 'starting') return;
      await sleep(POLL_INTERVAL_MS);
    }
  }

  async function handleFailure(failure: WorkerTurnFailure, startedAt: number): Promise<void> {
    try {
      const reportedAt = await latestReportAt(agentId).catch(() => null);
      if (reportedAt !== null && reportedAt >= startedAt) return;

      try {
        await writeReport(agentId, { status: 'failed', body: reportBody(agentId, failure, readState(agentId)) });
      } catch (error) {
        console.error(`[worker-turn-failure] could not write a failed report for ${agentId}:`, error);
      }

      await waitForNotStarting();

      try {
        const state = readState(agentId);
        if (state) {
          markAgentStoppedState(state, 'system');
          await saveState(state);
        }
      } catch (error) {
        console.error(`[worker-turn-failure] could not save stopped state for ${agentId}:`, error);
      } finally {
        stopHost();
      }
    } catch (error) {
      console.error(`[worker-turn-failure] unexpected error handling a failed turn for ${agentId}:`, error);
    }
  }

  return (message: AppServerMessage): void => {
    if (message.method === 'turn/started') {
      turnStartedAt = now();
      return;
    }
    const failure = failedTurn(message);
    if (!failure || handling) return;
    handling = true;
    void handleFailure(failure, turnStartedAt).finally(() => {
      handling = false;
    });
  };
}
