/**
 * PAN-8285 — the lanes of the shared issue table with the hold of `lib/useListHold.ts`. While the page reads, an issue
 * stands in the lane where this browser last showed it, with its true words. Every count of a page comes from
 * these groups, so no issue is counted in two of them.
 *
 * PAN-8573 — before anything live says what an issue is, its row is "kept": it says the title and the word that this
 * browser last showed, and no count has it.
 */
import { useEffect, useRef } from 'react';
import { writePlaces, type GroupPlaces, type KnownGroup, type Place } from '../../lib/listPlaces';
import { derivedForIssue } from '../../lib/pipeline-state';
import { issueByIdentifier } from '../../lib/selectors/issueIndex';
import { useDashboardStore } from '../../lib/store';
import { useKeptPlaces, useListHold, type ListHold } from '../../lib/useListHold';
import { groupPipelineEntries, LANE_TITLES, pipelineRowStatus, type BucketedFeature, type LaneOptions, type PipelineGroup, type PipelineLaneKey } from './pipeline-helpers';

/** One place in a lane. Without a title nobody has said one yet. `kept`: no live state says what it is, `word` is the last known one. */
export interface HeldRow { id: string; entry?: BucketedFeature; title?: string; word?: string; kept?: boolean }
export interface HeldGroup extends PipelineGroup {
  rows: HeldRow[];
  /** The rows whose state is known; "–" while the lane has only kept ones. */
  count: number | '–';
}

export interface HeldLanes extends ListHold {
  groups: HeldGroup[];
  /** The upper-cased ids of all places in the lanes. The backlog leaves them out. */
  ids: ReadonlySet<string>;
  /** The upper-cased ids that belong in a lane and have no place there yet: the backlog may still show them. */
  unplaced: ReadonlySet<string>;
  /** The keys of `above` that have a place now, with the remembered height. */
  above: ReadonlyMap<string, number | undefined>;
  /** The same for the keys of `below`. */
  below: ReadonlyMap<string, number | undefined>;
  /** How many issues are not where they belong, for `ListChanges`. `backlog`: the issues that stand below the lanes. */
  changes: (backlog: readonly { issueId: string }[]) => number;
}

export interface HeldLanesInput {
  name: string;
  entries: readonly BucketedFeature[];
  options: LaneOptions;
  /** A source that decides the lanes, or what stands above them, has not answered yet. */
  reading: boolean;
  /** The backlog stands below the lanes. */
  closed: boolean;
  /** The live title of an issue whose entry has none, by its upper-cased id. */
  titleOf: (id: string) => string | undefined;
  /**
   * What stands above the table and is known now; `first`: what has its room on a first visit before it is known. The
   * height of an element with the key as its `data-place` is remembered for this `width` of the window.
   */
  above?: { keys: readonly string[]; first?: readonly string[]; width?: number };
  /** What stands between the lanes and the backlog and is known now. Its height is remembered in the same way. */
  below?: readonly string[];
}

const ABOVE = 'above';
const BELOW = 'below';
const LANES = Object.keys(LANE_TITLES) as PipelineLaneKey[];
const idOf = (entry: BucketedFeature) => entry.feature.issueId.toUpperCase();
/** An entry from the live states alone can have its ID for a title (`withRunningIssues`). */
const titleIn = ({ feature }: BucketedFeature) => (feature.title.toUpperCase() === feature.issueId.toUpperCase() ? undefined : feature.title || undefined);
const NOTHING: NonNullable<HeldLanesInput['above']> = { keys: [] };
const NO_KEYS: readonly string[] = [];

export function useHeldLanes({ name, entries, options, reading, closed, titleOf, above = NOTHING, below = NO_KEYS }: HeldLanesInput): HeldLanes {
  const hold = useListHold(name, reading);
  const derivedById = useDashboardStore((state) => state.derivedIssueStateByIssueId);
  const issuesRaw = useDashboardStore((state) => state.issuesRaw);
  const lanes = groupPipelineEntries(entries, options);
  const known: KnownGroup[] = [
    { group: ABOVE, keys: above.keys },
    ...LANES.map((key) => ({ group: key, keys: lanes.find((lane) => lane.key === key)?.entries.map(idOf) ?? [] })),
    { group: BELOW, keys: below },
  ];
  const first: GroupPlaces[] = above.first?.length ? [{ group: ABOVE, rows: above.first.map((key) => ({ key })) }] : [];
  const places = useKeptPlaces(name, hold.held, known, closed, { first, width: above.width });

  const list = hold.listProps.ref;
  const written = useRef('');
  useEffect(() => {
    if (hold.held || reading) return;
    const heightOf = (key: string) => list.current?.querySelector(`[data-place="${CSS.escape(key)}"]`)?.getBoundingClientRect().height;
    // Only the headline: a time in it would write on every draw.
    const rowOf = (entry: BucketedFeature) => ({
      key: idOf(entry),
      title: titleIn(entry) ?? titleOf(idOf(entry)),
      word: pipelineRowStatus(entry, false, options, { issue: issueByIdentifier(issuesRaw, entry.feature.issueId), now: Date.now() }).headline,
    });
    const now = known.filter(({ keys }) => keys.length > 0).map(({ group, keys }): GroupPlaces => ({
      group, rows: lanes.find((lane) => lane.key === group)?.entries.map(rowOf) ?? keys.map((key) => ({ key, height: heightOf(key) })),
    }));
    const memory = JSON.stringify([name, above.width, now]);
    if (memory === written.current) return;
    written.current = memory;
    writePlaces(name, now, above.width);
  });

  // An entry in a lane has the phase of the lane; one that is in no lane keeps its own.
  const entryOf = new Map([...entries, ...lanes.flatMap((lane) => lane.entries)].map((entry) => [idOf(entry), entry] as const));
  const shown = places ? places.groups : known;
  const groups = shown.flatMap((place): HeldGroup[] => {
    const key = LANES.find((lane) => lane === place.group);
    if (!key) return [];
    const remembered: readonly Place[] = 'rows' in place ? place.rows : place.keys.map((id) => ({ key: id }));
    const rows = remembered.map(({ key: id, title, word }): HeldRow => {
      const entry = entryOf.get(id);
      const live = entry !== undefined || derivedForIssue(derivedById, { identifier: id }) !== undefined;
      return { id, entry, title: (entry && titleIn(entry)) ?? titleOf(id) ?? title, ...(live ? {} : { kept: true, word }) };
    });
    const counted = rows.filter((row) => !row.kept).length;
    return [{ key, title: LANE_TITLES[key], rows, entries: rows.flatMap(({ entry }) => entry ?? []), count: counted === 0 && rows.length > 0 ? '–' : counted }];
  });
  const ids = new Set(groups.flatMap((group) => group.rows.map(({ id }) => id)));
  const partsOf = (part: string, keys: readonly string[]) => new Map(places ? places.groups.find(({ group }) => group === part)?.rows.map(({ key, height }) => [key, height] as const)
    : keys.map((key) => [key, undefined] as const));
  const aboveNow = partsOf(ABOVE, above.keys);
  const belowNow = partsOf(BELOW, below);

  const inLanes = new Set(lanes.flatMap((lane) => lane.entries.map(idOf)));
  const unplaced = new Set([...inLanes].filter((id) => !ids.has(id)));

  const changes: HeldLanes['changes'] = (backlog) => {
    if (!places) return 0;
    if (reading) {
      // The lanes can still change, so only an issue that is drawn nowhere counts: it must not vanish without a word.
      const drawn = new Set([...ids, ...aboveNow.keys(), ...belowNow.keys(), ...backlog.map(({ issueId }) => issueId.toUpperCase())]);
      return known.flatMap(({ keys }) => keys).filter((key) => !drawn.has(key)).length;
    }
    // Also an issue that has left the lanes stands in a group that is not its own. "Reading…" alone said nothing of it.
    const left = groups.flatMap((group) => group.rows).filter(({ id, entry, title }) => (entry || title) && !inLanes.has(id));
    return places.changes + left.length;
  };
  return { ...hold, groups, ids, unplaced, above: aboveNow, below: belowNow, changes };
}
