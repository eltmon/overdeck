/**
 * xBRIEF Type Definitions
 *
 * Conforms to xBRIEF v0.8 specification (https://github.com/deftai/xBRIEF).
 * Structured plan format produced by the planning agent and consumed by
 * Cloister for programmatic task execution and DAG visualization.
 *
 * v0.5 compatibility fields (PAN-453):
 *   - XBriefReference: external links (issues, PRDs, specs)
 *   - XBriefDocument.xBRIEFInfo: author (tool identifier), description
 *   - XBriefPlan: uid (UUID v4), sequence (write counter), references,
 *     created, updated timestamps
 *   - XBriefItem: created, completed timestamps
 *   - XBriefSubItem: created, completed timestamps
 *
 * Overdeck extensions (via metadata fields):
 *   - metadata.difficulty: trivial | simple | medium | complex | expert
 *   - metadata.kind: docs | api | backend | frontend | infra | test | refactor | design | spike
 *   - metadata.issueLabel: issue ID retained for compatibility with older plans
 *   - child metadata.kind: "acceptance_criterion" on child items
 *
 * Spanning-issue fields (PAN-6944), all optional and absent on single-project plans:
 *   - XBriefPlan.memberProjects: every registered project key of the issue, home included
 *   - XBriefItem.repo: the member key the task works in (absent = home); children inherit it
 *   - XBriefItem.releasePrereqs: release tags the task waits for
 */

import type { ReleasePrereq } from '@overdeck/contracts';

export type XBriefEdgeType = 'blocks' | 'informs' | 'invalidates' | 'suggests';

// xBRIEF status enum
export type XBriefItemStatus = 'draft' | 'proposed' | 'approved' | 'pending' | 'running' | 'completed' | 'blocked' | 'cancelled' | 'failed';

export type XBriefPriority = 'critical' | 'high' | 'medium' | 'low';

export type XBriefDifficulty = 'trivial' | 'simple' | 'medium' | 'complex' | 'expert';

export type XBriefItemKind = 'docs' | 'api' | 'backend' | 'frontend' | 'infra' | 'test' | 'refactor' | 'design' | 'spike' | 'research' | 'decision';

/** PAN-7128: kinds whose items close with evidence instead of a commit. `spike` still needs a commit. */
export const COMMITLESS_ITEM_KINDS = ['research', 'decision'] as const;

export const DEFAULT_XBRIEF_ITEM_KIND: XBriefItemKind = 'backend';

export type FilesScopeConfidence = 'high' | 'medium' | 'low';

export type ItemReadiness = 'ready' | 'sequential' | 'needs_refinement';

export interface XBriefReference {
  uri: string;
  label?: string;
  type?: string;
}

export interface XBriefSubItem {
  id: string;
  title: string;
  status: XBriefItemStatus;
  /** ISO 8601 datetime, set when subItem is created */
  created?: string;
  /** ISO 8601 datetime, set when status transitions to 'completed' */
  completed?: string;
  metadata?: {
    kind?: string;
    [key: string]: unknown;
  };
}

/** PAN-7864: what an item assumes about a place where its work meets the work of another item. */
export interface XBriefInterfaceAssumption {
  name: string;
  /** The agreed fact. Every item that shares the interface has the same text. */
  expects: string;
}

/** PAN-7864: who proves that both sides of a shared interface work together, and how. */
export interface XBriefIntegrationCheck {
  interface: string;
  /** ID of the plan item that runs the check. */
  owner: string;
  check: string;
}

export interface XBriefItemMetadata {
  difficulty?: XBriefDifficulty;
  kind?: XBriefItemKind;
  issueLabel?: string;
  phase?: number;
  /** Files/globs this item touches. Used for file-overlap enforcement during parallel dispatch. */
  files_scope?: string[];
  files_scope_confidence?: FilesScopeConfidence;
  verify_commands?: string[];
  expected_outputs?: string[];
  readiness?: ItemReadiness;
  /** True when this item has >1 blocking parent (DAG convergence point). Auto-derived by planner. */
  requiresSynthesis?: boolean;
  /** Behaviors this item builds. A behavior has one owner. */
  owns?: string[];
  /** Behaviors this item leaves to the item that owns them. */
  excludes?: string[];
  /** Behaviors another item owns, which this item checks independently. */
  reviews?: string[];
  interfaces?: XBriefInterfaceAssumption[];
  [key: string]: unknown;
}

export interface XBriefItem {
  id: string;
  title: string;
  status: XBriefItemStatus;
  priority?: XBriefPriority;
  /** ISO 8601 datetime, set when item is created */
  created?: string;
  /** ISO 8601 datetime, set when status transitions to 'completed' */
  completed?: string;
  /** RFC 3339 date-time (e.g., "2025-09-01T00:00:00Z"). NOT plain date. */
  startDate?: string;
  /** RFC 3339 date-time (e.g., "2025-11-15T00:00:00Z"). NOT plain date. */
  endDate?: string;
  /** RFC 3339 date-time (e.g., "2025-10-01T00:00:00Z"). NOT plain date. */
  dueDate?: string;
  metadata?: XBriefItemMetadata;
  /** PAN-6944: member project key this task works in. Absent means the home project. */
  repo?: string;
  /** PAN-6944: release tags (exact names) that must exist before this task can run. */
  releasePrereqs?: ReleasePrereq[];
  narrative?: {
    Action?: string;
    [key: string]: string | undefined;
  };
  /** xBRIEF v0.6 child items. v0.5 documents used subItems for the same structure. */
  items?: XBriefSubItem[];
  /** Legacy xBRIEF v0.5 child items. Kept as a read alias for compatibility. */
  subItems?: XBriefSubItem[];
}

/**
 * One result a user would notice (PAN-7863), recorded in `plan.metadata.expectedBehaviors`.
 * Without a `decision` it is open. The rules live in `expected-behaviors.ts`.
 */
export interface ExpectedBehavior {
  /** `^[a-z0-9][a-z0-9-]{0,63}$` */
  id: string;
  expected: string;
  /** `explicit`: the request or a protected scenario states it. `inferred`: a risk somebody saw in it. */
  basis: 'explicit' | 'inferred';
  source: { type: 'request'; quote: string } | { type: 'scenario'; id: string };
  foundBy: 'planner' | 'critic';
  decision?:
    | { type: 'covered'; item: string; criterion?: string; added?: true }
    | { type: 'excluded'; reason: string };
}

export interface XBriefEdge {
  from: string;
  to: string;
  type: XBriefEdgeType;
}

export interface XBriefPlan {
  id: string;
  title: string;
  status: string;
  author?: string;
  /** UUID v4, generated once at creation */
  uid?: string;
  /** Monotonically incrementing write counter, starts at 1 */
  sequence?: number;
  /** External references (PRDs, issues, specs) */
  references?: XBriefReference[];
  /** ISO 8601 datetime, set at plan creation */
  created?: string;
  /** ISO 8601 datetime, updated on every write */
  updated?: string;
  tags?: string[];
  autoDecisions?: Array<{
    summary: string;
    rationale?: string;
    [key: string]: unknown;
  }>;
  narratives?: {
    Problem?: string;
    Proposal?: string;
    Constraint?: string;
    Risk?: string;
    Alternative?: string;
    [key: string]: string | undefined;
  };
  /**
   * Overdeck-specific plan metadata. Free-form per-key storage for
   * lifecycle bookkeeping (e.g. canonicalFilename for the issue-keyed
   * filename convention).
   */
  metadata?: {
    /** Issue-keyed `.xbrief.json` filename used in the plan home's `.pan/specs/`. Set by plan finalization. */
    canonicalFilename?: string;
    /** Whether finalization should promote automatically or wait for an explicit operator action. */
    promotionIntent?: 'automatic' | 'manual';
    /** Why the plan carries no documentation item. Set only when the change alters no documented surface; waives the docs-item-missing quality gate. */
    docsJustification?: string;
    /** What the request must lead to, and what covers each result (PAN-7863). See `expected-behaviors.ts`. */
    expectedBehaviors?: ExpectedBehavior[];
    /** One check for each interface that two or more items share. */
    integrationChecks?: XBriefIntegrationCheck[];
    [key: string]: unknown;
  };
  /** PAN-6944: the spanning issue's registered project keys, home first, in host-record order. */
  memberProjects?: string[];
  items: XBriefItem[];
  edges: XBriefEdge[];
}

export const XBRIEF_INSPECTION_POLICIES = ['auto', 'never', 'fast', 'deep'] as const;
export type XBriefInspectionPolicy = typeof XBRIEF_INSPECTION_POLICIES[number];

export interface XBriefInfo {
  version: string;
  /** RFC 3339 date-time */
  created: string;
  /** RFC 3339 date-time */
  updated?: string;
  /** Tool identifier, e.g. "overdeck/0.6.0" */
  author?: string;
  /** Human-readable description of the plan */
  description?: string;
  /** Overdeck inspection routing policy. Defaults to auto when omitted. */
  inspectionPolicy?: XBriefInspectionPolicy;
}

export interface XBriefDocument {
  xBRIEFInfo: XBriefInfo;
  vBRIEFInfo?: XBriefInfo;
  plan: XBriefPlan;
}

export function subItemsOf(item: XBriefItem): XBriefSubItem[] {
  return item.items ?? item.subItems ?? [];
}

/** True for an item (or a child item) that is inactive: status cancelled or deferred, or metadata.deferred. */
export function isDeferredOrCancelledItem(item: { status: XBriefItemStatus; metadata?: Record<string, unknown> }): boolean {
  const status = String(item.status);
  return status === 'cancelled'
    || status === 'deferred'
    || item.metadata?.deferred === true;
}

/**
 * PAN-6944: the repo key for a task id (`enable`) or a child id (`enable.ac1`, or a bare `ac1` under
 * its parent). Children inherit the parent's `repo`; the stored document is never stamped.
 * `undefined` means the home project; `null` means no item has this id.
 */
export function repoForTaskId(plan: Pick<XBriefPlan, 'items'>, taskId: string): string | undefined | null {
  const direct = plan.items.find((item) => item.id === taskId);
  if (direct) return direct.repo;
  const dot = taskId.indexOf('.');
  if (dot === -1) return null;
  const parent = plan.items.find((item) => item.id === taskId.slice(0, dot));
  if (!parent) return null;
  const childId = taskId.slice(dot + 1);
  const known = subItemsOf(parent).some((sub) => sub.id === taskId || sub.id === childId);
  return known ? parent.repo : null;
}

/**
 * PAN-7128: true when the task id (`item`) or a child id (`item.ac1`, or a bare `ac1` under its parent)
 * belongs to an item whose kind is commitless. Children inherit the parent's kind, as for `repoForTaskId`.
 */
export function isCommitlessTask(plan: Pick<XBriefPlan, 'items'>, taskId: string): boolean {
  let item = plan.items.find((candidate) => candidate.id === taskId);
  if (!item) {
    const dot = taskId.indexOf('.');
    if (dot === -1) return false;
    const parent = plan.items.find((candidate) => candidate.id === taskId.slice(0, dot));
    const childId = taskId.slice(dot + 1);
    if (!parent || !subItemsOf(parent).some((sub) => sub.id === taskId || sub.id === childId)) return false;
    item = parent;
  }
  const kind = item.metadata?.kind;
  return (COMMITLESS_ITEM_KINDS as readonly string[]).includes(kind ?? '');
}

export function resolveXBriefItemKind(metadata?: Pick<XBriefItemMetadata, 'kind'>): XBriefItemKind {
  return metadata?.kind ?? DEFAULT_XBRIEF_ITEM_KIND;
}

/**
 * Validate that a string is RFC 3339 date-time format.
 * Accepts: "2025-09-01T00:00:00Z", "2025-09-01T12:30:00+05:00"
 * Rejects: "2025-09-01" (plain date — not RFC 3339 date-time)
 */
export function isRFC3339DateTime(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/.test(value);
}

/**
 * Convert a plain date (YYYY-MM-DD) to RFC 3339 date-time (midnight UTC).
 * Passes through values that are already RFC 3339.
 */
export function toRFC3339(value: string): string {
  if (isRFC3339DateTime(value)) return value;
  // Plain date → midnight UTC
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return `${value}T00:00:00Z`;
  return value;
}
