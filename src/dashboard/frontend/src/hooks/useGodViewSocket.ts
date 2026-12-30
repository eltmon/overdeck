/**
 * useGodViewSocket — God View real-time data hook (PAN-341, migrated PAN-433)
 *
 * Previously used socket.io. Now bridges from the main DashboardStore which
 * receives all domain events via WebSocket RPC (EventRouter).
 *
 * Data sources:
 *   - agent output → DashboardStore.agentOutputById (dedicated subscribeAgentOutput streams)
 *   - agent status → DashboardStore.agentsById (from agent.status_changed events)
 *   - activity → DashboardStore.recentActivity (feed and timeline rows; diagnostic rows are kept apart)
 *   - system health → REST polling /api/godview/system-health (unchanged)
 */

import { useEffect } from 'react';
import { create } from 'zustand';
import type { MemoryObservation, SystemHealthSnapshot } from '@overdeck/contracts';

export type GodViewSystemHealth = SystemHealthSnapshot & {
  cpu: number;
  memPercent: number | null;
  memUsed: number;
  memTotal: number;
};

export interface GodViewActivityEvent {
  id: string;
  agentId?: string | null;
  timestamp: string;
  source: string;
  level: 'info' | 'warn' | 'error' | 'success';
  message: string;
  details?: string | null;
  issueId?: string | null;
}

export interface GodViewStore {
  // System health (REST polled)
  systemHealth: GodViewSystemHealth | null;
  setSystemHealth: (h: GodViewStore['systemHealth']) => void;

  // Focus state
  focusedAgentId: string | null;
  setFocusedAgentId: (id: string | null) => void;
}

export const useGodViewStore = create<GodViewStore>((set) => ({
  systemHealth: null,
  setSystemHealth: (h) => set({ systemHealth: h }),

  focusedAgentId: null,
  setFocusedAgentId: (id) => set({ focusedAgentId: id }),
}));

interface ActivityFeedState {
  recentActivity: unknown[];
  observationsByIssueId?: Record<string, MemoryObservation[]>;
}

// Derived selectors from DashboardStore (replaces duplicate GodView state)
export const selectGodViewAgentOutput = (s: { agentOutputById: Record<string, string[]> }) =>
  s.agentOutputById;

let _lastAgentsById: Record<string, { status: string }> | undefined;
let _lastStatuses: Record<string, string> | undefined;
export const selectGodViewAgentStatuses = (s: { agentsById: Record<string, { status: string }> }) => {
  if (s.agentsById === _lastAgentsById && _lastStatuses) {
    return _lastStatuses;
  }
  const statuses: Record<string, string> = {};
  for (const [id, agent] of Object.entries(s.agentsById)) {
    statuses[id] = agent.status;
  }
  _lastAgentsById = s.agentsById;
  _lastStatuses = statuses;
  return statuses;
};

// The result is a new array of new objects, so it is kept while its two sources are the same:
// under zustand 5 a selector that returns a new value on each call renders for ever (PAN-7815).
let _lastRecentActivity: ActivityFeedState['recentActivity'] | undefined;
let _lastObservations: ActivityFeedState['observationsByIssueId'];
let _lastFeed: GodViewActivityEvent[] | undefined;
export const selectGodViewActivityFeed = (s: ActivityFeedState): GodViewActivityEvent[] => {
  if (_lastFeed && s.recentActivity === _lastRecentActivity && s.observationsByIssueId === _lastObservations) {
    return _lastFeed;
  }
  const activity = s.recentActivity as GodViewActivityEvent[];
  const observations: GodViewActivityEvent[] = Object.values(s.observationsByIssueId ?? {})
    .flat()
    .filter((observation) => observation.actionStatus !== null)
    .map((observation) => ({
      id: `memory-${observation.id}`,
      agentId: observation.workspaceId,
      issueId: observation.issueId,
      timestamp: observation.timestamp,
      source: 'memory',
      level: 'success',
      message: observation.summary,
    }));

  const feed = [...observations, ...activity]
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  _lastRecentActivity = s.recentActivity;
  _lastObservations = s.observationsByIssueId;
  _lastFeed = feed;
  return feed;
};

export function useGodViewSocket(): void {
  const store = useGodViewStore();

  useEffect(() => {
    // Poll system health every 10s (REST endpoint, not event-sourced)
    let healthTimer: ReturnType<typeof setInterval> | null = null;
    const fetchHealth = async () => {
      try {
        const res = await fetch('/api/godview/system-health');
        if (res.ok) {
          const data = await res.json();
          store.setSystemHealth(data);
        }
      } catch { /* ignore */ }
    };
    fetchHealth();
    healthTimer = setInterval(fetchHealth, 10000);

    return () => {
      if (healthTimer) clearInterval(healthTimer);
    };
  }, []);
}
