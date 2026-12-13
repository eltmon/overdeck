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
 */

import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readSync, statSync } from 'node:fs';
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

export interface CostArchiveKeyIndex {
  /** Index every key the archive gained since the last sync; resets on truncation or a new inode. */
  sync(archivePath: string): void;
  has(key: string): boolean;
  /** Record keys this process just appended to `archivePath`. Records the archive's identity if none is stored; never moves the offset. */
  recordAppended(archivePath: string, keys: readonly string[]): void;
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
    `);
  } catch (err) {
    db.close();
    throw err;
  }

  const insertKey = db.prepare('INSERT OR IGNORE INTO archive_keys(key) VALUES (?)');
  const hasKey = db.prepare('SELECT 1 AS found FROM archive_keys WHERE key = ? LIMIT 1');
  const readWatermark = db.prepare('SELECT path, ino, head_len, head, offset FROM archive_watermark WHERE id = 1');
  const insertIdentityStmt = db.prepare('INSERT OR IGNORE INTO archive_watermark(id, path, ino, head_len, head, offset) VALUES (1, ?, ?, ?, ?, 0)');
  const upsertWatermarkStmt = db.prepare('INSERT OR REPLACE INTO archive_watermark(id, path, ino, head_len, head, offset) VALUES (1, ?, ?, ?, ?, ?)');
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

  const clear = (): void => {
    db.exec('DELETE FROM archive_keys; DELETE FROM archive_watermark;');
  };

  /** Insert the keys of every parsable line from `startOffset`; returns the scan result. */
  const scanKeys = (archivePath: string, startOffset: number, includeTrailingLine: boolean, finish?: (byteOffset: number) => void) => {
    let batch: string[] = [];
    const flush = (): void => {
      const keys = batch;
      batch = [];
      if (keys.length > 0) immediate(() => { for (const key of keys) insertKey.run(key); });
    };
    const result = scanJsonlLinesSync(archivePath, {
      startOffset,
      includeTrailingLine,
      visitor: (line) => {
        let key: string | null = null;
        try {
          key = archiveKey(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // Malformed lines are skipped, as every archive reader does.
        }
        if (key) batch.push(key);
        if (batch.length >= KEY_FLUSH_BATCH) flush();
      },
    });
    const keys = batch;
    batch = [];
    if (keys.length > 0 || finish) {
      immediate(() => {
        for (const key of keys) insertKey.run(key);
        finish?.(result.byteOffset);
      });
    }
    return result;
  };

  return {
    sync(archivePath: string): void {
      const st = statSync(archivePath, { bigint: true, throwIfNoEntry: false });
      if (!st) {
        // The archive is gone, so no key can be in it.
        immediate(clear);
        return;
      }
      const size = Number(st.size);
      let start: number;
      // bun:sqlite answers a missing row with null, node:sqlite with undefined.
      const watermark = readWatermark.get() as Watermark | null | undefined;
      if (watermark == null) {
        // First build. Record the archive identity first and delete nothing:
        // another process may be building too, and its committed keys must survive.
        insertIdentity(archivePath, currentIdentity(archivePath, st.ino, size));
        start = 0;
      } else if (isReplaced(watermark, archivePath, st.ino, size)) {
        immediate(() => {
          clear();
          insertIdentity(archivePath, currentIdentity(archivePath, st.ino, size));
        });
        start = 0;
      } else {
        start = watermark.offset;
      }
      if (start >= size) return;

      const result = scanKeys(archivePath, start, false, (byteOffset) => {
        const identity = currentIdentity(archivePath, st.ino, size);
        upsertWatermarkStmt.run(archivePath, identity.ino, identity.headLen, identity.head, byteOffset);
      });
      // An unterminated last line counts as seen, but the watermark stays at the
      // last newline so the line is read again once it is complete.
      if (result.byteOffset < size) scanKeys(archivePath, result.byteOffset, true);
    },

    has(key: string): boolean {
      return hasKey.get(key) != null;
    },

    recordAppended(archivePath: string, keys: readonly string[]): void {
      const st = statSync(archivePath, { bigint: true });
      const identity = currentIdentity(archivePath, st.ino, Number(st.size));
      immediate(() => {
        for (const key of keys) insertKey.run(key);
        insertIdentity(archivePath, identity);
      });
    },

    close(): void {
      db.close();
    },
  };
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
  index.sync(archivePath);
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
  appendFileSync(archivePath, `${lines.join('\n')}\n`, 'utf8');
  index.recordAppended(archivePath, keys);
}
