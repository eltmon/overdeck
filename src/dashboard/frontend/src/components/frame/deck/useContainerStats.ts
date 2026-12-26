/**
 * useContainerStats — Docker container stats for the deck's issues (PAN-5293
 * §6.1, F-D4, moved from CommandDeck/index.tsx). Reads the container rows every
 * 30 s, only while some issue reports containers and the tab is visible
 * (PAN-7177). `view=containers` spares the server the full snapshot (PAN-7176);
 * a server that does not know it answers the full one, which has the rows too.
 * The key is not `['resources']`: the Resources page needs the full answer.
 */

import { useQuery } from '@tanstack/react-query';
import type { ProjectData } from '../../CommandDeck/projectsData';

export interface ContainerStats {
  id: string;
  name: string;
  cpuPercent: number;
  memoryUsage: number;
  memoryLimit: number;
  memoryPercent: number;
  networkIn: number;
  networkOut: number;
  status: 'running' | 'stopped' | 'unhealthy' | 'restarting';
}

export const CONTAINER_STATS_REFETCH_MS = 30_000;

async function fetchContainerStats(): Promise<{ containers: ContainerStats[] }> {
  const res = await fetch('/api/resources?view=containers');
  if (!res.ok) throw new Error('Failed to fetch resources');
  return res.json();
}

export function useContainerStats(projectsWithSessions: readonly ProjectData[]): Record<string, ContainerStats> {
  const hasContainers = projectsWithSessions.some((p) =>
    p.features.some((f) => (f.resourceDetails?.dockerContainerCount ?? 0) > 0),
  );
  const { data } = useQuery({
    queryKey: ['resources', 'containers'],
    queryFn: fetchContainerStats,
    enabled: hasContainers,
    refetchInterval: CONTAINER_STATS_REFETCH_MS,
  });
  return Object.fromEntries((data?.containers ?? []).map((c) => [c.name, c]));
}
