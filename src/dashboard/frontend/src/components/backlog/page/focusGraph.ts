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

/** Blockers (or dependents) of `start`, each on the row of its longest path. `guesses`: the unconfirmed neighbours of `start` to include. */
function walk(index: BacklogIndex, start: string, direction: 'up' | 'down', deep: boolean, guesses: readonly string[] = []): Map<string, number> {
  const depth = new Map<string, number>();
  const visit = (issueId: string, at: number, trail: ReadonlySet<string>) => {
    const hard = direction === 'up' ? index.blockers(issueId).map((entry) => entry.issueId) : index.dependents(issueId);
    const soft = issueId === start ? guesses : [];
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
  // Confirmed dependencies place the issues; a guess that contradicts one is left out of the map.
  const above = walk(index, focus, 'up', options.deep);
  const below = walk(index, focus, 'down', options.deep);
  const guessedAbove = index.guesses(focus).map((entry) => entry.issueId).filter((id) => !below.has(id));
  const up = walk(index, focus, 'up', options.deep, guessedAbove);
  const down = walk(index, focus, 'down', options.deep, index.guessedDependents(focus).filter((id) => !above.has(id)));
  for (const issueId of up.keys()) if (!below.has(issueId)) down.delete(issueId);
  for (const issueId of down.keys()) up.delete(issueId);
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

/** `ids` in levels, each issue under the ones of `ids` it waits for. */
function inBuildOrder(index: BacklogIndex, ids: ReadonlySet<string>): string[][] {
  const depth = new Map<string, number>();
  const depthOf = (issueId: string, trail: ReadonlySet<string>): number => {
    const known = depth.get(issueId);
    if (known !== undefined) return known;
    const before = index.blockers(issueId).map((entry) => entry.issueId).filter((id) => ids.has(id) && !trail.has(id));
    const at = Math.max(-1, ...before.map((id) => depthOf(id, new Set([...trail, id])))) + 1;
    depth.set(issueId, at);
    return at;
  };
  ids.forEach((issueId) => depthOf(issueId, new Set([issueId])));
  return byDepth(depth, false);
}

/** Every open child of an epic in build order, inside one frame, with outside blockers above and outside dependents below. */
export function epicFocusGraph(index: BacklogIndex, epicId: string): FocusGraph {
  const inside = new Set(index.children(epicId));
  // Nothing to frame: the epic itself, with what it waits for and what waits for it.
  if (inside.size === 0) return issueFocusGraph(index, epicId, { deep: true, boxesPerRow: 1 });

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
      ...inBuildOrder(index, above).map((ids) => ({ ids })),
      ...inBuildOrder(index, inside).map((ids) => ({ ids, group: frame })),
      ...inBuildOrder(index, below).map((ids) => ({ ids })),
    ],
    edges: [
      ...[...own].map((from) => ({ from, to: frame })),
      ...lines,
      // What waits for the whole epic is one line out of the frame.
      ...[...below].filter((id) => index.blockers(id).some((entry) => entry.issueId === epicId)).map((to) => ({ from: frame, to })),
    ],
    groups: { [frame]: { kind: 'frame', title: `${epicId} ${index.node(epicId)?.title ?? ''}`.trim(), note: `${inside.size} open child issue${inside.size === 1 ? '' : 's'}` } },
    more: {},
    alone: false,
  };
}
