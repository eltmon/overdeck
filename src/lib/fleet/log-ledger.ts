/**
 * The delegation log (PAN-8211): one row for each piece of work that somebody hands to a worker, a
 * linked machine or an external A2A agent, in `overdeck.db` (`delegation_log`, `delegation_log_text`).
 * This is the only module that writes the two tables.
 *
 * The id exists before Overdeck decides anything, so a refusal has a row too. The door that takes the
 * request opens the row (`log-open.ts`) and hands the id on; whoever comes later writes to that row:
 * - `admit` moves it from `queued` to `running` just before the launch, in one statement. `cancel` can
 *   only win before that, so a canceled delegation never starts and a started one is never `canceled`.
 * - A change at a vendor with one owner (PAN-8213) keeps its whole chain here: `write` says at which account and for which
 *   owner, and `step` adds each question, decision, grant and result. `owner-route.ts` and the broker write them.
 * - While every place at the target is taken, the row stays `queued` and `waits` says so (PAN-8212, `queue-admit.ts`).
 * - A report or a receipt finds the row by the worker id. The same one twice changes nothing.
 * - The same request again within an hour after it was refused goes on with the same row (`attempts`).
 *
 * The log is a record for people. Nothing decides from it except a cancellation. A write that fails is
 * logged and never stops the work, and `admit` then lets the work go on.
 *
 * - A step of a playbook (PAN-8214) has the playbook, its version, the run and the step. `playbooks-run.ts` sets them, never a request.
 *
 * What is kept: the start of the task without secrets, and with `delegation_log.full_text: true` also
 * the whole task without secrets. Both go after `delegation_log.retention_days` (30): a read leaves out
 * older rows, the next new row or read deletes them, and a trigger deletes the text with its row. Turning
 * `full_text` off deletes the stored texts. A config that cannot be read deletes nothing. Amounts are not stored (`delegation-usage.ts`).
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import {
  DELEGATION_EXPORT_MAX, type DelegationDecision, type DelegationDirection, type DelegationLogOutcome, type DelegationLogRecord, type DelegationLogState, type DelegationMatch, type DelegationParty, type DelegationPlaybook, type DelegationPolicyReceipt,
  type DelegationRoute, type DelegationSelection, type DelegationWrite,
} from '@overdeck/contracts';
import yaml from 'js-yaml';

import { DEFAULT_NORMALIZED_DELEGATION_LOG, type NormalizedDelegationLogConfig, normalizeDelegationLogConfig, type YamlDelegationLogConfig } from '../config-yaml/delegation-log.js';
import { getGlobalConfigPath, loadConfigSync } from '../config-yaml.js';
import type { SqliteDatabase } from '../database/driver.js';
import { delegationUsageOf, UNKNOWN_USAGE } from '../overdeck/delegation-usage.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import { getOverdeckDatabasePath } from '../overdeck/paths.js';
import { redactSensitiveText } from '../secret-redaction.js';

export const SUMMARY_MAX = 200;
const REASON_MAX = 300;
/** For the words of a request that are not its task: a model, a machine, a tag. */
const LABEL_MAX = 120;
const DAY_MS = 86_400_000;
/** Decisions of earlier tries that a row keeps. */
const EARLIER_MAX = 5;
/** The same request after a refusal is a retry for this long; later it is a new delegation. */
export const RETRY_JOIN_MS = 3_600_000;
/** A row that nobody admitted for this long belongs to a process that ended. One that stands in line has a deadline of its own (`queue-admit.ts`). */
export const QUEUE_LOST_MS = 3_600_000;
export const LIST_MAX = 200;
/** A config file that is missing or empty for less than this may be one that somebody saves just now. */
export const NO_CONFIG_MS = 60_000;

const CREATE = [
  'CREATE TABLE IF NOT EXISTS `delegation_log` (`id` text PRIMARY KEY NOT NULL, `fingerprint` text NOT NULL, `revision` integer NOT NULL, `direction` text NOT NULL, `route` text NOT NULL, `parent_id` text, `caller_kind` text NOT NULL, `caller_id` text NOT NULL, `caller_label` text NOT NULL, `caller_model` text, `project_key` text, `issue_id` text, `target_kind` text NOT NULL, `target_id` text NOT NULL, `target_label` text NOT NULL, `target_model` text, `capabilities` text NOT NULL, `selection` text NOT NULL, `playbook_id` text, `playbook_step` text, `worker_id` text, `summary` text NOT NULL, `state` text NOT NULL, `outcome` text, `reason` text, `decisions` text NOT NULL, `attempts` integer NOT NULL, `receipt_seq` integer NOT NULL, `requested_at` integer NOT NULL, `queued_at` integer NOT NULL, `started_at` integer, `ended_at` integer)',
  'CREATE INDEX IF NOT EXISTS `delegation_log_time_idx` ON `delegation_log` (`requested_at`, `id`)',
  'CREATE INDEX IF NOT EXISTS `delegation_log_worker_idx` ON `delegation_log` (`worker_id`, `started_at`)',
  'CREATE INDEX IF NOT EXISTS `delegation_log_fingerprint_idx` ON `delegation_log` (`fingerprint`, `requested_at`)',
  'CREATE TABLE IF NOT EXISTS `delegation_log_text` (`delegation_id` text PRIMARY KEY NOT NULL, `body` text NOT NULL)',
  'CREATE TRIGGER IF NOT EXISTS `delegation_log_text_goes` AFTER DELETE ON `delegation_log` BEGIN DELETE FROM `delegation_log_text` WHERE `delegation_id` = OLD.`id`; END',
].join(';\n');
/** PAN-8214; an older table has neither. */
const PLAYBOOK_COLUMNS = { playbook_revision: 'integer', playbook_run: 'text' };

export interface DelegationRow {
  id: string;
  revision: number;
  direction: DelegationDirection;
  route: DelegationRoute;
  parent_id: string | null;
  caller_kind: string;
  caller_id: string;
  caller_label: string;
  caller_model: string | null;
  project_key: string | null;
  issue_id: string | null;
  target_kind: string;
  target_id: string;
  target_label: string;
  target_model: string | null;
  capabilities: string;
  selection: string;
  playbook_id: string | null;
  playbook_step: string | null;
  playbook_revision: number | null;
  playbook_run: string | null;
  worker_id: string | null;
  summary: string;
  state: DelegationLogState;
  outcome: DelegationLogOutcome | null;
  reason: string | null;
  decisions: string;
  attempts: number;
  requested_at: number;
  queued_at: number;
  started_at: number | null;
  ended_at: number | null;
}

export interface NewDelegation {
  direction: DelegationDirection;
  route: DelegationRoute;
  parentId: string | null;
  caller: DelegationParty;
  callerModel: string | null;
  projectKey: string | null;
  issueId: string | null;
  target: DelegationParty;
  capabilities: readonly string[];
  selection: DelegationSelection;
  playbook?: DelegationPlaybook | null;
  /** Never stored as it is. */
  task: string;
  /** Other inputs that make it another request. Only the fingerprint knows them. */
  inputs?: readonly unknown[];
}

export interface DelegationFilter {
  projectKey?: string;
  /** The person, agent or machine that asked. */
  callerId?: string;
  /** The worker that got the work. */
  workerId?: string;
  /** The steps of one run of a playbook. */
  playbookRun?: string;
  /** Only what was not started yet. */
  isQueued?: boolean;
  fromMs?: number;
  beforeMs?: number;
}

export type CancelResult =
  | { kind: 'canceled'; record: DelegationLogRecord }
  | { kind: 'unknown' }
  /** Something changed since the caller read the row; `record` is how it is now. */
  | { kind: 'stale' | 'not-queued'; record: DelegationLogRecord };

const ready = new WeakSet<SqliteDatabase>();

export function delegationDatabase(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!ready.has(db)) {
    db.exec(CREATE);
    const columns = new Set(db.prepare('PRAGMA table_info(delegation_log)').all<{ name: string }>().map(({ name }) => name));
    for (const [name, type] of Object.entries(PLAYBOOK_COLUMNS)) if (!columns.has(name)) db.exec(`ALTER TABLE delegation_log ADD COLUMN ${name} ${type}`);
    ready.add(db);
  }
  return db;
}

function settings(): NormalizedDelegationLogConfig {
  return loadConfigSync().config.delegationLog ?? DEFAULT_NORMALIZED_DELEGATION_LOG;
}

/** Rows requested before this are over, whether or not something deleted them yet. */
export const delegationCutoff = (now: number = Date.now()): number => now - settings().retentionDays * DAY_MS;

/** The log must never stop the work it describes. */
function quietly<T>(what: string, fallback: T, run: () => T): T {
  try {
    return run();
  } catch (error) {
    console.warn(`[delegation-log] could not ${what}: ${error instanceof Error ? error.message : String(error)}`);
    return fallback;
  }
}

/** One line without secrets. The whole text is cleaned first, so a cut cannot leave a part of a secret. */
function oneLine(text: string, max: number): string {
  const line = redactSensitiveText(text).replace(/\s+/g, ' ').trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

const fingerprintOf = (input: NewDelegation): string => createHash('sha256').update(JSON.stringify([
  input.direction, input.parentId, input.caller.id, input.issueId, input.target.kind, input.target.id, input.capabilities, input.selection.override, input.task,
  ...(input.inputs ?? []),
])).digest('hex');

/** `decisions` with one more entry, in SQL, so that two writers cannot lose one. */
const ADD_DECISION = "json_insert(decisions, '$[#]', json(?))";
const decision = (at: number, kind: DelegationDecision['kind'], code: string | null = null, reason: string | null = null): string =>
  JSON.stringify({ at: new Date(at).toISOString(), kind, code, reason } satisfies DelegationDecision);

/** The statuses of a worker report; `report.ts` imports this module. */
const OUTCOME_OF_REPORT = { done: 'completed', blocked: 'needs-input', failed: 'failed' } as const;
/** The newest row of a worker id: an id is free again when its launch failed. */
const OF_WORKER = 'id = (SELECT id FROM delegation_log WHERE worker_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1)';
/** Ends that came before the work: the same request again is a retry of it. */
const RETRIED = "('refused', 'rejected', 'not-delivered')";

let noConfigSince: number | null = null;

/**
 * What the user chose to keep, straight from the file; null while nobody knows it. `loadConfigSync` answers
 * with the defaults for a file with an error in it, and a deletion after that could not be undone.
 */
function chosenRetention(now: number): NormalizedDelegationLogConfig | null {
  let text: string;
  try {
    text = readFileSync(getGlobalConfigPath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    text = '';
  }
  if (text.trim() === '') {
    noConfigSince ??= now;
    return now - noConfigSince < NO_CONFIG_MS ? null : DEFAULT_NORMALIZED_DELEGATION_LOG;
  }
  noConfigSince = null;
  try {
    const config = yaml.load(text) ?? {};
    return typeof config === 'object' && !Array.isArray(config) ? normalizeDelegationLogConfig((config as { delegation_log?: YamlDelegationLogConfig }).delegation_log) : null;
  } catch {
    return null;
  }
}

/** Deletes what is over. The trigger takes the texts along. */
function purge(db: SqliteDatabase, now: number): void {
  const chosen = chosenRetention(now);
  if (chosen === null) return;
  db.prepare('DELETE FROM delegation_log WHERE requested_at < ?').run(now - chosen.retentionDays * DAY_MS);
  if (!chosen.fullText) db.prepare('DELETE FROM delegation_log_text').run();
}

function open(input: NewDelegation): string | null {
  return quietly('record a delegation', null, () => {
    const db = delegationDatabase();
    const now = Date.now();
    const fingerprint = fingerprintOf(input);
    return db.transaction((): string => {
      purge(db, now);
      const earlier = db.prepare(`
        SELECT id, selection FROM delegation_log WHERE fingerprint = ? AND ended_at >= ? AND outcome IN ${RETRIED}
        ORDER BY ended_at DESC, rowid DESC LIMIT 1
      `).get<{ id: string; selection: string }>(fingerprint, now - RETRY_JOIN_MS);
      const { match, candidates, earlier: before = [] } = (earlier ? JSON.parse(earlier.selection) : { candidates: [] }) as DelegationSelection;
      const tries = match ? [...before, { match, candidates }].slice(-EARLIER_MAX) : before;
      const asked = [
        input.route, oneLine(input.caller.label, LABEL_MAX), input.callerModel, input.target.kind, oneLine(input.target.id, LABEL_MAX), oneLine(input.target.label, LABEL_MAX),
        JSON.stringify({ ...input.selection, override: input.selection.override && oneLine(input.selection.override, LABEL_MAX), ...(tries.length > 0 ? { earlier: tries } : {}) }),
      ] as const;
      if (earlier) {
        // The target is open again: the last try may have gone to another place. `decisions` keeps how that one ended.
        db.prepare(`
          UPDATE delegation_log SET state = 'queued', outcome = NULL, reason = NULL, worker_id = NULL, started_at = NULL, ended_at = NULL, target_model = NULL,
            route = ?, caller_label = ?, caller_model = ?, target_kind = ?, target_id = ?, target_label = ?, selection = ?,
            receipt_seq = 0, queued_at = ?, attempts = attempts + 1, revision = revision + 1 WHERE id = ?
        `).run(...asked, now, earlier.id);
        return earlier.id;
      }
      const id = `dlg_${randomUUID()}`;
      db.prepare(`
        INSERT INTO delegation_log (
          id, fingerprint, revision, route, caller_label, caller_model, target_kind, target_id, target_label, selection,
          direction, parent_id, caller_kind, caller_id, project_key, issue_id, capabilities, playbook_id, playbook_step, playbook_revision, playbook_run, summary, state, decisions, attempts, receipt_seq, requested_at, queued_at
        ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', '[]', 1, 0, ?, ?)
      `).run(
        id, fingerprint, ...asked, input.direction, input.parentId, input.caller.kind, input.caller.id, input.projectKey, input.issueId,
        JSON.stringify(input.capabilities.map((tag) => oneLine(tag, LABEL_MAX))), input.playbook?.id ?? null, input.playbook?.step ?? null, input.playbook?.revision ?? null, input.playbook?.run ?? null, oneLine(input.task, SUMMARY_MAX), now, now,
      );
      if (settings().fullText) db.prepare('INSERT INTO delegation_log_text (delegation_id, body) VALUES (?, ?)').run(id, redactSensitiveText(input.task));
      return id;
    })();
  });
}

/** Where the work goes, once somebody has chosen, and what was passed over. Without a route nobody was chosen. `match` is the whole decision by capabilities (PAN-8208). */
function place(id: string | null, route: DelegationRoute | null, target: DelegationParty | null, candidates: DelegationSelection['candidates'], match?: DelegationMatch): void {
  if (id === null) return;
  quietly('record a placement', undefined, () => {
    delegationDatabase().prepare(`
      UPDATE delegation_log SET route = COALESCE(?, route), target_kind = COALESCE(?, target_kind), target_id = COALESCE(?, target_id), target_label = COALESCE(?, target_label),
        selection = json_set(selection, '$.candidates', json(?)${match ? ", '$.match', json(?)" : ''}), revision = revision + 1
      WHERE id = ? AND state = 'queued'
    `).run(route, target?.kind ?? null, target?.id ?? null, target?.label ?? null, JSON.stringify(candidates), ...(match ? [JSON.stringify(match)] : []), id);
  });
}

/** Every place at the target was taken, so it stands in line (PAN-8212, `queue-admit.ts`). Call it in the transaction that puts it there. */
function waits(id: string | null, reason: string): void {
  if (id === null) return;
  quietly('record a wait', undefined, () => {
    const now = Date.now();
    delegationDatabase().prepare(`UPDATE delegation_log SET decisions = ${ADD_DECISION}, revision = revision + 1 WHERE id = ? AND state = 'queued'`).run(decision(now, 'waiting', 'target-busy', oneLine(reason, REASON_MAX)), id);
  });
}

/** The policy that the brief goes out with (PAN-8209). Call it after `admit`: a delegation that was canceled sends none. */
function governed(id: string | null, receipt: DelegationPolicyReceipt): void {
  if (id === null) return;
  quietly('record the fleet policy', undefined, () => {
    delegationDatabase().prepare("UPDATE delegation_log SET selection = json_set(selection, '$.policy', json(?)), revision = revision + 1 WHERE id = ?").run(JSON.stringify(receipt), id);
  });
}

/**
 * Ask just before the launch. False only when somebody canceled the delegation, and then nothing may
 * start. From here on the row belongs to the worker `workerId`.
 */
function admit(id: string | null, workerId: string): boolean {
  if (id === null) return true;
  const admitted = quietly('admit a delegation', null, () => {
    const db = delegationDatabase();
    const now = Date.now();
    const { changes } = db.prepare(`
      UPDATE delegation_log SET state = 'running', outcome = NULL, ended_at = NULL, worker_id = ?, started_at = ?, revision = revision + 1, decisions = ${ADD_DECISION}
      WHERE id = ? AND (state = 'queued' OR (outcome = 'lost' AND worker_id IS NULL))
    `).run(workerId, now, decision(now, 'admitted'), id);
    return changes > 0 ? true : null;
  });
  // Also when the write failed, such as on a locked database: a cancellation that was confirmed holds.
  return admitted ?? quietly('read a cancellation', true, () =>
    delegationDatabase().prepare('SELECT outcome FROM delegation_log WHERE id = ?').get<{ outcome: string | null }>(id)?.outcome !== 'canceled');
}

/**
 * The machine of somebody else keeps the request until its owner decides, and sends nothing later (D-10 of PAN-7886).
 * So the row gets no end time, and no worker that somebody here could look at or stop. Call it after `admit`.
 */
function awaitsOwner(id: string | null, sentence: string): void {
  if (id === null) return;
  quietly('record a wait for an owner', undefined, () => {
    const safe = oneLine(sentence, REASON_MAX);
    delegationDatabase().prepare(`
      UPDATE delegation_log SET state = 'ended', outcome = 'waits-for-owner', reason = ?, worker_id = NULL, started_at = NULL,
        decisions = ${ADD_DECISION}, revision = revision + 1
      WHERE id = ? AND state = 'running'
    `).run(safe, decision(Date.now(), 'waiting', 'waits-for-approval', safe), id);
  });
}

/** The account and the owner of a change at a vendor (PAN-8213), again after the account got another owner. */
function write(id: string | null, change: DelegationWrite): void {
  if (id === null) return;
  quietly('record a change at a vendor', undefined, () => {
    delegationDatabase().prepare("UPDATE delegation_log SET route = 'owner', target_kind = 'bot', target_id = ?, target_label = ?, selection = json_set(selection, '$.write', json(?)), revision = revision + 1 WHERE id = ?")
      .run(change.owner?.id ?? 'owner', oneLine(change.owner?.label ?? 'the owner', LABEL_MAX), JSON.stringify(change), id);
  });
}

/** One more link in the chain of the work of `workerId`, also when that work has ended. */
function step(workerId: string, { kind, code = null, reason = null, by }: Partial<DelegationDecision> & Pick<DelegationDecision, 'kind'>): void {
  quietly('record a step', undefined, () => {
    const entry: DelegationDecision = { at: new Date().toISOString(), kind, code, reason: reason === null ? null : oneLine(reason, REASON_MAX), ...(by ? { by } : {}) };
    delegationDatabase().prepare(`UPDATE delegation_log SET decisions = ${ADD_DECISION}, revision = revision + 1 WHERE ${OF_WORKER}`).run(JSON.stringify(entry), workerId);
  });
}

/** The model a local worker got; before the launch only a named model is known. */
function launched(id: string | null, model: string | undefined, harness: string | undefined): void {
  if (id === null || !model) return;
  quietly('record a launch', undefined, () => {
    delegationDatabase().prepare(`
      UPDATE delegation_log SET target_model = ?, target_id = ?, target_label = ?, revision = revision + 1 WHERE id = ? AND route = 'local'
    `).run(model, harness ? `${harness}/${model}` : model, model, id);
  });
}

/**
 * The request ended without a worker. Before `admit` Overdeck refused it. After it, `started` says what
 * became of the launch. A row that has ended keeps its end, and so does the row of a local worker that was
 * launched: what fails after that, at any door, does not end the worker.
 */
function refuse(id: string | null, code: string | null, reason: string, started: 'failed' | 'rejected' | 'unknown-delivery' = 'failed'): void {
  if (id === null) return;
  quietly('record a refusal', undefined, () => {
    const now = Date.now();
    const safe = oneLine(reason, REASON_MAX);
    delegationDatabase().prepare(`
      UPDATE delegation_log SET outcome = CASE state WHEN 'queued' THEN 'refused' ELSE ? END,
        decisions = json_insert(decisions, '$[#]', json(CASE state WHEN 'queued' THEN ? ELSE ? END)),
        state = 'ended', reason = ?, ended_at = ?, revision = revision + 1
      WHERE id = ? AND state <> 'ended' AND NOT (state = 'running' AND route = 'local' AND target_model IS NOT NULL)
    `).run(started, decision(now, 'refused', code, safe), decision(now, started === 'rejected' ? 'refused' : 'failed', code ?? started, safe), safe, now, id);
  });
}

/** A process that only reports, such as a worker's own command, must not create the database. */
const hasDatabase = (): boolean => existsSync(getOverdeckDatabasePath());

/** A report of a worker, or a copy of it. The end at an external agent or at the owner of a vendor comes from its receipt, which knows more. */
function reported(workerId: string, report: { seq: number; at: string; status: keyof typeof OUTCOME_OF_REPORT }): void {
  quietly('record a report', undefined, () => {
    if (!hasDatabase()) return;
    delegationDatabase().prepare(`
      UPDATE delegation_log SET state = 'ended', outcome = ?, ended_at = ?, receipt_seq = ?, revision = revision + 1
      WHERE ${OF_WORKER} AND route NOT IN ('a2a', 'owner') AND state <> 'queued' AND receipt_seq < ? AND outcome IS NOT 'completed'
    `).run(OUTCOME_OF_REPORT[report.status], Date.parse(report.at) || Date.now(), report.seq, workerId, report.seq);
  });
}

/**
 * The work ended in another way than by a report. Counts only while the worker may still be there: the
 * row runs, or the worker asked something and waits. An external agent's run is over when it asks.
 */
function ended(workerId: string, outcome: DelegationLogOutcome, at: string | null = null): void {
  quietly('record an end', undefined, () => {
    if (!hasDatabase()) return;
    const endedAt = (at && Date.parse(at)) || Date.now();
    // A retry clears the outcome, so what the target answered has to be in the decisions too.
    const answered = outcome === 'rejected' ? decision(endedAt, 'refused', outcome) : outcome === 'not-delivered' ? decision(endedAt, 'failed', outcome) : null;
    delegationDatabase().prepare(`
      UPDATE delegation_log SET state = 'ended', outcome = ?, ended_at = ?, revision = revision + 1, decisions = CASE WHEN ? IS NULL THEN decisions ELSE ${ADD_DECISION} END
      WHERE ${OF_WORKER} AND (state = 'running' OR (outcome = 'needs-input' AND route NOT IN ('a2a', 'owner')))
    `).run(outcome, endedAt, answered, answered, workerId);
  });
}

/** Cancel before the start. `ownerId` limits it to that caller's own delegations; null is the operator. */
function cancel(id: string, revision: number, ownerId: string | null): CancelResult {
  const db = delegationDatabase();
  const now = Date.now();
  const { changes } = db.prepare(`
    UPDATE delegation_log SET state = 'ended', outcome = 'canceled', ended_at = ?, revision = revision + 1, decisions = ${ADD_DECISION}
    WHERE id = ? AND revision = ? AND state = 'queued' AND (? IS NULL OR caller_id = ?)
  `).run(now, decision(now, 'canceled'), id, revision, ownerId, ownerId);
  const record = get(id);
  if (!record || (ownerId !== null && record.caller.id !== ownerId)) return { kind: 'unknown' };
  if (changes > 0) return { kind: 'canceled', record };
  return { kind: record.state === 'queued' ? 'stale' : 'not-queued', record };
}

/** Cancels a delegation that stands in line or is about to start, for `queue-admit.ts`, which knows whose it is. True when nothing will start. */
function cancelUnstarted(id: string | null): boolean {
  if (id === null) return false;
  const now = Date.now();
  return delegationDatabase().prepare(`
    UPDATE delegation_log SET state = 'ended', outcome = 'canceled', ended_at = ?, revision = revision + 1, decisions = ${ADD_DECISION} WHERE id = ? AND state = 'queued'
  `).run(now, decision(now, 'canceled'), id).changes > 0;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function recordOf(db: SqliteDatabase, row: DelegationRow): DelegationLogRecord {
  const next = row.worker_id === null ? undefined
    : db.prepare('SELECT MIN(started_at) AS at FROM delegation_log WHERE worker_id = ? AND started_at > ?').get<{ at: number | null }>(row.worker_id, row.started_at);
  return {
    id: row.id,
    revision: row.revision,
    direction: row.direction,
    route: row.route,
    parentId: row.parent_id,
    caller: { kind: row.caller_kind, id: row.caller_id, label: row.caller_label },
    callerModel: row.caller_model,
    projectKey: row.project_key,
    issueId: row.issue_id,
    target: { kind: row.target_kind, id: row.target_id, label: row.target_label },
    targetModel: row.target_model,
    capabilities: JSON.parse(row.capabilities) as string[],
    selection: JSON.parse(row.selection) as DelegationSelection,
    playbook: row.playbook_id === null ? null : { id: row.playbook_id, revision: row.playbook_revision!, run: row.playbook_run!, step: row.playbook_step! },
    workerId: row.worker_id,
    summary: row.summary,
    hasText: db.prepare('SELECT 1 FROM delegation_log_text WHERE delegation_id = ?').get(row.id) !== undefined,
    state: row.state,
    // `log-query.ts` adds it for whoever reads the log.
    queue: null,
    outcome: row.outcome,
    reason: row.reason,
    decisions: JSON.parse(row.decisions) as DelegationDecision[],
    attempts: row.attempts,
    requestedAt: new Date(row.requested_at).toISOString(),
    startedAt: iso(row.started_at),
    endedAt: iso(row.ended_at),
    durationMs: row.started_at === null || row.ended_at === null ? null : Math.max(0, row.ended_at - row.started_at),
    // Only a worker on this computer writes to this cost ledger.
    usage: row.worker_id === null || row.started_at === null || row.route !== 'local' ? UNKNOWN_USAGE : delegationUsageOf(row.worker_id, row.started_at, next?.at ?? null, row.caller_model),
  };
}

function get(id: string): DelegationLogRecord | null {
  const db = delegationDatabase();
  const row = db.prepare('SELECT * FROM delegation_log WHERE id = ? AND requested_at >= ?').get<DelegationRow>(id, delegationCutoff());
  return row ? recordOf(db, row) : null;
}

/** The whole task without secrets; null when it is not kept, or no longer. */
function textOf(id: string): string | null {
  if (!settings().fullText) return null;
  return delegationDatabase().prepare(`
    SELECT t.body FROM delegation_log_text t JOIN delegation_log d ON d.id = t.delegation_id WHERE d.id = ? AND d.requested_at >= ?
  `).get<{ body: string }>(id, delegationCutoff())?.body ?? null;
}

/** The conditions of a filter. Every read goes through it, so none can show a row that is over. */
export function delegationWhere(filter: DelegationFilter, now: number = Date.now()): { sql: string; values: Array<string | number> } {
  const conditions = ['requested_at >= ?'];
  const values: Array<string | number> = [Math.max(filter.fromMs ?? 0, delegationCutoff(now))];
  if (filter.beforeMs !== undefined) { conditions.push('requested_at < ?'); values.push(filter.beforeMs); }
  if (filter.projectKey !== undefined) { conditions.push('project_key = ?'); values.push(filter.projectKey); }
  if (filter.callerId !== undefined) { conditions.push('caller_id = ?'); values.push(filter.callerId); }
  if (filter.workerId !== undefined) { conditions.push('worker_id = ?'); values.push(filter.workerId); }
  if (filter.playbookRun !== undefined) { conditions.push('playbook_run = ?'); values.push(filter.playbookRun); }
  if (filter.isQueued) conditions.push("state = 'queued'");
  return { sql: conditions.join(' AND '), values };
}

/** Newest first. `cursor` is the id of the last row of the page before. */
function list(filter: DelegationFilter = {}, page: { limit?: number; cursor?: string } = {}): DelegationLogRecord[] {
  const db = delegationDatabase();
  const { sql, values } = delegationWhere(filter);
  const after = page.cursor === undefined ? '' : 'AND (requested_at, id) < (SELECT requested_at, id FROM delegation_log WHERE id = ?)';
  return db.prepare(`SELECT * FROM delegation_log WHERE ${sql} ${after} ORDER BY requested_at DESC, id DESC LIMIT ?`)
    .all<DelegationRow>(...values, ...(page.cursor === undefined ? [] : [page.cursor]), Math.min(page.limit ?? LIST_MAX, LIST_MAX))
    .map((row) => recordOf(db, row));
}

/** All that match, newest first, at most `DELEGATION_EXPORT_MAX`. Each step reads one page. */
function* pages(filter: DelegationFilter = {}): Generator<DelegationLogRecord[]> {
  let cursor: string | undefined;
  for (let count = 0; count < DELEGATION_EXPORT_MAX;) {
    const records = list(filter, { limit: Math.min(LIST_MAX, DELEGATION_EXPORT_MAX - count), cursor });
    if (records.length === 0) return;
    yield records;
    count += records.length;
    cursor = records.at(-1)!.id;
  }
}

type Report = Parameters<typeof reported>[1];

/**
 * Brings the rows up to date that missed their end: a sandboxed worker writes its report but may not
 * write here, and a worker that died writes nothing. `look` reads the worker on this computer; `end`
 * is null while it may still run. A worker that reported a failure can still report that it is done.
 */
async function settle(look: (workerId: string) => Promise<{ report: Report | null; end: 'stopped' | 'lost' | null }>, startupMs: number): Promise<void> {
  const db = delegationDatabase();
  const now = Date.now();
  db.prepare("UPDATE delegation_log SET state = 'ended', outcome = 'lost', ended_at = ?, revision = revision + 1 WHERE state = 'queued' AND queued_at < ? AND json_extract(decisions, '$[#-1].kind') IS NOT 'waiting'")
    .run(now, now - QUEUE_LOST_MS);
  purge(db, now);
  const open = db.prepare("SELECT worker_id, started_at FROM delegation_log WHERE route = 'local' AND (state = 'running' OR outcome = 'needs-input' OR (outcome = 'failed' AND receipt_seq > 0 AND ended_at >= ?))")
    .all<{ worker_id: string; started_at: number }>(now - DAY_MS);
  await Promise.all(open.map(async ({ worker_id: workerId, started_at: startedAt }) => {
    const seen = await look(workerId).catch(() => null);
    if (seen?.report) reported(workerId, seen.report);
    if (seen?.end && startedAt < now - startupMs) ended(workerId, seen.end);
  }));
}

/** The messages of outside callers that were taken and have no end here yet (`serve-receive.ts` knows how they went). */
function receivedOverA2a(): string[] {
  return delegationDatabase().prepare("SELECT worker_id FROM delegation_log WHERE direction = 'received' AND route = 'a2a' AND state = 'running'")
    .all<{ worker_id: string }>().map(({ worker_id: id }) => id);
}

export const ledgerLog = { open, place, waits, governed, admit, awaitsOwner, write, step, launched, refuse, reported, ended, cancel, cancelUnstarted, get, list, pages, textOf, settle, receivedOverA2a };
export type LedgerLog = typeof ledgerLog;

/** Somebody canceled the delegation before it started. */
export class DelegationCanceledError extends Error {
  readonly code = 'delegation-canceled';
  constructor() {
    super('The delegation was canceled before it started. Nothing was started or sent.');
    this.name = 'DelegationCanceledError';
  }
}
