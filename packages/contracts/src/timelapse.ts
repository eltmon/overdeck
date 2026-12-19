/**
 * Codebase timelapse (PAN-6669): the wire shapes of
 * GET /api/projects/:projectKey/timelapse and GET /api/workspace-registry/:id/timelapse.
 *
 * `data` is the packed timelapse data of `@overdeck/timelapse` (schema v1, format
 * `overdeck-timelapse-packed`). It is typed `unknown` here because contracts cannot depend on
 * the timelapse package; the dashboard passes it to the player's `mount()`, which validates it.
 */

export type TimelapseBuildPhase = "git" | "attribution" | "spend" | "assemble"

/** 200: the layers for the target's current head exist. `forkT` is the workspace fork point (epoch seconds), else null. */
export interface TimelapseReadyResponse {
  status: "ready"
  headSha: string
  forkT: number | null
  data: unknown
}

/** 202: a build for the current head is running; GET again to follow it. */
export interface TimelapseBuildingResponse {
  status: "building"
  phase: TimelapseBuildPhase
  /** Epoch milliseconds. */
  startedAt: number
}

/** 500: the last build failed; the server retries it on a GET 30 s later. */
export interface TimelapseFailedResponse {
  status: "failed"
  error: string
}

export type TimelapseBuildResponse = TimelapseReadyResponse | TimelapseBuildingResponse | TimelapseFailedResponse

/** 404 and 409 bodies. */
export type TimelapseErrorCode = "unknown-project" | "unknown-workspace" | "workspace-path-missing" | "not-a-git-repo"

export function projectTimelapsePath(projectKey: string): string {
  return `/api/projects/${encodeURIComponent(projectKey)}/timelapse`
}

export function workspaceTimelapsePath(workspaceId: string): string {
  return `/api/workspace-registry/${encodeURIComponent(workspaceId)}/timelapse`
}
