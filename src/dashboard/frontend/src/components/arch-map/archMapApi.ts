/**
 * Reads of the three architecture map routes (PAN-6711), through the contracts
 * path builders (PAN-6725 D-1), so the tab asks the impact route exactly what
 * `pan map impact` computes for the same inputs.
 */
import {
  archMapImpactPath,
  archMapListPath,
  archMapShowPath,
  type ArchMapListResponse,
  type ArchMapRouteError,
  type ArchMapShowResponse,
  type ImpactInputs,
  type MapImpactResponse,
} from '@overdeck/contracts'

/** A non-2xx answer: its status and the route's error body when it parsed. */
export class ArchMapHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: ArchMapRouteError | null,
  ) {
    super(`architecture map request failed (${status})`)
  }
}

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(path)
  if (!response.ok) {
    let body: ArchMapRouteError | null = null
    try {
      body = (await response.json()) as ArchMapRouteError
    } catch {
      body = null
    }
    throw new ArchMapHttpError(response.status, body)
  }
  return response.json() as Promise<T>
}

export function fetchArchMapList(projectKey: string): Promise<ArchMapListResponse> {
  return getJson(archMapListPath(projectKey))
}

export function fetchArchMap(projectKey: string, name: string): Promise<ArchMapShowResponse> {
  return getJson(archMapShowPath(projectKey, name))
}

export function fetchMapImpact(projectKey: string, name: string | null, inputs: ImpactInputs): Promise<MapImpactResponse> {
  return getJson(archMapImpactPath(projectKey, name, inputs))
}

/** D-13: the list query's key and options, shared by the tab and the Home card. */
export function archMapListQuery(projectKey: string) {
  return {
    queryKey: ['arch-maps', projectKey] as const,
    queryFn: () => fetchArchMapList(projectKey),
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  }
}
