/**
 * PAN-5986: the agent requests the dashboard holds, in `overdeck.db`
 * (`agent_requests`).
 *
 * This is the only module that reads or writes `agent_requests`. Rows are
 * written through by the dashboard's request store
 * (`src/dashboard/server/services/agent-requests.ts`) as a `request_secret`,
 * `link_machine` or `request_sign_in` request is created, ends, or is pruned, so
 * a pending request survives a dashboard restart.
 *
 * A row holds request metadata only, never a secret value: the table has no
 * column that can hold one, and a delivered secret's result is the path of
 * the file it was written to.
 *
 * The table is created here, idempotently, the first time each database handle
 * is used, rather than as a schema top-up in `infra.ts`: that file is at its
 * file-size ceiling (PAN-5986 D-11). `sign_in` (PAN-7797) and `url` (PAN-7838)
 * are added to a table that an older version created.
 *
 * `url` is the public address of a page the person opens in their own browser: a
 * sign-in with one has no tab and no `sign_in`, and a secret request may have
 * one. It may carry state, so it never goes into a log or an activity entry.
 */
import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';

export type StoredAgentRequestKind = 'secret' | 'machine-link' | 'sign-in';
export type StoredAgentRequestStatus =
  | 'pending'
  | 'delivered'
  | 'declined'
  | 'expired'
  | 'linked'
  /** Overdeck saw the page leave the sign-in. */
  | 'signed-in'
  /** The operator pressed Done. */
  | 'done'
  | 'tab-closed';

/** PAN-7797: what a sign-in request is about. `startOrigin` is an origin only; `doneUrl` is kept without query and hash. */
export interface SignInFacts {
  tabId: string;
  startOrigin: string | null;
  doneUrl: string | null;
  /** Why the sign-in must be in Overdeck's browser; null in a row from before PAN-7838. */
  why: string | null;
}

/** One stored request. No field can hold a secret value (PAN-5986 FR-4). */
export interface StoredAgentRequest {
  id: string;
  kind: StoredAgentRequestKind;
  agentId: string;
  agentKind: 'agent' | 'conversation';
  issueId: string | null;
  label: string;
  name: string | null;
  prompt: string | null;
  hint: string | null;
  /** Sign-ins in a tab of Overdeck's browser only. */
  signIn: SignInFacts | null;
  /** The page to open in the person's own browser: every other sign-in, and some secret requests. */
  url: string | null;
  ownerDir: string;
  createdAtMs: number;
  expiresAtMs: number;
  status: StoredAgentRequestStatus;
  endedAtMs: number | null;
  resultFile: string | null;
  resultMachine: { environmentId: string; label: string } | null;
}

export interface AgentRequestPersistence {
  /** Every row with a known kind, agent kind and status; rows with any other value are deleted. */
  loadAll(): StoredAgentRequest[];
  insert(record: StoredAgentRequest): void;
  settle(
    id: string,
    status: Exclude<StoredAgentRequestStatus, 'pending'>,
    endedAtMs: number,
    result: { file?: string; machine?: { environmentId: string; label: string } } | null,
  ): void;
  /** PAN-7797: a pending sign-in goes on in another tab. */
  moveSignIn(id: string, facts: SignInFacts): void;
  remove(ids: readonly string[]): void;
}

interface AgentRequestRow {
  id: string;
  kind: StoredAgentRequestKind;
  agent_id: string;
  agent_kind: 'agent' | 'conversation';
  issue_id: string | null;
  label: string;
  name: string | null;
  prompt: string | null;
  hint: string | null;
  owner_dir: string;
  created_at: number;
  expires_at: number;
  status: StoredAgentRequestStatus;
  ended_at: number | null;
  result_file: string | null;
  result_machine_environment_id: string | null;
  result_machine_label: string | null;
  /** JSON of `SignInFacts`. */
  sign_in: string | null;
  url: string | null;
}

/** There is deliberately no `value` column. */
const CREATE_TABLE = 'CREATE TABLE IF NOT EXISTS `agent_requests` (`id` text PRIMARY KEY NOT NULL, `kind` text NOT NULL, `agent_id` text NOT NULL, `agent_kind` text NOT NULL, `issue_id` text, `label` text NOT NULL, `name` text, `prompt` text, `hint` text, `owner_dir` text NOT NULL, `created_at` integer NOT NULL, `expires_at` integer NOT NULL, `status` text NOT NULL, `ended_at` integer, `result_file` text, `result_machine_environment_id` text, `result_machine_label` text)';

const tableReady = new WeakSet<SqliteDatabase>();

/**
 * The database at call time (a test's `OVERDECK_HOME` switch is honoured), with
 * the table created. A failed creation (for example a locked database) throws to
 * the caller and leaves the handle unmarked, so the next call tries again.
 */
function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLE);
    const columns = db.prepare('PRAGMA table_info(agent_requests)').all<{ name: string }>();
    if (!columns.some((column) => column.name === 'sign_in')) db.exec('ALTER TABLE `agent_requests` ADD COLUMN `sign_in` text');
    if (!columns.some((column) => column.name === 'url')) db.exec('ALTER TABLE `agent_requests` ADD COLUMN `url` text');
    tableReady.add(db);
  }
  return db;
}

/** The stored facts, or null for a row without them or with facts of another shape. */
function signInFacts(json: string | null): SignInFacts | null {
  if (json === null) return null;
  try {
    const facts = JSON.parse(json) as Partial<SignInFacts> | null;
    if (typeof facts?.tabId !== 'string') return null;
    return { tabId: facts.tabId, startOrigin: facts.startOrigin ?? null, doneUrl: facts.doneUrl ?? null, why: facts.why ?? null };
  } catch {
    return null;
  }
}

function fromRow(row: AgentRequestRow): StoredAgentRequest {
  return {
    id: row.id,
    kind: row.kind,
    agentId: row.agent_id,
    agentKind: row.agent_kind,
    issueId: row.issue_id,
    label: row.label,
    name: row.name,
    prompt: row.prompt,
    hint: row.hint,
    signIn: signInFacts(row.sign_in),
    url: row.url,
    ownerDir: row.owner_dir,
    createdAtMs: row.created_at,
    expiresAtMs: row.expires_at,
    status: row.status,
    endedAtMs: row.ended_at,
    resultFile: row.result_file,
    resultMachine: row.result_machine_environment_id !== null && row.result_machine_label !== null
      ? { environmentId: row.result_machine_environment_id, label: row.result_machine_label }
      : null,
  };
}

export const agentRequestRecords: AgentRequestPersistence = {
  loadAll() {
    const db = database();
    db.prepare(`
      DELETE FROM agent_requests
      WHERE kind NOT IN ('secret', 'machine-link', 'sign-in')
        OR agent_kind NOT IN ('agent', 'conversation')
        OR status NOT IN ('pending', 'delivered', 'declined', 'expired', 'linked', 'signed-in', 'done', 'tab-closed')
    `).run();
    const rows = db.prepare('SELECT * FROM agent_requests ORDER BY created_at ASC, id ASC').all<AgentRequestRow>();
    return rows.map(fromRow);
  },

  insert(record) {
    database().prepare(`
      INSERT INTO agent_requests (
        id, kind, agent_id, agent_kind, issue_id, label, name, prompt, hint, owner_dir,
        created_at, expires_at, status, ended_at, result_file, result_machine_environment_id, result_machine_label,
        sign_in, url
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id,
      record.kind,
      record.agentId,
      record.agentKind,
      record.issueId,
      record.label,
      record.name,
      record.prompt,
      record.hint,
      record.ownerDir,
      record.createdAtMs,
      record.expiresAtMs,
      record.status,
      record.endedAtMs,
      record.resultFile,
      record.resultMachine?.environmentId ?? null,
      record.resultMachine?.label ?? null,
      record.signIn ? JSON.stringify(record.signIn) : null,
      record.url,
    );
  },

  settle(id, status, endedAtMs, result) {
    database().prepare(`
      UPDATE agent_requests
      SET status = ?, ended_at = ?, result_file = ?, result_machine_environment_id = ?, result_machine_label = ?
      WHERE id = ?
    `).run(
      status,
      endedAtMs,
      result?.file ?? null,
      result?.machine?.environmentId ?? null,
      result?.machine?.label ?? null,
      id,
    );
  },

  moveSignIn(id, facts) {
    database().prepare('UPDATE agent_requests SET sign_in = ? WHERE id = ?').run(JSON.stringify(facts), id);
  },

  remove(ids) {
    if (ids.length === 0) return;
    database().prepare(`DELETE FROM agent_requests WHERE id IN (${ids.map(() => '?').join(', ')})`).run(...ids);
  },
};
