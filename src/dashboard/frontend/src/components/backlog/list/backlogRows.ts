// PAN-6397: the backlog list model shared by Project Home and (#6396) /backlog.
// Turns sequence nodes into rows with one status each, filters them by text,
// sorts them by a column and lays them out as group headers and rows for the
// virtualized region. Pure: no React, no fetch.

import type { SequenceNode, SequenceWait } from '../sequence';
import type { PickupFacts, PickupStage } from '../pickupStatus';
import { BACKLOG_GROUPS, type BacklogStatusInput, NEXT_IN_LINE, backlogRowStatus, type BacklogGroupKey, type RowStatus } from './rowStatus';

export type IssueSortKey = 'rank' | 'id' | 'title' | 'status' | 'size' | 'age' | 'score';
export interface IssueSort { key: IssueSortKey; desc: boolean }
export const PICKUP_ORDER: IssueSort = { key: 'rank', desc: false };

/** A named order in the Backlog page's Sort menu (PAN-6981). Score has no column, so only the menu sets it. */
export interface IssueOrder { id: string; label: string; sort: IssueSort }
export const BACKLOG_ORDERS: readonly IssueOrder[] = [
  { id: 'pickup', label: 'Pickup order', sort: PICKUP_ORDER },
  { id: 'newest', label: 'Newest issue first', sort: { key: 'id', desc: true } },
  { id: 'oldest', label: 'Oldest issue first', sort: { key: 'id', desc: false } },
  { id: 'title', label: 'Title', sort: { key: 'title', desc: false } },
  { id: 'size', label: 'Size', sort: { key: 'size', desc: false } },
  { id: 'score', label: 'Score', sort: { key: 'score', desc: true } },
];

export function isPickupOrder(sort: IssueSort): boolean {
  return sort.key === PICKUP_ORDER.key && sort.desc === PICKUP_ORDER.desc;
}

/** A click on the active column flips its direction; a click on a new column sorts it ascending. */
export function nextIssueSort(current: IssueSort, clicked: IssueSortKey): IssueSort {
  if (current.key === clicked) return { key: clicked, desc: !current.desc };
  return { key: clicked, desc: false };
}

export interface SortableRow {
  number: number;
  title: string;
  /** The number the row shows: its place in pickup order (PAN-6396), or the stored rank on an older answer. */
  rank: number | null;
  statusOrder: number;
  headline: string;
  sizeOrder: number;
  ageMs: number | null;
  /** The sequencer's 0 to 100 score; null when the issue is not ranked. */
  score: number | null;
}

const SIZE_ORDER: Record<string, number> = { XS: 0, S: 1, M: 2, L: 3, XL: 4 };
const SIZE_UNKNOWN = 5;

export function sizeOrderOf(size: string | null | undefined): number {
  if (!size) return SIZE_UNKNOWN;
  return SIZE_ORDER[size.toUpperCase()] ?? SIZE_UNKNOWN;
}

/** Compare two optional numbers; a missing value sorts last in both directions. */
function nullable(a: number | null, b: number | null, desc: boolean): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return desc ? b - a : a - b;
}

function tieBreak(a: SortableRow, b: SortableRow): number {
  const byRank = nullable(a.rank, b.rank, false);
  if (byRank !== 0) return byRank;
  // Issues the sequencer has not ranked: the newest first (PAN-6981).
  return a.rank === null ? b.number - a.number : a.number - b.number;
}

/** Sort by one column. Rows with no rank, size or age sort last in both directions; ties go by rank, then number. */
export function compareSortable(a: SortableRow, b: SortableRow, sort: IssueSort): number {
  const dir = sort.desc ? -1 : 1;
  let primary = 0;
  switch (sort.key) {
    case 'rank':
      primary = nullable(a.rank, b.rank, sort.desc);
      break;
    case 'id':
      primary = dir * (a.number - b.number);
      break;
    case 'title':
      primary = dir * a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });
      break;
    case 'status':
      primary = dir * (a.statusOrder - b.statusOrder || a.headline.localeCompare(b.headline));
      break;
    case 'size': {
      const sa = a.sizeOrder >= SIZE_UNKNOWN ? null : a.sizeOrder;
      const sb = b.sizeOrder >= SIZE_UNKNOWN ? null : b.sizeOrder;
      primary = nullable(sa, sb, sort.desc);
      break;
    }
    case 'age':
      primary = nullable(a.ageMs, b.ageMs, sort.desc);
      break;
    case 'score':
      primary = nullable(a.score, b.score, sort.desc);
      break;
  }
  return primary !== 0 ? primary : tieBreak(a, b);
}

export interface BacklogRow extends SortableRow {
  issueId: string;
  group: BacklogGroupKey;
  status: RowStatus;
  size: string | null;
  age: string;
  ageTitle: string;
  facts: PickupFacts;
  why: string;
  /** What a Waiting row waits for: another issue, or a code area another issue has. */
  waitKind: 'issue' | 'area' | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long ago an issue was opened: 'today', '<d> d' under 60 days, else '<m> mo'; '–' when unknown. */
export function openedAge(createdAt: string | undefined, now: number): { label: string; title: string } {
  const created = createdAt ? Date.parse(createdAt) : Number.NaN;
  if (!Number.isFinite(created)) return { label: '–', title: 'Opening date unknown' };
  const days = Math.max(0, Math.floor((now - created) / DAY_MS));
  const title = `Opened ${days} days ago`;
  if (days < 1) return { label: 'today', title };
  if (days < 60) return { label: `${days} d`, title };
  return { label: `${Math.round(days / 30.4)} mo`, title };
}

/** The issue number: the digits after the last '-' (0 when there are none). */
export function issueNumberOf(issueId: string): number {
  const tail = issueId.slice(issueId.lastIndexOf('-') + 1);
  const n = Number.parseInt(tail, 10);
  return Number.isFinite(n) ? n : 0;
}

/** A row matches when "<id> <title>" contains the trimmed text, or every word of it (case ignored). */
export function matchesFilter(issueId: string, title: string, text: string): boolean {
  const needle = text.trim().toLowerCase();
  if (!needle) return true;
  const hay = `${issueId} ${title}`.toLowerCase();
  if (hay.includes(needle)) return true;
  return needle.split(/\s+/).every((word) => hay.includes(word));
}

const GROUP_INDEX: Record<BacklogGroupKey, number> = Object.fromEntries(
  BACKLOG_GROUPS.map((g, i) => [g.key, i]),
) as Record<BacklogGroupKey, number>;

export interface BuildBacklogRowsInput {
  nodes: readonly SequenceNode[];
  /** FR-12: whether the issue belongs to this project. */
  belongs: (issueId: string) => boolean;
  /** Upper-cased lane issue ids. */
  exclude: ReadonlySet<string>;
  /** pickupStageFor(derived?.state) */
  stageOf: (issueId: string) => PickupStage;
  createdAtOf: (issueId: string) => string | undefined;
  /** The issue's title in the dashboard's issue list, used when the node has none. */
  titleOf?: (issueId: string) => string | undefined;
  autoPickupBacklog: boolean;
  /** Where an issue in flight stands, in words ("being built now"); null when it is not in flight. */
  flightWordsOf?: (issueId: string) => string | null;
  /** The active order book; `issues` holds upper-cased issue ids. */
  activeBook: { name: string; issues: ReadonlySet<string> } | null;
  now: number;
}

interface Draft { row: BacklogRow; promote: boolean; line: number | null; input: BacklogStatusInput }

/** The node's wait. A server older than PAN-6396 sends it only inside the verdict. */
function waitOf(node: SequenceNode): SequenceWait | null {
  if (node.wait !== undefined) return node.wait;
  const reason = node.verdict?.reason;
  return reason && reason.kind !== 'no-slot' ? reason : null;
}

/** The backlog rows in pickup order. Starts next rows carry their position in line. */
export function buildBacklogRows(input: BuildBacklogRowsInput): BacklogRow[] {
  const drafts: Draft[] = [];
  for (const node of input.nodes) {
    const issueId = node.issueId;
    const facts = node.state;
    if (!facts) continue;
    if (!input.belongs(issueId)) continue;
    if (input.exclude.has(issueId.toUpperCase())) continue;
    const stage = input.stageOf(issueId);
    if (stage === 'picked-up' || stage === 'finished') continue;

    const pickupFacts: PickupFacts = { ...facts, epic: facts.epic === true || node.isEpic === true };
    const activeBookName = input.activeBook?.issues.has(issueId.toUpperCase()) ? input.activeBook.name : null;
    const statusInput: BacklogStatusInput = {
      facts: pickupFacts,
      autoPickupBacklog: input.autoPickupBacklog,
      activeBookName,
      wait: waitOf(node),
      bookHeld: node.bookHeld ?? node.verdict?.kind === 'book-held',
    };
    const { group, status } = backlogRowStatus(statusInput);
    const shown = node.place === undefined ? node.rank : node.place;
    const createdAt = input.createdAtOf(issueId);
    const created = createdAt ? Date.parse(createdAt) : Number.NaN;
    const age = openedAge(createdAt, input.now);
    const size = node.size ? node.size : null;
    drafts.push({
      promote: pickupFacts.gate === 'promote',
      line: node.line ?? null,
      input: statusInput,
      row: {
        issueId,
        number: issueNumberOf(issueId),
        title: node.title || input.titleOf?.(issueId) || issueId,
        rank: !node.unranked && Number.isFinite(shown) ? shown : null,
        statusOrder: GROUP_INDEX[group],
        headline: status.headline,
        sizeOrder: sizeOrderOf(size),
        ageMs: Number.isFinite(created) ? Math.max(0, input.now - created) : null,
        score: !node.unranked && Number.isFinite(node.score) ? node.score : null,
        group,
        status,
        size,
        age: age.label,
        ageTitle: age.title,
        facts: pickupFacts,
        why: node.why ?? '',
        waitKind: group === 'waiting' ? (statusInput.wait?.kind === 'zone-busy' ? 'area' : 'issue') : null,
      },
    });
  }

  drafts.sort((a, b) => {
    const byGroup = a.row.statusOrder - b.row.statusOrder;
    if (byGroup !== 0) return byGroup;
    // The server's line puts the active order book first; an older server sends none.
    if (a.row.group === 'next' && a.line !== null && b.line !== null) return a.line - b.line;
    if (a.row.group === 'next' && a.promote !== b.promote) return a.promote ? -1 : 1;
    return tieBreak(a.row, b.row);
  });

  // Second pass, once every issue has its group: the place in line, and where
  // the issue that a row waits for stands.
  const groupOf = new Map(drafts.map(({ row }) => [row.issueId.toUpperCase(), row] as const));
  const wordsFor = (issueId: string): string | null => {
    const row = groupOf.get(issueId.toUpperCase());
    return row ? wordsForRow(row) : input.flightWordsOf?.(issueId) ?? null;
  };
  let position = 0;
  for (const { row, input: statusInput } of drafts) {
    if (row.group === 'next') position += 1;
    else if (row.group !== 'waiting') continue;
    row.status = backlogRowStatus({ ...statusInput, wordsFor }, Math.max(1, position)).status;
  }
  return drafts.map((d) => d.row);
}

const GROUP_WORDS: Record<BacklogGroupKey, string> = {
  next: NEXT_IN_LINE,
  waiting: 'not started yet',
  queued: 'not planned yet',
  notReleased: 'not released',
  needsPlan: 'not planned yet',
  held: 'on hold',
};

/** Where a backlog issue stands, as another row names it. */
export function wordsForRow(row: BacklogRow): string {
  if (row.facts.vetoed) return 'ruled out';
  if (row.facts.parked) return 'parked';
  if (row.facts.objection) return 'waiting for your decision';
  if (row.group === 'queued' && row.facts.planned) return 'waiting for its turn in the order book';
  return GROUP_WORDS[row.group];
}

export function groupCounts(rows: readonly BacklogRow[]): Record<BacklogGroupKey, number> {
  const counts = Object.fromEntries(BACKLOG_GROUPS.map((g) => [g.key, 0])) as Record<BacklogGroupKey, number>;
  for (const row of rows) counts[row.group] += 1;
  return counts;
}

/** A header's own key: Waiting shows as two sections, by what the rows wait for (PAN-6396). */
export type BacklogSectionKey = Exclude<BacklogGroupKey, 'waiting'> | 'waitingIssue' | 'waitingArea';

interface Section { key: BacklogSectionKey; label: string; holds: (row: BacklogRow) => boolean }
const SECTIONS: readonly Section[] = BACKLOG_GROUPS.flatMap(
  (group): Section[] => group.key === 'waiting'
    ? [
        { key: 'waitingIssue', label: 'Waiting for another issue', holds: (row) => row.group === 'waiting' && row.waitKind !== 'area' },
        { key: 'waitingArea', label: 'Waiting for a code area', holds: (row) => row.group === 'waiting' && row.waitKind === 'area' },
      ]
    : [{ key: group.key, label: group.label, holds: (row) => row.group === group.key }],
);

export type RegionItem =
  | { kind: 'group'; key: BacklogSectionKey; label: string; count: number }
  | { kind: 'row'; row: BacklogRow };

/**
 * What the backlog region lists. In pickup order with chip `all` or `waiting`: a
 * header before each non-empty section. Otherwise: a flat list of the chip's rows, in
 * pickup order or sorted by the column.
 */
export function regionItems(
  rows: readonly BacklogRow[],
  options: { sort: IssueSort; chip: BacklogGroupKey | 'all' },
): RegionItem[] {
  const pickup = isPickupOrder(options.sort);
  if (pickup && (options.chip === 'all' || options.chip === 'waiting')) {
    const items: RegionItem[] = [];
    for (const group of SECTIONS) {
      const inGroup = rows.filter((r) => (options.chip === 'all' || r.group === options.chip) && group.holds(r));
      if (inGroup.length === 0) continue;
      items.push({ kind: 'group', key: group.key, label: group.label, count: inGroup.length });
      for (const row of inGroup) items.push({ kind: 'row', row });
    }
    return items;
  }
  const chosen = options.chip === 'all' ? [...rows] : rows.filter((r) => r.group === options.chip);
  if (!pickup) chosen.sort((a, b) => compareSortable(a, b, options.sort));
  return chosen.map((row) => ({ kind: 'row', row }));
}

/** How many rows will not start: the rows in Not released. */
export function willNotStartCount(rows: readonly BacklogRow[]): number {
  return rows.filter((r) => r.group === 'notReleased').length;
}
