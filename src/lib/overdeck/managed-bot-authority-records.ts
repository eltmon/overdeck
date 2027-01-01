/**
 * PAN-8187: who may ask a managed bot for work, the jobs that were asked for, and the record of every
 * decision, in `overdeck.db` (`managed_bot_grants`, `managed_bot_jobs`, `managed_bot_receipts`).
 *
 * The effects a job asks for (`managed_bot_effects`) and its thread (`managed_bot_notes`) are created here
 * and written by `managed-bot-effect-records.ts`. One write to them is here: a job that stops takes its
 * waiting effects along in the same transaction.
 *
 * This is the only module that writes the first three tables. It holds the live check, `managedBotJobAccess`: a
 * job never relies on what was true when it was filed. The check walks from the job to the job that
 * filed it, up to the root, and keeps only the rights that every hop still has.
 *
 * The acting context in a job row is written once. A job made from a chat message has no text of its own:
 * the words stay in To approve until the owner let them through. Receipts are append-only, and two triggers make
 * the database refuse a change or a deletion. A receipt has ids and fixed words. The text of a request
 * is in its job row and nowhere else.
 *
 * Every write is one immediate transaction that also writes its receipt, so nothing is answered before
 * it is stored. A repeated operation id gets the first job back.
 */
import type {
  ManagedBotActingContext,
  ManagedBotGrant,
  ManagedBotJobRight,
  ManagedBotJobStatus,
  ManagedBotPrincipal,
  ManagedBotPrincipalKind,
  ManagedBotReceipt,
  ManagedBotReceiptKind,
} from '@overdeck/contracts';
import { MANAGED_BOT_JOB_RIGHTS } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { foreignMessageStatus, foreignMessageWords } from './foreign-message-records.js';
import { getOverdeckDatabase, runSchemaTopUp } from './infra.js';
import { getManagedBot, managedBotMirrorOf, type ManagedBotOperation } from './managed-bot-records.js';

/** How many jobs deep a bot may ask another bot. */
export const MANAGED_BOT_MAX_DEPTH = 8;
/** How many jobs of one person may be open at one bot. The operator has no limit. */
export const MANAGED_BOT_MAX_OPEN_JOBS = 20;
/** A refused person who keeps asking makes one receipt in this time. */
const REPEATED_DENIAL_MS = 3_600_000;

export interface ManagedBotJobRecord extends ManagedBotActingContext {
  /** Empty while the message it came from waits in To approve. */
  readonly text: string;
  /** The entry in To approve this job came from, when somebody wrote it in a chat. */
  readonly messageId: string | null;
  readonly status: ManagedBotJobStatus;
  /** The session that works on it; null until it was started. */
  readonly runner: ManagedBotRunner | null;
  readonly mode: ManagedBotRunMode | null;
  readonly createdAtMs: number;
}

export interface ManagedBotRunner {
  readonly kind: 'agent' | 'conversation';
  readonly id: string;
}

/** `read-only`: nothing has shown yet that the session is held to the broker, so it may only read its own job. */
export type ManagedBotRunMode = 'brokered' | 'read-only';

export type NewManagedBotJob = Omit<ManagedBotJobRecord, 'grantRevision' | 'status' | 'rights' | 'runner' | 'mode'>;

/** Why a job may do nothing now. Fixed words, safe in a receipt. */
export type ManagedBotJobBlock =
  | 'unknown-job'
  | 'job-stopped'
  | 'job-ended'
  | 'bot-unavailable'
  | 'access-revoked'
  | 'project-not-allowed'
  | 'message-not-approved'
  | 'job-started'
  | 'session-used'
  | 'too-deep';

export type ManagedBotJobAccess =
  | { readonly ok: true; readonly job: ManagedBotJobRecord; readonly rights: readonly ManagedBotJobRight[] }
  | { readonly ok: false; readonly code: ManagedBotJobBlock };

export type ManagedBotJobOutcome =
  | { readonly kind: 'filed'; readonly job: ManagedBotJobRecord; readonly replayed: boolean }
  | { readonly kind: 'operation-reused' }
  | { readonly kind: 'too-many-jobs' }
  | { readonly kind: 'refused'; readonly code: ManagedBotJobBlock };

export interface NewManagedBotReceipt {
  readonly botId: string;
  readonly jobId?: string | null;
  readonly effectId?: string | null;
  readonly kind: ManagedBotReceiptKind;
  readonly outcome: string;
  readonly code?: string | null;
  readonly principal: ManagedBotPrincipal;
  readonly action?: string | null;
}

interface GrantRow {
  id: string;
  bot_id: string;
  principal_kind: ManagedBotPrincipalKind;
  principal_id: string;
  label: string;
  rights: string;
  projects: string | null;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  parent_id: string | null;
}

interface JobRow {
  id: string;
  parent_id: string | null;
  bot_id: string;
  host_id: string;
  project_key: string | null;
  principal_kind: ManagedBotPrincipalKind;
  principal_id: string;
  label: string;
  installation: string;
  source: string;
  grant_revision: number;
  rights: string;
  text: string;
  message_id: string | null;
  status: ManagedBotJobStatus;
  created_at: number;
  runner_kind: ManagedBotRunner['kind'] | null;
  runner_id: string | null;
  mode: ManagedBotRunMode | null;
}

interface ReceiptRow {
  seq: number;
  at: number;
  bot_id: string;
  job_id: string | null;
  effect_id: string | null;
  kind: ManagedBotReceiptKind;
  outcome: string;
  code: string | null;
  principal_kind: ManagedBotPrincipalKind;
  principal_id: string;
  label: string;
  action: string | null;
}

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_grants` (`id` text PRIMARY KEY NOT NULL, `bot_id` text NOT NULL, `principal_kind` text NOT NULL, `principal_id` text NOT NULL, `label` text NOT NULL, `rights` text NOT NULL, `projects` text, `created_at` integer NOT NULL, `expires_at` integer, `revoked_at` integer, `parent_id` text)',
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_grants_live` ON `managed_bot_grants` (`bot_id`, `principal_kind`, `principal_id`) WHERE `revoked_at` IS NULL',
  'CREATE TABLE IF NOT EXISTS `managed_bot_jobs` (`id` text PRIMARY KEY NOT NULL, `parent_id` text, `bot_id` text NOT NULL, `host_id` text NOT NULL, `project_key` text, `principal_kind` text NOT NULL, `principal_id` text NOT NULL, `label` text NOT NULL, `installation` text NOT NULL, `source` text NOT NULL, `grant_revision` integer NOT NULL, `rights` text NOT NULL, `text` text NOT NULL, `message_id` text, `status` text NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `created_at` integer NOT NULL, `runner_kind` text, `runner_id` text, `mode` text, `started_at` integer, UNIQUE (`host_id`, `bot_id`, `operation_id`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_jobs_parent` ON `managed_bot_jobs` (`parent_id`)',
  'CREATE INDEX IF NOT EXISTS `managed_bot_jobs_principal` ON `managed_bot_jobs` (`bot_id`, `principal_kind`, `principal_id`, `status`)',
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_jobs_runner` ON `managed_bot_jobs` (`runner_kind`, `runner_id`) WHERE `runner_id` IS NOT NULL',
  'CREATE TABLE IF NOT EXISTS `managed_bot_effects` (`id` text PRIMARY KEY NOT NULL, `job_id` text NOT NULL, `bot_id` text NOT NULL, `host_id` text NOT NULL, `action` text NOT NULL, `resource` text NOT NULL, `args` text, `revision` text, `expires_at` integer NOT NULL, `nonce` text NOT NULL, `digest` text NOT NULL, `status` text NOT NULL, `code` text, `approver` text, `run_by` text, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `created_at` integer NOT NULL, UNIQUE (`host_id`, `bot_id`, `operation_id`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_effects_job` ON `managed_bot_effects` (`job_id`, `status`)',
  'CREATE INDEX IF NOT EXISTS `managed_bot_effects_open` ON `managed_bot_effects` (`status`, `expires_at`)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_notes` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `job_id` text NOT NULL, `kind` text NOT NULL, `text` text NOT NULL, `at` integer NOT NULL)',
  'CREATE INDEX IF NOT EXISTS `managed_bot_notes_job` ON `managed_bot_notes` (`job_id`, `seq`)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_receipts` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `at` integer NOT NULL, `bot_id` text NOT NULL, `job_id` text, `effect_id` text, `kind` text NOT NULL, `outcome` text NOT NULL, `code` text, `principal_kind` text NOT NULL, `principal_id` text NOT NULL, `label` text NOT NULL, `action` text)',
  "CREATE TRIGGER IF NOT EXISTS `managed_bot_receipts_no_update` BEFORE UPDATE ON `managed_bot_receipts` BEGIN SELECT RAISE(ABORT, 'managed_bot_receipts is append-only'); END",
  "CREATE TRIGGER IF NOT EXISTS `managed_bot_receipts_no_delete` BEFORE DELETE ON `managed_bot_receipts` BEGIN SELECT RAISE(ABORT, 'managed_bot_receipts is append-only'); END",
].join(';\n');

const OPEN = "('queued', 'running')";

const tableReady = new WeakSet<SqliteDatabase>();

/** The database with these tables. `managed-bot-effect-records.ts` uses it too, to write in the same transaction. */
export function managedBotAuthorityDatabase(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLES);
    // A table from before PAN-8195.
    if (!db.prepare('PRAGMA table_info(`managed_bot_grants`)').all<{ name: string }>().some(({ name }) => name === 'parent_id')) runSchemaTopUp(db, 'ALTER TABLE `managed_bot_grants` ADD COLUMN `parent_id` text');
    tableReady.add(db);
  }
  return db;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const principalOf = (row: Pick<GrantRow, 'principal_kind' | 'principal_id' | 'label'>): ManagedBotPrincipal =>
  ({ kind: row.principal_kind, id: row.principal_id, label: row.label });

function grantFromRow(row: GrantRow): ManagedBotGrant {
  return {
    id: row.id,
    botId: row.bot_id,
    principal: principalOf(row),
    rights: JSON.parse(row.rights) as ManagedBotJobRight[],
    projects: row.projects === null ? null : JSON.parse(row.projects) as string[],
    createdAt: iso(row.created_at),
    expiresAt: row.expires_at === null ? null : iso(row.expires_at),
    revokedAt: row.revoked_at === null ? null : iso(row.revoked_at),
    ...(row.parent_id === null ? {} : { parentId: row.parent_id }),
  };
}

/** Frozen, because the rest of the server passes it around as the truth about who asked. */
function jobFromRow(row: JobRow): ManagedBotJobRecord {
  return Object.freeze({
    jobId: row.id,
    parentJobId: row.parent_id,
    principal: Object.freeze(principalOf(row)),
    installation: row.installation,
    source: row.source,
    botId: row.bot_id,
    hostId: row.host_id,
    projectKey: row.project_key,
    grantRevision: row.grant_revision,
    rights: Object.freeze(JSON.parse(row.rights) as ManagedBotJobRight[]),
    text: row.text,
    messageId: row.message_id,
    status: row.status,
    runner: row.runner_kind === null || row.runner_id === null ? null : Object.freeze({ kind: row.runner_kind, id: row.runner_id }),
    mode: row.mode,
    createdAtMs: row.created_at,
  });
}

export function appendManagedBotReceipt(receipt: NewManagedBotReceipt, nowMs: number): void {
  managedBotAuthorityDatabase().prepare(`
    INSERT INTO managed_bot_receipts (at, bot_id, job_id, effect_id, kind, outcome, code, principal_kind, principal_id, label, action)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    nowMs, receipt.botId, receipt.jobId ?? null, receipt.effectId ?? null, receipt.kind, receipt.outcome, receipt.code ?? null,
    receipt.principal.kind, receipt.principal.id, receipt.principal.label, receipt.action ?? null,
  );
}

/** A refused request leaves one receipt, however often the same person asks again within an hour. */
export function noteManagedBotDenial(botId: string, principal: ManagedBotPrincipal, code: string, nowMs: number): void {
  const db = managedBotAuthorityDatabase();
  db.transaction(() => {
    const known = db.prepare(`
      SELECT 1 FROM managed_bot_receipts WHERE bot_id = ? AND principal_kind = ? AND principal_id = ? AND kind = 'request' AND outcome = 'refused' AND code = ? AND at > ?
    `).get(botId, principal.kind, principal.id, code, nowMs - REPEATED_DENIAL_MS);
    if (!known) appendManagedBotReceipt({ botId, kind: 'request', outcome: 'refused', code, principal }, nowMs);
  })();
}

export function listManagedBotReceipts(limit: number): ManagedBotReceipt[] {
  return managedBotAuthorityDatabase().prepare('SELECT * FROM managed_bot_receipts ORDER BY seq DESC LIMIT ?').all<ReceiptRow>(limit).map((row) => ({
    seq: row.seq,
    at: iso(row.at),
    botId: row.bot_id,
    jobId: row.job_id,
    effectId: row.effect_id,
    kind: row.kind,
    outcome: row.outcome,
    code: row.code,
    principal: principalOf(row),
    action: row.action,
  }));
}

/** The grant that counts now for this principal at this bot. */
export function liveManagedBotGrant(botId: string, principal: Pick<ManagedBotPrincipal, 'kind' | 'id'>, nowMs: number): ManagedBotGrant | null {
  const row = managedBotAuthorityDatabase().prepare(`
    SELECT * FROM managed_bot_grants WHERE bot_id = ? AND principal_kind = ? AND principal_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
  `).get<GrantRow>(botId, principal.kind, principal.id, nowMs);
  return row ? grantFromRow(row) : null;
}

export function listLiveManagedBotGrants(nowMs: number): ManagedBotGrant[] {
  return managedBotAuthorityDatabase().prepare('SELECT * FROM managed_bot_grants WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at, id')
    .all<GrantRow>(nowMs).map(grantFromRow);
}

/** Goes up with every grant that is added or revoked, because each one leaves a receipt. */
function grantRevision(db: SqliteDatabase, botId: string): number {
  return db.prepare("SELECT COUNT(*) AS n FROM managed_bot_receipts WHERE bot_id = ? AND kind = 'grant'").get<{ n: number }>(botId)?.n ?? 0;
}

/**
 * Stops all open work that this grant let start. A job that has ended counts as well, because a job it
 * filed can still be open, and a later grant must not let that one go on.
 */
function stopWorkOfGrant(db: SqliteDatabase, botId: string, principal: Pick<ManagedBotPrincipal, 'kind' | 'id'>, nowMs: number): string[] {
  const jobs = db.prepare('SELECT id FROM managed_bot_jobs WHERE bot_id = ? AND principal_kind = ? AND principal_id = ?').all<{ id: string }>(botId, principal.kind, principal.id);
  return stopManagedBotJobs(jobs.map((row) => row.id), 'access-revoked', nowMs);
}

/** False when the principal has a grant already. An expired one is closed first, with the work behind it. */
export function insertManagedBotGrant(
  grant: Pick<ManagedBotGrant, 'id' | 'botId' | 'principal' | 'rights' | 'projects' | 'parentId'>,
  expiresAtMs: number | null,
  nowMs: number,
): boolean {
  const db = managedBotAuthorityDatabase();
  return db.transaction((): boolean => {
    const { principal } = grant;
    const expired = db.prepare('UPDATE managed_bot_grants SET revoked_at = expires_at WHERE bot_id = ? AND principal_kind = ? AND principal_id = ? AND revoked_at IS NULL AND expires_at <= ?')
      .run(grant.botId, principal.kind, principal.id, nowMs).changes > 0;
    if (expired) stopWorkOfGrant(db, grant.botId, principal, nowMs);
    if (liveManagedBotGrant(grant.botId, principal, nowMs)) return false;
    db.prepare('INSERT INTO managed_bot_grants (id, bot_id, principal_kind, principal_id, label, rights, projects, created_at, expires_at, revoked_at, parent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)')
      .run(grant.id, grant.botId, principal.kind, principal.id, principal.label, JSON.stringify(grant.rights), grant.projects === null ? null : JSON.stringify(grant.projects), nowMs, expiresAtMs, grant.parentId ?? null);
    appendManagedBotReceipt({ botId: grant.botId, kind: 'grant', outcome: 'granted', principal }, nowMs);
    return true;
  })();
}

/** Ends a grant, and in the same step every open job behind it and every grant that came from it. Null when it was revoked before, or never existed. */
export function revokeManagedBotGrant(id: string, nowMs: number): { grant: ManagedBotGrant; stoppedJobs: string[] } | null {
  const db = managedBotAuthorityDatabase();
  return db.transaction(() => {
    if (db.prepare('UPDATE managed_bot_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(nowMs, id).changes !== 1) return null;
    const grant = grantFromRow(db.prepare('SELECT * FROM managed_bot_grants WHERE id = ?').get<GrantRow>(id)!);
    appendManagedBotReceipt({ botId: grant.botId, kind: 'grant', outcome: 'revoked', principal: grant.principal }, nowMs);
    const stoppedJobs = stopWorkOfGrant(db, grant.botId, grant.principal, nowMs);
    for (const child of db.prepare('SELECT id FROM managed_bot_grants WHERE parent_id = ? AND revoked_at IS NULL').all<{ id: string }>(id)) stoppedJobs.push(...revokeManagedBotGrant(child.id, nowMs)?.stoppedJobs ?? []);
    return { grant, stoppedJobs };
  })();
}

/** A grant that came from another one counts longer, because that one was looked at again. */
export function extendManagedBotGrant(id: string, expiresAtMs: number, nowMs: number): void {
  managedBotAuthorityDatabase().prepare('UPDATE managed_bot_grants SET expires_at = ? WHERE id = ? AND parent_id IS NOT NULL AND revoked_at IS NULL AND expires_at > ?').run(expiresAtMs, id, nowMs);
}

/** The operator names somebody who had access only through another grant: now it is their own. Null: they had none of that kind. */
export function keepManagedBotGrant(botId: string, principal: ManagedBotPrincipal, nowMs: number): string | null {
  const grant = liveManagedBotGrant(botId, principal, nowMs);
  if (grant?.parentId === undefined) return null;
  managedBotAuthorityDatabase().prepare('UPDATE managed_bot_grants SET parent_id = NULL, expires_at = NULL, label = ? WHERE id = ?').run(principal.label, grant.id);
  return grant.id;
}

export function getManagedBotJob(id: string): ManagedBotJobRecord | null {
  const row = managedBotAuthorityDatabase().prepare('SELECT * FROM managed_bot_jobs WHERE id = ?').get<JobRow>(id);
  return row ? jobFromRow(row) : null;
}

const without = (rights: readonly ManagedBotJobRight[], live: readonly ManagedBotJobRight[]): ManagedBotJobRight[] =>
  rights.filter((right) => live.includes(right));

/**
 * The operator, or the linked computer that keeps this bot and has checked there who asks (`chats-host.ts`). The id of that
 * computer comes from its credential, and it is nobody at every other bot.
 */
function hasBotAsOwn({ botId, principal }: Pick<ManagedBotActingContext, 'botId' | 'principal'>): boolean {
  return principal.kind === 'operator' || (principal.kind === 'machine' && managedBotMirrorOf(botId) === principal.id);
}

/** What the principal of `context` may do at its bot now, or why nothing. */
function accessAtHop(
  context: Pick<ManagedBotActingContext, 'botId' | 'principal' | 'projectKey'>,
  nowMs: number,
): { ok: true; rights: readonly ManagedBotJobRight[] } | { ok: false; code: ManagedBotJobBlock } {
  const bot = getManagedBot(context.botId);
  if (bot?.status !== 'active') return { ok: false, code: 'bot-unavailable' };
  const { projectKey, principal } = context;
  if (projectKey !== null && !bot.projects.includes(projectKey)) return { ok: false, code: 'project-not-allowed' };
  if (hasBotAsOwn(context)) return { ok: true, rights: MANAGED_BOT_JOB_RIGHTS };
  const grant = liveManagedBotGrant(context.botId, principal, nowMs);
  if (!grant?.rights.includes('request')) return { ok: false, code: 'access-revoked' };
  if (projectKey !== null && grant.projects !== null && !grant.projects.includes(projectKey)) return { ok: false, code: 'project-not-allowed' };
  return { ok: true, rights: grant.rights };
}

/**
 * What a job may do now: the rights it was filed with, cut down to what its principal still has at its
 * bot and at the bot of every job above it. A stopped job stops everything below it.
 */
export function managedBotJobAccess(jobId: string, nowMs: number): ManagedBotJobAccess {
  const job = getManagedBotJob(jobId);
  if (!job) return { ok: false, code: 'unknown-job' };
  if (job.status === 'ended') return { ok: false, code: 'job-ended' };
  let rights: readonly ManagedBotJobRight[] = job.rights;
  let hop: ManagedBotJobRecord | null = job;
  for (let depth = 0; hop !== null; depth++) {
    if (depth >= MANAGED_BOT_MAX_DEPTH) return { ok: false, code: 'too-deep' };
    if (hop.status === 'stopped') return { ok: false, code: 'job-stopped' };
    // What somebody wrote in a chat waits for the owner first. Later the entry is deleted, so only a queued job asks.
    if (hop.messageId !== null && hop.status === 'queued' && !['sending', 'sent'].includes(foreignMessageStatus(hop.messageId) ?? '')) {
      return { ok: false, code: 'message-not-approved' };
    }
    const access = accessAtHop(hop, nowMs);
    if (!access.ok) return access;
    rights = without(rights, without(hop.rights, access.rights));
    if (hop.parentJobId === null) break;
    hop = getManagedBotJob(hop.parentJobId);
    if (hop === null) return { ok: false, code: 'unknown-job' };
  }
  return { ok: true, job, rights };
}

/**
 * Files a job. Every check runs inside the transaction, so a revoke, a pause or a stop that commits
 * first always wins. The rights are computed here, from the grant and the job above; no caller names them.
 */
export function insertManagedBotJob(job: NewManagedBotJob, operation: ManagedBotOperation, nowMs: number): ManagedBotJobOutcome {
  const db = managedBotAuthorityDatabase();
  return db.transaction((): ManagedBotJobOutcome => {
    const earlier = db.prepare('SELECT * FROM managed_bot_jobs WHERE host_id = ? AND bot_id = ? AND operation_id = ?')
      .get<JobRow & { fingerprint: string }>(job.hostId, job.botId, operation.id);
    if (earlier) return earlier.fingerprint === operation.fingerprint ? { kind: 'filed', job: jobFromRow(earlier), replayed: true } : { kind: 'operation-reused' };

    const own = accessAtHop(job, nowMs);
    if (!own.ok) return { kind: 'refused', code: own.code };
    let rights = own.rights;
    if (job.parentJobId !== null) {
      const parent = managedBotJobAccess(job.parentJobId, nowMs);
      if (!parent.ok) return { kind: 'refused', code: parent.code };
      if (!parent.rights.includes('request')) return { kind: 'refused', code: 'access-revoked' };
      if (parent.job.projectKey !== job.projectKey) return { kind: 'refused', code: 'project-not-allowed' };
      let depth = 1;
      for (let above = parent.job.parentJobId; above !== null; above = getManagedBotJob(above)?.parentJobId ?? null) depth++;
      if (depth >= MANAGED_BOT_MAX_DEPTH) return { kind: 'refused', code: 'too-deep' };
      rights = without(rights, parent.rights);
    }
    if (!hasBotAsOwn(job)) {
      const open = db.prepare(`SELECT COUNT(*) AS n FROM managed_bot_jobs WHERE bot_id = ? AND principal_kind = ? AND principal_id = ? AND status IN ${OPEN}`)
        .get<{ n: number }>(job.botId, job.principal.kind, job.principal.id);
      if ((open?.n ?? 0) >= MANAGED_BOT_MAX_OPEN_JOBS) return { kind: 'too-many-jobs' };
    }
    db.prepare(`
      INSERT INTO managed_bot_jobs (
        id, parent_id, bot_id, host_id, project_key, principal_kind, principal_id, label, installation, source,
        grant_revision, rights, text, message_id, status, operation_id, fingerprint, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
    `).run(
      job.jobId, job.parentJobId, job.botId, job.hostId, job.projectKey, job.principal.kind, job.principal.id, job.principal.label, job.installation, job.source,
      grantRevision(db, job.botId), JSON.stringify(rights), job.text, job.messageId, operation.id, operation.fingerprint, nowMs,
    );
    appendManagedBotReceipt({ botId: job.botId, jobId: job.jobId, kind: 'request', outcome: 'filed', principal: job.principal }, nowMs);
    return { kind: 'filed', job: getManagedBotJob(job.jobId)!, replayed: false };
  })();
}

/** The jobs above this one and the job itself, from the first request on. */
export function managedBotJobChain(jobId: string): ManagedBotJobRecord[] {
  const chain: ManagedBotJobRecord[] = [];
  for (let job = getManagedBotJob(jobId); job !== null && chain.length < MANAGED_BOT_MAX_DEPTH; job = job.parentJobId === null ? null : getManagedBotJob(job.parentJobId)) chain.unshift(job);
  return chain;
}

/** What still waited for a decision can never be approved now. */
function dropWaitingEffects(db: SqliteDatabase, job: ManagedBotJobRecord, code: string, nowMs: number): void {
  const waiting = db.prepare("SELECT id, action FROM managed_bot_effects WHERE job_id = ? AND status = 'waiting'").all<{ id: string; action: string }>(job.jobId);
  for (const effect of waiting) {
    db.prepare("UPDATE managed_bot_effects SET status = 'revoked', code = ?, args = NULL WHERE id = ?").run(code, effect.id);
    appendManagedBotReceipt({ botId: job.botId, jobId: job.jobId, effectId: effect.id, kind: 'effect', outcome: 'revoked', code, principal: job.principal, action: effect.action }, nowMs);
  }
}

/** The bot says the job is finished. */
export function endManagedBotJob(jobId: string, nowMs: number): boolean {
  const db = managedBotAuthorityDatabase();
  return db.transaction((): boolean => {
    if (db.prepare("UPDATE managed_bot_jobs SET status = 'ended' WHERE id = ? AND status = 'running'").run(jobId).changes !== 1) return false;
    const job = getManagedBotJob(jobId)!;
    appendManagedBotReceipt({ botId: job.botId, jobId, kind: 'request', outcome: 'ended', principal: job.principal }, nowMs);
    dropWaitingEffects(db, job, 'job-ended', nowMs);
    return true;
  })();
}

/** Stops open jobs and every open job below them. Returns the ids that were stopped. */
export function stopManagedBotJobs(jobIds: readonly string[], code: string, nowMs: number): string[] {
  const db = managedBotAuthorityDatabase();
  return db.transaction((): string[] => {
    const stopped: string[] = [];
    const next = [...jobIds];
    const seen = new Set<string>();
    for (let id = next.pop(); id !== undefined; id = next.pop()) {
      if (seen.has(id)) continue;
      seen.add(id);
      next.push(...db.prepare('SELECT id FROM managed_bot_jobs WHERE parent_id = ?').all<{ id: string }>(id).map((row) => row.id));
      if (db.prepare(`UPDATE managed_bot_jobs SET status = 'stopped' WHERE id = ? AND status IN ${OPEN}`).run(id).changes !== 1) continue;
      const job = getManagedBotJob(id)!;
      appendManagedBotReceipt({ botId: job.botId, jobId: id, kind: 'request', outcome: 'stopped', code, principal: job.principal }, nowMs);
      dropWaitingEffects(db, job, code, nowMs);
      stopped.push(id);
    }
    return stopped;
  })();
}

/** Whether a person stopped this job, or the access behind it was taken away. A chat that starts a new session stops the old job too, and that is neither. */
export function wasManagedBotJobCalledOff(jobId: string): boolean {
  return managedBotAuthorityDatabase().prepare("SELECT 1 FROM managed_bot_receipts WHERE job_id = ? AND kind = 'request' AND outcome = 'stopped' AND code IN ('stopped-on-request', 'access-revoked', 'project-not-allowed') LIMIT 1").get(jobId) !== undefined;
}

/**
 * Hands a queued job to the session that will work on it, before that session is launched. Checks the
 * access again, so what was revoked while the job or its bot waited does not start. The words of an
 * approved chat message become the job's.
 *
 * A session works on one job in its life: what it read for one person must not reach another. The job is
 * `read-only` until the launch has put the session behind its boundary (`confirmManagedBotBoundary`).
 */
export function startManagedBotJob(jobId: string, runner: ManagedBotRunner, nowMs: number): ManagedBotJobAccess {
  const db = managedBotAuthorityDatabase();
  return db.transaction((): ManagedBotJobAccess => {
    const access = managedBotJobAccess(jobId, nowMs);
    if (!access.ok) return access;
    const { job } = access;
    if (job.status !== 'queued') return { ok: false, code: 'job-started' };
    if (managedBotJobOfRunner(runner) !== null) return { ok: false, code: 'session-used' };
    db.prepare("UPDATE managed_bot_jobs SET status = 'running', runner_kind = ?, runner_id = ?, mode = 'read-only', started_at = ?, text = ? WHERE id = ?")
      .run(runner.kind, runner.id, nowMs, job.messageId === null ? job.text : foreignMessageWords(job.messageId) ?? '', jobId);
    appendManagedBotReceipt({ botId: job.botId, jobId, kind: 'request', outcome: 'started', principal: job.principal }, nowMs);
    return { ...access, job: getManagedBotJob(jobId)! };
  })();
}

/** Only the launch calls this, after it wrote the sandbox and the deny rules the session starts with. */
export function confirmManagedBotBoundary(runner: ManagedBotRunner): void {
  managedBotAuthorityDatabase().prepare("UPDATE managed_bot_jobs SET mode = 'brokered' WHERE runner_kind = ? AND runner_id = ? AND status = 'running'").run(runner.kind, runner.id);
}

/** Whether any job was ever started here. Most computers answer no, and then no request pays for a search. */
export function hasManagedBotRunners(): boolean {
  return managedBotAuthorityDatabase().prepare('SELECT 1 FROM managed_bot_jobs WHERE runner_id IS NOT NULL LIMIT 1').get() !== undefined;
}

/** The job this session was given, whatever became of it: a stopped job still binds its session. */
export function managedBotJobOfRunner(runner: ManagedBotRunner): string | null {
  return managedBotAuthorityDatabase().prepare('SELECT id FROM managed_bot_jobs WHERE runner_kind = ? AND runner_id = ?')
    .get<{ id: string }>(runner.kind, runner.id)?.id ?? null;
}
