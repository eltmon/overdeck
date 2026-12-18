/**
 * Cost reconcile file-state cache (`cost_reconcile_file_state` in overdeck.db).
 *
 * One row per source file: the (mtime, size) a terminal verdict was recorded
 * for, plus an optional byte-offset cursor (inode + byte_offset, PAN-6442) so
 * append-only transcripts can be tailed instead of re-read from byte 0. The
 * cursor also stores `prefix_hash`, a hash of the bytes just before it
 * (cursor-prefix.ts): a file rewritten in place on the same inode no longer
 * matches it, so it is read from byte 0 even when it grew.
 */
import { getOverdeckDatabase } from '../overdeck/infra.js';

export type SkipVerdict = 'imported' | 'no-usage' | 'unknown-model' | 'unpriced-model';

export interface FileReconcileState {
  path: string;
  mtimeMs: number;
  size: number;
  verdict: SkipVerdict;
  inode: number | null;
  byteOffset: number | null;
  prefixHash: string | null;
}

/** What callers pass to record: cursor fields optional (null = no cursor). */
export type FileReconcileStateInput = Omit<FileReconcileState, 'inode' | 'byteOffset' | 'prefixHash'> & {
  inode?: number | null;
  byteOffset?: number | null;
  prefixHash?: string | null;
};

export type IncrementalPlan = { unchanged: true } | { unchanged: false; startOffset: number };

type SkipVerdictRow = {
  verdict: SkipVerdict;
};

type FileReconcileStateRow = {
  path: string;
  mtime_ms: number;
  size: number;
  verdict: SkipVerdict;
  inode: number | null;
  byte_offset: number | null;
  prefix_hash: string | null;
};

const SELECT_STATE_COLUMNS = 'SELECT path, mtime_ms, size, verdict, inode, byte_offset, prefix_hash FROM cost_reconcile_file_state';

function toState(row: FileReconcileStateRow): FileReconcileState {
  return {
    path: row.path,
    mtimeMs: row.mtime_ms,
    size: row.size,
    verdict: row.verdict,
    inode: row.inode,
    byteOffset: row.byte_offset,
    prefixHash: row.prefix_hash,
  };
}

export function lookupSkipVerdict(
  path: string,
  mtimeMs: number,
  size: number,
): SkipVerdict | null {
  const row = getOverdeckDatabase()
    .prepare(`
      SELECT verdict
      FROM cost_reconcile_file_state
      WHERE path = ? AND mtime_ms = ? AND size = ?
    `)
    .get(path, mtimeMs, size) as SkipVerdictRow | undefined;

  return row?.verdict ?? null;
}

export function lookupFileReconcileState(path: string): FileReconcileState | null {
  const row = getOverdeckDatabase()
    .prepare(`${SELECT_STATE_COLUMNS} WHERE path = ?`)
    .get(path) as FileReconcileStateRow | undefined;

  return row ? toState(row) : null;
}

/** One SELECT of the whole table, keyed by path (collectors that walk thousands of files). */
export function loadAllFileReconcileStates(): Map<string, FileReconcileState> {
  const rows = getOverdeckDatabase()
    .prepare(SELECT_STATE_COLUMNS)
    .all() as FileReconcileStateRow[];

  return new Map(rows.map((row) => [row.path, toState(row)]));
}

const UPSERT_STATE_SQL = `
  INSERT INTO cost_reconcile_file_state (path, mtime_ms, size, verdict, inode, byte_offset, prefix_hash)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(path) DO UPDATE SET
    mtime_ms = excluded.mtime_ms,
    size = excluded.size,
    verdict = excluded.verdict,
    inode = excluded.inode,
    byte_offset = excluded.byte_offset,
    prefix_hash = excluded.prefix_hash
`;

function stateParams(state: FileReconcileStateInput): unknown[] {
  return [state.path, state.mtimeMs, state.size, state.verdict, state.inode ?? null, state.byteOffset ?? null, state.prefixHash ?? null];
}

export function recordFileReconcileState(state: FileReconcileStateInput): void {
  getOverdeckDatabase().prepare(UPSERT_STATE_SQL).run(...stateParams(state));
}

/** PAN-6484: persist many reconcile states in one transaction; an empty list takes no lock. */
export function recordFileReconcileStates(states: ReadonlyArray<FileReconcileStateInput>): void {
  if (states.length === 0) return;
  const db = getOverdeckDatabase();
  const stmt = db.prepare(UPSERT_STATE_SQL);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const state of states) stmt.run(...stateParams(state));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Records a verdict with no cursor; any stored cursor is cleared, so the next growth reads from byte 0. */
export function recordSkipVerdict(
  path: string,
  mtimeMs: number,
  size: number,
  verdict: SkipVerdict,
): void {
  recordFileReconcileState({ path, mtimeMs, size, verdict });
}

/**
 * Decides how much of a file to read (PAN-6442 Decision 5).
 * Unchanged only when (mtime, size) match on a compatible inode (stored null, 0 or equal).
 * Tail from the cursor only on the same nonzero inode with strict growth over the recorded size;
 * every other case (new inode, same-size rewrite, shrink, inode 0, null cursor) reads from byte 0.
 * An inode past Number.MAX_SAFE_INTEGER (NTFS file ids) lost precision, so it never proves
 * "same file" for tailing. Callers that tail also confirm the prefix hash (cursor-prefix.ts).
 */
export function resolveIncrementalOffset(
  prev: FileReconcileState | null,
  stat: { mtimeMs: number; size: number; ino?: number },
): IncrementalPlan {
  const sameInode = prev?.inode != null && prev.inode !== 0 && Number.isSafeInteger(prev.inode) && stat.ino === prev.inode;
  const inodeCompatible = prev?.inode == null || prev.inode === 0 || sameInode;
  if (prev && inodeCompatible && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) return { unchanged: true };
  if (prev && sameInode && prev.byteOffset != null && prev.byteOffset > 0 && prev.byteOffset <= prev.size && stat.size > prev.size) {
    return { unchanged: false, startOffset: prev.byteOffset };
  }
  return { unchanged: false, startOffset: 0 };
}
