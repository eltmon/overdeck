/**
 * PAN-6396: lookups over one `GET /api/backlog/sequence` answer, for the focus
 * map and the issue panel. The server decides what holds an issue back
 * (`blockers`, `wait`, `effectiveZones`); this only turns it around, so the
 * page can ask "who waits for this one?". Pure.
 */
import { compareIssueIds, isEnforcedEdge, type SequenceEdge } from '../../../../../../lib/backlog/types.js';
import type { SequenceNode, SequenceResponse } from '../sequence';

export interface Guess { issueId: string; confidence: number; /** The stored edge: `to` is the epic when the whole epic waits. */ from: string; to: string }
export interface Dependency { issueId: string; from: string; to: string; source: string; confidence: number; /** The epic whose edge this is, when it is not the issue's own. */ viaEpic: string | null }

export interface BacklogIndex {
  node: (issueId: string) => SequenceNode | undefined;
  /** Open issues that must land first, with the stored edge behind each. */
  blockers: (issueId: string) => Dependency[];
  /** Dependencies the sequencer only guessed; they hold nothing back. */
  guesses: (issueId: string) => Guess[];
  /** The operator rejected this dependency before. */
  isDismissed: (from: string, to: string) => boolean;
  dependents: (issueId: string) => string[];
  guessedDependents: (issueId: string) => string[];
  epicOf: (issueId: string) => string | null;
  children: (epicId: string) => string[];
  /** Issues whose effective zones hold `zone`, in pickup order, those in flight first. */
  inZone: (zone: string) => string[];
  zoneTitle: (zone: string) => string;
  isEpic: (issueId: string) => boolean;
}

function push(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key);
  if (!list) map.set(key, [value]);
  else if (!list.includes(value)) list.push(value);
}

const byPlace = (a: SequenceNode, b: SequenceNode) =>
  (a.place ?? -1) - (b.place ?? -1) || compareIssueIds(a.issueId, b.issueId);

export function buildBacklogIndex(data: Pick<SequenceResponse, 'edges' | 'zones'> & { nodes: readonly SequenceNode[] }): BacklogIndex {
  const nodes = new Map(data.nodes.map((node) => [node.issueId, node]));
  /** Every epic that contains an issue; the first one names it. */
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  for (const edge of data.edges) {
    if (edge.type !== 'contains' || edge.dismissed || !nodes.has(edge.from) || !nodes.has(edge.to)) continue;
    push(parents, edge.to, edge.from);
    push(children, edge.from, edge.to);
  }
  const ancestors = (issueId: string): string[] => {
    const found = new Set<string>();
    const visit = (id: string) => {
      for (const epic of parents.get(id) ?? []) {
        if (found.has(epic)) continue;
        found.add(epic);
        visit(epic);
      }
    };
    visit(issueId);
    return [...found];
  };
  const unblocks = data.edges.filter((edge) => edge.type === 'unblocks' && !edge.dismissed && nodes.has(edge.from));
  const dismissed = new Set(data.edges.filter((edge) => edge.type === 'unblocks' && edge.dismissed).map((edge) => `${edge.from}>${edge.to}`));
  const edgesInto = new Map<string, typeof unblocks>();
  for (const edge of unblocks) edgesInto.set(edge.to, [...(edgesInto.get(edge.to) ?? []), edge]);

  const blockers = (issueId: string): Dependency[] => {
    const open = nodes.get(issueId)?.blockers ?? [];
    return open.flatMap((from): Dependency[] => {
      for (const target of [issueId, ...ancestors(issueId)]) {
        const edge = edgesInto.get(target)?.find((candidate) => candidate.from === from && isEnforcedEdge(candidate as SequenceEdge));
        if (edge) return [{ issueId: from, from, to: target, source: edge.source ?? 'ai-inferred', confidence: edge.confidence ?? 1, viaEpic: target === issueId ? null : target }];
      }
      return [];
    });
  };
  const guesses = (issueId: string): Guess[] => (edgesInto.get(issueId) ?? [])
    .filter((edge) => !isEnforcedEdge(edge as SequenceEdge) && !(nodes.get(issueId)?.blockers ?? []).includes(edge.from))
    .map((edge) => ({ issueId: edge.from, confidence: edge.confidence ?? 0, from: edge.from, to: edge.to }));

  const dependents = new Map<string, string[]>();
  const guessed = new Map<string, string[]>();
  const zones = new Map<string, SequenceNode[]>();
  for (const node of data.nodes) {
    for (const blocker of node.blockers ?? []) push(dependents, blocker, node.issueId);
    for (const guess of guesses(node.issueId)) push(guessed, guess.issueId, node.issueId);
    for (const { zone } of node.effectiveZones ?? []) zones.set(zone, [...(zones.get(zone) ?? []), node]);
  }
  const titles = new Map((data.zones ?? []).map((zone) => [zone.id, zone.title]));
  return {
    node: (issueId) => nodes.get(issueId),
    blockers,
    guesses,
    isDismissed: (from, to) => dismissed.has(`${from}>${to}`),
    dependents: (issueId) => dependents.get(issueId) ?? [],
    guessedDependents: (issueId) => guessed.get(issueId) ?? [],
    epicOf: (issueId) => parents.get(issueId)?.[0] ?? null,
    children: (epicId) => children.get(epicId) ?? [],
    inZone: (zone) => [...(zones.get(zone) ?? [])].sort(byPlace).map((node) => node.issueId),
    zoneTitle: (zone) => titles.get(zone) ?? zone,
    isEpic: (issueId) => nodes.get(issueId)?.isEpic === true || nodes.get(issueId)?.state?.epic === true,
  };
}
