/**
 * Holds every delegation to the capabilities it requires (PAN-8208). The doors that start work call
 * `guardMatch`; `match-resolve.ts` decides.
 *
 * It matches twice: when the request comes in, and in `confirm`, which `startWorker` and `sendClient` ask just
 * before the launch or the send. Both times the targets are read again with the credential of the request.
 * So nothing that somebody saw in a preview counts, and a grant that was lost in between stops the start.
 *
 * `guardMatch` also writes the decision into the delegation log, chosen or refused, with the candidates as they were.
 * Nobody works it out again later, so a new tag or policy does not change an old answer.
 *
 * Exceptions (`match_exceptions` in `overdeck.db`; this is the only module that writes them). When a named target
 * lacks a tag, and only then, the operator can allow that one job in their own sign-in, with a reason.
 * - No field of a request asks for it or brings it along. The guard finds it by `job`, a digest of who asks and of
 *   every input, so a retry with another input is another job.
 * - It covers the tags that were missing when it was asked for, and no others.
 * - It is good for one start within an hour. `confirm` uses it up in one statement.
 * - A missing grant, a target that cannot be reached and `write:<vendor>` never get this far: they are other refusals.
 */
import { createHash } from 'node:crypto';

import type { DelegationCandidate, DelegationExceptionView, DelegationParty, DelegationTarget } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import { redactSensitiveText } from '../secret-redaction.js';
import { delegationCutoff, ledgerLog } from './log-ledger.js';
import { MATCH_RULE_VERSION, type MatchChoice, type MatchPolicy, type MatchRefusal, type MatchRequest, type MatchRule, NO_PREFERENCES, resolveMatch } from './match-resolve.js';
import { requireEditor, type TagEditor } from './tags-catalog.js';

/** How long an exception waits for the same request to come again. */
export const EXCEPTION_MS = 3_600_000;
export const EXCEPTION_REASON_MAX = 300;

/** Candidates that one decision keeps in the log. */
export const CANDIDATES_MAX = 50;

export interface MatchException {
  /** The operator who allowed it. */
  readonly by: string;
  readonly at: string;
  readonly reason: string;
  /** What the target lacks. */
  readonly missing: readonly string[];
}

export interface GuardedChoice extends Omit<MatchChoice, 'rule'> {
  readonly rule: MatchRule | 'operator-exception';
  readonly exception: MatchException | null;
}

export type GuardResult =
  | { readonly ok: true; readonly choice: GuardedChoice; /** Throws `MatchRefusedError`. */ readonly confirm: () => Promise<void>; readonly again: MatchAgain }
  | { readonly ok: false; readonly refusal: MatchRefusal };

export interface GuardedRequest {
  /** Its row in the delegation log; null when that could not be written, and then nobody can allow an exception. */
  readonly delegationId: string | null;
  readonly match: MatchRequest;
  /** Whose credential `targets` reads with: an agent or conversation, or null for the operator. Only they may read the candidates in the log. */
  readonly seenBy: string | null;
  /** Who asks and every input that changes the work, for the digest. Nothing of it is kept. */
  readonly job: Readonly<Record<string, unknown>>;
}

/** The chosen match as plain data, for a job that waits for a place at its target (PAN-8212) and is matched again when its turn comes. */
export interface MatchAgain {
  readonly tags: readonly string[];
  readonly taskType: string | null;
  readonly targetId: string;
  /** The digest that an exception of the operator is for. */
  readonly job: string;
}

export interface GuardDeps {
  /** What the caller may see now. Read again at each call. */
  targets: () => Promise<readonly DelegationTarget[]>;
  policy?: () => MatchPolicy;
  now?: () => number;
}

/** The target may not take the work any more, although it could when the request came in. */
export class MatchRefusedError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'MatchRefusedError';
  }
}

export type ExceptionErrorCode = 'nothing-to-allow' | 'reason-needed';

export class ExceptionError extends Error {
  constructor(readonly code: ExceptionErrorCode, message: string) {
    super(message);
    this.name = 'ExceptionError';
  }
}

const CREATE = [
  'CREATE TABLE IF NOT EXISTS `match_exceptions` (`job` text PRIMARY KEY NOT NULL, `delegation_id` text NOT NULL, `target_id` text NOT NULL, `target_label` text NOT NULL, `missing` text NOT NULL, `asked_at` integer NOT NULL, `approver` text, `reason` text, `approved_at` integer, `used_at` integer)',
  'CREATE INDEX IF NOT EXISTS `match_exceptions_delegation` ON `match_exceptions` (`delegation_id`)',
].join(';\n');

interface ExceptionRow {
  job: string;
  delegation_id: string;
  target_id: string;
  target_label: string;
  missing: string;
  asked_at: number;
  approver: string | null;
  reason: string | null;
  approved_at: number | null;
  used_at: number | null;
}

const ready = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!ready.has(db)) {
    db.exec(CREATE);
    ready.add(db);
  }
  return db;
}

function jobOf({ match: { tags, taskType, targetId }, job }: GuardedRequest): string {
  const inputs = Object.entries(job).filter(([, value]) => value !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash('sha256').update(JSON.stringify([tags, taskType ?? null, targetId ?? null, inputs])).digest('hex');
}

/** The operator's word for exactly this job, if it still counts and covers what is missing now. */
function exceptionFor(job: string, { target, missing }: MatchRefusal, now: number): MatchException | null {
  const row = database().prepare('SELECT * FROM match_exceptions WHERE job = ? AND target_id = ? AND used_at IS NULL AND approved_at > ?').get<ExceptionRow>(job, target!.id, now - EXCEPTION_MS);
  if (!row) return null;
  const covered = JSON.parse(row.missing) as string[];
  return missing.every((tag) => covered.includes(tag)) ? { by: row.approver!, at: new Date(row.approved_at!).toISOString(), reason: row.reason!, missing } : null;
}

/** Keeps what the operator could allow. An older word for the same job is over: it was used, too late or for fewer tags. */
function remember(job: string, delegationId: string, { target, missing }: MatchRefusal, now: number): void {
  const db = database();
  db.transaction(() => {
    db.prepare('DELETE FROM match_exceptions WHERE asked_at < ?').run(delegationCutoff(now));
    db.prepare(`
      INSERT INTO match_exceptions (job, delegation_id, target_id, target_label, missing, asked_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (job) DO UPDATE SET delegation_id = excluded.delegation_id, target_id = excluded.target_id, target_label = excluded.target_label, missing = excluded.missing,
        asked_at = excluded.asked_at, approver = NULL, reason = NULL, approved_at = NULL, used_at = NULL
    `).run(job, delegationId, target!.id, target!.name, JSON.stringify(missing), now);
  })();
}

function record({ delegationId, seenBy }: GuardedRequest, decided: GuardedChoice | MatchRefusal): void {
  const { tags, taskType, policyVersion, candidates } = decided;
  // The chosen one is always there.
  const kept: DelegationCandidate[] = [...candidates].sort((a, b) => Number(a.reason !== null) - Number(b.reason !== null)).slice(0, CANDIDATES_MAX);
  const about = { ruleVersion: MATCH_RULE_VERSION, policyVersion, tags, taskType, seenBy, candidatesLeftOut: candidates.length - kept.length };
  const partyOf = ({ id, kind, name }: DelegationTarget): DelegationParty => {
    const outside = kind === 'a2a' ? id.slice('a2a/'.length) : null;
    return outside ? { kind, id: outside, label: outside } : { kind: 'local', id, label: name };
  };
  if (!decided.ok) {
    ledgerLog.place(delegationId, null, decided.target && partyOf(decided.target), kept, { ...about, rule: null, target: null, missing: decided.missing, reason: decided.error, exception: null });
    return;
  }
  const { target, rule, reason, exception } = decided;
  ledgerLog.place(
    delegationId, target.kind === 'a2a' ? 'a2a' : 'local', partyOf(target), kept,
    { ...about, rule, target: { id: target.id, label: target.name }, missing: exception?.missing ?? [], reason, exception },
  );
}

export async function guardMatch(request: GuardedRequest, deps: GuardDeps): Promise<GuardResult> {
  const now = deps.now ?? Date.now;
  const policy = deps.policy ?? (() => NO_PREFERENCES);
  const job = jobOf(request);
  const first = resolveMatch(request.match, await deps.targets(), policy());
  let choice: GuardedChoice;
  if (first.ok) choice = { ...first, exception: null };
  else {
    const exception = first.code === 'capability-mismatch' ? exceptionFor(job, first, now()) : null;
    if (exception === null) {
      record(request, first);
      if (first.code !== 'capability-mismatch' || request.delegationId === null) return { ok: false, refusal: first };
      remember(job, request.delegationId, first, now());
      return { ok: false, refusal: { ...first, error: `${first.error} Choose another agent. Or the operator allows this one job in the dashboard, on the Agents page under Delegations, and you send exactly the same request again within an hour.` } };
    }
    const { target, tags, taskType, policyVersion } = first;
    choice = {
      ok: true, target: target!, tags, taskType, policyVersion, exception, rule: 'operator-exception', reason: `The operator allowed it for this job without ${exception.missing.join(', ')}.`,
      candidates: [{ id: target!.id, label: target!.name, reason: null }],
    };
  }

  record(request, choice);
  const again: MatchAgain = { tags: request.match.tags, taskType: request.match.taskType ?? null, targetId: choice.target.id, job };
  return {
    ok: true,
    choice,
    confirm: () => confirmMatch(again, request.match.refuses, deps),
    again,
  };
}

/** The second match, with the targets and the policy of now. Throws `MatchRefusedError`. It can use up an exception, so ask it once for a start. */
export async function confirmMatch({ tags, taskType, targetId, job }: MatchAgain, refuses: MatchRequest['refuses'], deps: GuardDeps): Promise<void> {
  const now = deps.now ?? Date.now;
  const again = resolveMatch({ tags, taskType, targetId, refuses }, await deps.targets(), (deps.policy ?? (() => NO_PREFERENCES))());
  if (again.ok) return;
  const covered = again.code === 'capability-mismatch' && exceptionFor(job, again, now()) !== null
    && database().prepare('UPDATE match_exceptions SET used_at = ? WHERE job = ? AND used_at IS NULL AND approved_at > ?').run(now(), job, now() - EXCEPTION_MS).changes > 0;
  if (!covered) throw new MatchRefusedError(again.code, `This changed before the start, so nothing was started or sent. ${again.error}`);
}

/** What the operator can allow, or allowed, for a delegation. Null when it was not refused for a missing tag. */
export function exceptionOf(delegationId: string, now: number = Date.now()): DelegationExceptionView | null {
  const row = database().prepare('SELECT * FROM match_exceptions WHERE delegation_id = ? ORDER BY asked_at DESC, rowid DESC LIMIT 1').get<ExceptionRow>(delegationId);
  if (!row) return null;
  const { approved_at: approvedAt, used_at: usedAt } = row;
  return {
    target: row.target_label,
    missing: JSON.parse(row.missing) as string[],
    state: approvedAt === null ? 'not-allowed' : usedAt !== null ? 'used' : approvedAt > now - EXCEPTION_MS ? 'allowed' : 'expired',
    by: row.approver,
    reason: row.reason,
    until: approvedAt === null ? null : new Date(approvedAt + EXCEPTION_MS).toISOString(),
  };
}

/** The operator's word for one refused job. Null when there is no such delegation. */
export function allowException(editor: TagEditor | null, delegationId: string, reason: unknown, now: number = Date.now()): DelegationExceptionView | null {
  requireEditor(editor);
  const record = ledgerLog.get(delegationId);
  if (record === null) return null;
  const why = typeof reason === 'string' ? redactSensitiveText(reason).replace(/\s+/g, ' ').trim() : '';
  if (why === '' || why.length > EXCEPTION_REASON_MAX) throw new ExceptionError('reason-needed', `Say why, in at most ${EXCEPTION_REASON_MAX} characters.`);
  const { changes } = database().prepare(`
    UPDATE match_exceptions SET approver = ?, reason = ?, approved_at = ?, used_at = NULL
    WHERE job = (SELECT job FROM match_exceptions WHERE delegation_id = ? ORDER BY asked_at DESC, rowid DESC LIMIT 1) AND used_at IS NULL AND ? = 'refused'
  `).run(editor.label, why, now, delegationId, record.outcome ?? '');
  if (changes === 0) throw new ExceptionError('nothing-to-allow', 'This delegation does not wait for an exception. Only work that was refused because the named agent lacks a capability can get one.');
  return exceptionOf(delegationId, now);
}

/** Why a worker door cannot hand a job to a target. `localOptions` and `freshContext` say what the request brings that only one kind can use. */
export function refusesAtWorkerDoor(localOptions: readonly string[] = [], freshContext = false): (target: DelegationTarget) => string | null {
  return ({ kind }) => {
    if (kind === 'bot') return 'A managed bot takes work in its chats, not as a delegated task.';
    if (kind === 'a2a' && localOptions.length > 0) return `It is an external agent and chooses how it works, so it cannot be combined with ${localOptions.join(', ')}.`;
    if (kind === 'role' && freshContext) return 'A worker on this computer always starts fresh, and freshContext is for external agents.';
    return null;
  };
}
