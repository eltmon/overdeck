/**
 * PAN-630: the team audit log at `<OVERDECK_HOME>/logs/team-audit.jsonl` (D-12, D-13).
 *
 * Append-only JSONL. Each line records one teammate request this host allowed
 * or refused, or one member-credential lifecycle step (`access.granted`,
 * `access.exchanged`, `access.revoked`, `access.changed`). The host operator's
 * own requests are not audited (D-1), except answers, ownership changes and
 * notes on a shared project (`queue.answer`, `queue.owner`, PAN-6520 D-10;
 * `team.note`, PAN-6521 D-15), because they are shared state. It is a file, not a SQLite table, because
 * `overdeck.db` is a rebuildable cache and audit history cannot be rebuilt.
 *
 * `seq` is the line's revision: strictly increasing in file order. The door
 * reads the file's highest `seq` once, at its first append, then assigns each
 * line the next number inside one serialized promise chain, so concurrent
 * appends stay ordered. A failed write rejects `appendTeamAudit` and does not
 * use up its number (D-29: callers decide what a failed audit write means).
 * A retried request appends a new line; no line is ever rewritten or removed
 * (NFR-1), and there is no rotation.
 *
 * A line holds identifiers, the method, the path without its query, the outcome
 * and a short reason; a `queue.*` line also holds the decision id, the ownership
 * revision and the new owner (PAN-6520 D-10); a `team.note` line also holds the
 * note id (PAN-6521 D-15). It never holds a token, a pairing code, message text,
 * note text or mentions, answer or question text, or a request body: only the known fields are written, and any `od?_<hex>` credential
 * that reaches a stored string is replaced with `[redacted]`.
 *
 * Node built-ins and `../paths.js` only; `fs/promises` only.
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getOverdeckHome } from '../paths.js';

export const TEAM_AUDIT_FILE = 'team-audit.jsonl';
/** `newOwner` of a `queue.owner` line: a teammate, the host operator, or no owner (PAN-6520 D-10). */
const NEW_OWNER_PATTERN = /^(?:member:[0-9a-f-]{36}|operator|none)$/;
const NOTE_ID_PATTERN = /^[0-9a-f-]{36}$/;
/** The longest `reason` a line keeps. */
const MAX_REASON_LENGTH = 200;
/** An Overdeck credential (`odk_`, `odp_`, `odd_`, `odi_`, ...) followed by its secret. */
const CREDENTIAL_PATTERN = /\bod[a-z]_[A-Za-z0-9_-]{8,}/g;

export type TeamAuditActor =
  | { kind: 'member'; userId: string; login: string }
  | { kind: 'operator' }
  | { kind: 'system' };

/** `pending` is the intent line written before a member mutation runs (D-29). */
export type TeamAuditOutcome = 'pending' | 'allowed' | 'denied' | 'failed';

export interface TeamAuditLine {
  v: 1;
  seq: number;
  /** ISO 8601. */
  at: string;
  /** Joins a mutation's intent line to its outcome line. */
  requestId?: string;
  actor: TeamAuditActor;
  /** For example `team.start`, `team.route`, `access.revoked`. */
  action: string;
  method?: string;
  /** The request path, without its query string. */
  path?: string;
  projectKey: string | null;
  issueId?: string;
  agentId?: string;
  /** The member credential's record id (never the token). */
  tokenId?: string;
  outcome: TeamAuditOutcome;
  status?: number;
  reason?: string;
  /** PAN-6520 D-10: the decision (question set `toolId`) a `queue.answer` line is about. */
  decisionId?: string;
  /** PAN-6520 D-10: the task's ownership revision, an integer >= 0. */
  ownerRevision?: number;
  /** PAN-6520 D-10: the owner a `queue.owner` line set: `member:<userId>`, `operator` or `none`. */
  newOwner?: string;
  /** PAN-6521 D-15: the note a `team.note` line is about. */
  noteId?: string;
}

export type TeamAuditEntry = Omit<TeamAuditLine, 'v' | 'seq' | 'at'>;

const OUTCOMES: readonly TeamAuditOutcome[] = ['pending', 'allowed', 'denied', 'failed'];

let chain: Promise<unknown> = Promise.resolve();
/** The highest `seq` written to each file this process appended to. */
const lastSeqByPath = new Map<string, number>();

export function teamAuditPath(): string {
  return join(getOverdeckHome(), 'logs', TEAM_AUDIT_FILE);
}

function scrub(value: string): string {
  return value.replace(CREDENTIAL_PATTERN, '[redacted]');
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? scrub(value) : undefined;
}

function storedActor(actor: TeamAuditActor): TeamAuditActor {
  if (actor.kind === 'member') return { kind: 'member', userId: scrub(String(actor.userId)), login: scrub(String(actor.login)) };
  return { kind: actor.kind === 'system' ? 'system' : 'operator' };
}

/** Only the known fields, each scrubbed; a body, message or token passed by mistake is dropped. */
function storedLine(entry: TeamAuditEntry, seq: number, at: string): TeamAuditLine {
  const line: TeamAuditLine = {
    v: 1,
    seq,
    at,
    actor: storedActor(entry.actor),
    action: scrub(String(entry.action)),
    projectKey: typeof entry.projectKey === 'string' ? scrub(entry.projectKey) : null,
    outcome: OUTCOMES.includes(entry.outcome) ? entry.outcome : 'failed',
  };
  const requestId = optionalString(entry.requestId);
  if (requestId) line.requestId = requestId;
  const method = optionalString(entry.method);
  if (method) line.method = method;
  const path = optionalString(entry.path?.split('?')[0]);
  if (path) line.path = path;
  const issueId = optionalString(entry.issueId);
  if (issueId) line.issueId = issueId;
  const agentId = optionalString(entry.agentId);
  if (agentId) line.agentId = agentId;
  const tokenId = optionalString(entry.tokenId);
  if (tokenId) line.tokenId = tokenId;
  if (typeof entry.status === 'number' && Number.isInteger(entry.status)) line.status = entry.status;
  const reason = optionalString(entry.reason);
  if (reason) line.reason = reason.slice(0, MAX_REASON_LENGTH);
  const decisionId = optionalString(entry.decisionId);
  if (decisionId) line.decisionId = decisionId;
  if (typeof entry.ownerRevision === 'number' && Number.isInteger(entry.ownerRevision) && entry.ownerRevision >= 0) line.ownerRevision = entry.ownerRevision;
  if (typeof entry.newOwner === 'string' && NEW_OWNER_PATTERN.test(entry.newOwner)) line.newOwner = scrub(entry.newOwner);
  if (typeof entry.noteId === 'string' && NOTE_ID_PATTERN.test(entry.noteId)) line.noteId = entry.noteId;
  return line;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/** Every well-formed line in file order; a missing file has none, and a torn line is skipped. */
async function readLines(path: string): Promise<TeamAuditLine[]> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const lines: TeamAuditLine[] = [];
  for (const text of raw.split('\n')) {
    if (text.trim() === '') continue;
    try {
      const parsed = JSON.parse(text) as Partial<TeamAuditLine> | null;
      if (parsed && parsed.v === 1 && typeof parsed.seq === 'number' && typeof parsed.action === 'string') lines.push(parsed as TeamAuditLine);
    } catch {
      // A line torn by a crash mid-write is skipped, never repaired.
    }
  }
  return lines;
}

/**
 * Append one line (the one door, D-29). Resolves once the line is on disk;
 * rejects when it cannot be written, and the failed line uses up no `seq`.
 */
export function appendTeamAudit(entry: TeamAuditEntry): Promise<void> {
  const run = chain.then(async () => {
    const path = teamAuditPath();
    let last = lastSeqByPath.get(path);
    if (last === undefined) {
      last = (await readLines(path)).reduce((max, line) => Math.max(max, line.seq), 0);
      lastSeqByPath.set(path, last);
    }
    const line = storedLine(entry, last + 1, new Date().toISOString());
    await mkdir(join(getOverdeckHome(), 'logs'), { recursive: true });
    await appendFile(path, `${JSON.stringify(line)}\n`, { encoding: 'utf8', mode: 0o600 });
    lastSeqByPath.set(path, line.seq);
  });
  chain = run.catch(() => undefined);
  return run;
}

/** Lines newest first, at most `limit`, only `projectKey`'s when it is given. Waits for queued appends first. */
export async function readTeamAudit(opts: { projectKey?: string; limit: number }): Promise<TeamAuditLine[]> {
  await chain;
  const lines = await readLines(teamAuditPath());
  const matching = opts.projectKey === undefined ? lines : lines.filter((line) => line.projectKey === opts.projectKey);
  return matching.reverse().slice(0, Math.max(0, opts.limit));
}

/** Test-only: forget every file's last `seq`, as a fresh process would. */
export function _resetTeamAuditForTests(): void {
  lastSeqByPath.clear();
  chain = Promise.resolve();
}
