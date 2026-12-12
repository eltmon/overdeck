/**
 * Cost archive key derivation, streaming loader (PAN-6090) and on-disk key
 * index (PAN-6437) tests.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { appendFileSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

vi.mock('../../costs/jsonl-line-scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../costs/jsonl-line-scan.js')>();
  return { ...actual, scanJsonlLinesSync: vi.fn(actual.scanJsonlLinesSync) };
});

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

  beforeEach(() => {
    vi.mocked(scanJsonlLinesSync).mockClear();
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
});
