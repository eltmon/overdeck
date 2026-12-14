/**
 * PAN-6517: the budget audit log at `<OVERDECK_HOME>/logs/budget-audit.jsonl` (D-15).
 *
 * Append-only JSONL, one line per operator resume of a budget hold
 * (`budget.resumed`). It is a file, not a SQLite table, because `overdeck.db`
 * is a rebuildable cache and audit history cannot be rebuilt.
 *
 * `seq` is strictly increasing in file order. The door reads the file's
 * highest `seq` once, at its first append, then assigns each line the next
 * number inside one serialized promise chain, so concurrent appends stay
 * ordered. A failed write rejects `appendBudgetAudit` and uses up no number;
 * the resume route then changes nothing. No line is rewritten or removed, and
 * there is no rotation.
 *
 * A line holds identifiers, numbers and the operator's reason, trimmed and cut
 * to 500 characters. Only the known fields are written, so a token or request
 * header passed by mistake is dropped, and any `od?_<secret>` credential in a
 * stored string is replaced with `[redacted]`.
 *
 * Modeled on `src/lib/teams/team-audit.ts`; `fs/promises` only.
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getOverdeckHome } from '../paths.js';
import type { HoldReason } from './factory-limits.js';

export const BUDGET_AUDIT_FILE = 'budget-audit.jsonl';
const MAX_REASON_LENGTH = 500;
/** An Overdeck credential (`odk_`, `odt_`, `odi_`, ...) followed by its secret. */
const CREDENTIAL_PATTERN = /\bod[a-z]_[A-Za-z0-9_-]+/g;

export interface BudgetAuditAdd { usd?: number; minutes?: number; retries?: number }

export interface BudgetAuditLine {
  seq: number;
  /** ISO 8601. */
  at: string;
  event: 'budget.resumed';
  holdId: string;
  scopeKey: string;
  issueId: string;
  reasons: HoldReason[];
  add: BudgetAuditAdd;
  allowUnpriced: boolean;
  reason: string;
  by: 'operator:dashboard' | 'operator:cli';
}

export type BudgetAuditEntry = Omit<BudgetAuditLine, 'seq' | 'at' | 'event'>;

let chain: Promise<unknown> = Promise.resolve();
const lastSeqByPath = new Map<string, number>();

export function budgetAuditPath(): string {
  return join(getOverdeckHome(), 'logs', BUDGET_AUDIT_FILE);
}

function scrub(value: unknown): string {
  return String(value).replace(CREDENTIAL_PATTERN, '[redacted]');
}

function storedAdd(add: BudgetAuditAdd): BudgetAuditAdd {
  const stored: BudgetAuditAdd = {};
  for (const key of ['usd', 'minutes', 'retries'] as const) {
    const value = add[key];
    if (typeof value === 'number' && Number.isFinite(value)) stored[key] = value;
  }
  return stored;
}

/** Only the known fields, each scrubbed. */
function storedLine(entry: BudgetAuditEntry, seq: number, at: string): BudgetAuditLine {
  return {
    seq,
    at,
    event: 'budget.resumed',
    holdId: scrub(entry.holdId),
    scopeKey: scrub(entry.scopeKey),
    issueId: scrub(entry.issueId),
    reasons: entry.reasons.map((reason) => scrub(reason) as HoldReason),
    add: storedAdd(entry.add),
    allowUnpriced: entry.allowUnpriced === true,
    reason: scrub(entry.reason.trim()).slice(0, MAX_REASON_LENGTH),
    by: entry.by === 'operator:cli' ? 'operator:cli' : 'operator:dashboard',
  };
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/** Every well-formed line in file order; a missing file has none, and a torn line is skipped. */
async function readLines(path: string): Promise<BudgetAuditLine[]> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const lines: BudgetAuditLine[] = [];
  for (const text of raw.split('\n')) {
    if (text.trim() === '') continue;
    try {
      const parsed = JSON.parse(text) as Partial<BudgetAuditLine> | null;
      if (parsed && typeof parsed.seq === 'number' && parsed.event === 'budget.resumed') lines.push(parsed as BudgetAuditLine);
    } catch {
      // A line torn by a crash mid-write is skipped, never repaired.
    }
  }
  return lines;
}

/** Append one line. Resolves once it is on disk; rejects when it cannot be written, using up no `seq`. */
export function appendBudgetAudit(entry: BudgetAuditEntry): Promise<BudgetAuditLine> {
  const run = chain.then(async () => {
    const path = budgetAuditPath();
    let last = lastSeqByPath.get(path);
    if (last === undefined) {
      last = (await readLines(path)).reduce((max, line) => Math.max(max, line.seq), 0);
      lastSeqByPath.set(path, last);
    }
    const line = storedLine(entry, last + 1, new Date().toISOString());
    await mkdir(join(getOverdeckHome(), 'logs'), { recursive: true });
    await appendFile(path, `${JSON.stringify(line)}\n`, { encoding: 'utf8', mode: 0o600 });
    lastSeqByPath.set(path, line.seq);
    return line;
  });
  chain = run.catch(() => undefined);
  return run;
}

/** Every line in file order. Waits for queued appends first. */
export async function readBudgetAudit(): Promise<BudgetAuditLine[]> {
  await chain;
  return readLines(budgetAuditPath());
}

/** Test-only: forget every file's last `seq`, as a fresh process would. */
export function _resetBudgetAuditForTests(): void {
  lastSeqByPath.clear();
  chain = Promise.resolve();
}
