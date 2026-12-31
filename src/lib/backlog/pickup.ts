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
 *  - parked     — deferred pending human design/discussion (`parked` label; legacy `needs-design`/`needs-discussion`; a line in `.pan/parked.md`).
 *  - vetoed     — absolute NO; overrides even a pipeline-unblock (`vetoed` label OR pickup-gate `vetoed`).
 *  - blocks-main — must land to green main (`blocks-main` label).
 *  - pickup gate — operator override stored in sequence.md: `auto` | `promote` | `vetoed`.
 */
import { blockerClauses, type BlockerLanding } from '../orders/blocker-landing.js';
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

/** The label half of "is this issue parked?"; the file half is `parked-list.ts` (PAN-7962). */
export function hasParkedLabel(labels: readonly string[]): boolean {
  const parking: readonly string[] = [PARKED_LABEL, ...LEGACY_PARKED_LABELS];
  return labels.some((label) => parking.includes(label.toLowerCase()));
}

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
  /** PAN-7962: the project's `.pan/parked.md` parks the issue. Default: false. */
  isParkedListed?: (issueId: string) => boolean;
  /** True when the issue has a finalized xBRIEF with implementation tasks. */
  isPlanned: (issueId: string) => boolean;
  /** True when the issue has active work/review/test. */
  isInPipeline: (issueId: string) => boolean;
  /** PAN-6395: tracker says closed. Default: false. */
  isClosed?: (issueId: string) => boolean;
  /** PAN-6395 D-2: PR merged or issue closed. Default: isClosed. */
  hasLanded?: (issueId: string) => boolean;
  /** PAN-8314: whether a blocker that is merged releases its dependents. Default, and null: only its close does. */
  landingOf?: (issueId: string) => BlockerLanding | null;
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
    parked: hasParkedLabel(labels) || lk.isParkedListed?.(node.issue) === true,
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

export interface ForecastNode {
  issue: string;
  rank: number;
  size: string;
  state: PipelineState;
  /** PAN-6395: why this issue sits later than its rank alone would put it. */
  waitReason?: WaitReason;
}

/** The auto-pickable queue, in pickup order (PAN-6395 M-6; with no edges: promoted first, then rank). */
export function pickableQueue(
  doc: PickupDoc,
  lk: ClassifyLookups,
  autoPickupBacklog = false,
  activeBookMembership: ReadonlySet<string> = new Set(),
): ForecastNode[] {
  const ix = buildIndex(doc, lk);
  return backlogQueue(ix, orderOf(ix), autoPickupBacklog, activeBookMembership);
}

function inFlightNodes(ix: PickupIndex): Set<string> {
  return new Set([...ix.nodes.keys()].filter((id) => isInFlightForPickup(id, ix.lk)));
}

/** The forecast assumes that work in flight lands first, and so does a merged issue that only waits for main (PAN-8314). */
function landsFirst(ix: PickupIndex, inFlight: ReadonlySet<string>, blocker: string): boolean {
  return inFlight.has(blocker) || (ix.lk.landingOf?.(blocker)?.state.startsWith('main-') ?? false);
}

/**
 * Batch the pickup queue into waves of up to `n` (PAN-6395 FR-13): a wave never
 * holds an issue with an unplaced blocker, nor two zone-mates, and wave 1 never
 * holds a zone an in-flight issue holds. In-flight issues are assumed to land
 * before wave 2.
 */
export function computeWaves(
  doc: PickupDoc,
  lk: ClassifyLookups,
  n: number,
  autoPickupBacklog = false,
  activeBookMembership: ReadonlySet<string> = new Set(),
): ForecastNode[][] {
  const ix = buildIndex(doc, lk);
  const order = orderOf(ix);
  const queue = backlogQueue(ix, order, autoPickupBacklog, activeBookMembership);
  const inFlight = inFlightNodes(ix);
  const holders = holdersOf(ix, order);
  const size = Math.max(1, n);
  const placed = new Set<string>();
  const first = new Map<string, WaitReason>();
  const waves: ForecastNode[][] = [];
  for (let k = 1; ; k++) {
    const wave: ForecastNode[] = [];
    const waveZones = new Map<string, string>();
    for (const item of queue) {
      if (placed.has(item.issue)) continue;
      const blockers = blockersOf(ix, item.issue).blockers
        .filter((blocker) => !placed.has(blocker) && !(k > 1 && landsFirst(ix, inFlight, blocker)));
      if (blockers.length > 0) {
        if (!first.has(item.issue)) first.set(item.issue, blockedBy(ix, blockers));
        continue;
      }
      const zones = zonesOf(ix, ix.nodes.get(item.issue)!);
      const holderOf = (zone: string) => (k === 1 ? holders.get(zone) : undefined) ?? waveZones.get(zone);
      const busy = zones.find(({ zone }) => holderOf(zone) !== undefined);
      if (busy) {
        if (!first.has(item.issue)) {
          first.set(item.issue, { kind: 'zone-busy', zone: busy.zone, zoneTitle: zoneTitle(ix, busy.zone), holder: holderOf(busy.zone)! });
        }
        continue;
      }
      if (wave.length === size) continue;
      const reason = first.get(item.issue);
      wave.push(reason ? { ...item, waitReason: reason } : item);
      for (const { zone } of zones) waveZones.set(zone, item.issue);
    }
    // Wave 1 can be empty while in-flight issues hold every candidate back; they
    // are assumed to land before wave 2, so only an empty later wave ends the walk.
    if (wave.length === 0) {
      if (k > 1) break;
      continue;
    }
    for (const item of wave) placed.add(item.issue);
    waves.push(wave);
  }
  return waves;
}

export interface LaneBlock extends ForecastNode {
  lane: number;
  start: number;
  end: number;
}

/**
 * Greedy list-schedule of the pickup queue across `n` lanes (block width = effort).
 * PAN-6395: a block starts at or after its blockers' and earlier zone-mates' ends;
 * in-flight issues end at 0. An issue whose blocker is never placed is left out.
 */
export function computeLanes(
  doc: PickupDoc,
  lk: ClassifyLookups,
  n: number,
  autoPickupBacklog = false,
  activeBookMembership: ReadonlySet<string> = new Set(),
): { blocks: LaneBlock[]; makespan: number } {
  const ix = buildIndex(doc, lk);
  const order = orderOf(ix);
  const inFlight = inFlightNodes(ix);
  const lanes = Math.max(1, n);
  const free = new Array<number>(lanes).fill(0);
  const blocks: LaneBlock[] = [];
  const endOf = new Map<string, number>();
  const zoneEnds = new Map<string, { end: number; issue: string }>();
  for (const [zone, issue] of holdersOf(ix, order)) zoneEnds.set(zone, { end: 0, issue });
  for (const item of backlogQueue(ix, order, autoPickupBacklog, activeBookMembership)) {
    const blockers = blockersOf(ix, item.issue).blockers;
    if (blockers.some((blocker) => !endOf.has(blocker) && !landsFirst(ix, inFlight, blocker))) continue;
    const depEnd = Math.max(0, ...blockers.map((blocker) => endOf.get(blocker) ?? 0));
    const zones = zonesOf(ix, ix.nodes.get(item.issue)!);
    let zoneEnd = 0;
    let zoneSetter: { zone: string; issue: string } | null = null;
    for (const { zone } of zones) {
      const entry = zoneEnds.get(zone);
      if (entry && entry.end > zoneEnd) {
        zoneEnd = entry.end;
        zoneSetter = { zone, issue: entry.issue };
      }
    }
    let li = 0;
    for (let i = 1; i < lanes; i++) if (free[i]! < free[li]!) li = i;
    const start = Math.max(free[li]!, depEnd, zoneEnd);
    let waitReason: WaitReason | undefined;
    if (start > free[li]!) {
      waitReason = depEnd >= zoneEnd || !zoneSetter
        ? blockedBy(ix, blockers.filter((blocker) => (endOf.get(blocker) ?? 0) === depEnd))
        : { kind: 'zone-busy', zone: zoneSetter.zone, zoneTitle: zoneTitle(ix, zoneSetter.zone), holder: zoneSetter.issue };
    }
    const end = start + effortOf(item.size);
    free[li] = end;
    endOf.set(item.issue, end);
    for (const { zone } of zones) {
      if ((zoneEnds.get(zone)?.end ?? -1) < end) zoneEnds.set(zone, { end, issue: item.issue });
    }
    blocks.push({ ...item, ...(waitReason ? { waitReason } : {}), lane: li, start, end });
  }
  return { blocks, makespan: Math.max(0, ...free) };
}

/**
 * Run cohort (FR-9): the work a Run commits to draining = every node in flight
 * (for pickup) now ∪ the issues of the first two waves of `computeWaves`.
 * Returns the issue ids; the Run completes when all of them reach a terminal state.
 */
export function computeCohort(
  doc: PickupDoc,
  lk: ClassifyLookups,
  n: number,
  autoPickupBacklog = false,
  activeBookMembership: ReadonlySet<string> = new Set(),
): string[] {
  const ids = new Set<string>();
  for (const node of doc.nodes) {
    if (isInFlightForPickup(node.issue, lk)) ids.add(node.issue);
  }
  for (const wave of computeWaves(doc, lk, n, autoPickupBacklog, activeBookMembership).slice(0, 2)) {
    for (const item of wave) ids.add(item.issue);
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
    // PAN-6395 M-5a: pickable and needs-release judge in-flight as "work started", as the waves do.
    const p = pickupState(node, lk);
    if (s.inPipeline) stats.inFlight++;
    if (s.ready) stats.ready++;
    if (s.planned) stats.planned++;
    if (s.released) stats.released++;
    if (s.objection) stats.objection++;
    if (s.parked) stats.parked++;
    if (s.vetoed) stats.vetoed++;
    if (s.blocksMain) stats.blocksMain++;
    const activeBookMember = activeBookMembership.has(node.issue.toUpperCase());
    if (isAutoPickable(p, autoPickupBacklog, activeBookMember)) stats.pickable++;
    // "needs planning" = wants to run (ready, not parked/vetoed/objected/in-flight) but no spec yet
    if (s.ready && !s.planned && !s.parked && !s.vetoed && !s.objection && !s.inPipeline) stats.needsPlanning++;
    // "needs release" = planned + ready but the operator hasn't released it yet (PAN-2059)
    if (p.ready && p.planned && !p.released && !activeBookMember && !p.parked && !p.vetoed && !p.objection && !p.inPipeline) stats.needsRelease++;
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

/** A blocker is unsatisfied when it is a node that is neither closed nor merged with a green main (PAN-8314). */
function isUnsatisfied(ix: PickupIndex, blocker: string): boolean {
  return ix.nodes.has(blocker) && !closedOf(ix.lk, blocker) && ix.lk.landingOf?.(blocker)?.state !== 'landed';
}

/** Every enforced blocker of `issue` and of the epics around it, satisfied or not. */
function rawBlockersOf(ix: PickupIndex, issue: string): Set<string> {
  const raw = new Set<string>();
  for (const target of [issue, ...(ix.ancestors.get(issue) ?? [])]) {
    for (const from of ix.directBlockers.get(target) ?? []) raw.add(from);
  }
  raw.delete(issue);
  return raw;
}

function blockersOf(ix: PickupIndex, issue: string): BlockerReport {
  const blockers = [...rawBlockersOf(ix, issue)].filter((blocker) => isUnsatisfied(ix, blocker)).sort(compareIssueIds);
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
    // Nodes built before schema v2 (and loose book items) carry no zones array.
    const entries = node.zones ?? [];
    const scope = ix.lk.planFilesScope?.(node.issue) ?? null;
    if (scope) {
      for (const zone of ix.doc.zones) if (scopesOverlap(zone.paths, scope.paths)) add(zone.id, 'plan');
    }
    if (!scope?.complete) {
      for (const entry of entries) {
        if (entry.source === 'ai-inferred' && entry.confidence >= ENFORCE_CONFIDENCE) add(entry.zone, 'ai-inferred');
      }
    }
    for (const entry of entries) if (entry.source === 'operator' && !entry.excluded) add(entry.zone, 'operator');
    for (const entry of entries) if (entry.source === 'operator' && entry.excluded) found.delete(entry.zone);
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
  return suggestedOf(buildIndex(doc, lk), node);
}

function suggestedOf(ix: PickupIndex, node: SequenceNode): Array<{ zone: string; confidence: number }> {
  const catalog = new Set(ix.doc.zones.map((zone) => zone.id));
  const effective = new Set(zonesOf(ix, node).map((entry) => entry.zone));
  const seen = new Set<string>();
  const result: Array<{ zone: string; confidence: number }> = [];
  for (const entry of node.zones ?? []) {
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
  const ready = [...remaining].filter((id) => indegree.get(id) === 0).sort(compare);
  // `ready` stays sorted: a re-sort per placed issue took most of the time on an 800-issue backlog.
  const insertReady = (id: string) => {
    let low = 0;
    let high = ready.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (compare(ready[mid]!, id) <= 0) low = mid + 1;
      else high = mid;
    }
    ready.splice(low, 0, id);
  };
  while (remaining.size > 0) {
    if (ready.length === 0) {
      order.push(...[...remaining].sort(compare));
      break;
    }
    const next = ready.shift()!;
    remaining.delete(next);
    order.push(next);
    for (const dependent of dependents.get(next) ?? []) {
      const left = (indegree.get(dependent) ?? 0) - 1;
      indegree.set(dependent, left);
      if (left === 0 && remaining.has(dependent)) insertReady(dependent);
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
  | { kind: 'blocked-by'; blockers: string[]; stalled?: BlockerReport['stalled']; landings?: Record<string, BlockerLanding> }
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

function blockedReason(ix: PickupIndex, report: BlockerReport): WaitReason | null {
  return report.blockers.length === 0 ? null : blockedBy(ix, report.blockers, report.stalled);
}

/** The landings of the listed blockers that have one. */
function landingsOf(ix: PickupIndex, blockers: readonly string[]): Record<string, BlockerLanding> {
  return Object.fromEntries(blockers.flatMap((blocker) => {
    const landing = ix.lk.landingOf?.(blocker);
    return landing ? [[blocker, landing] as const] : [];
  }));
}

function blockedBy(ix: PickupIndex, blockers: string[], stalled: BlockerReport['stalled'] = []): WaitReason {
  const landings = landingsOf(ix, blockers);
  return {
    kind: 'blocked-by', blockers, ...(stalled.length > 0 ? { stalled } : {}), ...(Object.keys(landings).length > 0 ? { landings } : {}),
  };
}

function zoneTitle(ix: PickupIndex, zone: string): string {
  return ix.doc.zones.find((entry) => entry.id === zone)?.title ?? zone;
}

/** M-7: what may start now, and why the rest waits. */
export function selectStartable(input: SelectStartableInput): StartSelection {
  const ix = buildIndex(input.doc, input.lk);
  return selectFrom(ix, orderOf(ix), input);
}

function selectFrom(ix: PickupIndex, order: readonly string[], input: SelectStartableInput): StartSelection {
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
    const blocked = node ? blockedReason(ix, blockersOf(ix, issue)) : null;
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
  return verdictOf(node, input, selectionIndex(input, selection));
}

interface SelectionIndex {
  start: ReadonlySet<string>;
  waiting: ReadonlyMap<string, WaitReason>;
  book: ReadonlySet<string>;
}

function selectionIndex(input: SelectStartableInput, selection: StartSelection): SelectionIndex {
  return {
    start: new Set(selection.start.map((entry) => entry.issue)),
    waiting: new Map(selection.waiting.map((entry) => [entry.issue, entry.reason])),
    book: new Set(input.book?.items ?? []),
  };
}

function verdictOf(node: SequenceNode, input: SelectStartableInput, sel: SelectionIndex): PickupVerdict {
  const issue = node.issue;
  const state = pickupState(node, input.lk);
  if (state.inPipeline) return { kind: 'in-flight' };
  if (state.vetoed) return { kind: 'vetoed' };
  if (state.parked) return { kind: 'parked' };
  if (state.objection) return { kind: 'objection' };
  if (state.epic) return { kind: 'epic' };
  if (sel.start.has(issue)) return { kind: 'startable' };
  const waiting = sel.waiting.get(issue);
  if (waiting) return { kind: 'waiting', reason: waiting };
  if (sel.book.has(issue)) return { kind: 'book-held' };
  if (!state.ready) return { kind: 'not-ready' };
  if (!state.planned) return { kind: 'needs-plan' };
  const member = input.activeBookMembership?.has(issue.toUpperCase()) ?? false;
  if (!state.released && !input.autoPickupBacklog && !member) return { kind: 'needs-release' };
  return { kind: 'not-ready' };
}

export interface NodePickupDetails {
  effectiveZones: EffectiveZone[];
  suggestedZones: Array<{ zone: string; confidence: number }>;
  verdict: PickupVerdict;
  /** PAN-6396: 1-based place in pickup order among the issues that are neither epics nor in flight; null for those. */
  place: number | null;
  /** PAN-6396: 1-based place among the issues only a free agent slot holds back; null when something else does. */
  line: number | null;
  /** PAN-6396: the dependency or zone wait, judged as if every issue had a slot, so it is never `no-slot`. */
  wait: WaitReason | null;
  /** PAN-6396: the active book's own lane or prereq rule holds it back, however many slots are free. */
  bookHeld: boolean;
  /** PAN-6396: waiting issues that nothing but a free slot would hold back once this issue lands. */
  frees: string[];
  /** PAN-6396: the open enforced blockers, an epic's included, also for an issue that is not pickable yet. */
  blockers: string[];
  /** PAN-8314: the landings of those blockers, for the ones that have one. */
  landings: Record<string, BlockerLanding>;
  /** PAN-8314: its blockers, satisfied or not, whose merge was taken back. An issue that started goes on. */
  takenBack: string[];
  /** PAN-6396: its effective zones that another issue holds or takes first. */
  heldZones: Array<{ zone: string; holder: string }>;
}

/**
 * PAN-6395, PAN-6396: zones, verdict, place, line, wait and what a landing
 * frees, for every node, from one index and one pickup order.
 */
export function nodePickupDetails(input: SelectStartableInput, selection: StartSelection): Map<string, NodePickupDetails> {
  const ix = buildIndex(input.doc, input.lk);
  const order = orderOf(ix);
  const sel = selectionIndex(input, selection);
  // Without slot competition: who is in line, and why each other candidate waits.
  const line = selectFrom(ix, order, { ...input, slots: Number.POSITIVE_INFINITY });
  const lineOf = new Map(line.start.map((entry, i) => [entry.issue, i + 1]));
  const waitOf = new Map(line.waiting.map((entry) => [entry.issue, entry.reason]));
  const placeOf = new Map(order
    .filter((id) => !stateOf(ix, ix.nodes.get(id)!).epic && !isInFlightForPickup(id, ix.lk))
    .map((id, i) => [id, i + 1]));
  // Who has each zone: the in-flight holder, else the first in line.
  const holders = holdersOf(ix, order);
  for (const { issue } of line.start) {
    const node = ix.nodes.get(issue);
    if (node) for (const { zone } of zonesOf(ix, node)) if (!holders.has(zone)) holders.set(zone, issue);
  }
  const freesOf = freedByLanding(ix, order, line, input.book?.items ?? []);
  return new Map(input.doc.nodes.map((node): [string, NodePickupDetails] => {
    const { blockers } = blockersOf(ix, node.issue);
    return [node.issue, {
      effectiveZones: zonesOf(ix, node),
      suggestedZones: suggestedOf(ix, node),
      verdict: verdictOf(node, input, sel),
      place: placeOf.get(node.issue) ?? null,
      line: lineOf.get(node.issue) ?? null,
      wait: waitOf.get(node.issue) ?? null,
      bookHeld: sel.book.has(node.issue) && !lineOf.has(node.issue) && !waitOf.has(node.issue),
      frees: freesOf.get(node.issue) ?? [],
      blockers,
      landings: landingsOf(ix, blockers),
      takenBack: [...rawBlockersOf(ix, node.issue)].filter((blocker) => ix.lk.landingOf?.(blocker)?.state === 'taken-back').sort(compareIssueIds),
      heldZones: zonesOf(ix, node).flatMap(({ zone }) => {
        const holder = holders.get(zone);
        return holder !== undefined && holder !== node.issue ? [{ zone, holder }] : [];
      }),
    }];
  }));
}

/**
 * For each issue something waits for: the waiting issues that are free to start
 * once it lands. It walks the candidates in their order again without that issue,
 * because an issue it frees can be ahead of one that is in line now. An issue
 * held by an order book's own rule is not counted.
 */
function freedByLanding(ix: PickupIndex, order: readonly string[], line: StartSelection, bookItems: readonly string[]): Map<string, string[]> {
  const waits = new Set(line.waiting.map((entry) => entry.issue));
  const rank = new Map([...new Set([...bookItems, ...order])].map((id, at) => [id, at]));
  const candidates = [...line.start, ...line.waiting].map((entry) => entry.issue).filter((id) => ix.nodes.has(id))
    .sort((a, b) => rank.get(a)! - rank.get(b)!)
    .map((issue) => ({ issue, blockers: blockersOf(ix, issue).blockers, zones: zonesOf(ix, ix.nodes.get(issue)!).map((entry) => entry.zone) }));
  const flying = [...inFlightNodes(ix)].map((issue) => ({ issue, zones: zonesOf(ix, ix.nodes.get(issue)!).map((entry) => entry.zone) }));
  const wanted = new Set(candidates.filter((entry) => waits.has(entry.issue)).flatMap((entry) => entry.zones));
  const causes = new Set([
    ...candidates.flatMap((entry) => (entry.blockers.length === 1 ? entry.blockers : [])),
    ...[...flying, ...candidates.filter((entry) => !waits.has(entry.issue))].filter((entry) => entry.zones.some((zone) => wanted.has(zone))).map((entry) => entry.issue),
  ]);
  const result = new Map<string, string[]>();
  for (const cause of causes) {
    const taken = new Set(flying.filter((entry) => entry.issue !== cause).flatMap((entry) => entry.zones));
    const freed: string[] = [];
    for (const entry of candidates) {
      if (entry.issue === cause || entry.blockers.some((blocker) => blocker !== cause) || entry.zones.some((zone) => taken.has(zone))) continue;
      entry.zones.forEach((zone) => taken.add(zone));
      if (waits.has(entry.issue)) freed.push(entry.issue);
    }
    if (freed.length > 0) result.set(cause, freed);
  }
  return result;
}

/**
 * D-14: the wait reason of one issue judged alone, without slot competition.
 * Waits apply to what starts next, never to work already started, so an issue
 * whose work started (a manual pan start, a re-dispatch) has none, and it never
 * blocks itself.
 */
export function pickupConstraint(issue: string, input: Pick<SelectStartableInput, 'doc' | 'lk'>): WaitReason | null {
  if (workStartedOf(input.lk, issue)) return null;
  const ix = buildIndex(input.doc, input.lk);
  const node = ix.nodes.get(issue);
  if (!node) return null;
  const blocked = blockedReason(ix, blockersOf(ix, issue));
  if (blocked) return blocked;
  const zones = zonesOf(ix, node);
  if (zones.length === 0) return null;
  const held = holdersOf(ix, orderOf(ix).filter((id) => id !== issue));
  const busy = zones.find(({ zone }) => held.has(zone));
  if (!busy) return null;
  return { kind: 'zone-busy', zone: busy.zone, zoneTitle: zoneTitle(ix, busy.zone), holder: held.get(busy.zone)! };
}

/** D-5: the one sentence for a wait reason. The frontend's pickupStatus.ts repeats these words. */
export function describeWaitReason(reason: WaitReason): string {
  switch (reason.kind) {
    case 'blocked-by': {
      const stalled = (reason.stalled ?? []).map((entry) => `, and ${entry.issue} is ${entry.state}`).join('');
      return `Not startable yet: ${blockerClauses(reason.blockers, reason.landings ?? {})}${stalled}.`;
    }
    case 'zone-busy':
      return `Not startable yet: ${reason.holder} is working in ${reason.zoneTitle}. It starts when ${reason.holder} lands.`;
    case 'no-slot':
      return 'Not startable yet: every agent slot is in use.';
  }
}
