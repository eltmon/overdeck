export type NodeSize = 'XS' | 'S' | 'M' | 'L' | 'XL';
export type NodeImportance = 'critical' | 'high' | 'medium' | 'low';
export type NodeCondition = 'ok' | 'needs-refinement' | 'stale';
export type NodeGate = 'auto' | 'ready' | 'blocked';
export type NodePlanning = 'skip' | 'auto' | 'interactive';
export type EdgeType = 'unblocks' | 'contains';
export type EdgeSource = 'github-ref' | 'operator' | 'ai-inferred';
export type PassMode = 'creation' | 'incremental' | 'review';
export type ZoneSource = 'operator' | 'ai-inferred';

export type SequenceZone = { id: string; title: string; paths: string[]; source: ZoneSource };
export type ZoneMembership = { zone: string; source: ZoneSource; confidence: number; excluded?: boolean };

export const SEQUENCE_VERSION = 2;
/** An AI-inferred dependency or zone entry controls pickup at or above this confidence. */
export const ENFORCE_CONFIDENCE = 0.7;
/** A conflict-zone catalog id: lowercase kebab-case letters and digits. */
export const ZONE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type SequenceNode = {
  issue: string;
  rank: number;
  size: NodeSize;
  importance: NodeImportance;
  score: number;
  condition: NodeCondition;
  dependsOn: string[];
  zones: ZoneMembership[];
  why: string;
  rationale?: string;
  gate: NodeGate;
  planning: NodePlanning;
  /**
   * True when this issue is an epic (a container of child issues), not directly
   * workable. Epics are excluded from the auto-pickable queue; their children
   * carry the work. Membership is expressed via `contains` edges (epic → child).
   */
  isEpic?: boolean;
};

export type SequenceEdge = {
  from: string;
  to: string;
  type: EdgeType;
  source: EdgeSource;
  confidence: number;
  /** Operator-only: the operator rejected this dependency. Valid only with source 'operator'. */
  dismissed?: boolean;
};

export type SequenceDoc = {
  version: number;
  project: string;
  generatedAt: string;
  model: string;
  pass: PassMode;
  lastReviewPass?: string;
  openCount: number;
  zones: SequenceZone[];
  nodes: SequenceNode[];
  edges: SequenceEdge[];
};

export type SequenceParseError = { ok: false; error: string };
export type SequenceParseResult = { ok: true; doc: SequenceDoc } | SequenceParseError;

/** An `unblocks` edge that is not dismissed, and is operator/github-ref sourced or at/above ENFORCE_CONFIDENCE. */
export function isEnforcedEdge(e: SequenceEdge): boolean {
  if (e.type !== 'unblocks' || e.dismissed) return false;
  return e.source !== 'ai-inferred' || e.confidence >= ENFORCE_CONFIDENCE;
}

/** PAN-9 before PAN-10; different prefixes sort by prefix. */
export function compareIssueIds(a: string, b: string): number {
  const split = (id: string): [string, number] => {
    const m = /^(.*?)-?(\d+)$/.exec(id);
    return m ? [m[1]!, Number(m[2])] : [id, 0];
  };
  const [ap, an] = split(a);
  const [bp, bn] = split(b);
  return ap.localeCompare(bp) || an - bn || a.localeCompare(b);
}

/** The dependsOn mirror: each node's enforced blockers that are themselves nodes. */
export function withDependsOnMirror(nodes: readonly SequenceNode[], edges: readonly SequenceEdge[]): SequenceNode[] {
  const ids = new Set(nodes.map((n) => n.issue));
  const blockers = new Map<string, Set<string>>();
  for (const e of edges) {
    if (!isEnforcedEdge(e) || !ids.has(e.from)) continue;
    let set = blockers.get(e.to);
    if (!set) blockers.set(e.to, (set = new Set()));
    set.add(e.from);
  }
  return nodes.map((n) => ({ ...n, dependsOn: [...(blockers.get(n.issue) ?? [])].sort(compareIssueIds) }));
}

const NODE_SIZES = new Set<string>(['XS', 'S', 'M', 'L', 'XL']);
const NODE_IMPORTANCES = new Set<string>(['critical', 'high', 'medium', 'low']);
const NODE_CONDITIONS = new Set<string>(['ok', 'needs-refinement', 'stale']);
const NODE_GATES = new Set<string>(['auto', 'ready', 'blocked']);
const NODE_PLANNINGS = new Set<string>(['skip', 'auto', 'interactive']);
const EDGE_TYPES = new Set<string>(['unblocks', 'contains']);
const EDGE_SOURCES = new Set<string>(['github-ref', 'operator', 'ai-inferred']);
const PASS_MODES = new Set<string>(['creation', 'incremental', 'review']);
const ZONE_SOURCES = new Set<string>(['operator', 'ai-inferred']);

function err(msg: string): SequenceParseError {
  return { ok: false, error: msg };
}

function validateZoneMembership(z: Record<string, unknown>, i: number, j: number): { ok: true; membership: ZoneMembership } | SequenceParseError {
  const prefix = `nodes[${i}].zones[${j}]`;
  if (typeof z !== 'object' || z === null) return err(`${prefix} must be an object`);
  if (typeof z.zone !== 'string' || !z.zone) return err(`${prefix}.zone missing`);
  if (typeof z.source !== 'string' || !ZONE_SOURCES.has(z.source)) return err(`${prefix}.source invalid: ${z.source}`);
  if (typeof z.confidence !== 'number' || z.confidence < 0 || z.confidence > 1) return err(`${prefix}.confidence must be 0-1: ${z.confidence}`);
  if (z.excluded !== undefined) {
    if (typeof z.excluded !== 'boolean') return err(`${prefix}.excluded must be boolean`);
    if (z.excluded && z.source !== 'operator') return err(`${prefix}.excluded requires source operator`);
  }
  return {
    ok: true,
    membership: {
      zone: z.zone,
      source: z.source as ZoneSource,
      confidence: z.confidence,
      excluded: z.excluded === true ? true : undefined,
    },
  };
}

function validateNode(n: Record<string, unknown>, i: number, isV1: boolean): { ok: true; node: SequenceNode } | SequenceParseError {
  if (typeof n.issue !== 'string' || !n.issue) return err(`nodes[${i}].issue missing`);
  if (typeof n.rank !== 'number') return err(`nodes[${i}].rank missing`);
  if (typeof n.size !== 'string' || !NODE_SIZES.has(n.size)) return err(`nodes[${i}].size invalid: ${n.size}`);
  if (typeof n.importance !== 'string' || !NODE_IMPORTANCES.has(n.importance)) return err(`nodes[${i}].importance invalid: ${n.importance}`);
  if (typeof n.score !== 'number' || n.score < 0 || n.score > 100) return err(`nodes[${i}].score must be 0-100: ${n.score}`);
  if (typeof n.condition !== 'string' || !NODE_CONDITIONS.has(n.condition)) return err(`nodes[${i}].condition invalid: ${n.condition}`);
  // Version 1 requires dependsOn; version 2 ignores it (the write door derives it from
  // edges, D-6) but still validates its shape when present, since an older build may
  // still read it.
  if (isV1) {
    if (!Array.isArray(n.dependsOn) || !n.dependsOn.every((d) => typeof d === 'string')) return err(`nodes[${i}].dependsOn must be string[]`);
  } else if (n.dependsOn !== undefined && (!Array.isArray(n.dependsOn) || !n.dependsOn.every((d) => typeof d === 'string'))) {
    return err(`nodes[${i}].dependsOn must be string[]`);
  }
  const zonesInput = n.zones === undefined ? [] : n.zones;
  if (!Array.isArray(zonesInput)) return err(`nodes[${i}].zones must be an array`);
  const zones: ZoneMembership[] = [];
  for (let j = 0; j < zonesInput.length; j++) {
    const result = validateZoneMembership(zonesInput[j] as Record<string, unknown>, i, j);
    if (!result.ok) return result;
    zones.push(result.membership);
  }
  if (typeof n.why !== 'string') return err(`nodes[${i}].why missing`);
  if (n.why.length > 140) return err(`nodes[${i}].why exceeds 140 chars`);
  if (typeof n.gate !== 'string' || !NODE_GATES.has(n.gate)) return err(`nodes[${i}].gate invalid: ${n.gate}`);
  if (typeof n.planning !== 'string' || !NODE_PLANNINGS.has(n.planning)) return err(`nodes[${i}].planning invalid: ${n.planning}`);
  if (n.rationale !== undefined && typeof n.rationale !== 'string') return err(`nodes[${i}].rationale must be string`);
  if (n.isEpic !== undefined && typeof n.isEpic !== 'boolean') return err(`nodes[${i}].isEpic must be boolean`);
  return {
    ok: true,
    node: {
      issue: n.issue,
      rank: n.rank,
      size: n.size as NodeSize,
      importance: n.importance as NodeImportance,
      score: n.score,
      condition: n.condition as NodeCondition,
      dependsOn: Array.isArray(n.dependsOn) ? (n.dependsOn as string[]) : [],
      zones,
      why: n.why,
      rationale: n.rationale as string | undefined,
      gate: n.gate as NodeGate,
      planning: n.planning as NodePlanning,
      isEpic: typeof n.isEpic === 'boolean' ? n.isEpic : undefined,
    },
  };
}

function validateEdge(e: Record<string, unknown>, i: number): { ok: true; edge: SequenceEdge } | SequenceParseError {
  if (typeof e.from !== 'string') return err(`edges[${i}].from missing`);
  if (typeof e.to !== 'string') return err(`edges[${i}].to missing`);
  if (typeof e.type !== 'string' || !EDGE_TYPES.has(e.type)) return err(`edges[${i}].type invalid: ${e.type}`);
  if (typeof e.source !== 'string' || !EDGE_SOURCES.has(e.source)) return err(`edges[${i}].source invalid: ${e.source}`);
  if (typeof e.confidence !== 'number' || e.confidence < 0 || e.confidence > 1) return err(`edges[${i}].confidence must be 0-1: ${e.confidence}`);
  if (e.dismissed !== undefined) {
    if (typeof e.dismissed !== 'boolean') return err(`edges[${i}].dismissed must be boolean`);
    if (e.dismissed && e.source !== 'operator') return err(`edges[${i}].dismissed requires source operator`);
  }
  return {
    ok: true,
    edge: {
      from: e.from,
      to: e.to,
      type: e.type as EdgeType,
      source: e.source as EdgeSource,
      confidence: e.confidence,
      dismissed: e.dismissed === true ? true : undefined,
    },
  };
}

function validateZone(z: Record<string, unknown>, i: number, seenIds: ReadonlySet<string>): { ok: true; zone: SequenceZone } | SequenceParseError {
  if (typeof z !== 'object' || z === null) return err(`zones[${i}] must be an object`);
  if (typeof z.id !== 'string' || !ZONE_ID_RE.test(z.id)) return err(`zones[${i}].id invalid: ${z.id}`);
  if (seenIds.has(z.id)) return err(`zones[${i}].id duplicate: ${z.id}`);
  if (typeof z.title !== 'string' || !z.title) return err(`zones[${i}].title missing`);
  if (!Array.isArray(z.paths) || z.paths.length === 0 || !z.paths.every((p) => typeof p === 'string' && p)) {
    return err(`zones[${i}].paths must be a non-empty string[]`);
  }
  if (typeof z.source !== 'string' || !ZONE_SOURCES.has(z.source)) return err(`zones[${i}].source invalid: ${z.source}`);
  return { ok: true, zone: { id: z.id, title: z.title, paths: z.paths as string[], source: z.source as ZoneSource } };
}

export function parseSequenceJson(value: unknown): SequenceParseResult {
  if (typeof value !== 'object' || value === null) return err('value must be an object');
  const v = value as Record<string, unknown>;

  if (typeof v.version !== 'number') return err('version missing');
  const isV1 = v.version < 2;
  if (typeof v.project !== 'string') return err('project missing');
  if (typeof v.generatedAt !== 'string') return err('generatedAt missing');
  if (typeof v.model !== 'string') return err('model missing');
  if (typeof v.pass !== 'string' || !PASS_MODES.has(v.pass)) return err(`pass invalid: ${v.pass}`);
  if (typeof v.openCount !== 'number') return err('openCount missing');
  if (!Array.isArray(v.nodes)) return err('nodes must be an array');
  if (!Array.isArray(v.edges)) return err('edges must be an array');

  // Missing zones (document or node) becomes [], at any version: an older build
  // that rewrites a version 2 file drops them (NFR-1).
  const zonesInput = v.zones === undefined ? [] : v.zones;
  if (!Array.isArray(zonesInput)) return err('zones must be an array');

  const zones: SequenceZone[] = [];
  const zoneIds = new Set<string>();
  for (let i = 0; i < zonesInput.length; i++) {
    const result = validateZone(zonesInput[i] as Record<string, unknown>, i, zoneIds);
    if (!result.ok) return result;
    zoneIds.add(result.zone.id);
    zones.push(result.zone);
  }

  const nodes: SequenceNode[] = [];
  for (let i = 0; i < v.nodes.length; i++) {
    const result = validateNode(v.nodes[i] as Record<string, unknown>, i, isV1);
    if (!result.ok) return result;
    nodes.push(result.node);
  }

  // D-4: drop informs edges at any version, before validateEdge, keeping the
  // original array index for any remaining edge's error message.
  const edges: SequenceEdge[] = [];
  for (let i = 0; i < v.edges.length; i++) {
    const rawEdge = v.edges[i] as Record<string, unknown>;
    if (rawEdge && rawEdge.type === 'informs') continue;
    const result = validateEdge(rawEdge, i);
    if (!result.ok) return result;
    edges.push(result.edge);
  }

  if (isV1) {
    // Version 1 upgrade: each dependsOn pair without a matching unblocks edge
    // becomes an ai-inferred one.
    const hasUnblocks = new Set(edges.filter((e) => e.type === 'unblocks').map((e) => `${e.from}\u0000${e.to}`));
    for (const n of nodes) {
      for (const d of n.dependsOn) {
        const key = `${d}\u0000${n.issue}`;
        if (!hasUnblocks.has(key)) {
          edges.push({ from: d, to: n.issue, type: 'unblocks', source: 'ai-inferred', confidence: 0.7 });
          hasUnblocks.add(key);
        }
      }
    }
  }

  return {
    ok: true,
    doc: {
      version: SEQUENCE_VERSION,
      project: v.project,
      generatedAt: v.generatedAt,
      model: v.model,
      pass: v.pass as PassMode,
      lastReviewPass: typeof v.lastReviewPass === 'string' ? v.lastReviewPass : undefined,
      openCount: v.openCount,
      zones,
      nodes: withDependsOnMirror(nodes, edges),
      edges,
    },
  };
}
