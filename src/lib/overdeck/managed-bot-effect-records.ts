/**
 * PAN-8187: the exact steps a managed bot asks for, and the thread of its job (`managed_bot_effects`,
 * `managed_bot_notes` in `overdeck.db`; `managed-bot-authority-records.ts` creates the tables).
 *
 * A step moves once along `waiting → running → done | failed | unknown`, or ends before it ran. Each move
 * is a conditional update in a transaction that checks the live access of the job again and writes the
 * receipt, so of two approvals one runs the step. The arguments are deleted when a step is over; the
 * digest stays, and a digest that was decided about can never be decided about again.
 *
 * A step that was running when the server stopped becomes `unknown`. Nothing runs it again, because
 * nobody knows whether it happened.
 */
import { randomBytes } from 'node:crypto';

import type { ManagedBotEffect, ManagedBotEffectStatus, ManagedBotJobNote, ManagedBotPrincipal } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { appendManagedBotReceipt, getManagedBotJob, managedBotAuthorityDatabase, type ManagedBotJobAccess, type ManagedBotJobBlock, managedBotJobAccess, stopManagedBotJobs } from './managed-bot-authority-records.js';
import { noteInManagedBotChat } from './managed-bot-chat-records.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

/** One job cannot fill the store or the list of the operator. */
export const MANAGED_BOT_MAX_EFFECTS = 200;
export const MANAGED_BOT_REFUSAL_NOTE = 'The bot could not do one step, because it was not allowed.';

type Access = Extract<ManagedBotJobAccess, { ok: true }>;
export type ManagedBotVerdict = { readonly status: 'waiting' | 'running' } | { readonly status: 'refused' | 'changed'; readonly code: string };

export type ManagedBotEffectOutcome =
  | { readonly kind: 'filed'; readonly effect: ManagedBotEffect; readonly replayed: boolean }
  | { readonly kind: 'operation-reused' }
  | { readonly kind: 'too-many-effects' }
  | { readonly kind: 'blocked'; readonly code: ManagedBotJobBlock };

export type ManagedBotDecision =
  | { readonly kind: 'taken'; readonly effect: ManagedBotEffect }
  /** It ended, now or before, without running. */
  | { readonly kind: 'closed'; readonly effect: ManagedBotEffect }
  | { readonly kind: 'other-digest' }
  | { readonly kind: 'paused' };

interface EffectRow {
  id: string;
  job_id: string;
  bot_id: string;
  host_id: string;
  action: string;
  resource: string;
  args: string | null;
  revision: string | null;
  expires_at: number;
  nonce: string;
  digest: string;
  status: ManagedBotEffectStatus;
  code: string | null;
  created_at: number;
  fingerprint: string;
}

const effectFromRow = (row: EffectRow): ManagedBotEffect => ({
  id: row.id, jobId: row.job_id, botId: row.bot_id, hostId: row.host_id, action: row.action, resource: row.resource, args: row.args, revision: row.revision,
  status: row.status, code: row.code, digest: row.digest, createdAt: new Date(row.created_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString(),
});

export function getManagedBotEffect(id: string): ManagedBotEffect | null {
  const row = managedBotAuthorityDatabase().prepare('SELECT * FROM managed_bot_effects WHERE id = ?').get<EffectRow>(id);
  return row ? effectFromRow(row) : null;
}

/** Who decided about it, as their key. Null for a step that nobody had to decide about. */
export function managedBotEffectApprover(id: string): string | null {
  return managedBotAuthorityDatabase().prepare('SELECT approver FROM managed_bot_effects WHERE id = ?').get<{ approver: string | null }>(id)?.approver ?? null;
}

/** Every step of this kind that was asked for in the jobs of one principal, oldest first, and whether its question to the operator is over (PAN-8213). */
export function listManagedBotEffectsFor(principal: Pick<ManagedBotPrincipal, 'kind' | 'id'>, action: string): Array<ManagedBotEffect & { readonly decided: boolean }> {
  return managedBotAuthorityDatabase().prepare(`
    SELECT e.* FROM managed_bot_effects e JOIN managed_bot_jobs j ON j.id = e.job_id WHERE j.principal_kind = ? AND j.principal_id = ? AND e.action = ? ORDER BY e.created_at, e.id
  `).all<EffectRow & { approver: string | null }>(principal.kind, principal.id, action).map((row) => ({ ...effectFromRow(row), decided: row.approver !== null || row.status === 'expired' }));
}

/** What waits for a decision now, oldest first. */
export function listWaitingManagedBotEffects(nowMs: number): ManagedBotEffect[] {
  return managedBotAuthorityDatabase().prepare("SELECT * FROM managed_bot_effects WHERE status = 'waiting' AND expires_at > ? ORDER BY created_at, id").all<EffectRow>(nowMs).map(effectFromRow);
}

export function managedBotEffectNonce(id: string): string | null {
  return managedBotAuthorityDatabase().prepare('SELECT nonce FROM managed_bot_effects WHERE id = ?').get<{ nonce: string }>(id)?.nonce ?? null;
}

export function listManagedBotNotes(jobId: string): ManagedBotJobNote[] {
  return managedBotAuthorityDatabase().prepare('SELECT kind, text, at FROM managed_bot_notes WHERE job_id = ? ORDER BY seq').all<{ kind: ManagedBotJobNote['kind']; text: string; at: number }>(jobId)
    .map(({ kind, text, at }) => ({ kind, text, at: new Date(at).toISOString() }));
}

/** How many more steps the job can ask for. */
export function managedBotEffectsLeft(jobId: string): number {
  return MANAGED_BOT_MAX_EFFECTS - (managedBotAuthorityDatabase().prepare('SELECT COUNT(*) AS n FROM managed_bot_effects WHERE job_id = ?').get<{ n: number }>(jobId)?.n ?? 0);
}

/** Writes into the thread of the job, and into the chat the job belongs to (PAN-8188). */
export function addManagedBotNote(jobId: string, kind: ManagedBotJobNote['kind'], text: string, nowMs: number): void {
  const db = managedBotAuthorityDatabase();
  db.transaction(() => {
    db.prepare('INSERT INTO managed_bot_notes (job_id, kind, text, at) VALUES (?, ?, ?, ?)').run(jobId, kind, text, nowMs);
    noteInManagedBotChat(jobId, kind, text, `mbm_${randomBytes(16).toString('hex')}`, nowMs);
  })();
}

/** The person who asked reads one fixed sentence, and not again for each further step in a row. */
function noteRefusal(jobId: string, nowMs: number): void {
  const last = managedBotAuthorityDatabase().prepare('SELECT kind FROM managed_bot_notes WHERE job_id = ? ORDER BY seq DESC LIMIT 1').get<{ kind: string }>(jobId);
  if (last?.kind !== 'refusal') addManagedBotNote(jobId, 'refusal', MANAGED_BOT_REFUSAL_NOTE, nowMs);
}

function receipt(effect: Pick<ManagedBotEffect, 'id' | 'jobId' | 'botId' | 'action'>, outcome: string, code: string | null, nowMs: number, approver?: ManagedBotPrincipal): void {
  appendManagedBotReceipt({
    botId: effect.botId, jobId: effect.jobId, effectId: effect.id, kind: approver ? 'authorization' : 'effect', outcome, code, action: effect.action,
    principal: approver ?? getManagedBotJob(effect.jobId)!.principal,
  }, nowMs);
}

/** Ends a step that has not run. */
function close(effect: ManagedBotEffect, status: ManagedBotEffectStatus, code: string, nowMs: number): ManagedBotEffect {
  managedBotAuthorityDatabase().prepare('UPDATE managed_bot_effects SET status = ?, code = ?, args = NULL WHERE id = ?').run(status, code, effect.id);
  receipt(effect, status, code, nowMs);
  noteRefusal(effect.jobId, nowMs);
  return getManagedBotEffect(effect.id)!;
}

/** The access of the job, or what the answer is whatever the step is: an earlier try with this operation id, no access, or no steps left. */
function admit(db: SqliteDatabase, job: Pick<ManagedBotEffect, 'jobId' | 'botId' | 'hostId'>, operation: ManagedBotOperation, nowMs: number): Access | ManagedBotEffectOutcome {
  const earlier = db.prepare('SELECT * FROM managed_bot_effects WHERE host_id = ? AND bot_id = ? AND operation_id = ?').get<EffectRow>(job.hostId, job.botId, operation.id);
  if (earlier) return earlier.fingerprint === operation.fingerprint ? { kind: 'filed', effect: effectFromRow(earlier), replayed: true } : { kind: 'operation-reused' };
  const access = managedBotJobAccess(job.jobId, nowMs);
  if (!access.ok) {
    // The job lost its access for good, so it does not stay open either.
    if (access.code === 'access-revoked' || access.code === 'project-not-allowed') stopManagedBotJobs([job.jobId], access.code, nowMs);
    return { kind: 'blocked', code: access.code };
  }
  const count = db.prepare('SELECT COUNT(*) AS n FROM managed_bot_effects WHERE job_id = ?').get<{ n: number }>(job.jobId)?.n ?? 0;
  return count >= MANAGED_BOT_MAX_EFFECTS ? { kind: 'too-many-effects' } : access;
}

/** Asked before anything is prepared for a step. Null: it can be filed. */
export function managedBotEffectBefore(job: Pick<ManagedBotEffect, 'jobId' | 'botId' | 'hostId'>, operation: ManagedBotOperation, nowMs: number): ManagedBotEffectOutcome | null {
  const db = managedBotAuthorityDatabase();
  const admitted = db.transaction(() => admit(db, job, operation, nowMs))();
  return 'kind' in admitted ? admitted : null;
}

/**
 * Files a step. `verdict` decides inside the transaction, on the access the job has at that moment.
 * A refused step is stored without its arguments, so a repeat of it gets the same answer.
 */
export function insertManagedBotEffect(
  effect: Omit<ManagedBotEffect, 'status' | 'code' | 'createdAt' | 'expiresAt'> & { nonce: string; expiresAtMs: number },
  operation: ManagedBotOperation,
  runBy: string,
  verdict: (access: Access) => ManagedBotVerdict,
  nowMs: number,
): ManagedBotEffectOutcome {
  const db = managedBotAuthorityDatabase();
  return db.transaction((): ManagedBotEffectOutcome => {
    const access = admit(db, effect, operation, nowMs);
    if ('kind' in access) return access;

    const decided = verdict(access);
    const code = 'code' in decided ? decided.code : null;
    const kept = code === null;
    db.prepare(`
      INSERT INTO managed_bot_effects (id, job_id, bot_id, host_id, action, resource, args, revision, expires_at, nonce, digest, status, code, run_by, operation_id, fingerprint, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      effect.id, effect.jobId, effect.botId, effect.hostId, effect.action, kept ? effect.resource : '', kept ? effect.args : null, kept ? effect.revision : null,
      effect.expiresAtMs, effect.nonce, effect.digest, decided.status, code, decided.status === 'running' ? runBy : null, operation.id, operation.fingerprint, nowMs,
    );
    receipt(effect, decided.status, code, nowMs);
    if (!kept) noteRefusal(effect.jobId, nowMs);
    return { kind: 'filed', effect: getManagedBotEffect(effect.id)!, replayed: false };
  })();
}

/**
 * Takes a waiting step for the one run it gets. `blockedNow` is what the server found out just before:
 * a rule that forbids it, or a target that has changed.
 */
export function approveManagedBotEffect(
  id: string,
  digest: string,
  approver: { readonly key: string; readonly principal: ManagedBotPrincipal },
  blockedNow: Extract<ManagedBotVerdict, { code: string }> | null,
  runBy: string,
  nowMs: number,
): ManagedBotDecision | null {
  const db = managedBotAuthorityDatabase();
  return db.transaction((): ManagedBotDecision | null => {
    const effect = getManagedBotEffect(id);
    if (!effect) return null;
    if (effect.status !== 'waiting') return { kind: 'closed', effect };
    if (effect.digest !== digest) return { kind: 'other-digest' };
    if (Date.parse(effect.expiresAt) <= nowMs) return { kind: 'closed', effect: close(effect, 'expired', 'expired', nowMs) };
    const access = managedBotJobAccess(effect.jobId, nowMs);
    // A paused bot keeps the question; it is checked again when somebody approves it later.
    if (!access.ok && access.code === 'bot-unavailable') return { kind: 'paused' };
    if (!access.ok) {
      const closed = close(effect, 'revoked', access.code, nowMs);
      stopManagedBotJobs([effect.jobId], access.code, nowMs);
      return { kind: 'closed', effect: closed };
    }
    if (access.job.mode !== 'brokered') return { kind: 'closed', effect: close(effect, 'refused', 'no-boundary', nowMs) };
    if (blockedNow) return { kind: 'closed', effect: close(effect, blockedNow.status, blockedNow.code, nowMs) };
    db.prepare("UPDATE managed_bot_effects SET status = 'running', approver = ?, run_by = ? WHERE id = ?").run(approver.key, runBy, id);
    receipt(effect, 'approved', null, nowMs, approver.principal);
    return { kind: 'taken', effect: getManagedBotEffect(id)! };
  })();
}

export function denyManagedBotEffect(id: string, digest: string, approver: { readonly key: string; readonly principal: ManagedBotPrincipal }, nowMs: number): ManagedBotDecision | null {
  const db = managedBotAuthorityDatabase();
  return db.transaction((): ManagedBotDecision | null => {
    const effect = getManagedBotEffect(id);
    if (!effect) return null;
    if (effect.status !== 'waiting') return { kind: 'closed', effect };
    if (effect.digest !== digest) return { kind: 'other-digest' };
    db.prepare("UPDATE managed_bot_effects SET status = 'denied', code = 'denied', approver = ?, args = NULL WHERE id = ?").run(approver.key, id);
    receipt(effect, 'denied', null, nowMs, approver.principal);
    noteRefusal(effect.jobId, nowMs);
    return { kind: 'closed', effect: getManagedBotEffect(id)! };
  })();
}

/** Only the server that ran the step can say how it ended, also after another one has called it unknown. */
export function finishManagedBotEffect(id: string, status: 'done' | 'failed' | 'unknown', runBy: string, nowMs: number): ManagedBotEffect {
  const db = managedBotAuthorityDatabase();
  return db.transaction((): ManagedBotEffect => {
    const changed = db.prepare("UPDATE managed_bot_effects SET status = ?, args = NULL WHERE id = ? AND run_by = ? AND status IN ('running', 'unknown')").run(status, id, runBy).changes;
    const effect = getManagedBotEffect(id)!;
    if (changed === 1) receipt(effect, status, null, nowMs);
    return effect;
  })();
}

/** Ends what waits for a decision about one of these resources, because nobody may do it any more (PAN-8197). */
export function endWaitingManagedBotEffects(action: string, resources: readonly string[], code: string, nowMs: number): void {
  const db = managedBotAuthorityDatabase();
  db.transaction(() => {
    for (const resource of resources) {
      for (const row of db.prepare("SELECT * FROM managed_bot_effects WHERE status = 'waiting' AND action = ? AND resource = ?").all<EffectRow>(action, resource)) close(effectFromRow(row), 'revoked', code, nowMs);
    }
  })();
}

/** How often a step with this resource was done since then, and when one was last. */
export function managedBotEffectUses(action: string, resource: string, sinceMs: number): { readonly uses: number; readonly lastAtMs: number | null } {
  const row = managedBotAuthorityDatabase().prepare("SELECT COUNT(*) AS uses, MAX(created_at) AS last FROM managed_bot_effects WHERE action = ? AND resource = ? AND status = 'done' AND created_at >= ?").get<{ uses: number; last: number | null }>(action, resource, sinceMs)!;
  return { uses: row.uses, lastAtMs: row.last };
}

/** Closes what ran out of time, and what another run of the server left in the middle. */
export function reconcileManagedBotEffects(runBy: string, nowMs: number): void {
  const db = managedBotAuthorityDatabase();
  db.transaction(() => {
    for (const row of db.prepare("SELECT * FROM managed_bot_effects WHERE status = 'waiting' AND expires_at <= ?").all<EffectRow>(nowMs)) {
      close(effectFromRow(row), 'expired', 'expired', nowMs);
    }
    for (const row of db.prepare("SELECT * FROM managed_bot_effects WHERE status = 'running' AND run_by <> ?").all<EffectRow>(runBy)) {
      db.prepare("UPDATE managed_bot_effects SET status = 'unknown', code = 'interrupted', args = NULL WHERE id = ?").run(row.id);
      receipt(effectFromRow(row), 'unknown', 'interrupted', nowMs);
    }
  })();
}
