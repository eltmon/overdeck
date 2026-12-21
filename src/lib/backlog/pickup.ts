/**
 * PAN-2006 — shared pickup-eligibility + forecast model (single source of truth).
 *
 * This module is the ONE place that classifies a backlog issue's pipeline state and
 * decides what is auto-pickable / unblock-eligible, plus the wave / lane / cohort
 * computations the Forecast UI (PAN-2005) and the Run lifecycle consume. The Flywheel
 * and the dashboard must import from here rather than reimplement
 * the rules, so the operator-facing forecast can never disagree with what actually runs.
 *
 * Pure: no I/O. All environment facts (labels, planned-ness, in-pipeline) are injected
 * via {@link ClassifyLookups}.
 *
 * Vocabulary (operator-confirmed 2026-06-21):
 *  - Ready      — operator marked it workable (Definition of Ready): `ready` label / Linear Todo. Entry gate.
 *  - Planned    — has a finalized xBRIEF with implementation tasks. Derived. Distinct from Ready.
 *  - released   — operator reviewed the plan and released it for pickup (`released` label, PAN-2059). Required for auto-pickup.
 *  - objection  — AI raised a written "held for review" objection in place of planning (`objection` label, PAN-2059). Halts pickup until override/park.
 *  - parked     — deferred pending human design/discussion (`parked` label; legacy `needs-design`/`needs-discussion`).
 *  - vetoed     — absolute NO; overrides even a pipeline-unblock (`vetoed` label OR pickup-gate `vetoed`).
 *  - blocks-main — must land to green main (`blocks-main` label).
 *  - pickup gate — operator override stored in sequence.md: `auto` | `promote` | `vetoed`.
 */
import { scopesOverlap } from '../xbrief/dag.js';
import { epicMembers } from './sequence-canonical.js';
import { ENFORCE_CONFIDENCE, compareIssueIds, isEnforcedEdge } from './types.js';
import type { NodeSize, SequenceDoc, SequenceNode } from './types.js';

export const READY_LABEL = 'ready';
export const PARKED_LABEL = 'parked';
/** An epic is a container of child issues — never directly workable/pickable. */
export const EPIC_LABEL = 'epic';

/**
 * PAN-5279: the issue's tracker labels mark it an epic. An epic lands in
 * slices, so a merged PR on it is a slice, never the epic shipping.
 */
export function hasEpicLabel(labels: readonly string[] | undefined): boolean {
  return (labels ?? []).some((label) => label.toLowerCase() === EPIC_LABEL);
}
export const VETOED_LABEL = 'vetoed';
export const BLOCKS_MAIN_LABEL = 'blocks-main';
/** PAN-2059: operator's explicit "go" after reviewing the plan. Required for auto-pickup. */
export const RELEASED_LABEL = 'released';
/** PAN-2059: the planning AI's written "no, and here's why" — raised in place of a plan. */
export const OBJECTION_LABEL = 'objection';
/** Pre-PAN-2006 labels that still mean "parked" until migrated (FR-2). */
export const LEGACY_PARKED_LABELS = ['needs-design', 'needs-discussion'] as const;

export type PickupGate = 'auto' | 'promote' | 'vetoed';

export interface PipelineState {
  /** Definition of Ready met — operator signalled it may enter the pipeline. */
  ready: boolean;
  /** Has a finalized xBRIEF with implementation tasks (worked-out enough to start). */
  planned: boolean;
  /** Deferred pending human design/discussion. */
  parked: boolean;
  /** Hard veto — never pick up, plan, or strike; overrides the unblock path. */
  vetoed: boolean;
  /** Must land to get main green. */
  blocksMain: boolean;
  /** Active work/review/test in flight. */
  inPipeline: boolean;
  /** PAN-2059: operator reviewed the plan and released it for pickup. Required for auto-pickup. */
  released: boolean;
  /** PAN-2059: AI raised a written objection (held for review) in place of planning. */
  objection: boolean;
  /** Epic container (not directly workable) — its children carry the work. */
  epic: boolean;
  /** Operator pickup override. */
  gate: PickupGate;
}

export interface ClassifyLookups {
  /** GitHub/Linear labels for an issue (case-insensitive match). */
  labels: (issueId: string) => readonly string[];
  /** True when the issue has a finalized xBRIEF with implementation tasks. */
  isPlanned: (issueId: string) => boolean;
  /** True when the issue has active work/review/test. */
  isInPipeline: (issueId: string) => boolean;
  /** PAN-6395: tracker says closed. Default: false. */
  isClosed?: (issueId: string) => boolean;
  /** PAN-6395 D-2: PR merged or issue closed. Default: isClosed. */
  hasLanded?: (issueId: string) => boolean;
  /** PAN-6395 D-1: the plan's top-level files_scope. Default: null. */
  planFilesScope?: (issueId: string) => { paths: string[]; complete: boolean } | null;
  /** PAN-6395 D-15, D-19: a work agent or an open PR exists, not only a workspace. Default: isInPipeline. */
  isWorkStarted?: (issueId: string) => boolean;
}

/** Map legacy/new gate spellings onto the locked `auto|promote|vetoed` set. */
export function normalizeGate(gate: string | undefined): PickupGate {
  if (gate === 'vetoed' || gate === 'blocked') return 'vetoed';
  if (gate === 'promote' || gate === 'ready') return 'promote';
  return 'auto';
}

/** Derive the full pipeline state for one node. */
export function classifyIssue(node: SequenceNode, lk: ClassifyLookups): PipelineState {
  const labels = lk.labels(node.issue).map((l) => l.toLowerCase());
  const has = (l: string) => labels.includes(l);
  const gate = normalizeGate(node.gate);
  return {
    ready: has(READY_LABEL),
    planned: lk.isPlanned(node.issue),
    parked: has(PARKED_LABEL) || LEGACY_PARKED_LABELS.some((l) => has(l)),
    vetoed: has(VETOED_LABEL) || gate === 'vetoed',
    blocksMain: has(BLOCKS_MAIN_LABEL),
    inPipeline: lk.isInPipeline(node.issue),
    released: has(RELEASED_LABEL),
    objection: has(OBJECTION_LABEL),
    epic: node.isEpic === true || has(EPIC_LABEL),
    gate,
  };
}

/**
 * Routine auto-pickup for WORK: Ready AND Planned AND Released AND not
 * parked/vetoed/objected/in-flight. The DoR `ready` is the entry gate; `released`
 * (PAN-2059) is the operator's explicit "go" after reviewing the plan — a Planned
 * item is NOT pickable until released, unless auto_pickup_backlog is ON or active
 * order-book membership supplies the operator release. An open `objection` halts pickup
 * until the operator overrides or parks. An `epic` is a container, never directly
 * workable — its children carry the work, so it is excluded regardless of other gates.
 */
export function isAutoPickable(
  s: PipelineState,
  autoPickupBacklog = false,
  activeBookMember = false,
): boolean {
  // Blanket release and active order-book membership both satisfy the operator release
  // gate. vetoed / parked / objection / in-pipeline / epic gate in every mode.
  const released = s.released || autoPickupBacklog || activeBookMember;
  return s.ready && s.planned && released && !s.parked && !s.vetoed && !s.objection && !s.inPipeline && !s.epic;
}

/** Effort → relative duration units for the lane forecast. */
const EFFORT_UNITS: Record<string, number> = { XS: 1, S: 2, M: 3, L: 5, XL: 8 };
export function effortOf(size: string): number {
  return EFFORT_UNITS[size] ?? EFFORT_UNITS['M']!;
}

/** Sort key: promoted issues jump ahead of their rank (FR-7), then by rank. */
function pickOrder(a: { gate: PickupGate; rank: number }, b: { gate: PickupGate; rank: number }): number {
  const ap = a.gate === 'promote' ? 0 : 1;
  const bp = b.gate === 'promote' ? 0 : 1;
  if (ap !== bp) return ap - bp;
  return a.rank - b.rank;
}

export interface ForecastNode {
  issue: string;
  rank: number;
  size: string;
  state: PipelineState;
}

/** The auto-pickable queue, in pickup order (promoted first, then rank). */
export function pickableQueue(
  nodes: readonly SequenceNode[],
  lk: ClassifyLookups,
  autoPickupBacklog = false,
  activeBookMembership: ReadonlySet<string> = new Set(),
): ForecastNode[] {
  return nodes
    .map((n) => ({ issue: n.issue, rank: n.rank, size: n.size, state: classifyIssue(n, lk) }))
    .filter((n) => isAutoPickable(n.state, autoPickupBacklog, activeBookMembership.has(n.issue.toUpperCase())))
    .sort((a, b) => pickOrder({ gate: a.state.gate, rank: a.rank }, { gate: b.state.gate, rank: b.rank }));
}

/** Batch the pickup queue into waves of up to `n`. */
export function computeWaves(
  nodes: readonly SequenceNode[],
  lk: ClassifyLookups,
  n: number,
  autoPickupBacklog = false,
  activeBookMembership: ReadonlySet<string> = new Set(),
): ForecastNode[][] {
  const q = pickableQueue(nodes, lk, autoPickupBacklog, activeBookMembership);
  const size = Math.max(1, n);
  const waves: ForecastNode[][] = [];
  for (let i = 0; i < q.length; i += size) waves.push(q.slice(i, i + size));
  return waves;
}

export interface LaneBlock extends ForecastNode {
  lane: number;
  start: number;
  end: number;
}

/** Greedy list-schedule of the pickup queue across `n` lanes (block width = effort). */
export function computeLanes(
  nodes: readonly SequenceNode[],
  lk: ClassifyLookups,
  n: number,
  autoPickupBacklog = false,
  activeBookMembership: ReadonlySet<string> = new Set(),
): { blocks: LaneBlock[]; makespan: number } {
  const lanes = Math.max(1, n);
  const free = new Array<number>(lanes).fill(0);
  const blocks: LaneBlock[] = [];
  for (const item of pickableQueue(nodes, lk, autoPickupBacklog, activeBookMembership)) {
    let li = 0;
    for (let i = 1; i < lanes; i++) if (free[i]! < free[li]!) li = i;
    const start = free[li]!;
    const end = start + effortOf(item.size);
    free[li] = end;
    blocks.push({ ...item, lane: li, start, end });
  }
  return { blocks, makespan: Math.max(0, ...free) };
}

/**
 * Run cohort (FR-9): the work a Run commits to draining = everything in-flight now
 * ∪ the auto-pickable issues in the current + next wave (top `2 × n` by pickup order).
 * Returns the issue ids; the Run completes when all of them reach a terminal state.
 */
export function computeCohort(
  nodes: readonly SequenceNode[],
  lk: ClassifyLookups,
  n: number,
  autoPickupBacklog = false,
  activeBookMembership: ReadonlySet<string> = new Set(),
): string[] {
  const ids = new Set<string>();
  for (const node of nodes) {
    if (classifyIssue(node, lk).inPipeline) ids.add(node.issue);
  }
  for (const item of pickableQueue(nodes, lk, autoPickupBacklog, activeBookMembership).slice(0, Math.max(1, n) * 2)) {
    ids.add(item.issue);
  }
  return [...ids];
}

/**
 * Planning floor targets: ready issues that still need a plan, capped in rank
 * order. Planning stops at the Release gate; this selector surfaces the backlog
 * the flywheel should keep planning even while a current work cohort drains.
 */
export function selectNeedsPlanning(
  nodes: readonly SequenceNode[],
  lk: ClassifyLookups,
  opts: { cap?: number } = {},
): ForecastNode[] {
  const cap = Math.max(1, opts.cap ?? 2);
  return nodes
    .map((n) => ({ issue: n.issue, rank: n.rank, size: n.size, state: classifyIssue(n, lk) }))
    .filter((n) => {
      const s = n.state;
      return s.ready && !s.planned && !s.parked && !s.vetoed && !s.objection && !s.inPipeline;
    })
    .sort((a, b) => a.rank - b.rank)
    .slice(0, cap);
}

export interface ForecastStats {
  total: number;
  inFlight: number;
  ready: number;
  planned: number;
  released: number;
  objection: number;
  pickable: number;
  needsPlanning: number;
  needsRelease: number;
  parked: number;
  vetoed: number;
  blocksMain: number;
}

/** Aggregate counts for the forecast header / filter bar. */
export function computeStats(
  nodes: readonly SequenceNode[],
  lk: ClassifyLookups,
  autoPickupBacklog = false,
  activeBookMembership: ReadonlySet<string> = new Set(),
): ForecastStats {
  const stats: ForecastStats = {
    total: nodes.length, inFlight: 0, ready: 0, planned: 0, released: 0, objection: 0,
    pickable: 0, needsPlanning: 0, needsRelease: 0, parked: 0, vetoed: 0, blocksMain: 0,
  };
  for (const node of nodes) {
    const s = classifyIssue(node, lk);
    if (s.inPipeline) stats.inFlight++;
    if (s.ready) stats.ready++;
    if (s.planned) stats.planned++;
    if (s.released) stats.released++;
    if (s.objection) stats.objection++;
    if (s.parked) stats.parked++;
    if (s.vetoed) stats.vetoed++;
    if (s.blocksMain) stats.blocksMain++;
    const activeBookMember = activeBookMembership.has(node.issue.toUpperCase());
    if (isAutoPickable(s, autoPickupBacklog, activeBookMember)) stats.pickable++;
    // "needs planning" = wants to run (ready, not parked/vetoed/objected/in-flight) but no spec yet
    if (s.ready && !s.planned && !s.parked && !s.vetoed && !s.objection && !s.inPipeline) stats.needsPlanning++;
    // "needs release" = planned + ready but the operator hasn't released it yet (PAN-2059)
    if (s.ready && s.planned && !s.released && !activeBookMember && !s.parked && !s.vetoed && !s.objection && !s.inPipeline) stats.needsRelease++;
  }
  return stats;
}

export interface EpicGroups {
  epics: Array<{ issue: string; rank: number }>;
  contains: Array<{ epic: string; child: string }>;
}

export function computeEpicGroups(
  nodes: readonly SequenceNode[],
  edges: readonly { from: string; to: string; type: string }[],
  lk: ClassifyLookups,
): EpicGroups {
  const epics = nodes
    .filter((node) => classifyIssue(node, lk).epic)
    .map((node) => ({ issue: node.issue, rank: node.rank }))
    .sort((a, b) => a.rank - b.rank);
  const contains = edges
    .filter((edge) => edge.type === 'contains')
    .map((edge) => ({ epic: edge.from, child: edge.to }));
  return { epics, contains };
}

// ---------------------------------------------------------------------------
// PAN-6395: hard dependencies and conflict zones (PRD pan-6395, "The model").
// ---------------------------------------------------------------------------

/** The parts of a sequence document pickup reads. */
export type PickupDoc = Pick<SequenceDoc, 'nodes' | 'edges' | 'zones'>;

export type ZoneSourceKind = 'plan' | 'ai-inferred' | 'operator';
export interface EffectiveZone { zone: string; source: ZoneSourceKind }
export interface BlockerReport { blockers: string[]; stalled: Array<{ issue: string; state: 'parked' | 'vetoed' }> }

type Key = readonly [number, number];
const compareKeys = (a: Key, b: Key): number => a[0] - b[0] || a[1] - b[1];

function closedOf(lk: ClassifyLookups, issue: string): boolean {
  return lk.isClosed?.(issue) ?? false;
}

function landedOf(lk: ClassifyLookups, issue: string): boolean {
  return lk.hasLanded ? lk.hasLanded(issue) : closedOf(lk, issue);
}

function workStartedOf(lk: ClassifyLookups, issue: string): boolean {
  return lk.isWorkStarted ? lk.isWorkStarted(issue) : lk.isInPipeline(issue);
}

/** In flight for pickup: work started and not landed (glossary). */
export function isInFlightForPickup(issue: string, lk: ClassifyLookups): boolean {
  return workStartedOf(lk, issue) && !landedOf(lk, issue);
}

/** M-5a: `classifyIssue` with `inPipeline` meaning "work started" (D-15). */
export function pickupState(node: SequenceNode, lk: ClassifyLookups): PipelineState {
  return { ...classifyIssue(node, lk), inPipeline: workStartedOf(lk, node.issue) };
}

/** Facts built once per public call, so no helper is quadratic in edges. */
interface PickupIndex {
  doc: PickupDoc;
  lk: ClassifyLookups;
  nodes: Map<string, SequenceNode>;
  /** Member -> every epic that contains it at any depth. */
  ancestors: Map<string, string[]>;
  /** Epic -> every member. */
  members: Map<string, Set<string>>;
  /** Dependent -> blockers of every enforced `unblocks` edge into it (not expanded). */
  directBlockers: Map<string, Set<string>>;
  states: Map<string, PipelineState>;
  zoneCache: Map<string, EffectiveZone[]>;
}

function buildIndex(doc: PickupDoc, lk: ClassifyLookups): PickupIndex {
  const nodes = new Map(doc.nodes.map((node) => [node.issue, node]));
  const members = epicMembers(doc.edges);
  const ancestors = new Map<string, string[]>();
  for (const [epic, set] of members) {
    for (const member of set) {
      const list = ancestors.get(member);
      if (list) list.push(epic);
      else ancestors.set(member, [epic]);
    }
  }
  const directBlockers = new Map<string, Set<string>>();
  for (const edge of doc.edges) {
    if (!isEnforcedEdge(edge)) continue;
    let set = directBlockers.get(edge.to);
    if (!set) directBlockers.set(edge.to, (set = new Set()));
    set.add(edge.from);
  }
  return { doc, lk, nodes, ancestors, members, directBlockers, states: new Map(), zoneCache: new Map() };
}

function stateOf(ix: PickupIndex, node: SequenceNode): PipelineState {
  let state = ix.states.get(node.issue);
  if (!state) ix.states.set(node.issue, (state = classifyIssue(node, ix.lk)));
  return state;
}

/** A blocker is unsatisfied when it is a node the tracker does not report closed (M-1). */
function isUnsatisfied(ix: PickupIndex, blocker: string): boolean {
  return ix.nodes.has(blocker) && !closedOf(ix.lk, blocker);
}

function blockersOf(ix: PickupIndex, issue: string): BlockerReport {
  const raw = new Set<string>();
  for (const target of [issue, ...(ix.ancestors.get(issue) ?? [])]) {
    for (const from of ix.directBlockers.get(target) ?? []) raw.add(from);
  }
  raw.delete(issue);
  const blockers = [...raw].filter((blocker) => isUnsatisfied(ix, blocker)).sort(compareIssueIds);
  const stalled: BlockerReport['stalled'] = [];
  for (const blocker of blockers) {
    const state = stateOf(ix, ix.nodes.get(blocker)!);
    if (state.vetoed) stalled.push({ issue: blocker, state: 'vetoed' });
    else if (state.parked) stalled.push({ issue: blocker, state: 'parked' });
  }
  return { blockers, stalled };
}

/** M-1, M-2: the unsatisfied enforced blockers of `issue`, and which of them are parked or vetoed. */
export function unsatisfiedBlockers(issue: string, doc: PickupDoc, lk: ClassifyLookups): BlockerReport {
  return blockersOf(buildIndex(doc, lk), issue);
}

function zonesOf(ix: PickupIndex, node: SequenceNode): EffectiveZone[] {
  const cached = ix.zoneCache.get(node.issue);
  if (cached) return cached;
  let result: EffectiveZone[] = [];
  if (!stateOf(ix, node).epic) {
    const catalog = new Set(ix.doc.zones.map((zone) => zone.id));
    const found = new Map<string, ZoneSourceKind>();
    const add = (zone: string, source: ZoneSourceKind) => {
      if (catalog.has(zone) && !found.has(zone)) found.set(zone, source);
    };
    const scope = ix.lk.planFilesScope?.(node.issue) ?? null;
    if (scope) {
      for (const zone of ix.doc.zones) if (scopesOverlap(zone.paths, scope.paths)) add(zone.id, 'plan');
    }
    if (!scope?.complete) {
      for (const entry of node.zones) {
        if (entry.source === 'ai-inferred' && entry.confidence >= ENFORCE_CONFIDENCE) add(entry.zone, 'ai-inferred');
      }
    }
    for (const entry of node.zones) if (entry.source === 'operator' && !entry.excluded) add(entry.zone, 'operator');
    for (const entry of node.zones) if (entry.source === 'operator' && entry.excluded) found.delete(entry.zone);
    result = ix.doc.zones.filter((zone) => found.has(zone.id)).map((zone) => ({ zone: zone.id, source: found.get(zone.id)! }));
  }
  ix.zoneCache.set(node.issue, result);
  return result;
}

/** M-3: the zones that control pickup for `node`, in catalog order. */
export function effectiveZones(node: SequenceNode, doc: PickupDoc, lk: ClassifyLookups): EffectiveZone[] {
  return zonesOf(buildIndex(doc, lk), node);
}

/** M-4: `ai-inferred` entries below the enforce threshold that are not effective. Shown only. */
export function suggestedZones(node: SequenceNode, doc: PickupDoc, lk: ClassifyLookups): Array<{ zone: string; confidence: number }> {
  const catalog = new Set(doc.zones.map((zone) => zone.id));
  const effective = new Set(effectiveZones(node, doc, lk).map((entry) => entry.zone));
  const seen = new Set<string>();
  const result: Array<{ zone: string; confidence: number }> = [];
  for (const entry of node.zones) {
    if (entry.source !== 'ai-inferred' || entry.confidence >= ENFORCE_CONFIDENCE) continue;
    if (!catalog.has(entry.zone) || effective.has(entry.zone) || seen.has(entry.zone)) continue;
    seen.add(entry.zone);
    result.push({ zone: entry.zone, confidence: entry.confidence });
  }
  return result;
}

function orderOf(ix: PickupIndex): string[] {
  const { nodes, lk } = ix;
  const dependents = new Map<string, Set<string>>();
  const indegree = new Map<string, number>([...nodes.keys()].map((id) => [id, 0]));
  const addEdge = (from: string, to: string) => {
    if (from === to || !nodes.has(to) || !isUnsatisfied(ix, from)) return;
    let set = dependents.get(from);
    if (!set) dependents.set(from, (set = new Set()));
    if (set.has(to)) return;
    set.add(to);
    indegree.set(to, (indegree.get(to) ?? 0) + 1);
  };
  for (const [to, froms] of ix.directBlockers) {
    for (const from of froms) {
      addEdge(from, to);
      for (const member of ix.members.get(to) ?? []) addEdge(from, member);
    }
  }

  const own = (id: string): Key => {
    const node = nodes.get(id)!;
    return [normalizeGate(node.gate) === 'promote' ? 0 : 1, node.rank];
  };
  const eff = new Map<string, Key>();
  const onStack = new Set<string>();
  const effective = (id: string): Key => {
    const done = eff.get(id);
    if (done) return done;
    if (onStack.has(id)) return own(id);
    onStack.add(id);
    let key = own(id);
    for (const dependent of dependents.get(id) ?? []) {
      if (closedOf(lk, dependent)) continue;
      const state = stateOf(ix, nodes.get(dependent)!);
      if (state.parked || state.vetoed) continue;
      const candidate = effective(dependent);
      if (compareKeys(candidate, key) < 0) key = candidate;
    }
    onStack.delete(id);
    eff.set(id, key);
    return key;
  };
  const compare = (a: string, b: string) => compareKeys(effective(a), effective(b)) || compareKeys(own(a), own(b)) || compareIssueIds(a, b);

  const order: string[] = [];
  const remaining = new Set(nodes.keys());
  const ready = [...remaining].filter((id) => indegree.get(id) === 0);
  while (remaining.size > 0) {
    if (ready.length === 0) {
      order.push(...[...remaining].sort(compare));
      break;
    }
    ready.sort(compare);
    const next = ready.shift()!;
    remaining.delete(next);
    order.push(next);
    for (const dependent of dependents.get(next) ?? []) {
      const left = (indegree.get(dependent) ?? 0) - 1;
      indegree.set(dependent, left);
      if (left === 0 && remaining.has(dependent)) ready.push(dependent);
    }
  }
  return order;
}

/** M-6: blockers before dependents; among placeable issues, smallest effective key first. Never stored. */
export function pickupOrder(doc: PickupDoc, lk: ClassifyLookups): string[] {
  return orderOf(buildIndex(doc, lk));
}

function holdersOf(ix: PickupIndex, order: readonly string[]): Map<string, string> {
  const held = new Map<string, string>();
  for (const id of order) {
    if (!isInFlightForPickup(id, ix.lk)) continue;
    for (const { zone } of zonesOf(ix, ix.nodes.get(id)!)) if (!held.has(zone)) held.set(zone, id);
  }
  return held;
}

/** M-5: zone -> the first in-flight (work started, not landed) node in pickup order that holds it. */
export function zoneHolders(doc: PickupDoc, lk: ClassifyLookups): Map<string, string> {
  const ix = buildIndex(doc, lk);
  return holdersOf(ix, orderOf(ix));
}

/** Why a candidate is not startable (D-6). */
export type WaitReason =
  | { kind: 'blocked-by'; blockers: string[]; stalled?: Array<{ issue: string; state: 'parked' | 'vetoed' }> }
  | { kind: 'zone-busy'; zone: string; zoneTitle: string; holder: string }
  | { kind: 'no-slot' };

/** D-7: a book item that is not a node has no rank or size. */
export interface StartCandidate {
  issue: string;
  rank: number | null;
  size: NodeSize | null;
  state: PipelineState;
  source: 'book' | 'backlog';
}

export interface StartSelection {
  start: StartCandidate[];
  waiting: Array<{ issue: string; reason: WaitReason }>;
}

export interface SelectStartableInput {
  doc: PickupDoc;
  lk: ClassifyLookups;
  slots: number;
  autoPickupBacklog?: boolean;
  activeBookMembership?: ReadonlySet<string>;
  /** The active book's startable-shaped items (D-8) and its lane/prereq rule. */
  book?: { items: readonly string[]; allows: (issue: string, startedThisRound: readonly string[]) => boolean };
}

export type PickupVerdict =
  | { kind: 'in-flight' | 'vetoed' | 'parked' | 'objection' | 'epic' | 'not-ready' | 'needs-plan' | 'needs-release' | 'book-held' | 'startable' }
  | { kind: 'waiting'; reason: WaitReason };

/** A stand-in node for an issue the sequence does not hold (D-7). */
function looseNode(issue: string): SequenceNode {
  return { issue, gate: 'auto' } as SequenceNode;
}

/** Auto-pickable nodes in pickup order, judged with the work-started meaning of in flight (M-5a). */
function backlogQueue(
  ix: PickupIndex,
  order: readonly string[],
  autoPickupBacklog: boolean,
  activeBookMembership: ReadonlySet<string>,
): ForecastNode[] {
  const queue: ForecastNode[] = [];
  for (const id of order) {
    const node = ix.nodes.get(id)!;
    const state = pickupState(node, ix.lk);
    if (isAutoPickable(state, autoPickupBacklog, activeBookMembership.has(id.toUpperCase()))) {
      queue.push({ issue: id, rank: node.rank, size: node.size, state });
    }
  }
  return queue;
}

function blockedReason(report: BlockerReport): WaitReason | null {
  if (report.blockers.length === 0) return null;
  return { kind: 'blocked-by', blockers: report.blockers, ...(report.stalled.length > 0 ? { stalled: report.stalled } : {}) };
}

function zoneTitle(ix: PickupIndex, zone: string): string {
  return ix.doc.zones.find((entry) => entry.id === zone)?.title ?? zone;
}

/** M-7: what may start now, and why the rest waits. */
export function selectStartable(input: SelectStartableInput): StartSelection {
  const ix = buildIndex(input.doc, input.lk);
  const order = orderOf(ix);
  const held = holdersOf(ix, order);
  const candidates: Array<{ issue: string; source: 'book' | 'backlog' }> = [];
  const seen = new Set<string>();
  for (const issue of input.book?.items ?? []) {
    if (seen.has(issue)) continue;
    seen.add(issue);
    candidates.push({ issue, source: 'book' });
  }
  for (const item of backlogQueue(ix, order, input.autoPickupBacklog ?? false, input.activeBookMembership ?? new Set())) {
    if (seen.has(item.issue)) continue;
    seen.add(item.issue);
    candidates.push({ issue: item.issue, source: 'backlog' });
  }

  const selection: StartSelection = { start: [], waiting: [] };
  for (const { issue, source } of candidates) {
    if (source === 'book' && !input.book!.allows(issue, selection.start.map((entry) => entry.issue))) continue;
    const node = ix.nodes.get(issue);
    const blocked = node ? blockedReason(blockersOf(ix, issue)) : null;
    if (blocked) {
      selection.waiting.push({ issue, reason: blocked });
      continue;
    }
    const zones = node ? zonesOf(ix, node) : [];
    const busy = zones.find(({ zone }) => held.has(zone) && held.get(zone) !== issue);
    if (busy) {
      const holder = held.get(busy.zone)!;
      selection.waiting.push({ issue, reason: { kind: 'zone-busy', zone: busy.zone, zoneTitle: zoneTitle(ix, busy.zone), holder } });
      continue;
    }
    if (selection.start.length >= input.slots) {
      selection.waiting.push({ issue, reason: { kind: 'no-slot' } });
      continue;
    }
    selection.start.push({
      issue,
      rank: node?.rank ?? null,
      size: node?.size ?? null,
      state: node ? pickupState(node, input.lk) : classifyIssue(looseNode(issue), input.lk),
      source,
    });
    for (const { zone } of zones) held.set(zone, issue);
  }
  return selection;
}

/** D-4: the one verdict for `issue`, first match wins. */
export function explainPickup(issue: string, input: SelectStartableInput, selection: StartSelection): PickupVerdict {
  const node = input.doc.nodes.find((entry) => entry.issue === issue) ?? looseNode(issue);
  const state = pickupState(node, input.lk);
  if (state.inPipeline) return { kind: 'in-flight' };
  if (state.vetoed) return { kind: 'vetoed' };
  if (state.parked) return { kind: 'parked' };
  if (state.objection) return { kind: 'objection' };
  if (state.epic) return { kind: 'epic' };
  if (selection.start.some((entry) => entry.issue === issue)) return { kind: 'startable' };
  const waiting = selection.waiting.find((entry) => entry.issue === issue);
  if (waiting) return { kind: 'waiting', reason: waiting.reason };
  if (input.book?.items.includes(issue)) return { kind: 'book-held' };
  if (!state.ready) return { kind: 'not-ready' };
  if (!state.planned) return { kind: 'needs-plan' };
  const member = input.activeBookMembership?.has(issue.toUpperCase()) ?? false;
  if (!state.released && !input.autoPickupBacklog && !member) return { kind: 'needs-release' };
  return { kind: 'not-ready' };
}

/**
 * D-14: the wait reason of one issue judged alone, without slot competition.
 * The issue never blocks itself, so a manual start that left it work-started does not.
 */
export function pickupConstraint(issue: string, input: Pick<SelectStartableInput, 'doc' | 'lk'>): WaitReason | null {
  const ix = buildIndex(input.doc, input.lk);
  const node = ix.nodes.get(issue);
  if (!node) return null;
  const blocked = blockedReason(blockersOf(ix, issue));
  if (blocked) return blocked;
  const held = holdersOf(ix, orderOf(ix).filter((id) => id !== issue));
  const busy = zonesOf(ix, node).find(({ zone }) => held.has(zone));
  if (!busy) return null;
  return { kind: 'zone-busy', zone: busy.zone, zoneTitle: zoneTitle(ix, busy.zone), holder: held.get(busy.zone)! };
}

function listIssues(ids: readonly string[]): string {
  if (ids.length <= 1) return ids[0] ?? '';
  return `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}`;
}

/** D-5: the one sentence for a wait reason. The frontend's pickupStatus.ts repeats these words. */
export function describeWaitReason(reason: WaitReason): string {
  switch (reason.kind) {
    case 'blocked-by': {
      const stalled = (reason.stalled ?? []).map((entry) => `, and ${entry.issue} is ${entry.state}`).join('');
      return `Not startable yet: ${listIssues(reason.blockers)} must land first${stalled}.`;
    }
    case 'zone-busy':
      return `Not startable yet: ${reason.holder} is working in ${reason.zoneTitle}. It starts when ${reason.holder} lands.`;
    case 'no-slot':
      return 'Not startable yet: every agent slot is in use.';
  }
}
