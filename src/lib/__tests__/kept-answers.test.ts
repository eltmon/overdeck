/** PAN-7419: answers that survive a restart, under the mark they were read with. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushKeptAnswers, KEPT_MAX_AGE_MS, KeptAnswers } from '../kept-answers.js';

let dir: string;
let path: string;
const NOW = Date.parse('2026-12-26T20:00:00Z');
const open = (now = NOW) => new KeptAnswers<{ n: number }>('close-out', { path, now: () => now });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kept-answers-'));
  path = join(dir, 'deep', 'kept-close-out.json');
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('KeptAnswers', () => {
  it('gives a new process the value for the same mark, and nothing for another', async () => {
    const first = open();
    first.set('PAN-1', 'a', { n: 1 });
    await first.flush();
    expect(open().get('PAN-1', 'a')).toEqual({ value: { n: 1 }, at: NOW });
    expect(open().get('PAN-1', 'b')).toBeNull();
    expect(open().get('PAN-2', 'a')).toBeNull();
  });

  it('drops what is deleted, and what is older than the limit', async () => {
    const first = open();
    first.set('old', 'a', { n: 1 });
    first.set('gone', 'a', { n: 2 });
    first.delete('gone');
    await first.flush();
    expect(open().get('gone', 'a')).toBeNull();
    expect(open(NOW + KEPT_MAX_AGE_MS + 1).get('old', 'a')).toBeNull();
  });

  it('writes everything that waits when the process stops', async () => {
    open().set('PAN-1', 'a', { n: 1 });
    await flushKeptAnswers();
    expect(open().get('PAN-1', 'a')?.value).toEqual({ n: 1 });
  });

  it.each([
    ['no file', undefined], ['no JSON', '{"format":1,'], ['another format', '{"format":2,"entries":{"PAN-1":{"mark":"a","value":{"n":1},"at":1798315200000}}}'],
    ['no entries', '{"format":1}'], ['a broken entry', '{"format":1,"entries":{"PAN-1":7}}'],
  ])('is empty with %s, and does not throw', (_, text) => {
    mkdirSync(join(dir, 'deep'));
    if (text !== undefined) writeFileSync(path, text);
    expect(open().get('PAN-1', 'a')).toBeNull();
  });

  it('keeps an answer whose write failed for the next write, and says it once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeFileSync(join(dir, 'deep'), 'a file where the folder should be');
    const kept = open();
    kept.set('PAN-1', 'a', { n: 1 });
    await kept.flush();
    await kept.flush();
    expect(warn).toHaveBeenCalledTimes(1);
    rmSync(join(dir, 'deep'));
    kept.set('PAN-2', 'a', { n: 2 });
    await kept.flush();
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf-8')).entries)).toEqual(['PAN-1', 'PAN-2']);
  });
});
