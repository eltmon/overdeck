/**
 * PAN-8193: what the managed bots do for themselves by the clock, in `overdeck.db`. This is the only module that writes these tables.
 *
 * - `managed_bot_upkeep`: every version of the settings of one part (`look`, `tidy`) of a bot. The newest one counts, and
 *   `next_at` stands only there. Moving it is a compare-and-swap, so a time that has come starts one run, never two.
 * - `managed_bot_upkeep_runs`: one row for each time, also when it was skipped. A bot has one running run of each part at most.
 * - `managed_bot_next_steps`: what it suggests, one row for each source. A source that fails again is the same row. `revision` is how
 *   the source looked, for example its commit: a decision stays until that changes. One that is over is kept for 90 days as `gone`, so
 *   that a check that fails again at the same commit meets the earlier decision.
 */
import type { ManagedBotLookSource, ManagedBotPrincipal, ManagedBotStepState, ManagedBotUpkeepCode, ManagedBotUpkeepRun } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

export type ManagedBotUpkeepPart = 'look' | 'tidy';

export interface ManagedBotUpkeepRecord<Settings> {
  readonly botId: string;
  readonly settings: Settings;
  readonly revision: number;
  /** Null while it is off. */
  readonly nextAtMs: number | null;
}

export type ManagedBotUpkeepOutcome<Settings> =
  | { readonly kind: 'saved'; readonly record: ManagedBotUpkeepRecord<Settings>; readonly replayed: boolean }
  | { readonly kind: 'stale'; readonly revision: number }
  | { readonly kind: 'operation-reused' };

export interface ManagedBotUpkeepRunRecord {
  readonly id: string;
  readonly botId: string;
  readonly part: ManagedBotUpkeepPart;
  readonly cause: ManagedBotUpkeepRun['cause'];
  readonly state: ManagedBotUpkeepRun['state'];
  readonly code: ManagedBotUpkeepCode | null;
  readonly found: number;
  readonly made: number;
  /** What it cost, in `managed-bot-spend-records.ts`; null when no model was asked. */
  readonly spendId: string | null;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
}

/** What a source says now. */
export interface ManagedBotFinding {
  /** The source and what it is about, without how it looks now. */
  readonly key: string;
  /** The list it was read from. What is missing there is over. */
  readonly scope: string;
  readonly revision: string;
  readonly source: ManagedBotLookSource;
  readonly projectKey: string | null;
  readonly title: string;
  readonly evidence: string;
  readonly url: string;
}

export interface ManagedBotNextStepRecord extends ManagedBotFinding {
  readonly id: string;
  readonly botId: string;
  readonly hostId: string;
  /** As it was decided. A snooze that is over is an open one: ask `managedBotStepState`. */
  readonly state: ManagedBotStepState;
  readonly version: number;
  readonly why: string | null;
  readonly rank: number;
  readonly snoozedUntilMs: number | null;
  readonly chatId: string | null;
  readonly foundAtMs: number;
}

interface UpkeepRow { bot_id: string; settings: string; revision: number; next_at: number | null; fingerprint: string }
interface RunRow {
  id: string; bot_id: string; part: ManagedBotUpkeepPart; cause: ManagedBotUpkeepRun['cause']; state: ManagedBotUpkeepRun['state']; code: string | null; found: number; made: number; spend_id: string | null;
  started_at: number; ended_at: number | null;
}
interface StepRow {
  id: string; bot_id: string; host_id: string; key: string; scope: string; revision: string; source: ManagedBotLookSource; project_key: string | null; title: string; evidence: string; url: string;
  why: string | null; rank: number; state: ManagedBotStepState; version: number; snoozed_until: number | null; chat_id: string | null; found_at: number; operation_id: string | null; fingerprint: string | null;
}

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_upkeep` (`host_id` text NOT NULL, `bot_id` text NOT NULL, `part` text NOT NULL, `revision` integer NOT NULL, `settings` text NOT NULL, `next_at` integer, `changed_at` integer NOT NULL, `changed_by` text NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, PRIMARY KEY (`bot_id`, `part`, `revision`), UNIQUE (`host_id`, `bot_id`, `part`, `operation_id`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_upkeep_due` ON `managed_bot_upkeep` (`part`, `next_at`) WHERE `next_at` IS NOT NULL',
  'CREATE TABLE IF NOT EXISTS `managed_bot_upkeep_runs` (`id` text PRIMARY KEY NOT NULL, `host_id` text NOT NULL, `bot_id` text NOT NULL, `part` text NOT NULL, `key` text NOT NULL, `cause` text NOT NULL, `state` text NOT NULL, `code` text, `found` integer NOT NULL DEFAULT 0, `made` integer NOT NULL DEFAULT 0, `spend_id` text, `started_at` integer NOT NULL, `ended_at` integer, UNIQUE (`host_id`, `bot_id`, `part`, `key`))',
  "CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_upkeep_runs_running` ON `managed_bot_upkeep_runs` (`bot_id`, `part`) WHERE `state` = 'running'",
  'CREATE INDEX IF NOT EXISTS `managed_bot_upkeep_runs_bot` ON `managed_bot_upkeep_runs` (`bot_id`, `part`, `started_at`)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_next_steps` (`id` text PRIMARY KEY NOT NULL, `bot_id` text NOT NULL, `host_id` text NOT NULL, `key` text NOT NULL, `scope` text NOT NULL, `revision` text NOT NULL, `source` text NOT NULL, `project_key` text, `title` text NOT NULL, `evidence` text NOT NULL, `url` text NOT NULL, `why` text, `rank` integer NOT NULL, `state` text NOT NULL, `version` integer NOT NULL, `snoozed_until` integer, `chat_id` text, `found_at` integer NOT NULL, `gone` integer NOT NULL DEFAULT 0, `operation_id` text, `fingerprint` text, UNIQUE (`bot_id`, `key`))',
].join(';\n');

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLES);
    tableReady.add(db);
  }
  return db;
}

interface BotRef { readonly id: string; readonly hostId: string }

// The settings.

const upkeepFromRow = <Settings>(row: UpkeepRow): ManagedBotUpkeepRecord<Settings> => ({ botId: row.bot_id, settings: JSON.parse(row.settings) as Settings, revision: row.revision, nextAtMs: row.next_at });

export function getManagedBotUpkeep<Settings>(botId: string, part: ManagedBotUpkeepPart): ManagedBotUpkeepRecord<Settings> | null {
  const row = database().prepare('SELECT * FROM managed_bot_upkeep WHERE bot_id = ? AND part = ? ORDER BY revision DESC LIMIT 1').get<UpkeepRow>(botId, part);
  return row ? upkeepFromRow(row) : null;
}

export function saveManagedBotUpkeep<Settings>(
  bot: BotRef, part: ManagedBotUpkeepPart, revision: number, settings: Settings, nextAtMs: number | null, by: ManagedBotPrincipal, operation: ManagedBotOperation, nowMs: number,
): ManagedBotUpkeepOutcome<Settings> {
  const db = database();
  return db.transaction((): ManagedBotUpkeepOutcome<Settings> => {
    const earlier = db.prepare('SELECT * FROM managed_bot_upkeep WHERE host_id = ? AND bot_id = ? AND part = ? AND operation_id = ?').get<UpkeepRow>(bot.hostId, bot.id, part, operation.id);
    if (earlier) return earlier.fingerprint === operation.fingerprint ? { kind: 'saved', record: upkeepFromRow(earlier), replayed: true } : { kind: 'operation-reused' };
    const current = getManagedBotUpkeep(bot.id, part)?.revision ?? 0;
    if (current !== revision) return { kind: 'stale', revision: current };
    db.prepare('UPDATE managed_bot_upkeep SET next_at = NULL WHERE bot_id = ? AND part = ?').run(bot.id, part);
    db.prepare('INSERT INTO managed_bot_upkeep (host_id, bot_id, part, revision, settings, next_at, changed_at, changed_by, operation_id, fingerprint) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(bot.hostId, bot.id, part, current + 1, JSON.stringify(settings), nextAtMs, nowMs, `${by.kind}:${by.id}`, operation.id, operation.fingerprint);
    return { kind: 'saved', record: getManagedBotUpkeep<Settings>(bot.id, part)!, replayed: false };
  })();
}

export const listDueManagedBotUpkeep = <Settings>(part: ManagedBotUpkeepPart, nowMs: number): ManagedBotUpkeepRecord<Settings>[] =>
  database().prepare('SELECT * FROM managed_bot_upkeep WHERE part = ? AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at').all<UpkeepRow>(part, nowMs).map((row) => upkeepFromRow<Settings>(row));

/** True for the one caller that moved this time on. */
export const claimManagedBotUpkeepTime = (part: ManagedBotUpkeepPart, { botId, revision, nextAtMs }: ManagedBotUpkeepRecord<unknown>, next: number | null): boolean =>
  database().prepare('UPDATE managed_bot_upkeep SET next_at = ? WHERE bot_id = ? AND part = ? AND revision = ? AND next_at = ?').run(next, botId, part, revision, nextAtMs).changes === 1;

// The runs.

const runFromRow = (row: RunRow): ManagedBotUpkeepRunRecord => ({
  id: row.id, botId: row.bot_id, part: row.part, cause: row.cause, state: row.state, code: row.code as ManagedBotUpkeepCode | null, found: row.found, made: row.made, spendId: row.spend_id, startedAtMs: row.started_at, endedAtMs: row.ended_at,
});

/** `known`: this time or this operation had its run already. `busy`: another one still runs. */
export function beginManagedBotUpkeepRun(bot: BotRef, part: ManagedBotUpkeepPart, run: { readonly id: string; readonly key: string; readonly cause: ManagedBotUpkeepRun['cause'] }, nowMs: number): 'begun' | 'known' | 'busy' {
  const db = database();
  return db.transaction((): 'begun' | 'known' | 'busy' => {
    if (db.prepare('SELECT 1 FROM managed_bot_upkeep_runs WHERE host_id = ? AND bot_id = ? AND part = ? AND key = ?').get(bot.hostId, bot.id, part, run.key)) return 'known';
    if (db.prepare("SELECT 1 FROM managed_bot_upkeep_runs WHERE bot_id = ? AND part = ? AND state = 'running'").get(bot.id, part)) return 'busy';
    db.prepare("INSERT INTO managed_bot_upkeep_runs (id, host_id, bot_id, part, key, cause, state, started_at) VALUES (?, ?, ?, ?, ?, ?, 'running', ?)").run(run.id, bot.hostId, bot.id, part, run.key, run.cause, nowMs);
    return 'begun';
  })();
}

export function setManagedBotUpkeepRunSpend(id: string, spendId: string): void {
  database().prepare('UPDATE managed_bot_upkeep_runs SET spend_id = ? WHERE id = ?').run(spendId, id);
}

export function endManagedBotUpkeepRun(id: string, end: { readonly state: 'done' | 'skipped' | 'failed'; readonly code: ManagedBotUpkeepCode | null; readonly found?: number; readonly made?: number }, nowMs: number): void {
  database().prepare("UPDATE managed_bot_upkeep_runs SET state = ?, code = ?, found = ?, made = ?, ended_at = ? WHERE id = ? AND state = 'running'").run(end.state, end.code, end.found ?? 0, end.made ?? 0, nowMs, id);
}

export const listManagedBotUpkeepRuns = (botId: string, part: ManagedBotUpkeepPart, limit: number): ManagedBotUpkeepRunRecord[] =>
  database().prepare('SELECT * FROM managed_bot_upkeep_runs WHERE bot_id = ? AND part = ? ORDER BY started_at DESC, rowid DESC LIMIT ?').all<RunRow>(botId, part, limit).map(runFromRow);

export const listRunningManagedBotUpkeep = (): ManagedBotUpkeepRunRecord[] => database().prepare("SELECT * FROM managed_bot_upkeep_runs WHERE state = 'running'").all<RunRow>().map(runFromRow);

// What a bot suggests.

const stepFromRow = (row: StepRow): ManagedBotNextStepRecord => ({
  id: row.id, botId: row.bot_id, hostId: row.host_id, key: row.key, scope: row.scope, revision: row.revision, source: row.source, projectKey: row.project_key, title: row.title, evidence: row.evidence, url: row.url,
  why: row.why, rank: row.rank, state: row.state, version: row.version, snoozedUntilMs: row.snoozed_until, chatId: row.chat_id, foundAtMs: row.found_at,
});

export const managedBotStepState = ({ state, snoozedUntilMs }: Pick<ManagedBotNextStepRecord, 'state' | 'snoozedUntilMs'>, nowMs: number): ManagedBotStepState =>
  (state === 'snoozed' && snoozedUntilMs !== null && snoozedUntilMs <= nowMs ? 'open' : state);

export function getManagedBotNextStep(id: string): ManagedBotNextStepRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_next_steps WHERE id = ?').get<StepRow>(id);
  return row ? stepFromRow(row) : null;
}

const listSteps = (botId: string, where: string): ManagedBotNextStepRecord[] =>
  database().prepare(`SELECT * FROM managed_bot_next_steps WHERE bot_id = ? AND ${where} ORDER BY rank, found_at DESC, id`).all<StepRow>(botId).map(stepFromRow);

/** What was suggested and is not over, decided or not. The most important first. */
export const listManagedBotNextSteps = (botId: string): ManagedBotNextStepRecord[] => listSteps(botId, 'gone = 0');

const KEEP_GONE_MS = 90 * 86_400_000;

/**
 * Brings the suggestions in line with what the sources say now, and returns the findings that are new or look different than before.
 * What is not in its list any more is over. A list nobody could read says nothing, and neither does a key in `unsure`.
 */
export function matchManagedBotFindings(
  botId: string, found: readonly ManagedBotFinding[], read: { readonly scopes: ReadonlySet<string>; readonly unsure: ReadonlySet<string> }, nowMs: number,
): ManagedBotFinding[] {
  const db = database();
  return db.transaction(() => {
    const known = new Map(listSteps(botId, '1 = 1').map((step) => [step.key, step]));
    const keys = new Set(found.map(({ key }) => key));
    for (const { id, scope, key } of known.values()) if (read.scopes.has(scope) && !keys.has(key) && !read.unsure.has(key)) db.prepare('UPDATE managed_bot_next_steps SET gone = 1 WHERE id = ?').run(id);
    db.prepare('DELETE FROM managed_bot_next_steps WHERE bot_id = ? AND gone = 1 AND found_at < ?').run(botId, nowMs - KEEP_GONE_MS);
    return found.filter((finding) => {
      const step = known.get(finding.key);
      if (step?.revision !== finding.revision) return true;
      db.prepare('UPDATE managed_bot_next_steps SET gone = 0 WHERE id = ?').run(step.id);
      return false;
    });
  })();
}

/** Writes the findings in their order. One that looks as before keeps its state, also when somebody decided on it meanwhile. */
export function saveManagedBotNextSteps(bot: BotRef, ranked: readonly { readonly id: string; readonly finding: ManagedBotFinding; readonly why: string | null }[], nowMs: number): void {
  const db = database();
  db.transaction(() => {
    ranked.forEach(({ id, finding, why }, rank) => {
      const { key, scope, revision, source, projectKey, title, evidence, url } = finding;
      const same = db.prepare('UPDATE managed_bot_next_steps SET why = ?, rank = ? WHERE bot_id = ? AND key = ? AND revision = ?').run(why, rank, bot.id, key, revision).changes === 1;
      if (same) return;
      db.prepare(`
        INSERT INTO managed_bot_next_steps (id, bot_id, host_id, key, scope, revision, source, project_key, title, evidence, url, why, rank, state, version, found_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?)
        ON CONFLICT (bot_id, key) DO UPDATE SET scope = excluded.scope, revision = excluded.revision, source = excluded.source, project_key = excluded.project_key, title = excluded.title, evidence = excluded.evidence,
          url = excluded.url, why = excluded.why, rank = excluded.rank, state = 'open', version = version + 1, snoozed_until = NULL, chat_id = NULL, found_at = excluded.found_at, gone = 0, operation_id = NULL, fingerprint = NULL
      `).run(id, bot.id, bot.hostId, key, scope, revision, source, projectKey, title, evidence, url, why, rank, nowMs);
    });
  })();
}

export type ManagedBotStepOutcome =
  | { readonly kind: 'saved'; readonly step: ManagedBotNextStepRecord; readonly replayed: boolean }
  | { readonly kind: 'stale'; readonly version: number }
  | { readonly kind: 'operation-reused' };

/** Whether this decision was made already, or cannot be made any more; null when it can. */
export function managedBotStepReplay(id: string, version: number, operation: ManagedBotOperation): ManagedBotStepOutcome | null {
  const row = database().prepare('SELECT * FROM managed_bot_next_steps WHERE id = ?').get<StepRow>(id);
  if (!row) return { kind: 'stale', version: 0 };
  if (row.operation_id === operation.id) return row.fingerprint === operation.fingerprint ? { kind: 'saved', step: stepFromRow(row), replayed: true } : { kind: 'operation-reused' };
  return row.version === version ? null : { kind: 'stale', version: row.version };
}

export function decideManagedBotStep(
  id: string, version: number, to: { readonly state: Exclude<ManagedBotStepState, 'open'>; readonly snoozedUntilMs?: number; readonly chatId?: string }, operation: ManagedBotOperation,
): ManagedBotStepOutcome {
  const db = database();
  return db.transaction((): ManagedBotStepOutcome => {
    const earlier = managedBotStepReplay(id, version, operation);
    if (earlier) return earlier;
    db.prepare('UPDATE managed_bot_next_steps SET state = ?, snoozed_until = ?, chat_id = ?, version = version + 1, operation_id = ?, fingerprint = ? WHERE id = ?')
      .run(to.state, to.snoozedUntilMs ?? null, to.chatId ?? null, operation.id, operation.fingerprint, id);
    return { kind: 'saved', step: getManagedBotNextStep(id)!, replayed: false };
  })();
}
