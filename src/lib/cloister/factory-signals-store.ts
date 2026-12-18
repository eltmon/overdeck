/**
 * PAN-6522: the per-project customer feedback store (PRD D-16, D-17).
 *
 * Role: keep each project's feedback items, proposals and audit history on
 * disk. Only the dashboard server writes here (D-17), always inside
 * {@link withFeedbackLock}, so two changes to one project never interleave.
 *
 * Layout, under `<OVERDECK_HOME>/customer-feedback/<projectKey>/` (directory
 * mode 0o700):
 * - `state.json`: `{ v: 1, projectKey, items, proposals }`. Written to
 *   `state.json.<pid>.<uuid>.tmp` (mode 0o600) and renamed over `state.json`,
 *   so a reader never sees a half-written file. A missing file is an empty
 *   state. A file that does not parse or has `v !== 1` is **unreadable**:
 *   callers answer `store-unreadable` and nothing here overwrites it.
 * - `audit.jsonl`: append-only lines of IDs, counts and reason codes. Never
 *   an excerpt, a text or a URL (NFR-4).
 *
 * The store is outside every workspace (close-out and the reaper never delete
 * it) and outside the paths an isolated agent may write. The project key is
 * validated before any file system call. All I/O is asynchronous.
 */

import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getOverdeckHome } from '../paths.js';
import type { FeedbackStoreState } from './factory-signals-model.js';

/** A project holds at most this many non-purged items in open proposals (D-16). */
export const MAX_OPEN_ITEMS = 2000;

export type StateRead = { kind: 'ok'; state: FeedbackStoreState } | { kind: 'unreadable' };

export type FeedbackAuditAction = 'import' | 'manual' | 'split' | 'dismiss' | 'purge-source' | 'approve';
export type FeedbackAuditOutcome = 'ok' | 'duplicate' | 'refused' | 'created' | 'recovered' | 'failed' | 'uncertain' | 'denied';

/** One audit line: IDs, counts and reason codes only (D-16, NFR-4). */
export interface FeedbackAuditLine {
  at: string;
  actor: string;
  action: FeedbackAuditAction;
  outcome: FeedbackAuditOutcome;
  proposalId?: string;
  itemIds?: string[];
  sourceId?: string;
  count?: number;
  reason?: string;
  attempt?: number;
  issueId?: string;
}

const PROJECT_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const STATE_FILE = 'state.json';
const AUDIT_FILE = 'audit.jsonl';

/** The store directory of one project. Throws on a key that could leave the store root. */
export function customerFeedbackDir(projectKey: string): string {
  if (!PROJECT_KEY_PATTERN.test(projectKey)) {
    throw new Error('invalid project key for the customer feedback store');
  }
  return join(getOverdeckHome(), 'customer-feedback', projectKey);
}

export function emptyFeedbackState(projectKey: string): FeedbackStoreState {
  return { v: 1, projectKey, items: [], proposals: [] };
}

/** Non-purged items in open proposals: the count {@link MAX_OPEN_ITEMS} bounds. */
export function countOpenItems(state: FeedbackStoreState): number {
  const live = new Set(state.items.filter((item) => item.purgedAt === null).map((item) => item.id));
  let count = 0;
  for (const proposal of state.proposals) {
    if (proposal.status !== 'open') continue;
    for (const id of proposal.itemIds) if (live.has(id)) count += 1;
  }
  return count;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

function isStoreState(value: unknown, projectKey: string): value is FeedbackStoreState {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return record.v === 1
    && record.projectKey === projectKey
    && Array.isArray(record.items)
    && Array.isArray(record.proposals);
}

/** Read a project's state. A missing file is an empty state and creates nothing. */
export async function readFeedbackState(projectKey: string): Promise<StateRead> {
  const file = join(customerFeedbackDir(projectKey), STATE_FILE);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return { kind: 'ok', state: emptyFeedbackState(projectKey) };
    return { kind: 'unreadable' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isStoreState(parsed, projectKey) ? { kind: 'ok', state: parsed } : { kind: 'unreadable' };
  } catch {
    return { kind: 'unreadable' };
  }
}

/** Replace a project's state: temp file (0o600) renamed over `state.json`. */
export async function writeFeedbackState(state: FeedbackStoreState): Promise<void> {
  const dir = customerFeedbackDir(state.projectKey);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, STATE_FILE);
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/** Append one audit line to `audit.jsonl`. */
export async function appendFeedbackAudit(projectKey: string, line: FeedbackAuditLine): Promise<void> {
  const dir = customerFeedbackDir(projectKey);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await appendFile(join(dir, AUDIT_FILE), `${JSON.stringify(line)}\n`, { encoding: 'utf8', mode: 0o600 });
}

/** Every readable audit line, oldest first. A missing log is empty; unreadable lines are skipped. */
export async function readFeedbackAudit(projectKey: string): Promise<FeedbackAuditLine[]> {
  let raw: string;
  try {
    raw = await readFile(join(customerFeedbackDir(projectKey), AUDIT_FILE), 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return [];
    throw error;
  }
  const lines: FeedbackAuditLine[] = [];
  for (const text of raw.split('\n')) {
    if (!text.trim()) continue;
    try {
      lines.push(JSON.parse(text) as FeedbackAuditLine);
    } catch {
      // A torn final line after a crash is skipped, never repaired.
    }
  }
  return lines;
}

const lockChains = new Map<string, Promise<void>>();

/**
 * Run `fn` after every earlier call for the same project key has settled
 * (D-17). Different keys run concurrently. The map entry is removed when its
 * chain settles, so idle projects hold nothing.
 */
export function withFeedbackLock<T>(projectKey: string, fn: () => Promise<T>): Promise<T> {
  const previous = lockChains.get(projectKey) ?? Promise.resolve();
  const result = previous.then(fn);
  const tail = result.then(() => undefined, () => undefined);
  lockChains.set(projectKey, tail);
  void tail.then(() => {
    if (lockChains.get(projectKey) === tail) lockChains.delete(projectKey);
  });
  return result;
}
