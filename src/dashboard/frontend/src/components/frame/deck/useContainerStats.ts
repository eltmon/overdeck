/**
 * useContainerStats — Docker container stats for the deck's issues (PAN-5293
 * §6.1, F-D4, moved from CommandDeck/index.tsx). Reads `/api/resources` every
 * 30 s through the `['resources']` query it shares with the Resources page, and
 * only while some issue reports containers and the tab is visible (PAN-7177).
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

async function fetchResources(): Promise<{ containers: ContainerStats[] }> {
  const res = await fetch('/api/resources');
  if (!res.ok) throw new Error('Failed to fetch resources');
  return res.json();
}

export function useContainerStats(projectsWithSessions: readonly ProjectData[]): Record<string, ContainerStats> {
  const hasContainers = projectsWithSessions.some((p) =>
    p.features.some((f) => (f.resourceDetails?.dockerContainerCount ?? 0) > 0),
  );
  const { data } = useQuery({
    queryKey: ['resources'],
    queryFn: fetchResources,
    enabled: hasContainers,
    refetchInterval: CONTAINER_STATS_REFETCH_MS,
  });
  return Object.fromEntries((data?.containers ?? []).map((c) => [c.name, c]));
}
