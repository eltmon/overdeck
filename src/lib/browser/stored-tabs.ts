/**
 * The browser restore list's row shape and store seam (PAN-6037, PRD §5.9). A leaf module:
 * the host reads rows through `TabStore` at construction and writes through it as tabs
 * change; `tab-store.ts` implements it on `overdeck.db`.
 *
 * Rows decode one at a time, so a damaged row is skipped and never fails the host.
 */
import type { BrowserTabOwner, BrowserViewportSize } from '@overdeck/contracts';

import type { RestoredHistory } from './restored-history.js';

/** One `browser_tabs` row as stored. JSON columns are text. */
export interface StoredTabRow {
  readonly tab_id: string;
  readonly owner_kind: string;
  readonly owner_ref: string | null;
  readonly profile_id: string;
  readonly url: string | null;
  readonly title: string;
  readonly history_json: string | null;
  readonly scroll_json: string | null;
  readonly viewport_json: string;
  readonly hidden: number;
  readonly opener_tab_id: string | null;
  readonly position: number;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface StoredTabScroll {
  readonly x: number;
  readonly y: number;
}

/** A decoded restore-list entry. */
export interface StoredTab {
  readonly tabId: string;
  readonly owner: BrowserTabOwner;
  readonly profileId: string;
  readonly url: string | null;
  readonly title: string;
  readonly history: RestoredHistory | null;
  readonly scroll: StoredTabScroll | null;
  readonly viewport: BrowserViewportSize;
  readonly hidden: boolean;
  readonly openerTabId: string | null;
  readonly position: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type StoredTabPatch = Partial<Pick<StoredTab, 'url' | 'title' | 'history' | 'scroll' | 'viewport'>>;

/** Where the host keeps its restore list. Every method may reject; the host logs and goes on. */
export interface TabStore {
  readonly listRows: () => Promise<readonly StoredTabRow[]>;
  readonly insert: (tab: StoredTab) => Promise<void>;
  readonly update: (tabId: string, patch: StoredTabPatch) => Promise<void>;
  readonly remove: (tabId: string) => Promise<void>;
}

/** A store that keeps nothing (tests and hosts with no database). */
export const EMPTY_TAB_STORE: TabStore = {
  listRows: async () => [],
  insert: async () => {},
  update: async () => {},
  remove: async () => {},
};

export function ownerColumns(owner: BrowserTabOwner): { owner_kind: string; owner_ref: string | null } {
  if (owner.kind === 'conversation') return { owner_kind: 'conversation', owner_ref: owner.name };
  if (owner.kind === 'issue') return { owner_kind: 'issue', owner_ref: owner.issueId };
  return { owner_kind: 'floating', owner_ref: null };
}

function ownerOf(row: StoredTabRow): BrowserTabOwner {
  if (row.owner_kind === 'conversation' && row.owner_ref) return { kind: 'conversation', name: row.owner_ref };
  if (row.owner_kind === 'issue' && row.owner_ref) return { kind: 'issue', issueId: row.owner_ref };
  if (row.owner_kind === 'floating') return { kind: 'floating' };
  throw new Error(`unknown owner ${row.owner_kind}`);
}

function parseJson<T>(text: string | null, check: (value: unknown) => value is T, column: string): T | null {
  if (text === null) return null;
  const value: unknown = JSON.parse(text);
  if (!check(value)) throw new Error(`${column} has the wrong shape`);
  return value;
}

const isHistory = (value: unknown): value is RestoredHistory => {
  const history = value as RestoredHistory;
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray(history.entries) &&
    history.entries.every((entry) => typeof entry === 'string') &&
    Number.isInteger(history.index) &&
    history.index >= 0 &&
    history.index < history.entries.length
  );
};

const isScroll = (value: unknown): value is StoredTabScroll =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as StoredTabScroll).x === 'number' &&
  typeof (value as StoredTabScroll).y === 'number';

const isViewport = (value: unknown): value is BrowserViewportSize =>
  typeof value === 'object' &&
  value !== null &&
  Number.isInteger((value as BrowserViewportSize).width) &&
  Number.isInteger((value as BrowserViewportSize).height);

const finiteNumber = (value: unknown, column: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${column} is not a number`);
  return value;
};

/** Decodes one row; throws with the reason when it is damaged. */
export function decodeStoredTabRow(row: StoredTabRow): StoredTab {
  if (typeof row.tab_id !== 'string' || row.tab_id === '') throw new Error('tab_id is empty');
  const createdAt = finiteNumber(row.created_at, 'created_at');
  if (Number.isNaN(new Date(createdAt).getTime())) throw new Error('created_at is out of range');
  return {
    tabId: row.tab_id,
    owner: ownerOf(row),
    profileId: row.profile_id,
    url: row.url,
    title: row.title,
    history: parseJson(row.history_json, isHistory, 'history_json'),
    scroll: parseJson(row.scroll_json, isScroll, 'scroll_json'),
    viewport: parseJson(row.viewport_json, isViewport, 'viewport_json') ?? { width: 1280, height: 800 },
    hidden: row.hidden !== 0,
    openerTabId: row.opener_tab_id,
    position: finiteNumber(row.position, 'position'),
    createdAt,
    updatedAt: finiteNumber(row.updated_at, 'updated_at'),
  };
}

/** Rows to restore, in position order. Damaged rows are skipped with one warning in all. */
export async function readStoredTabs(store: TabStore, warn: (message: string) => void): Promise<StoredTab[]> {
  let rows: readonly StoredTabRow[];
  try {
    rows = await store.listRows();
  } catch (error) {
    warn(`[browser] could not read the restore list: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
  const tabs: StoredTab[] = [];
  const skipped: string[] = [];
  for (const row of rows) {
    try {
      tabs.push(decodeStoredTabRow(row));
    } catch (error) {
      skipped.push(`${row.tab_id} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  if (skipped.length > 0) warn(`[browser] skipped damaged restore-list rows: ${skipped.join(', ')}`);
  return tabs.sort((left, right) => left.position - right.position);
}
