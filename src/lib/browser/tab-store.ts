/**
 * The browser restore list in `overdeck.db` (PAN-6037, PRD §5.9). Open tabs are user data
 * (epic D7): after a server restart they come back as Unloaded{restored} with their URL,
 * title, history and scroll position.
 *
 * `infra.ts` is at its size cap, so this module creates the `browser_tabs` table itself, once
 * per database handle, with the idempotent `runSchemaTopUp`. PAN-6039 adds `chrome_json` (the
 * tab's viewport setting and mute) the same way, and PAN-6047 `execution_environment_id` (the
 * linked machine the tab browses through; null is this machine).
 */
import { getOverdeckDatabase, runSchemaTopUp } from '../overdeck/infra.js';
import { ownerColumns, type StoredTab, type StoredTabPatch, type StoredTabRow, type TabStore } from './stored-tabs.js';

const CREATE_BROWSER_TABS =
  'CREATE TABLE IF NOT EXISTS `browser_tabs` (`tab_id` text PRIMARY KEY NOT NULL, `owner_kind` text NOT NULL, `owner_ref` text, `profile_id` text NOT NULL, `url` text, `title` text NOT NULL DEFAULT \'\', `history_json` text, `scroll_json` text, `viewport_json` text NOT NULL, `hidden` integer NOT NULL DEFAULT 0, `opener_tab_id` text, `position` integer NOT NULL, `created_at` integer NOT NULL, `updated_at` integer NOT NULL)';

const ADD_CHROME_JSON = 'ALTER TABLE `browser_tabs` ADD COLUMN `chrome_json` text';
const ADD_EXECUTION_ENVIRONMENT_ID = 'ALTER TABLE `browser_tabs` ADD COLUMN `execution_environment_id` text';

type Database = ReturnType<typeof getOverdeckDatabase>;
let ensured: Database | null = null;

function database(): Database {
  const db = getOverdeckDatabase();
  if (ensured !== db) {
    runSchemaTopUp(db, CREATE_BROWSER_TABS);
    runSchemaTopUp(db, ADD_CHROME_JSON);
    runSchemaTopUp(db, ADD_EXECUTION_ENVIRONMENT_ID);
    ensured = db;
  }
  return db;
}

const json = (value: unknown) => (value === null || value === undefined ? null : JSON.stringify(value));

export function createSqliteTabStore(now: () => number = Date.now): TabStore {
  return {
    listRows: async () =>
      database().prepare('SELECT * FROM browser_tabs ORDER BY position, created_at').all() as StoredTabRow[],
    insert: async (tab: StoredTab) => {
      const owner = ownerColumns(tab.owner);
      database()
        .prepare(
          `INSERT OR REPLACE INTO browser_tabs (tab_id, owner_kind, owner_ref, profile_id, url, title, history_json, scroll_json, viewport_json, hidden, opener_tab_id, position, created_at, updated_at, chrome_json, execution_environment_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          tab.tabId,
          owner.owner_kind,
          owner.owner_ref,
          tab.profileId,
          tab.url,
          tab.title,
          json(tab.history),
          json(tab.scroll),
          JSON.stringify(tab.viewport),
          tab.hidden ? 1 : 0,
          tab.openerTabId,
          tab.position,
          tab.createdAt,
          tab.updatedAt,
          json(tab.chrome),
          tab.executionEnvironmentId ?? null,
        );
    },
    update: async (tabId: string, patch: StoredTabPatch) => {
      const sets: string[] = [];
      const values: unknown[] = [];
      if (patch.url !== undefined) {
        sets.push('url = ?');
        values.push(patch.url);
      }
      if (patch.title !== undefined) {
        sets.push('title = ?');
        values.push(patch.title);
      }
      if (patch.history !== undefined) {
        sets.push('history_json = ?');
        values.push(json(patch.history));
      }
      if (patch.scroll !== undefined) {
        sets.push('scroll_json = ?');
        values.push(json(patch.scroll));
      }
      if (patch.viewport !== undefined) {
        sets.push('viewport_json = ?');
        values.push(JSON.stringify(patch.viewport));
      }
      if (patch.chrome !== undefined) {
        sets.push('chrome_json = ?');
        values.push(JSON.stringify({ viewportSetting: patch.chrome.viewportSetting, muted: patch.chrome.muted }));
      }
      if (sets.length === 0) return;
      database()
        .prepare(`UPDATE browser_tabs SET ${sets.join(', ')}, updated_at = ? WHERE tab_id = ?`)
        .run(...values, now(), tabId);
    },
    remove: async (tabId: string) => {
      database().prepare('DELETE FROM browser_tabs WHERE tab_id = ?').run(tabId);
    },
  };
}
