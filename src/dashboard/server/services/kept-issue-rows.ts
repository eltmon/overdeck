/**
 * PAN-7559: the GitHub issues that `cache.db` keeps over a restart, one row each.
 *
 * A repository has two lists, the open issues and the recently closed ones. A
 * refresh usually changes one issue of a thousand, so only rows that changed
 * are written. The kept lists stay in memory, and a row that is still the same
 * object is not even compared: rows are replaced, never changed in place.
 *
 * Versions before PAN-7559 kept each list as one entry of `api_cache`, and all
 * rows once more under `issues`. Where such an entry exists, an older version
 * ran last, and the saved cursors follow it: it wins over the rows, and the
 * next save replaces it. The poll times of such a version go in the same step:
 * with them, but without lists, it would show a repository without issues and
 * read it only after its next change.
 */
import type { SqliteDatabase, SqliteStatement } from '../../../lib/database/driver.js';
import type { IssueRow } from './github-issue-changes.js';

export type IssueListState = 'open' | 'closed';

/** A row as `gitHubIssueRow` makes it; only these fields matter here. */
export interface KeptIssue extends IssueRow {
  id?: string;
  sourceRepo?: string;
}

export interface KeptIssueList {
  data: KeptIssue[];
  etag?: string | undefined;
  lastFetchedAt: string;
}

type KeptLists = Partial<Record<IssueListState, KeptIssueList>>;

// Open first: an issue that moved between the lists then ends in the right one.
const STATES = ['open', 'closed'] as const;
const COMBINED_KEY = 'issues';
/** The poll times as versions before PAN-7559 keep them. */
export const OLD_POLLS_KEY = 'issue-polls';
const oldKeyOf = (repository: string, state: IssueListState): string => `github:${state}:${repository}`;
const idOf = (row: KeptIssue): string => row.id ?? row.identifier;

export class KeptIssueRows {
  readonly #db: SqliteDatabase;
  readonly #statements: Record<'lists' | 'rows' | 'oldEntry' | 'putRow' | 'deleteRow' | 'putList' | 'deleteOldEntry', SqliteStatement>;
  readonly #known = new Map<string, KeptLists>();
  /** Repositories whose lists came from an older version, and are not in the tables yet. */
  readonly #old = new Set<string>();
  #oldEntriesGone = false;

  /** `db` has the table `api_cache`. */
  constructor(db: SqliteDatabase) {
    this.#db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS issue_rows (
        repository TEXT NOT NULL,
        id TEXT NOT NULL,
        state TEXT NOT NULL,
        updated_at TEXT,
        data TEXT NOT NULL,
        PRIMARY KEY (repository, id)
      );

      CREATE TABLE IF NOT EXISTS issue_lists (
        repository TEXT NOT NULL,
        state TEXT NOT NULL,
        etag TEXT,
        fetched_at TEXT NOT NULL,
        PRIMARY KEY (repository, state)
      );
    `);
    this.#statements = {
      lists: db.prepare('SELECT state, etag, fetched_at FROM issue_lists WHERE repository = ?'),
      rows: db.prepare('SELECT data FROM issue_rows WHERE repository = ? AND state = ? ORDER BY updated_at DESC, id'),
      oldEntry: db.prepare(`SELECT data, etag, last_fetched_at FROM api_cache WHERE tracker = 'github' AND cache_key = ?`),
      putRow: db.prepare(`
        INSERT INTO issue_rows (repository, id, state, updated_at, data) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(repository, id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at, data = excluded.data
      `),
      deleteRow: db.prepare('DELETE FROM issue_rows WHERE repository = ? AND id = ? AND state = ?'),
      putList: db.prepare(`
        INSERT INTO issue_lists (repository, state, etag, fetched_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(repository, state) DO UPDATE SET etag = excluded.etag, fetched_at = excluded.fetched_at
      `),
      deleteOldEntry: db.prepare(`DELETE FROM api_cache WHERE tracker = 'github' AND cache_key = ?`),
    };
  }

  /** The kept list, or null when this repository's was never read. The caller must not change it or its rows. */
  list(repository: string, state: IssueListState): KeptIssueList | null {
    return this.#listsOf(repository)[state] ?? null;
  }

  /** Keep these lists as read just now. A list that is not named stays as it is. */
  save(repository: string, read: Partial<Record<IssueListState, { rows: KeptIssue[]; etag?: string | undefined }>>): void {
    const known = this.#listsOf(repository);
    const fromOldVersion = this.#old.has(repository);
    const lastFetchedAt = new Date().toISOString();
    const next: KeptLists = { ...known };
    const { putRow, deleteRow, putList, deleteOldEntry } = this.#statements;
    this.#db.transaction(() => {
      if (fromOldVersion) this.#deleteRows(repository);
      // A list of an older version that was not read now goes first: an issue may have moved out of it, and what was just read must win.
      for (const state of [...STATES.filter((each) => !read[each]), ...STATES.filter((each) => read[each])]) {
        const answer = read[state];
        const list = answer ? { data: answer.rows, etag: answer.etag, lastFetchedAt } : known[state];
        if (!list || (!answer && !fromOldVersion)) continue;
        const before = new Map<string, KeptIssue>(fromOldVersion ? [] : known[state]?.data.map((row) => [idOf(row), row]));
        for (const row of list.data) {
          const id = idOf(row);
          const old = before.get(id);
          before.delete(id);
          if (old === row) continue;
          const text = JSON.stringify(row);
          if (!old || JSON.stringify(old) !== text) putRow.run(repository, id, state, row.updatedAt ?? null, text);
        }
        for (const id of before.keys()) deleteRow.run(repository, id, state);
        putList.run(repository, state, list.etag ?? null, list.lastFetchedAt);
        next[state] = list;
      }
      if (fromOldVersion) for (const key of [...STATES.map((state) => oldKeyOf(repository, state)), OLD_POLLS_KEY]) deleteOldEntry.run(key);
    })();
    this.#known.set(repository, next);
    this.#old.delete(repository);
  }

  /** Remove the list of all rows and the poll times that older versions kept, once each of these repositories has its own lists. */
  dropOldEntries(repositories: readonly string[]): void {
    if (this.#oldEntriesGone || !repositories.every((repository) => STATES.every((state) => this.list(repository, state)))) return;
    for (const key of [COMBINED_KEY, OLD_POLLS_KEY]) this.#statements.deleteOldEntry.run(key);
    this.#oldEntriesGone = true;
  }

  /** The kept rows of every repository. */
  all(): KeptIssue[] {
    const repositories = new Set(this.#db.prepare(`
      SELECT repository FROM issue_lists
      UNION SELECT substr(cache_key, instr(substr(cache_key, 8), ':') + 8) FROM api_cache
        WHERE tracker = 'github' AND (cache_key LIKE 'github:open:%' OR cache_key LIKE 'github:closed:%')
    `).all<{ repository: string }>().map((row) => row.repository));
    const combined = this.#oldEntry(COMBINED_KEY)?.data ?? [];
    return [
      ...[...repositories].flatMap((repository) => STATES.flatMap((state) => this.list(repository, state)?.data ?? [])),
      ...(Array.isArray(combined) ? combined.filter((row) => !repositories.has(row.sourceRepo ?? '')) : []),
    ];
  }

  clear(): void {
    this.#db.transaction(() => {
      this.#db.exec('DELETE FROM issue_rows; DELETE FROM issue_lists;');
    })();
    this.#known.clear();
    this.#old.clear();
  }

  #deleteRows(repository: string): void {
    this.#db.prepare('DELETE FROM issue_rows WHERE repository = ?').run(repository);
    this.#db.prepare('DELETE FROM issue_lists WHERE repository = ?').run(repository);
  }

  #oldEntry(key: string): KeptIssueList | null {
    const entry = this.#statements.oldEntry.get<{ data: string; etag: string | null; last_fetched_at: string }>(key);
    return entry ? { data: JSON.parse(entry.data) as KeptIssue[], etag: entry.etag ?? undefined, lastFetchedAt: entry.last_fetched_at } : null;
  }

  #listsOf(repository: string): KeptLists {
    const known = this.#known.get(repository);
    if (known) return known;
    const lists: KeptLists = {};
    for (const state of STATES) {
      const entry = this.#oldEntry(oldKeyOf(repository, state));
      if (entry) lists[state] = entry;
    }
    if (lists.open || lists.closed) {
      this.#old.add(repository);
    } else {
      for (const { state, etag, fetched_at: lastFetchedAt } of this.#statements.lists.all<{ state: IssueListState; etag: string | null; fetched_at: string }>(repository)) {
        const data = this.#statements.rows.all<{ data: string }>(repository, state).map((row) => JSON.parse(row.data) as KeptIssue);
        lists[state] = { data, etag: etag ?? undefined, lastFetchedAt };
      }
    }
    this.#known.set(repository, lists);
    return lists;
  }
}
