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
