/**
 * PAN-8031 — when an agent last did something: "active now", "active 42m ago".
 *
 * The store stamps `lastActivity` with every hook event, so a component that
 * selects the time renders for each of them. This one selects the whole minutes
 * since then: a number that stays 0 while the agent works.
 */
import { formatRelativeTime } from './formatRelativeTime';
import { useDashboardStore } from './store';
import { useSharedTick } from './useSharedTick';

const MINUTE_MS = 60_000;

/** `fallback` is the time of the agent's own row, for an agent without events yet. Null when neither is known. */
export function useLastActive(agentId: string, fallback: string | null | undefined): string | null {
  const now = useSharedTick(MINUTE_MS);
  const minutes = useDashboardStore((state) => {
    const at = Date.parse(state.agentRuntimeById[agentId]?.lastActivity ?? fallback ?? '');
    // The clock ticks once a minute, so a new event can be later than it.
    return Number.isNaN(at) ? null : Math.max(0, Math.floor((now.getTime() - at) / MINUTE_MS));
  });
  if (minutes === null) return null;
  return minutes === 0 ? 'active now' : `active ${formatRelativeTime(new Date(now.getTime() - minutes * MINUTE_MS), now)}`;
}
