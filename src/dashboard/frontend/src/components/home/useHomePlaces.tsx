/**
 * PAN-8285 — the sections of Home with the hold of `lib/useListHold.ts`. While the page reads, each row stands where
 * this browser last showed it. An issue that has left its group shows its true word and only Open there. The heights
 * are remembered too, because rows of Home wrap and have answer fields.
 */
import { useLayoutEffect, useRef, type ReactElement } from 'react';
import type { SimpleIssueDerivation } from '../../lib/simple/derive';
import type { HomeRows } from '../../lib/simple/homeRows';
import { isLine, writePlaces, type GroupPlaces } from '../../lib/listPlaces';
import type { NeedsYouItem } from '../../lib/selectors/needsYou';
import { useKeptPlaces, useListHold, type ListHold } from '../../lib/useListHold';
import { IssueOpener } from '../issue-link/IssueOpener';
import { HomeRow, RowMeta } from './sheet/HomeRow';
import { RowButton } from './sheet/RowButton';
import { HOME_GROUP_LIMIT, HOME_WORKING_LIMIT } from './sheet/sheetLimits';
import type { HomeRowFactsOf } from './useHomeRowFacts';

export type HomeGroupName = 'news' | 'needs' | 'merge' | 'plan' | 'filed' | 'working' | 'paused' | 'finished';
/** A number, or "–" while the group has only blank places. */
export type HomeCount = number | '–';

/** The lines of "Needs you" that are no rows. */
export const NEEDS_LINES = { gap: ':gap', accept: ':accept', empty: ':empty', outside: ':outside' } as const;

/**
 * The place of an item: its issue, so that the row of the issue can stand there before the item is known. There is one
 * item with the key of an issue; what else is asked about it has its own.
 */
export const needsPlace = ({ key, issueId }: Pick<NeedsYouItem, 'key' | 'issueId'>): string => (issueId && key === `issue:${issueId}` ? issueId : key);

interface GroupState {
  /** The rows that are drawn and those behind "Show more". */
  count: HomeCount;
  /** Each row that is known has its place in this group. */
  complete: boolean;
  /** The group has a place for a row, known or not. */
  hasRows: boolean;
}

export interface PlacedRows extends GroupState {
  /** What to draw, in order; further rows are behind "Show more". */
  rows: ReactElement[];
  limit: number;
  /** The line of "Show more" keeps its room, although nobody knows yet what is behind it. */
  keepLine: boolean;
  /** The line or row is known, but is not drawn in this group now. */
  lacks: (key: string) => boolean;
  /** The rows with this line in the first blank place, whose height stays; null without a blank place. */
  fill: (line: ReactElement) => ReactElement[] | null;
}

/** `rows`: the rows that the section would draw, each with the key of its place. */
export type Placed = (group: HomeGroupName, rows: readonly ReactElement[], limit?: number) => PlacedRows;

const box = (key: string, row: ReactElement | null, height?: number) => (
  <div
    key={key}
    data-place={key}
    aria-hidden={row === null || undefined}
    style={height === undefined ? undefined : { minHeight: height }}
    // `flow-root`: the margin of a row counts as its height. An empty one leaves no line behind.
    className="relative flow-root [&:empty:not([aria-hidden])]:hidden [&:empty:not([aria-hidden])+*]:!border-t-0"
  >
    {row}
  </div>
);
const NONE: ReadonlySet<string> = new Set();
const rowCount = (keys: readonly string[]) => keys.filter((key) => !isLine(key)).length;
const keyOf = (row: ReactElement) => String(row.key);

/** The rows as they are, for a page that holds nothing. */
export const placedAsKnown: Placed = (_group, rows, limit = Infinity) => {
  const count = rowCount(rows.map(keyOf));
  return { rows: rows.map((row) => box(keyOf(row), row)), limit, keepLine: false, count, complete: true, hasRows: count > 0, lacks: () => false, fill: () => null };
};

/** The count of several groups: "–" only while nothing of them is known. */
export function sumOf(counts: readonly HomeCount[]): HomeCount {
  const known = counts.filter((count) => count !== '–');
  return known.length === 0 && counts.length > 0 ? '–' : known.reduce((sum, count) => sum + count, 0);
}

export interface HomeGroup { group: HomeGroupName; keys: string[]; limit: number }

/** What Home knows now, in the order of the page. The sections give their rows the same keys. */
export function homeGroups(rows: HomeRows, news: readonly string[], { gap, chosen }: { gap: boolean; chosen: boolean }): HomeGroup[] {
  const ids = (list: readonly SimpleIssueDerivation[]) => list.map((d) => d.issue.identifier);
  const trouble = ids(rows.trouble.map(({ derivation }) => derivation));
  const cards = rows.cards.map(({ item }) => needsPlace(item));
  const asked = rows.cards.some(({ item }) => item.decision?.agentQuestion);
  return [
    { group: 'news', keys: [...news], limit: HOME_GROUP_LIMIT },
    {
      group: 'needs',
      keys: [
        ...(gap ? [NEEDS_LINES.gap] : []), ...(asked ? [NEEDS_LINES.accept] : []),
        ...(cards.length > 0 ? cards : [NEEDS_LINES.empty]), ...(chosen ? [NEEDS_LINES.outside] : []),
      ],
      limit: Infinity,
    },
    { group: 'merge', keys: ids(rows.ready), limit: HOME_GROUP_LIMIT },
    { group: 'plan', keys: ids(rows.readyToStart), limit: HOME_GROUP_LIMIT },
    { group: 'filed', keys: ids(rows.filed), limit: HOME_GROUP_LIMIT },
    { group: 'working', keys: [...trouble, ...ids(rows.working)], limit: trouble.length + HOME_WORKING_LIMIT },
    { group: 'paused', keys: rows.paused.map(({ agent }) => agent.id), limit: HOME_GROUP_LIMIT },
    { group: 'finished', keys: ids(rows.finished), limit: HOME_GROUP_LIMIT },
  ];
}

export interface HomePlacesInput {
  name: string;
  reading: boolean;
  /** What needs the person is read, so "Needs you" says its true number, and no other group counts those issues. */
  needsKnown: boolean;
  /** Empty while the page draws no section. */
  groups: readonly HomeGroup[];
  /** The upper-case ids of the issues that a row of "Needs you" stands for. */
  covered: ReadonlySet<string>;
  /** Keyed by lower-case issue id. */
  byIdentifier: ReadonlyMap<string, SimpleIssueDerivation>;
  factsOf?: HomeRowFactsOf;
  onOpenIssue: (issueId: string) => void;
}

export interface HomePlaces extends ListHold {
  placed: Placed;
  /** `without`: rows of the group that its count leaves out. */
  stateOf: (group: HomeGroupName, without?: ReadonlySet<string>) => GroupState;
  /** While held: a group has a place for a row, so the page draws its sections. */
  hasPlaces: boolean;
  /** For `ListChanges`: how many rows are not where they belong; while the page reads, only those that are drawn nowhere. */
  changes: number;
}

export function useHomePlaces({ name, reading, needsKnown, groups, covered, byIdentifier, factsOf, onOpenIssue }: HomePlacesInput): HomePlaces {
  const hold = useListHold(name, reading);
  // The width of the rows is not known before the first draw; that of the window decides it.
  const kept = useKeptPlaces(name, hold.held, groups, false, { width: window.innerWidth });

  const list = hold.listProps.ref;
  const written = useRef('');
  const pinned = useRef(new Set<HTMLElement>());
  useLayoutEffect(() => {
    const boxes = [...list.current?.querySelectorAll<HTMLElement>('[data-place]') ?? []];
    if (hold.held) {
      // A place without a remembered height keeps that of its first draw, also when its row goes away.
      for (const element of boxes.filter(({ style }) => !style.minHeight)) {
        element.style.minHeight = `${element.getBoundingClientRect().height}px`;
        pinned.current.add(element);
      }
      return;
    }
    for (const element of pinned.current) element.style.minHeight = '';
    pinned.current.clear();
    if (reading) return;
    const heights = new Map(boxes
      .filter((element) => element.childNodes.length > 0)
      .map((element) => [element.dataset.place, element.getBoundingClientRect().height] as const));
    const places = groups.flatMap(({ group, keys, limit }): GroupPlaces[] => {
      const rows = keys.slice(0, limit).filter((key) => heights.has(key)).map((key) => ({ key, height: heights.get(key) }));
      return rows.length === 0 ? [] : [{ group, rows, ...(keys.length > limit ? { more: true } : {}) }];
    });
    const memory = JSON.stringify([name, window.innerWidth, places]);
    if (memory === written.current) return;
    written.current = memory;
    writePlaces(name, places, window.innerWidth);
  });

  const placesOf = (group: HomeGroupName) => kept?.groups.find((entry) => entry.group === group);
  const keysOf = (group: HomeGroupName) => groups.find((entry) => entry.group === group)?.keys ?? [];
  const anywhere = new Set(kept?.groups.flatMap(({ rows }) => rows.map(({ key }) => key)));
  /** Known rows of a group whose "Show more" line was there: they stand behind it. */
  const behind = (group: HomeGroupName) => (placesOf(group)?.more ? keysOf(group).filter((key) => !anywhere.has(key)) : []);
  const issueOf = (key: string) => byIdentifier.get(key.toLowerCase());

  const asked = new Set(needsKnown ? keysOf('needs') : []);
  const stateOf = (group: HomeGroupName, without: ReadonlySet<string> = NONE): GroupState => {
    const keys = keysOf(group);
    const counted = (list: readonly string[]) => rowCount(list.filter((key) => !without.has(key) && (group === 'needs' || !asked.has(key))));
    if (!kept) return { count: counted(keys), complete: true, hasRows: rowCount(keys) > 0 };
    const places = placesOf(group)?.rows.map(({ key }) => key) ?? [];
    const drawn = [...places.filter((key) => keys.includes(key) || issueOf(key)), ...behind(group)];
    const hasRows = rowCount(places) > 0;
    return { count: rowCount(drawn) === 0 && hasRows ? '–' : counted(drawn), complete: keys.every((key) => isLine(key) || places.includes(key)), hasRows };
  };

  const placed: Placed = (group, rows, limit = Infinity) => {
    if (!kept) return placedAsKnown(group, rows, limit);
    const own = new Map(rows.map((row) => [keyOf(row), row] as const));
    const places = placesOf(group);
    const later = new Set(behind(group));
    const elsewhere = (key: string) => {
      const d = issueOf(key);
      return d ? <MovedRow d={d} factsOf={factsOf} onOpenIssue={onOpenIssue} /> : null;
    };
    const shown = [
      ...(places?.rows ?? []).map(({ key, height }) => ({ key, row: own.get(key) ?? elsewhere(key), height })),
      ...rows.filter((row) => later.has(keyOf(row))).map((row) => ({ key: keyOf(row), row, height: undefined })),
    ];
    const blank = shown.find(({ row }) => row === null);
    return {
      ...stateOf(group),
      rows: shown.map(({ key, row, height }) => box(key, row, height)),
      // Places with a height come from the memory, and all of them were drawn.
      limit: places?.rows.some(({ height }) => height !== undefined) ? places.rows.length : limit,
      keepLine: places?.more === true,
      lacks: (key) => own.has(key) && !shown.some((place) => place.key === key),
      fill: (line) => (blank ? shown.map((place) => box(place.key, place === blank ? line : place.row, place.height)) : null),
    };
  };

  // An issue that is in no group any more is still drawn at its place, unless a row of "Needs you" stands for it.
  const known = new Set(groups.flatMap(({ keys }) => keys));
  const left = [...anywhere].filter((key) => !known.has(key) && issueOf(key) && !covered.has(key.toUpperCase()));
  // While the page reads, the groups can still change, so only a row that is drawn nowhere counts.
  const hidden = groups.flatMap(({ group, keys }) => (placesOf(group)?.more ? [] : keys)).filter((key) => !isLine(key) && !anywhere.has(key));
  return {
    ...hold,
    placed,
    stateOf,
    hasPlaces: rowCount([...anywhere]) > 0,
    changes: !kept ? 0 : reading ? hidden.length : kept.changes + left.length,
  };
}

/** An issue at a place of a group that it has left: its true word, and never the button of that group. */
function MovedRow({ d, factsOf, onOpenIssue }: { d: SimpleIssueDerivation; factsOf?: HomeRowFactsOf; onOpenIssue: (issueId: string) => void }) {
  const issueId = d.issue.identifier;
  return (
    <HomeRow
      rowKey={`moved:${issueId}`}
      // Nothing to answer here, so no key goes on to it after an answer; ↓ and ↑ reach it (PAN-8037).
      data-answered=""
      data-testid="home-moved-row"
      compact
      tone="waiting"
      title={d.issue.title}
      onOpen={() => onOpenIssue(issueId)}
      peekIssueId={issueId}
      facts={factsOf?.(issueId, d.primaryAgent)}
      actions={<RowButton variant="quiet" onClick={() => onOpenIssue(issueId)}>Open</RowButton>}
    >
      {/* `leading-none`: the other font must not make the line, and so the row, higher than its place. */}
      <RowMeta><IssueOpener issueId={issueId} className="font-mono-ui text-[11px] leading-none" /> · {d.display.title}</RowMeta>
    </HomeRow>
  );
}
