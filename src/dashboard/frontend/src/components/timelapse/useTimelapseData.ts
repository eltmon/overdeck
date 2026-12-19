/**
 * Fetches a project or workspace timelapse (PAN-6669 D6, D13).
 *
 * The server answers 202 while it builds; the query GETs again every second
 * until the build ends. That is build progress, not live data: live commits
 * arrive over `pan.subscribeTimelapseLive`. Ready data is never refetched on
 * focus or by staleness; a `reset` batch invalidates the query on purpose.
 */
import { projectTimelapsePath, workspaceTimelapsePath, type TimelapseBuildPhase } from '@overdeck/contracts'
import { useQuery } from '@tanstack/react-query'

export type TimelapseTarget = { kind: 'project'; projectKey: string } | { kind: 'workspace'; workspaceId: string }

export type TimelapseFetchResult =
  | { state: 'ready'; headSha: string; forkT: number | null; data: unknown }
  | { state: 'building'; phase: TimelapseBuildPhase }
  | { state: 'failed'; error: string }
  | { state: 'not-found'; error: string }
  | { state: 'not-git' }

export const BUILD_POLL_MS = 1_000

export function timelapseQueryKey(target: TimelapseTarget): readonly unknown[] {
  return ['timelapse', target]
}

export function timelapseUrl(target: TimelapseTarget): string {
  return target.kind === 'project' ? projectTimelapsePath(target.projectKey) : workspaceTimelapsePath(target.workspaceId)
}

export function timelapseExportUrl(target: TimelapseTarget): string {
  return `${timelapseUrl(target)}/export.html`
}

export async function fetchTimelapse(target: TimelapseTarget): Promise<TimelapseFetchResult> {
  const response = await fetch(timelapseUrl(target))
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
  const text = (value: unknown, fallback: string): string => (typeof value === 'string' && value ? value : fallback)
  if (response.status === 200 && body.status === 'ready') {
    return {
      state: 'ready',
      headSha: text(body.headSha, ''),
      forkT: typeof body.forkT === 'number' ? body.forkT : null,
      data: body.data,
    }
  }
  if (response.status === 202) return { state: 'building', phase: (body.phase as TimelapseBuildPhase | undefined) ?? 'git' }
  if (response.status === 404) return { state: 'not-found', error: text(body.error, 'not-found') }
  if (response.status === 409) return { state: 'not-git' }
  return { state: 'failed', error: text(body.error, `HTTP ${response.status}`) }
}

export function useTimelapseData(target: TimelapseTarget) {
  return useQuery({
    queryKey: timelapseQueryKey(target),
    queryFn: () => fetchTimelapse(target),
    refetchInterval: (query) => (query.state.data?.state === 'building' ? BUILD_POLL_MS : false),
    refetchOnWindowFocus: false,
    staleTime: Infinity,
  })
}
