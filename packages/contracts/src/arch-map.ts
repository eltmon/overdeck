// Architecture maps and the impact engine (PAN-6658). Types only: src/lib/arch-map/
// validates and loads maps and computes ImpactResult; `pan map` prints them.

/** Architecture maps (PAN-6658): boxes, the repo paths each covers, and edges. */
export const ARCH_MAP_VERSION = 1

export interface ArchMapPathSet {
  /** Repo key (`workspace.repos[].name`); optional in a single-repo project. */
  repo?: string
  globs: string[]
}

export interface ArchMapGroup {
  id: string
  label: string
}

export type ArchMapBoxKind = "service" | "package" | "module" | "library" | "external" | "other"

export interface ArchMapBox {
  id: string
  label: string
  group?: string
  kind?: ArchMapBoxKind
  description?: string
  paths: ArchMapPathSet[]
}

export interface ArchMapEdge {
  from: string
  to: string
  label?: string
}

export interface ArchMap {
  version: 1
  name: string
  title: string
  description?: string
  groups?: ArchMapGroup[]
  boxes: ArchMapBox[]
  edges?: ArchMapEdge[]
}

export interface ArchMapSummary {
  name: string
  title: string | null
  file: string
  boxes: number
  edges: number
  errors: string[]
}

export type ImpactState = "made" | "in_progress" | "proposed"

/** Precedence, highest first (PAN-6658 D-10). */
export const IMPACT_STATE_ORDER: readonly ImpactState[] = ["made", "in_progress", "proposed"]

export type ImpactSource =
  | { kind: "plan-item"; issueId: string | null; plan: string; itemId: string; itemTitle: string }
  | { kind: "pull-request"; issueId: string; repo: string; url: string; state: "open" | "merged" }
  | { kind: "workspace"; issueId: string; repo: string; workspace: string; uncommitted: boolean }
  | { kind: "commit"; repo: string; sha: string; subject: string; authoredAt: string }

export interface ImpactChange {
  state: ImpactState
  repo: string
  path: string
  /** Null for a glob path or a file that does not exist on disk (PAN-6658 D-17). */
  absolutePath: string | null
  source: ImpactSource
}

export interface ImpactBox {
  boxId: string
  label: string
  /** Highest-precedence state among the box's changes. */
  state: ImpactState
  /** Distinct (repo, path) pairs per state in this box. */
  counts: Record<ImpactState, number>
  changes: ImpactChange[]
}

export interface ImpactInputs {
  issues: string[]
  plans: string[]
  ranges: string[]
  repo: string | null
  since: string | null
}

export interface ImpactResult {
  projectKey: string
  map: { name: string; title: string; file: string }
  generatedAt: string
  inputs: ImpactInputs
  boxes: ImpactBox[]
  unmapped: ImpactChange[]
  warnings: string[]
}

/** Where the dashboard opens a change's file (PAN-6711): an explorer root id and a `/`-separated path inside it. */
export interface ImpactOpenTarget {
  rootId: string
  path: string
}

export interface ImpactViewChange extends ImpactChange {
  open: ImpactOpenTarget | null
}

export interface ImpactViewBox extends Omit<ImpactBox, "changes"> {
  changes: ImpactViewChange[]
}

/** GET /api/projects/:projectKey/map-impact */
export interface MapImpactResponse extends Omit<ImpactResult, "boxes" | "unmapped"> {
  boxes: ImpactViewBox[]
  unmapped: ImpactViewChange[]
}

/** GET /api/projects/:projectKey/maps */
export interface ArchMapListResponse {
  projectKey: string
  maps: ArchMapSummary[]
  defaultMap: string | null
}

/** GET /api/projects/:projectKey/maps/:mapName */
export interface ArchMapShowResponse {
  projectKey: string
  map: ArchMap
  file: string
}

/** The error body of the architecture map routes (PAN-6711 D-7). */
export interface ArchMapRouteError {
  error: string
  errors?: string[]
}

/** The dashboard path that opens the architecture map deck tab (PAN-6725). */
export const ARCH_MAP_VIEW_PATHNAME = "/architecture-map"

export const EMPTY_IMPACT_INPUTS: ImpactInputs = { issues: [], plans: [], ranges: [], repo: null, since: null }

/** True when the impact route has something to compute. */
export function hasImpactInputs(inputs: ImpactInputs): boolean {
  return inputs.issues.length > 0 || inputs.plans.length > 0 || inputs.ranges.length > 0 || inputs.since !== null
}

function appendImpactQuery(params: URLSearchParams, map: string | null, inputs: ImpactInputs): void {
  if (map) params.append("map", map)
  for (const issue of inputs.issues) if (issue) params.append("issue", issue)
  for (const plan of inputs.plans) if (plan) params.append("plan", plan)
  for (const range of inputs.ranges) if (range) params.append("range", range)
  if (inputs.repo) params.append("repo", inputs.repo)
  if (inputs.since) params.append("since", inputs.since)
}

/** The map-impact query (PAN-6711 D-8): map, then issue / plan / range once per value, then repo and since; empty values are left out. */
export function archMapImpactSearch(map: string | null, inputs: ImpactInputs): URLSearchParams {
  const params = new URLSearchParams()
  appendImpactQuery(params, map, inputs)
  return params
}

/** GET path of the list route: /api/projects/<projectKey>/maps */
export function archMapListPath(projectKey: string): string {
  return `/api/projects/${encodeURIComponent(projectKey)}/maps`
}

/** GET path of the show route: /api/projects/<projectKey>/maps/<mapName> */
export function archMapShowPath(projectKey: string, mapName: string): string {
  return `${archMapListPath(projectKey)}/${encodeURIComponent(mapName)}`
}

/** GET path of the impact route; no "?" when the query is empty. */
export function archMapImpactPath(projectKey: string, map: string | null, inputs: ImpactInputs): string {
  const search = archMapImpactSearch(map, inputs).toString()
  const path = `/api/projects/${encodeURIComponent(projectKey)}/map-impact`
  return search ? `${path}?${search}` : path
}

/** What a view link names (PAN-6725 D-2). */
export interface ArchMapViewTarget {
  projectKey: string
  map: string | null
  inputs: ImpactInputs
}

/** `<base>/architecture-map?project=<key>&<archMapImpactSearch>`; trailing slashes of base are dropped. */
export function archMapViewUrl(base: string, target: ArchMapViewTarget): string {
  const params = new URLSearchParams()
  params.append("project", target.projectKey)
  appendImpactQuery(params, target.map, target.inputs)
  return `${base.replace(/\/+$/, "")}${ARCH_MAP_VIEW_PATHNAME}?${params.toString()}`
}

/** The target a view link's query names, or null when it has no `project`. Values are not validated here; the impact route does that. */
export function parseArchMapViewSearch(params: URLSearchParams): ArchMapViewTarget | null {
  const projectKey = params.get("project")
  if (!projectKey) return null
  const all = (key: string) => params.getAll(key).filter((value) => value !== "")
  return {
    projectKey,
    map: params.get("map") || null,
    inputs: {
      issues: all("issue"),
      plans: all("plan"),
      ranges: all("range"),
      repo: params.get("repo") || null,
      since: params.get("since") || null,
    },
  }
}
