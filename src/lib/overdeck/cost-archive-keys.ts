/**
 * Cost archive dedup keys
 *
 * Pure key derivation, a streaming loader that reads an existing archive
 * without ever materializing it as one string (PAN-6090), and the on-disk
 * archive key index CostArchiveLive dedups against (PAN-6437).
 *
 * The index (`archive-keys.db`, next to `events.jsonl`) is a cache derived
 * only from `events.jsonl`, never from `cost_events`: the archive must stay a
 * superset of `cost_events`, so a key known only to the DB must still be
 * archived. Its watermark is the end of the last newline-terminated line
 * already indexed plus the archive's identity: path, inode and a hash of its
 * first bytes. A deleted, truncated or replaced archive resets it. The head
 * hash catches a delete and recreate that reuses the inode number (ext4 hands
 * the freed number straight back); appends never change those bytes. Our own appends never move the watermark,
 * because other writers append to the same file without dedup.
 *
 * PAN-6461: `archive_generation` counts index resets. Every scan batch, every
 * watermark write and every recordAppended commits only while the generation it
 * started from is current, and the replacement check that clears the index runs
 * again under the write lock. A key on an unterminated last line is held in
 * memory only until the line is terminated. recordAppended grows an identity
 * recorded while the archive was empty, without moving the offset.
 * appendCostArchiveEvents starts every append on a line boundary and replays an
 * append whose generation changed before its keys were recorded.
 */

import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { scanJsonlLinesSync } from '../costs/jsonl-line-scan.js';
import { applyConnectionPragmas, openDatabase } from '../database/driver.js';

export function archiveKey(event: { requestId?: unknown; sourceFile?: unknown; source?: unknown }): string | null {
  if (typeof event.requestId === 'string' && event.requestId.length > 0) return `request:${event.requestId}`;
  const source = typeof event.sourceFile === 'string'
    ? event.sourceFile
    : typeof event.source === 'string'
      ? event.source
      : null;
  return source ? `source:${source}` : null;
}

/**
 * Archive keys already in the cost log, read line by line (PAN-6090).
 * Never readFileSync: the log is past V8's 512 MiB string cap.
 * Holds keys only, never line text. Malformed lines are skipped silently,
 * as CostArchiveLive always did.
 */
export function loadCostArchiveKeys(path: string): Set<string> {
  const keys = new Set<string>();
  scanJsonlLinesSync(path, {
    includeTrailingLine: true,
    visitor: (line) => {
      try {
        const key = archiveKey(JSON.parse(line) as Record<string, unknown>);
        if (key) keys.add(key);
      } catch {
        // Ignore malformed historical lines; readers do the same.
      }
    },
  });
  return keys;
}

/** Sync attempts before giving up when other processes keep resetting the index (PAN-6461). */
const MAX_SYNC_ATTEMPTS = 4;

/** Thrown inside a transaction when another process reset the index, or a recheck changed the plan; sync() retries. */
class ObsoleteArchiveGenerationError extends Error {
  constructor() {
    super('cost archive key index was reset by another process');
    this.name = 'ObsoleteArchiveGenerationError';
  }
}

/** The index generation a sync indexed; recordAppended commits only while it is current (PAN-6461). */
export interface ArchiveGenerationToken {
  readonly path: string;
  readonly generation: number;
}

export interface CostArchiveKeyIndex {
  /** Index every key the archive gained since the last sync; resets on truncation or replacement. Returns the generation it indexed. */
  sync(archivePath: string): ArchiveGenerationToken;
  has(key: string): boolean;
  /**
   * Record keys this process just appended to `archivePath`. Records the archive's identity if none is
   * stored; never moves the offset. Commits only while the index generation equals `expected.generation`
   * (when given) and the live archive is still the one the watermark describes; returns false and writes
   * nothing otherwise, so the caller re-syncs and replays (PAN-6461).
   */
  recordAppended(archivePath: string, keys: readonly string[], expected?: ArchiveGenerationToken): boolean;
  close(): void;
}

/** The key index file for an archive: `archive-keys.db` in the archive's directory. */
export function costArchiveKeyIndexPath(archivePath: string): string {
  return join(dirname(archivePath), 'archive-keys.db');
}

/** Keys per INSERT transaction while scanning; the only in-memory key buffer. */
const KEY_FLUSH_BATCH = 2_000;

/** Bytes at the start of the archive whose hash identifies it. */
const HEAD_BYTES = 4_096;

interface Watermark {
  path: string;
  ino: string;
  head_len: number;
  head: string;
  offset: number;
}

interface ArchiveIdentity {
  ino: string;
  headLen: number;
  head: string;
}

/** sha256 of the archive's first `length` bytes, or null when it is shorter than that. */
function hashHead(archivePath: string, length: number): string | null {
  const buffer = Buffer.alloc(length);
  const fd = openSync(archivePath, 'r');
  try {
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, read);
      if (n === 0) return null;
      read += n;
    }
  } finally {
    closeSync(fd);
  }
  return createHash('sha256').update(buffer).digest('hex');
}

/** The identity of the archive as it is now: inode plus the hash of up to HEAD_BYTES that already exist. */
function currentIdentity(archivePath: string, ino: bigint, size: number): ArchiveIdentity {
  const headLen = Math.min(HEAD_BYTES, size);
  return { ino: String(ino), headLen, head: hashHead(archivePath, headLen) ?? '' };
}

/** True when the archive at `archivePath` is not the file the watermark describes. */
function isReplaced(watermark: Watermark, archivePath: string, ino: bigint, size: number): boolean {
  if (watermark.path !== archivePath || watermark.ino !== String(ino) || size < watermark.offset || size < watermark.head_len) return true;
  return hashHead(archivePath, watermark.head_len) !== watermark.head;
}

export function createCostArchiveKeyIndex(indexPath: string): CostArchiveKeyIndex {
  mkdirSync(dirname(indexPath), { recursive: true });
  const db = openDatabase(indexPath);
  try {
    applyConnectionPragmas(db, { cacheSizeKiB: 2_000, mmapSizeBytes: 0, foreignKeys: false });
    db.exec(`
      CREATE TABLE IF NOT EXISTS archive_keys (key TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS archive_watermark (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        path TEXT NOT NULL,
        ino TEXT NOT NULL,
        head_len INTEGER NOT NULL,
        head TEXT NOT NULL,
        offset INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS archive_generation (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        gen INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO archive_generation(id, gen) VALUES (1, 1);
    `);
  } catch (err) {
    db.close();
    throw err;
  }

  const insertKey = db.prepare('INSERT OR IGNORE INTO archive_keys(key) VALUES (?)');
  const hasKey = db.prepare('SELECT 1 AS found FROM archive_keys WHERE key = ? LIMIT 1');
  const insertIdentityStmt = db.prepare('INSERT OR IGNORE INTO archive_watermark(id, path, ino, head_len, head, offset) VALUES (1, ?, ?, ?, ?, 0)');
  const upsertWatermarkStmt = db.prepare('INSERT OR REPLACE INTO archive_watermark(id, path, ino, head_len, head, offset) VALUES (1, ?, ?, ?, ?, ?)');
  // One statement, so the generation and the watermark come from the same snapshot.
  const readStateStmt = db.prepare(`SELECT g.gen AS gen, w.path AS path, w.ino AS ino, w.head_len AS head_len, w.head AS head, w.offset AS offset
    FROM archive_generation g LEFT JOIN archive_watermark w ON w.id = 1 WHERE g.id = 1`);
  const readGenStmt = db.prepare('SELECT gen FROM archive_generation WHERE id = 1');
  const bumpGenStmt = db.prepare('UPDATE archive_generation SET gen = gen + 1 WHERE id = 1');
  const readState = (): { gen: number; watermark: Watermark | null } => {
    // bun:sqlite answers a missing row with null, node:sqlite with undefined.
    const row = readStateStmt.get() as ({ gen: number; path: string | null } & Omit<Watermark, 'path'>) | null | undefined;
    if (row == null) throw new Error('archive_generation row missing');
    return {
      gen: row.gen,
      watermark: row.path == null ? null : { path: row.path, ino: row.ino, head_len: row.head_len, head: row.head, offset: row.offset },
    };
  };
  const updateHeadStmt = db.prepare('UPDATE archive_watermark SET head_len = ?, head = ? WHERE id = 1');
  const currentGeneration = (): number => (readGenStmt.get() as { gen: number }).gen;
  const insertIdentity = (archivePath: string, identity: ArchiveIdentity): void => {
    insertIdentityStmt.run(archivePath, identity.ino, identity.headLen, identity.head);
  };

  const immediate = (fn: () => void): void => {
    db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* no active transaction */ }
      throw err;
    }
  };

  /** Drop every key and the watermark, and start a new generation. Call inside `immediate`. */
  const clear = (): void => {
    db.exec('DELETE FROM archive_keys; DELETE FROM archive_watermark;');
    bumpGenStmt.run();
  };

  /** PAN-6461 (Finding 6): keys of an unterminated last line. Process-local, never stored; every sync attempt rebuilds it. */
  const provisionalTailKeys = new Set<string>();

  const scanProvisionalTail = (archivePath: string, startOffset: number): void => {
    scanJsonlLinesSync(archivePath, {
      startOffset,
      includeTrailingLine: true,
      visitor: (line) => {
        try {
          const key = archiveKey(JSON.parse(line) as Record<string, unknown>);
          if (key) provisionalTailKeys.add(key);
        } catch {
          // A malformed tail stores nothing.
        }
      },
    });
  };

  /**
   * Insert the keys of every newline-terminated parsable line from `startOffset`.
   * Every commit (each KEY_FLUSH_BATCH and the final one, which also runs `finish`)
   * first checks that the index generation is still `generation`; a reset by another
   * process throws ObsoleteArchiveGenerationError and sync() starts over (PAN-6461, Finding 4).
   */
  const scanKeys = (archivePath: string, startOffset: number, generation: number, finish: (byteOffset: number) => void) => {
    const commit = (keys: readonly string[], byteOffset?: number): void => {
      immediate(() => {
        if (currentGeneration() !== generation) throw new ObsoleteArchiveGenerationError();
        for (const key of keys) insertKey.run(key);
        if (byteOffset !== undefined) finish(byteOffset);
      });
    };
    let batch: string[] = [];
    const result = scanJsonlLinesSync(archivePath, {
      startOffset,
      includeTrailingLine: false,
      visitor: (line) => {
        let key: string | null = null;
        try {
          key = archiveKey(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // Malformed lines are skipped, as every archive reader does.
        }
        if (key) batch.push(key);
        if (batch.length >= KEY_FLUSH_BATCH) {
          const keys = batch;
          batch = [];
          commit(keys);
        }
      },
    });
    commit(batch, result.byteOffset);
    return result;
  };

  const syncOnce = (archivePath: string): ArchiveGenerationToken => {
    provisionalTailKeys.clear();
    const st = statSync(archivePath, { bigint: true, throwIfNoEntry: false });
    if (!st) {
      // The archive is gone, so no key can be in it. Recheck under the lock:
      // another process may have recreated it meanwhile (PAN-6461, Finding 5).
      let generation = 0;
      immediate(() => {
        if (statSync(archivePath, { throwIfNoEntry: false })) throw new ObsoleteArchiveGenerationError();
        clear();
        generation = currentGeneration();
      });
      return { path: archivePath, generation };
    }
    const size = Number(st.size);
    const state = readState();
    let generation = state.gen;
    let start: number;
    if (state.watermark == null) {
      // First build. Record the archive identity first and delete nothing:
      // another process may be building too, and its committed keys must survive.
      insertIdentity(archivePath, currentIdentity(archivePath, st.ino, size));
      start = 0;
    } else if (isReplaced(state.watermark, archivePath, st.ino, size)) {
      immediate(() => {
        // PAN-6461 (Finding 5): decide again under the write lock. If another process
        // already installed this archive's identity, clear nothing and start over.
        const locked = readState();
        const live = statSync(archivePath, { bigint: true, throwIfNoEntry: false });
        if (!live || live.ino !== st.ino || Number(live.size) < size) throw new ObsoleteArchiveGenerationError();
        if (locked.watermark != null && !isReplaced(locked.watermark, archivePath, st.ino, size)) throw new ObsoleteArchiveGenerationError();
        clear();
        insertIdentity(archivePath, currentIdentity(archivePath, st.ino, size));
        generation = currentGeneration();
      });
      start = 0;
    } else {
      start = state.watermark.offset;
    }
    if (start >= size) return { path: archivePath, generation };

    const result = scanKeys(archivePath, start, generation, (byteOffset) => {
      const identity = currentIdentity(archivePath, st.ino, size);
      upsertWatermarkStmt.run(archivePath, identity.ino, identity.headLen, identity.head, byteOffset);
    });
    // An unterminated last line counts as seen by this process only; the watermark
    // stays at the last newline, and the key is stored once the line is terminated.
    if (result.byteOffset < size) scanProvisionalTail(archivePath, result.byteOffset);
    return { path: archivePath, generation };
  };

  return {
    sync(archivePath: string): ArchiveGenerationToken {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return syncOnce(archivePath);
        } catch (err) {
          if (!(err instanceof ObsoleteArchiveGenerationError) || attempt >= MAX_SYNC_ATTEMPTS) throw err;
        }
      }
    },

    has(key: string): boolean {
      return provisionalTailKeys.has(key) || hasKey.get(key) != null;
    },

    recordAppended(archivePath: string, keys: readonly string[], expected?: ArchiveGenerationToken): boolean {
      let committed = false;
      immediate(() => {
        const st = statSync(archivePath, { bigint: true, throwIfNoEntry: false });
        if (!st) return;
        const size = Number(st.size);
        const { gen, watermark } = readState();
        // PAN-6461 (Finding 9): keys belong to the generation that received the append.
        if (expected && (expected.path !== archivePath || gen !== expected.generation)) return;
        if (watermark != null && isReplaced(watermark, archivePath, st.ino, size)) return;
        const identity = currentIdentity(archivePath, st.ino, size);
        for (const key of keys) insertKey.run(key);
        if (watermark == null) {
          insertIdentity(archivePath, identity);
        } else if (watermark.head_len < identity.headLen) {
          // PAN-6461 (Finding 7): an identity recorded while the archive was shorter (or empty)
          // grows to the bytes that exist now, so a same-inode rewrite is detected. Offset unchanged.
          updateHeadStmt.run(identity.headLen, identity.head);
        }
        committed = true;
      });
      return committed;
    },

    close(): void {
      db.close();
    },
  };
}

/** PAN-6461 (Finding 8): true when `archivePath` exists, is non-empty, and does not end with a newline. */
function needsLeadingNewline(archivePath: string): boolean {
  let fd: number;
  try {
    fd = openSync(archivePath, 'r');
  } catch {
    return false;
  }
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    return readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

/**
 * Dedup `events` (already normalized with toCostArchiveEvent) against the archive
 * and append the new ones in one appendFileSync. Keys enter the index only after
 * the write succeeds. CostArchiveLive's appendMany (PAN-6461 moved it here).
 */
export function appendCostArchiveEvents(
  index: CostArchiveKeyIndex,
  archivePath: string,
  events: ReadonlyArray<Record<string, unknown>>,
): void {
  for (let attempt = 1; attempt <= MAX_SYNC_ATTEMPTS; attempt += 1) {
    const token = index.sync(archivePath);
    const lines: string[] = [];
    const keys: string[] = [];
    const batchKeys = new Set<string>();
    for (const event of events) {
      const key = archiveKey(event);
      if (key && (batchKeys.has(key) || index.has(key))) continue;
      if (key) { batchKeys.add(key); keys.push(key); }
      lines.push(JSON.stringify(event));
    }
    if (lines.length === 0) return;
    mkdirSync(dirname(archivePath), { recursive: true });
    // appendFileSync creates a missing file; keys enter the index only after the write succeeds.
    // Start on a line boundary, so an unterminated last line never swallows our events.
    const prefix = needsLeadingNewline(archivePath) ? '\n' : '';
    appendFileSync(archivePath, `${prefix}${lines.join('\n')}\n`, 'utf8');
    // PAN-6461 (Finding 9): publish keys only against the generation that received them.
    if (index.recordAppended(archivePath, keys, token)) return;
  }
  // Still contended: index what the archive now holds instead of publishing unverified keys.
  index.sync(archivePath);
}
