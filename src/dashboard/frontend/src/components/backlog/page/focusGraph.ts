/**
 * PAN-6396: what the focus map shows. One issue with its blockers above, its
 * dependents below and the issues of its code area in a band; or one epic with
 * its children in a frame. Never the whole backlog. A code area and an epic are
 * never lines. Pure.
 */
import type { DagEdge } from '../../xbrief/DagRenderer';
import type { DagLevel } from '../../xbrief/dagRows';
import type { BacklogIndex } from './backlogIndex';

export interface FocusGroup { kind: 'band' | 'frame'; title: string; note: string }
export interface FocusGraph {
  levels: DagLevel[];
  edges: DagEdge[];
  groups: Record<string, FocusGroup>;
  /** Placeholder boxes: how many more issues share the area. */
  more: Record<string, number>;
  /** Nothing must land before it, none waits for it and it shares no area. */
  alone: boolean;
}

const MORE = 'more:';

/** Blockers (or dependents) of `start`, each on the row of its longest path. */
function walk(index: BacklogIndex, start: string, direction: 'up' | 'down', deep: boolean): Map<string, number> {
  const depth = new Map<string, number>();
  const visit = (issueId: string, at: number, trail: ReadonlySet<string>) => {
    const hard = direction === 'up' ? index.blockers(issueId).map((entry) => entry.issueId) : index.dependents(issueId);
    const soft = issueId !== start ? [] : direction === 'up' ? index.guesses(issueId).map((entry) => entry.issueId) : index.guessedDependents(issueId);
    for (const next of new Set([...hard, ...soft])) {
      if (trail.has(next) || (depth.get(next) ?? 0) >= at) continue;
      depth.set(next, at);
      if (deep) visit(next, at + 1, new Set([...trail, next]));
    }
  };
  visit(start, 1, new Set([start]));
  return depth;
}

function byDepth(depth: ReadonlyMap<string, number>, farFirst: boolean): string[][] {
  const steps = [...new Set(depth.values())].sort((a, b) => (farFirst ? b - a : a - b));
  return steps.map((step) => [...depth].filter(([, at]) => at === step).map(([issueId]) => issueId));
}

/** The lines among `shown`: every confirmed one, and the guesses `keepGuess` accepts. */
function linesAmong(index: BacklogIndex, shown: ReadonlySet<string>, keepGuess: (from: string, to: string) => boolean): DagEdge[] {
  return [...shown].flatMap((to): DagEdge[] => [
    ...index.blockers(to).filter((entry) => shown.has(entry.issueId)).map((entry) => ({ from: entry.issueId, to })),
    ...index.guesses(to).filter((entry) => shown.has(entry.issueId) && keepGuess(entry.issueId, to)).map((entry) => ({ from: entry.issueId, to, soft: true })),
  ]);
}

/**
 * `boxesPerRow` sizes the band: it ends with "and n more" so that it fills whole
 * rows. `deep` follows blockers of blockers and dependents of dependents.
 */
export function issueFocusGraph(index: BacklogIndex, focus: string, options: { deep: boolean; boxesPerRow: number }): FocusGraph {
  const up = walk(index, focus, 'up', options.deep);
  const down = walk(index, focus, 'down', options.deep);
  // An issue that is both (a cycle through a guess) stays above.
  for (const issueId of up.keys()) down.delete(issueId);
  const shown = new Set([...up.keys(), focus, ...down.keys()]);

  const groups: FocusGraph['groups'] = {};
  const more: FocusGraph['more'] = {};
  const middle: DagLevel[] = [];
  const placed = new Set(shown);
  const mateLimit = options.boxesPerRow === 1 ? 3 : 2 * options.boxesPerRow - 2;
  for (const { zone } of index.node(focus)?.effectiveZones ?? []) {
    const others = index.inZone(zone).filter((issueId) => issueId !== focus);
    const mates = others.filter((issueId) => !placed.has(issueId) && !index.node(issueId)?.state?.parked && !index.node(issueId)?.state?.vetoed);
    const linked = others.filter((issueId) => shown.has(issueId));
    if (mates.length === 0 && linked.length === 0) continue;
    const cut = mates.length > mateLimit + 1 ? mates.slice(0, mateLimit) : mates;
    const ids = [...(middle.length === 0 ? [focus] : []), ...cut];
    if (ids.length === 0) continue;
    cut.forEach((issueId) => placed.add(issueId));
    if (cut.length < mates.length) {
      ids.push(`${MORE}${zone}`);
      more[`${MORE}${zone}`] = mates.length - cut.length;
    }
    const group = `zone:${zone}`;
    groups[group] = {
      kind: 'band',
      title: index.zoneTitle(zone),
      note: mates.length > 0 ? 'one at a time' : `shared with ${linked[0]}${linked.length > 1 ? ` and ${linked.length - 1} more` : ''}`,
    };
    middle.push({ ids, group, pinned: true });
  }
  if (middle.length === 0) middle.push({ ids: [focus] });

  return {
    levels: [...byDepth(up, true).map((ids) => ({ ids })), ...middle, ...byDepth(down, false).map((ids) => ({ ids }))],
    edges: linesAmong(index, shown, (from, to) => from === focus || to === focus),
    groups,
    more,
    alone: shown.size === 1 && Object.keys(groups).length === 0,
  };
}

/** Every open child of an epic in build order, inside one frame, with outside blockers above and outside dependents below. */
export function epicFocusGraph(index: BacklogIndex, epicId: string): FocusGraph {
  const inside = new Set(index.children(epicId));
  const depth = new Map<string, number>();
  const depthOf = (issueId: string, trail: ReadonlySet<string>): number => {
    const known = depth.get(issueId);
    if (known !== undefined) return known;
    const before = index.blockers(issueId).map((entry) => entry.issueId).filter((id) => inside.has(id) && !trail.has(id));
    const at = Math.max(-1, ...before.map((id) => depthOf(id, new Set([...trail, id])))) + 1;
    depth.set(issueId, at);
    return at;
  };
  inside.forEach((issueId) => depthOf(issueId, new Set([issueId])));

  const own = new Set(index.blockers(epicId).map((entry) => entry.issueId));
  const above = new Set(own);
  for (const issueId of inside) for (const entry of index.blockers(issueId)) if (!inside.has(entry.issueId)) above.add(entry.issueId);
  const below = new Set([epicId, ...inside].flatMap((issueId) => index.dependents(issueId)).filter((id) => !inside.has(id) && !above.has(id) && id !== epicId));

  const frame = `epic:${epicId}`;
  const lines = linesAmong(index, new Set([...above, ...inside, ...below]), () => true)
    // What the whole epic waits for is one line into the frame, not one per child.
    .filter((edge) => !(own.has(edge.from) && inside.has(edge.to)));
  return {
    levels: [
      ...(above.size > 0 ? [{ ids: [...above] }] : []),
      ...byDepth(depth, false).map((ids) => ({ ids, group: frame })),
      ...(below.size > 0 ? [{ ids: [...below] }] : []),
    ],
    edges: [...[...own].map((from) => ({ from, to: frame })), ...lines],
    groups: { [frame]: { kind: 'frame', title: `${epicId} ${index.node(epicId)?.title ?? ''}`.trim(), note: `${inside.size} open child issue${inside.size === 1 ? '' : 's'}` } },
    more: {},
    alone: inside.size === 0,
  };
}
