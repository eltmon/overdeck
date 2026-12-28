/**
 * The browser restore list's row shape and store seam (PAN-6037, PRD §5.9). A leaf module:
 * the host reads rows through `TabStore` at construction and writes through it as tabs
 * change; `tab-store.ts` implements it on `overdeck.db`.
 *
 * Rows decode one at a time, so a damaged row is skipped and never fails the host.
 * PAN-6039: `chrome_json` keeps a tab's viewport setting and mute; a damaged value restores the
 * tab with the defaults instead of skipping it.
 * PAN-6047: `execution_environment_id` is the linked machine a tab browses through (null: this
 * machine). The link's label is not stored; `storedExecutionHost` reads it when the snapshot is built.
 */
import {
  BrowserViewportSetting,
  FILL_BROWSER_VIEWPORT,
  LOCAL_BROWSER_EXECUTION_HOST,
  type BrowserExecutionHost,
  type BrowserTabOwner,
  type BrowserTabSnapshot,
  type BrowserViewportSize,
} from '@overdeck/contracts';
import { Option, Schema } from 'effect';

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
  /** PAN-6039; absent in rows written before the column existed. */
  readonly chrome_json?: string | null;
  /** PAN-6047; null or absent: this machine. */
  readonly execution_environment_id?: string | null;
}

export interface StoredTabScroll {
  readonly x: number;
  readonly y: number;
}

/** PAN-6039: the chrome state the restore list keeps. */
export interface StoredTabChrome {
  readonly viewportSetting: BrowserViewportSetting;
  readonly muted: boolean;
}

export const DEFAULT_STORED_TAB_CHROME: StoredTabChrome = { viewportSetting: FILL_BROWSER_VIEWPORT, muted: false };

const decodeChrome = Schema.decodeUnknownOption(
  Schema.Struct({ viewportSetting: BrowserViewportSetting, muted: Schema.Boolean }),
);

/** The row's chrome state; `damaged` when the column holds something that is not one. */
export function decodeStoredChrome(text: string | null | undefined): { readonly chrome: StoredTabChrome; readonly damaged: boolean } {
  if (text === null || text === undefined) return { chrome: DEFAULT_STORED_TAB_CHROME, damaged: false };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { chrome: DEFAULT_STORED_TAB_CHROME, damaged: true };
  }
  const decoded = decodeChrome(value);
  return Option.isSome(decoded) ? { chrome: decoded.value, damaged: false } : { chrome: DEFAULT_STORED_TAB_CHROME, damaged: true };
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
  /** PAN-6039: decoded rows always carry it; a new tab's insert may leave it out (defaults). */
  readonly chrome?: StoredTabChrome;
  /** PAN-6047: the linked machine's environment id; null or absent: this machine. */
  readonly executionEnvironmentId?: string | null;
}

/** The label of a tab whose linked machine is no longer linked. */
export const UNLINKED_MACHINE_LABEL = 'unlinked machine';

/** The execution host of a stored tab; `labelFor` reads the link's label (null when unlinked). */
export function storedExecutionHost(
  environmentId: string | null | undefined,
  labelFor: (environmentId: string) => string | null,
): BrowserExecutionHost {
  if (environmentId === null || environmentId === undefined || environmentId === '') return LOCAL_BROWSER_EXECUTION_HOST;
  return { kind: 'linked', environmentId, label: labelFor(environmentId) ?? UNLINKED_MACHINE_LABEL };
}

/** The `execution_environment_id` value of an execution host. */
export function executionEnvironmentIdOf(host: BrowserExecutionHost): string | null {
  return host.kind === 'linked' ? host.environmentId : null;
}

/** The address a tab shows or last showed; null for a blank tab. */
export function snapshotUrl(snapshot: BrowserTabSnapshot): string | null {
  if (snapshot.lifecycle._tag === 'Crashed') return snapshot.lifecycle.url;
  return snapshot.navStatus._tag === 'Idle' ? null : snapshot.navStatus.url;
}

/** The restore-list entry of a tab that was just opened at `url`. */
export function newStoredTab(snapshot: BrowserTabSnapshot, url: string | null, now: number): StoredTab {
  const createdAt = Date.parse(snapshot.createdAt);
  return {
    tabId: snapshot.tabId,
    owner: snapshot.owner,
    profileId: snapshot.profileId,
    url,
    title: '',
    history: null,
    scroll: null,
    viewport: snapshot.viewport,
    hidden: snapshot.hidden,
    openerTabId: snapshot.openerTabId ?? null,
    // Open order; restored tabs list in it.
    position: createdAt,
    createdAt,
    updatedAt: now,
    executionEnvironmentId: executionEnvironmentIdOf(snapshot.executionHost),
  };
}

export type StoredTabPatch = Partial<Pick<StoredTab, 'url' | 'title' | 'history' | 'scroll' | 'viewport' | 'chrome'>>;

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
  // PAN-6039 D-18: a floating tab's group rides in owner_ref.
  return { owner_kind: 'floating', owner_ref: owner.group ?? null };
}

function ownerOf(row: StoredTabRow): BrowserTabOwner {
  if (row.owner_kind === 'conversation' && row.owner_ref) return { kind: 'conversation', name: row.owner_ref };
  if (row.owner_kind === 'issue' && row.owner_ref) return { kind: 'issue', issueId: row.owner_ref };
  if (row.owner_kind === 'floating') return row.owner_ref ? { kind: 'floating', group: row.owner_ref } : { kind: 'floating' };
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

/**
 * Decodes one row; throws with the reason when it is damaged. A damaged `chrome_json` alone
 * decodes to the default chrome and calls `onDamagedChrome`.
 */
export function decodeStoredTabRow(row: StoredTabRow, onDamagedChrome?: () => void): StoredTab {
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
    chrome: chromeOf(row, onDamagedChrome),
    executionEnvironmentId: row.execution_environment_id ?? null,
  };
}

function chromeOf(row: StoredTabRow, onDamaged: (() => void) | undefined): StoredTabChrome {
  const { chrome, damaged } = decodeStoredChrome(row.chrome_json);
  if (damaged) onDamaged?.();
  return chrome;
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
  const defaultedChrome: string[] = [];
  for (const row of rows) {
    try {
      tabs.push(decodeStoredTabRow(row, () => defaultedChrome.push(row.tab_id)));
    } catch (error) {
      skipped.push(`${row.tab_id} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  if (skipped.length > 0) warn(`[browser] skipped damaged restore-list rows: ${skipped.join(', ')}`);
  if (defaultedChrome.length > 0) {
    warn(`[browser] restored tabs with default chrome (damaged chrome_json): ${defaultedChrome.join(', ')}`);
  }
  return tabs.sort((left, right) => left.position - right.position);
}
