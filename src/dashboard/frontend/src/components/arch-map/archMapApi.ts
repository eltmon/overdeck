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

/** A 2xx answer whose body is not the route's documented shape. */
export class ArchMapResponseError extends Error {
  constructor(readonly path: string) {
    super(`architecture map response has an unexpected shape (${path})`)
  }
}

type Body = Record<string, unknown> | null

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const isArray = (value: unknown) => Array.isArray(value)

/** Callers index these fields directly, so a body without them must fail the query, not a render. */
const SHAPES = {
  list: (body: Body) => isArray(body?.maps),
  show: (body: Body) => {
    const map = body?.map
    return isObject(map) && isArray(map.boxes)
  },
  impact: (body: Body) => isObject(body?.map) && isArray(body?.boxes) && isArray(body?.unmapped) && isArray(body?.warnings),
}

async function getJson<T>(path: string, valid: (body: Body) => boolean): Promise<T> {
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
  const body: unknown = await response.json()
  if (!valid(isObject(body) ? body : null)) throw new ArchMapResponseError(path)
  return body as T
}

export function fetchArchMapList(projectKey: string): Promise<ArchMapListResponse> {
  return getJson(archMapListPath(projectKey), SHAPES.list)
}

export function fetchArchMap(projectKey: string, name: string): Promise<ArchMapShowResponse> {
  return getJson(archMapShowPath(projectKey, name), SHAPES.show)
}

export function fetchMapImpact(projectKey: string, name: string | null, inputs: ImpactInputs): Promise<MapImpactResponse> {
  return getJson(archMapImpactPath(projectKey, name, inputs), SHAPES.impact)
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
