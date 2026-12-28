/**
 * PAN-7711 D-5: the addresses of tabs that Overdeck closed because their work was finished, in
 * `overdeck.db`. The History sheet of the owner lists them and can reopen them. A tab that a person
 * closed is not here. At most 500 rows; the oldest go first.
 *
 * Not kept: incognito and hidden tabs, blank tabs, extension pages, and a document whose file is no
 * longer known. A local document is kept as its `file:///` address, because its live address ends
 * with the server.
 *
 * Like history-store.ts, the module creates its table with the idempotent `runSchemaTopUp`.
 */
import { randomUUID } from 'node:crypto';

import { INCOGNITO_BROWSER_PROFILE_ID, type BrowserClosedTab, type BrowserTabOwner, type BrowserTabSnapshot } from '@overdeck/contracts';

import { getOverdeckDatabase, runSchemaTopUp } from '../overdeck/infra.js';
import { documentAddressOf, isDocumentUrl } from './documents/document-grants.js';
import { createOwnerProject } from './owner-project.js';
import { executionEnvironmentIdOf, ownerColumns, snapshotUrl, storedExecutionHost } from './stored-tabs.js';

export const CLOSED_TABS_MAX_ROWS = 500;

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS `browser_closed_tabs` (`closed_tab_id` text PRIMARY KEY NOT NULL, `owner_kind` text NOT NULL, `owner_ref` text, `project_key` text, `profile_id` text NOT NULL, `url` text NOT NULL, `title` text NOT NULL DEFAULT \'\', `execution_environment_id` text, `closed_at` integer NOT NULL)',
  'CREATE INDEX IF NOT EXISTS `browser_closed_tabs_owner` ON `browser_closed_tabs` (`owner_kind`, `owner_ref`, `closed_at`)',
];

type Database = ReturnType<typeof getOverdeckDatabase>;
let ensured: Database | null = null;

function ensureTable(db: Database): Database {
  if (ensured !== db) {
    for (const statement of SCHEMA) runSchemaTopUp(db, statement);
    ensured = db;
  }
  return db;
}

const database = (): Database => ensureTable(getOverdeckDatabase());

/** Deletes a profile's closed tabs; `deleteProfileRows` calls it in its transaction. */
export function deleteClosedTabsForProfile(db: Database, profileId: string): void {
  ensureTable(db).prepare('DELETE FROM browser_closed_tabs WHERE profile_id = ?').run(profileId);
}

interface ClosedTabRow {
  readonly closed_tab_id: string;
  readonly profile_id: string;
  readonly url: string;
  readonly title: string;
  readonly execution_environment_id: string | null;
  readonly closed_at: number;
}

export interface ClosedTabStore {
  /** Keeps the tab's address. Null: there is nothing to keep, and the tab may close without a row. Rejects when the write fails. */
  readonly record: (snapshot: BrowserTabSnapshot) => Promise<string | null>;
  /** The owner's closed tabs, newest first. */
  readonly list: (owner: BrowserTabOwner) => Promise<BrowserClosedTab[]>;
  readonly remove: (closedTabId: string) => Promise<boolean>;
  /** Deletes the project's rows, or every row; returns how many. */
  readonly clear: (project?: string) => Promise<number>;
}

export interface ClosedTabStoreOptions {
  readonly now?: () => number;
  readonly projectForOwner?: (owner: BrowserTabOwner) => Promise<string | null>;
  /** A linked machine's label by environment id; null when it is no longer linked. */
  readonly linkLabel?: (environmentId: string) => string | null;
}

/** The address worth keeping, or null. */
function addressOf(snapshot: BrowserTabSnapshot): string | null {
  if (snapshot.hidden || snapshot.profileId === INCOGNITO_BROWSER_PROFILE_ID) return null;
  const url = snapshotUrl(snapshot);
  if (url === null || url === '' || /^(about|chrome-extension):/i.test(url)) return null;
  return isDocumentUrl(url) ? documentAddressOf(url) : url;
}

/** Issue ids are kept in upper case, whatever the caller wrote. */
const columnsOf = (owner: BrowserTabOwner) =>
  ownerColumns(owner.kind === 'issue' ? { kind: 'issue', issueId: owner.issueId.toUpperCase() } : owner);

export function createSqliteClosedTabStore(options: ClosedTabStoreOptions = {}): ClosedTabStore {
  const now = options.now ?? Date.now;
  const projectForOwner = options.projectForOwner ?? createOwnerProject();
  const linkLabel = options.linkLabel ?? (() => null);
  return {
    record: async (snapshot) => {
      const url = addressOf(snapshot);
      if (url === null) return null;
      const projectKey = await projectForOwner(snapshot.owner);
      const owner = columnsOf(snapshot.owner);
      const title = snapshot.navStatus._tag === 'Idle' ? '' : snapshot.navStatus.title;
      const closedTabId = randomUUID();
      const db = database();
      db.transaction(() => {
        db.prepare(
          `INSERT INTO browser_closed_tabs (closed_tab_id, owner_kind, owner_ref, project_key, profile_id, url, title, execution_environment_id, closed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(closedTabId, owner.owner_kind, owner.owner_ref, projectKey, snapshot.profileId, url, title, executionEnvironmentIdOf(snapshot.executionHost), now());
        db.prepare(
          'DELETE FROM browser_closed_tabs WHERE closed_tab_id IN (SELECT closed_tab_id FROM browser_closed_tabs ORDER BY closed_at DESC, rowid DESC LIMIT -1 OFFSET ?)',
        ).run(CLOSED_TABS_MAX_ROWS);
      })();
      return closedTabId;
    },
    list: async (owner) => {
      const { owner_kind, owner_ref } = columnsOf(owner);
      const rows = database()
        .prepare('SELECT * FROM browser_closed_tabs WHERE owner_kind = ? AND owner_ref = ? ORDER BY closed_at DESC, rowid DESC')
        .all(owner_kind, owner_ref) as ClosedTabRow[];
      return rows.map((row) => ({
        closedTabId: row.closed_tab_id,
        url: row.url,
        title: row.title,
        profileId: row.profile_id,
        closedAt: new Date(row.closed_at).toISOString(),
        executionHost: storedExecutionHost(row.execution_environment_id, linkLabel),
      }));
    },
    remove: async (closedTabId) => database().prepare('DELETE FROM browser_closed_tabs WHERE closed_tab_id = ?').run(closedTabId).changes > 0,
    clear: async (project) =>
      (project === undefined
        ? database().prepare('DELETE FROM browser_closed_tabs').run()
        : database().prepare('DELETE FROM browser_closed_tabs WHERE project_key = ?').run(project)
      ).changes,
  };
}
