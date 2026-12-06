/**
 * PAN-832: per-agent spend and last activity, derived at read time from the
 * cost ledger, the runtime mirror and stored state — never stored themselves.
 */
import { Effect } from 'effect';
import type { AgentState } from './agent-state-read.js';
import { getAgentRuntimeState } from './runtime-state.js';
import { getAgentRunCosts, type AgentRunCost } from '../overdeck/cost-agent-stats.js';

export interface AgentLiveFigures {
  costSoFar?: number;
  lastActivity?: string;
}

type FigureState = Pick<AgentState, 'harness' | 'costSoFar' | 'lastActivity'>;

let warnedOnLedgerFailure = false;

/** Pure. D-3/D-4 for cost, D-5 for activity. */
export function resolveAgentLiveFigures(
  state: FigureState,
  signals: { runCost?: AgentRunCost | null; runtimeLastActivity?: string | null },
): AgentLiveFigures {
  const costCandidates = [signals.runCost?.costUsd];
  if (state.harness === 'codex') costCandidates.push(state.costSoFar);
  const positiveCosts = costCandidates.filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0,
  );
  const costSoFar = positiveCosts.length > 0 ? Math.max(...positiveCosts) : undefined;

  const activityCandidates = [state.lastActivity, signals.runtimeLastActivity, signals.runCost?.lastEventAt];
  const parsedActivities = activityCandidates
    .filter((value): value is string => typeof value === 'string')
    .map((value) => Date.parse(value))
    .filter((value) => Number.isFinite(value));
  const lastActivity = parsedActivities.length > 0 ? new Date(Math.max(...parsedActivities)).toISOString() : undefined;

  return {
    ...(costSoFar !== undefined ? { costSoFar } : {}),
    ...(lastActivity !== undefined ? { lastActivity } : {}),
  };
}

/** Ledger run costs for many agents (one statement). Fail-soft: errors -> empty map + one warn per process. */
export function readAgentRunCosts(
  states: ReadonlyArray<Pick<AgentState, 'id' | 'startedAt'>>,
): Map<string, AgentRunCost> {
  try {
    return getAgentRunCosts({
      agents: states.map((state) => {
        const sinceMs = Date.parse(state.startedAt);
        return { agentId: state.id, sinceMs: Number.isFinite(sinceMs) ? sinceMs : 0 };
      }),
    });
  } catch (err) {
    if (!warnedOnLedgerFailure) {
      warnedOnLedgerFailure = true;
      console.warn('[agent-live-figures] cost ledger read failed:', err);
    }
    return new Map();
  }
}

/** Run costs + runtime-mirror activity + resolver, for many agents. Never rejects. */
export async function readAgentLiveFigures<
  S extends Pick<AgentState, 'id' | 'startedAt' | 'harness' | 'costSoFar' | 'lastActivity'>,
>(
  states: ReadonlyArray<S>,
  options?: { includeRuntime?: (state: S) => boolean },
): Promise<Map<string, AgentLiveFigures>> {
  const runCosts = readAgentRunCosts(states);
  const result = new Map<string, AgentLiveFigures>();
  await Promise.all(
    states.map(async (state) => {
      const includeRuntime = options?.includeRuntime?.(state) ?? true;
      let runtimeLastActivity: string | null = null;
      if (includeRuntime) {
        try {
          const runtime = await Effect.runPromise(getAgentRuntimeState(state.id));
          runtimeLastActivity = runtime?.lastActivity ?? null;
        } catch {
          runtimeLastActivity = null;
        }
      }
      result.set(
        state.id,
        resolveAgentLiveFigures(state, { runCost: runCosts.get(state.id), runtimeLastActivity }),
      );
    }),
  );
  return result;
}

/** Replace a record's stored costSoFar/lastActivity with resolved figures (absent stays absent). */
export function applyAgentLiveFigures<T extends { costSoFar?: number; lastActivity?: string }>(
  record: T,
  figures: AgentLiveFigures,
): Omit<T, 'costSoFar' | 'lastActivity'> & AgentLiveFigures {
  const { costSoFar: _costSoFar, lastActivity: _lastActivity, ...rest } = record;
  return { ...rest, ...figures };
}
