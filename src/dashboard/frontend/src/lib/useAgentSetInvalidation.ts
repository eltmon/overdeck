/**
 * useAgentSetInvalidation (PAN-2893) — event-driven issues-pane refresh.
 *
 * The projects/issues pane loads over REST (`/api/issues/resource-allocated`)
 * on a 30s poll, while agent lifecycle already streams over /ws/rpc into the
 * store. This hook bridges the two: when the SET of agents changes (an agent
 * appeared or disappeared — the transitions that change resource allocation),
 * invalidate the project list and active pipeline-membership queries so
 * react-query refetches immediately. Status-only churn (thinking/working flaps)
 * is deliberately ignored, and a debounce collapses convoy-spawn bursts into
 * one refetch. The projects query keeps its 30s missed-event backstop;
 * membership is event-driven and never interval-polled. A hidden tab reads both
 * once, when it is shown (PAN-7177).
 */
import { useEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { refetchWhenShown } from './refetchWhenShown';
import { useDashboardStore, selectAgents } from './store';

export const AGENT_SET_INVALIDATION_DEBOUNCE_MS = 1_000;

export function agentSetSignature(agents: Array<{ id: string }>): string {
  return agents.map((agent) => agent.id).sort().join('\n');
}

export function useAgentSetInvalidation(queryClient: QueryClient): void {
  // A string compares by value, so the caller re-renders only when the set of
  // agent ids changes, not on every agent update (PAN-4560).
  const signature = useDashboardStore((s) => agentSetSignature(selectAgents(s) as Array<{ id: string }>));
  const bootstrapped = useDashboardStore((s) => s.bootstrapComplete);
  const lastSignature = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // The store fills once after the page opens. That is no change, and the lists were just read (PAN-7369).
    if (!bootstrapped) return;
    if (lastSignature.current === null) {
      // First observation is the baseline, not a change.
      lastSignature.current = signature;
      return;
    }
    if (signature === lastSignature.current) return;
    lastSignature.current = signature;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      refetchWhenShown(queryClient, { queryKey: ['command-deck-projects'] });
      refetchWhenShown(queryClient, { queryKey: ['project-pipeline-membership'] });
    }, AGENT_SET_INVALIDATION_DEBOUNCE_MS);
  }, [bootstrapped, signature, queryClient]);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
}
