/**
 * Cost archive key derivation and streaming loader tests (PAN-6090).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { archiveKey, loadCostArchiveKeys } from '../cost-archive-keys.js';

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
