/**
 * Cost archive key derivation, streaming loader (PAN-6090) and on-disk key
 * index (PAN-6437) tests.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { appendFileSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

// PAN-6461: openSync is wrapped so a test can run another index's sync while
// this one is inside its unlocked replacement check (hashHead opens the archive).
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});

vi.mock('../../costs/jsonl-line-scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../costs/jsonl-line-scan.js')>();
  return { ...actual, scanJsonlLinesSync: vi.fn(actual.scanJsonlLinesSync) };
});

import { openSync } from 'node:fs';
import { scanJsonlLinesSync } from '../../costs/jsonl-line-scan.js';
import { openDatabase } from '../../database/driver.js';
import {
  archiveKey,
  costArchiveKeyIndexPath,
  createCostArchiveKeyIndex,
  loadCostArchiveKeys,
  type CostArchiveKeyIndex,
} from '../cost-archive-keys.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cost-archive-keys-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function filePath(): string {
  return join(dir, 'events.jsonl');
}

describe('archiveKey', () => {
  it('derives a request key when requestId is present', () => {
    expect(archiveKey({ requestId: 'req-1' })).toBe('request:req-1');
  });

  it('derives a source key when only source is present', () => {
    expect(archiveKey({ source: 'some/path.jsonl' })).toBe('source:some/path.jsonl');
  });

  it('returns null when neither requestId nor source is present', () => {
    expect(archiveKey({})).toBeNull();
  });
});

describe('loadCostArchiveKeys', () => {
  it('collects request and source keys line by line', () => {
    writeFileSync(filePath(), [
      JSON.stringify({ requestId: 'req-1' }),
      JSON.stringify({ source: 'some/path.jsonl' }),
      JSON.stringify({}),
    ].map((line) => `${line}\n`).join(''));

    const keys = loadCostArchiveKeys(filePath());
    expect(keys).toEqual(new Set(['request:req-1', 'source:some/path.jsonl']));
  });

  it('includes the key from an unterminated trailing line', () => {
    writeFileSync(filePath(), JSON.stringify({ requestId: 'req-trailing' })); // no newline

    const keys = loadCostArchiveKeys(filePath());
    expect(keys.has('request:req-trailing')).toBe(true);
  });

  it('skips a malformed line between two valid lines without logging', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    writeFileSync(filePath(), [
      JSON.stringify({ requestId: 'req-1' }),
      '{not json',
      JSON.stringify({ requestId: 'req-2' }),
    ].map((line) => `${line}\n`).join(''));

    const keys = loadCostArchiveKeys(filePath());

    expect(keys).toEqual(new Set(['request:req-1', 'request:req-2']));
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('returns an empty set for a missing file', () => {
    const keys = loadCostArchiveKeys(join(dir, 'does-not-exist.jsonl'));
    expect(keys).toEqual(new Set());
  });
});

describe('createCostArchiveKeyIndex (PAN-6437)', () => {
  const opened: CostArchiveKeyIndex[] = [];

  function openIndex(): CostArchiveKeyIndex {
    const index = createCostArchiveKeyIndex(costArchiveKeyIndexPath(filePath()));
    opened.push(index);
    return index;
  }

  function line(event: Record<string, unknown>): string {
    return `${JSON.stringify(event)}\n`;
  }

  function storedOffset(): number | undefined {
    const db = openDatabase(costArchiveKeyIndexPath(filePath()));
    try {
      return (db.prepare('SELECT offset FROM archive_watermark WHERE id = 1').get() as { offset: number } | undefined)?.offset;
    } finally {
      db.close();
    }
  }

  function storedKey(key: string): boolean {
    const db = openDatabase(costArchiveKeyIndexPath(filePath()));
    try {
      return db.prepare('SELECT 1 AS found FROM archive_keys WHERE key = ?').get(key) != null;
    } finally {
      db.close();
    }
  }

  function storedGeneration(): number {
    const db = openDatabase(costArchiveKeyIndexPath(filePath()));
    try {
      return (db.prepare('SELECT gen FROM archive_generation WHERE id = 1').get() as { gen: number }).gen;
    } finally {
      db.close();
    }
  }

  beforeEach(async () => {
    vi.mocked(scanJsonlLinesSync).mockClear();
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(openSync).mockReset();
    vi.mocked(openSync).mockImplementation(actualFs.openSync);
  });

  afterEach(() => {
    for (const index of opened.splice(0)) index.close();
  });

  it('puts the index file next to the archive', () => {
    expect(costArchiveKeyIndexPath(join(dir, 'events.jsonl'))).toBe(join(dir, 'archive-keys.db'));
  });

  it('builds the index from an existing archive and answers has() for every key', () => {
    writeFileSync(filePath(), line({ requestId: 'req-1' }) + line({ source: 'some/path.jsonl' }) + '{not json\n' + line({ sourceFile: 'other.jsonl' }) + line({}));
    const index = openIndex();

    index.sync(filePath());

    for (const key of ['request:req-1', 'source:some/path.jsonl', 'source:other.jsonl']) expect(index.has(key)).toBe(true);
    expect(index.has('request:unseen')).toBe(false);
  });

  it('a second sync with no new bytes reads nothing', () => {
    writeFileSync(filePath(), line({ requestId: 'req-1' }));
    const index = openIndex();
    index.sync(filePath());
    vi.mocked(scanJsonlLinesSync).mockClear();

    index.sync(filePath());

    expect(scanJsonlLinesSync).not.toHaveBeenCalled();
    expect(index.has('request:req-1')).toBe(true);
  });

  it('indexes only the bytes another writer appended since the last sync', () => {
    const first = line({ requestId: 'req-1' });
    writeFileSync(filePath(), first);
    const index = openIndex();
    index.sync(filePath());
    vi.mocked(scanJsonlLinesSync).mockClear();

    appendFileSync(filePath(), line({ requestId: 'req-2' }));
    index.sync(filePath());

    expect(scanJsonlLinesSync).toHaveBeenCalledTimes(1);
    expect(vi.mocked(scanJsonlLinesSync).mock.calls[0]![1]).toMatchObject({ startOffset: Buffer.byteLength(first) });
    expect(index.has('request:req-2')).toBe(true);
  });

  it('an unterminated last line counts as seen and stays re-scanned until it is terminated', () => {
    const complete = line({ requestId: 'req-1' });
    writeFileSync(filePath(), complete + JSON.stringify({ requestId: 'req-tail' }));
    const index = openIndex();

    index.sync(filePath());

    expect(index.has('request:req-tail')).toBe(true);
    expect(storedOffset()).toBe(Buffer.byteLength(complete));

    appendFileSync(filePath(), '\n');
    index.sync(filePath());
    expect(storedOffset()).toBe(Buffer.byteLength(complete + JSON.stringify({ requestId: 'req-tail' }) + '\n'));
    // PAN-6461: once terminated, the key is stored, not only held in memory.
    expect(storedKey('request:req-tail')).toBe(true);
  });

  it('rebuilds from offset 0 when the archive is truncated or replaced by a new file', () => {
    writeFileSync(filePath(), line({ requestId: 'req-old-1' }) + line({ requestId: 'req-old-2' }));
    const index = openIndex();
    index.sync(filePath());
    expect(index.has('request:req-old-1')).toBe(true);

    // Truncated below the watermark.
    writeFileSync(filePath(), line({ requestId: 'req-a' }));
    index.sync(filePath());
    expect(index.has('request:req-old-1')).toBe(false);
    expect(index.has('request:req-a')).toBe(true);

    // Replaced by a new inode of the same or larger size (written beside it, then renamed over it).
    const replacement = join(dir, 'events.jsonl.new');
    writeFileSync(replacement, line({ requestId: 'req-b' }) + line({ requestId: 'req-c' }));
    const oldIno = statSync(filePath()).ino;
    renameSync(replacement, filePath());
    expect(statSync(filePath()).ino).not.toBe(oldIno);
    index.sync(filePath());
    expect(index.has('request:req-a')).toBe(false);
    expect(index.has('request:req-b')).toBe(true);
    expect(index.has('request:req-c')).toBe(true);
  });

  it('rebuilds when the archive is deleted and recreated between syncs, even on a reused inode', () => {
    writeFileSync(filePath(), line({ requestId: 'req-old' }));
    const index = openIndex();
    index.sync(filePath());

    rmSync(filePath());
    writeFileSync(filePath(), line({ requestId: 'req-new-1' }) + line({ requestId: 'req-new-2' }));
    index.sync(filePath());

    expect(index.has('request:req-old')).toBe(false);
    expect(index.has('request:req-new-1')).toBe(true);
    expect(index.has('request:req-new-2')).toBe(true);
  });

  it('clears every key when the archive is deleted', () => {
    writeFileSync(filePath(), line({ requestId: 'req-1' }));
    const index = openIndex();
    index.sync(filePath());

    rmSync(filePath());
    index.sync(filePath());

    expect(index.has('request:req-1')).toBe(false);
    expect(storedOffset()).toBeUndefined();
  });

  it('recordAppended keys are found without a sync and do not skip another writer\'s lines', () => {
    writeFileSync(filePath(), line({ requestId: 'req-1' }));
    const index = openIndex();
    index.sync(filePath());

    appendFileSync(filePath(), line({ requestId: 'req-a' }));
    appendFileSync(filePath(), line({ requestId: 'req-b' }));
    index.recordAppended(filePath(), ['request:req-b']);
    expect(index.has('request:req-b')).toBe(true);
    expect(index.has('request:req-a')).toBe(false);

    index.sync(filePath());
    expect(index.has('request:req-a')).toBe(true);
    expect(index.has('request:req-b')).toBe(true);
  });

  it('deleting or replacing the archive after a first append clears the stale keys', () => {
    const index = openIndex();
    index.sync(filePath());

    appendFileSync(filePath(), line({ requestId: 'A' }));
    index.recordAppended(filePath(), ['request:A']);
    expect(index.has('request:A')).toBe(true);

    rmSync(filePath());
    index.sync(filePath());
    expect(index.has('request:A')).toBe(false);

    // Recreated without A: delete and rewrite (an inode the filesystem may reuse) ...
    appendFileSync(filePath(), line({ requestId: 'A' }));
    index.recordAppended(filePath(), ['request:A']);
    rmSync(filePath());
    writeFileSync(filePath(), line({ requestId: 'other' }));
    index.sync(filePath());
    expect(index.has('request:A')).toBe(false);
    expect(index.has('request:other')).toBe(true);

    // ... or replaced by a new inode through a rename.
    appendFileSync(filePath(), line({ requestId: 'A' }));
    index.recordAppended(filePath(), ['request:A']);
    const replacement = join(dir, 'events.jsonl.new');
    writeFileSync(replacement, line({ requestId: 'other-2' }));
    renameSync(replacement, filePath());
    index.sync(filePath());
    expect(index.has('request:A')).toBe(false);
    expect(index.has('request:other-2')).toBe(true);
  });

  it('a sync with no watermark never deletes keys another instance already committed', () => {
    writeFileSync(filePath(), line({ requestId: 'req-1' }));
    const first = openIndex();
    first.recordAppended(filePath(), ['request:x']);

    const second = openIndex();
    second.sync(filePath());

    expect(first.has('request:x')).toBe(true);
    expect(second.has('request:x')).toBe(true);
    expect(second.has('request:req-1')).toBe(true);
  });
  it('a sync that decided "replaced" but lost the race to another process clears nothing (PAN-6461)', async () => {
    const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    writeFileSync(filePath(), line({ requestId: 'A' }));
    const first = openIndex();
    const second = openIndex();
    first.sync(filePath());
    const ino = statSync(filePath()).ino;

    // Same inode, larger size, different head: isReplaced must hash the head to decide.
    writeFileSync(filePath(), line({ requestId: 'B-longer-than-a' }));
    expect(statSync(filePath()).ino).toBe(ino);
    const genBefore = storedGeneration();
    // `second` rebuilds while `first` is inside its unlocked head hash.
    vi.mocked(openSync).mockImplementationOnce((...args: Parameters<typeof actualFs.openSync>) => {
      second.sync(filePath());
      return actualFs.openSync(...args);
    });

    first.sync(filePath());

    expect(storedGeneration()).toBe(genBefore + 1);
    expect(first.has('request:B-longer-than-a')).toBe(true);
    expect(first.has('request:A')).toBe(false);
  });

  it('the generation increases on every clear and survives reopening the index (PAN-6461)', () => {
    writeFileSync(filePath(), line({ requestId: 'req-1' }));
    const index = openIndex();
    const token = index.sync(filePath());
    const genBefore = storedGeneration();
    expect(token).toEqual({ path: filePath(), generation: genBefore });

    rmSync(filePath());
    const cleared = index.sync(filePath());
    expect(storedGeneration()).toBeGreaterThan(genBefore);
    expect(cleared).toEqual({ path: filePath(), generation: storedGeneration() });

    const reopened = openIndex();
    writeFileSync(filePath(), line({ requestId: 'req-2' }));
    expect(reopened.sync(filePath()).generation).toBe(storedGeneration());
    expect(storedGeneration()).toBeGreaterThan(genBefore);
  });
  it('keeps an unterminated tail key out of archive_keys and drops it when the tail turns malformed (PAN-6461)', () => {
    let prefix = '';
    for (let i = 0; Buffer.byteLength(prefix) < 5_000; i += 1) prefix += line({ requestId: `req-prefix-${i}` });
    writeFileSync(filePath(), prefix + JSON.stringify({ requestId: 'req-tail' }));
    const index = openIndex();

    index.sync(filePath());
    expect(index.has('request:req-tail')).toBe(true);
    expect(storedKey('request:req-tail')).toBe(false);

    // Another writer joins an object onto the unterminated line: neither parses.
    appendFileSync(filePath(), `${JSON.stringify({ requestId: 'req-join' })}\n`);
    index.sync(filePath());
    expect(index.has('request:req-tail')).toBe(false);

    const reopened = openIndex();
    reopened.sync(filePath());
    expect(reopened.has('request:req-tail')).toBe(false);
    expect(reopened.has('request:req-prefix-0')).toBe(true);
  });
  it('a scan whose index was reset by another process mid-scan commits nothing stale and retries (PAN-6461)', async () => {
    const { scanJsonlLinesSync: actualScan } = await vi.importActual<typeof import('../../costs/jsonl-line-scan.js')>('../../costs/jsonl-line-scan.js');
    writeFileSync(filePath(), line({ requestId: 'req-old' }));
    const first = openIndex();
    const second = openIndex();
    first.sync(filePath());
    appendFileSync(filePath(), line({ requestId: 'req-old-2' }));

    vi.mocked(scanJsonlLinesSync).mockImplementationOnce((path, options) => {
      // The real scan runs first, so the visitor has buffered req-old-2 from G.
      const result = actualScan(path, options);
      const replacement = join(dir, 'events.jsonl.new');
      writeFileSync(replacement, line({ requestId: 'req-new' }));
      renameSync(replacement, filePath());
      second.sync(filePath());
      return result;
    });

    first.sync(filePath());

    expect(first.has('request:req-old-2')).toBe(false);
    expect(first.has('request:req-old')).toBe(false);
    expect(first.has('request:req-new')).toBe(true);
  });
  it('grows an empty identity after the first append so a same-inode rewrite clears the stale key (PAN-6461)', () => {
    const storedWatermark = (): { head_len: number; offset: number } => {
      const db = openDatabase(costArchiveKeyIndexPath(filePath()));
      try {
        return db.prepare('SELECT head_len, offset FROM archive_watermark WHERE id = 1').get() as { head_len: number; offset: number };
      } finally {
        db.close();
      }
    };
    writeFileSync(filePath(), '');
    const index = openIndex();
    index.sync(filePath());
    expect(storedWatermark().head_len).toBe(0);

    appendFileSync(filePath(), line({ requestId: 'A' }));
    index.recordAppended(filePath(), ['request:A']);
    expect(storedWatermark().head_len).toBeGreaterThan(0);
    expect(storedWatermark().offset).toBe(0);

    const ino = statSync(filePath()).ino;
    writeFileSync(filePath(), line({ requestId: 'B' }));
    expect(statSync(filePath()).ino).toBe(ino);
    index.sync(filePath());
    expect(index.has('request:A')).toBe(false);
    expect(index.has('request:B')).toBe(true);
  });
  it('recordAppended refuses keys when the index generation changed after sync (PAN-6461)', () => {
    writeFileSync(filePath(), line({ requestId: 'g-1' }));
    const first = openIndex();
    const second = openIndex();
    const token = first.sync(filePath());
    appendFileSync(filePath(), line({ requestId: 'x' }));

    const replacement = join(dir, 'events.jsonl.new');
    writeFileSync(replacement, line({ requestId: 'h-1' }));
    renameSync(replacement, filePath());
    second.sync(filePath());

    expect(first.recordAppended(filePath(), ['request:x'], token)).toBe(false);
    expect(second.has('request:x')).toBe(false);
    expect(second.has('request:h-1')).toBe(true);
  });

  it('recordAppended refuses keys when the archive was replaced but not yet re-synced (PAN-6461)', () => {
    writeFileSync(filePath(), line({ requestId: 'g-1' }));
    const index = openIndex();
    const token = index.sync(filePath());
    appendFileSync(filePath(), line({ requestId: 'x' }));

    const replacement = join(dir, 'events.jsonl.new');
    writeFileSync(replacement, line({ requestId: 'h-1' }));
    renameSync(replacement, filePath());

    expect(index.recordAppended(filePath(), ['request:x'], token)).toBe(false);
    expect(storedKey('request:x')).toBe(false);
  });
});
