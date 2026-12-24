/**
 * PAN-7161: a fork, a smart summary and a token estimate read from the last compaction, not the whole
 * transcript. Small files; the tests check results against the old whole-file code, and the bytes read.
 */
import type * as Fs from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const read = vi.hoisted(() => ({ bytes: 0 }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const readAt = handle.read.bind(handle) as (...a: unknown[]) => Promise<{ bytesRead: number }>;
      Object.assign(handle, {
        read: async (...a: unknown[]) => {
          const result = await readAt(...a);
          read.bytes += result.bytesRead;
          return result;
        },
      });
      return handle;
    },
  };
});
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  return {
    ...actual,
    createReadStream: (...args: Parameters<typeof actual.createReadStream>) => {
      const stream = actual.createReadStream(...args);
      stream.on('close', () => { read.bytes += stream.bytesRead; });
      return stream;
    },
  };
});

const { copySessionForFork, sanitizeEntryForPlainFork } = await import('../session-fork.js');
const { parseEntries } = await import('../smart-compaction.js');
const { generateFallbackSummary } = await import('../summary-fork.js');
const { estimateContextTokens } = await import('../../../dashboard/server/services/conversation-compaction.js');

let dir: string;
let source: string;
const line = (record: unknown): string => JSON.stringify(record);
const user = (text: string, extra: object = {}) => line({ type: 'user', message: { role: 'user', content: text }, ...extra });
const assistant = (text: string, tokens = 0) => line({
  type: 'assistant',
  message: { content: [{ type: 'thinking', thinking: 'why', signature: 's' }, { type: 'text', text }], usage: { input_tokens: tokens } },
});
const boundary = line({ type: 'system', subtype: 'compact_boundary' });
const summary = (text: string) => user(text, { isCompactSummary: true });
/** 3 MiB of history, far more than the 1 MiB blocks a search from the end reads. */
const history = Array.from({ length: 48 }, (_, i) => user(`old ${i} ${'x'.repeat(64 * 1024)}`));

/** The copy as it was made before PAN-7161, from the whole file in one string. */
function referenceCopy(content: string): unknown[] {
  const lines = content.split('\n').filter((l) => l.trim() !== '');
  const start = lines.findLastIndex((l) => { try { return JSON.parse(l).subtype === 'compact_boundary'; } catch { return false; } });
  return lines.slice(Math.max(0, start)).map((l) => { try { return sanitizeEntryForPlainFork(JSON.parse(l)); } catch { return l; } });
}
const parsed = (content: string): unknown[] => content.split('\n').filter((l) => l !== '')
  .map((l) => { try { return JSON.parse(l); } catch { return l; } });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pan-7161-'));
  source = join(dir, 'source.jsonl');
  read.bytes = 0;
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('copySessionForFork', () => {
  const recent = [boundary, summary('é summary'), assistant('answer'), '{"broken": ', user('last')];

  it.each([
    ['with a final newline', [...history, boundary, assistant('old'), ...recent].join('\n') + '\n'],
    ['without a final newline', [...history, ...recent].join('\n')],
    ['without a boundary', [user('one'), assistant('two')].join('\n') + '\n'],
  ])('copies what the whole-file copy did, %s', async (_name, content) => {
    await writeFile(source, content);
    await copySessionForFork(source, join(dir, 'fork.jsonl'));
    expect(parsed(await readFile(join(dir, 'fork.jsonl'), 'utf-8'))).toEqual(referenceCopy(content));
    expect(await readFile(source, 'utf-8')).toBe(content);
  });

  it('does not read the history before the last boundary', async () => {
    await writeFile(source, [...history, ...recent].join('\n') + '\n');
    await copySessionForFork(source, join(dir, 'fork.jsonl'));
    expect(read.bytes).toBeGreaterThan(0);
    expect(read.bytes).toBeLessThan((await stat(source)).size / 2);
  });

  it('leaves no fork behind when the copy fails', async () => {
    await expect(copySessionForFork(join(dir, 'missing.jsonl'), join(dir, 'fork.jsonl'))).rejects.toThrow('ENOENT');
    await expect(stat(join(dir, 'fork.jsonl'))).rejects.toThrow('ENOENT');
  });
});

describe('entries for a smart summary', () => {
  it('start at the last compaction summary, also when a later boundary has none', async () => {
    const tail = [summary('newest summary'), assistant('answer'), boundary, user('after a boundary without a summary')];
    await writeFile(source, [...history, boundary, summary('older summary'), boundary, ...tail].join('\n') + '\n');
    expect(await parseEntries(source)).toEqual(tail.map((l) => JSON.parse(l)));
    expect(read.bytes).toBeLessThan((await stat(source)).size / 2);
  });

  it('are all entries without a compaction, and skip lines that are not JSON', async () => {
    await writeFile(source, [user('one'), 'not json', assistant('two')].join('\n'));
    expect(await parseEntries(source)).toEqual([JSON.parse(user('one')), JSON.parse(assistant('two'))]);
  });
});

describe('estimateContextTokens', () => {
  it('reads back only to the last turn that reported tokens', async () => {
    await writeFile(source, [...history, assistant('counted', 1234), assistant('zero', 0), user('next')].join('\n') + '\n');
    expect(await estimateContextTokens(source)).toBe(1234);
    expect(read.bytes).toBeLessThan((await stat(source)).size / 2);
  });

  it('is 0 without any usage or file', async () => {
    await writeFile(source, `${user('one')}\n`);
    expect(await estimateContextTokens(source)).toBe(0);
    expect(await estimateContextTokens(join(dir, 'missing.jsonl'))).toBe(0);
  });
});

describe('generateFallbackSummary', () => {
  it('still lists the first messages of the whole conversation', async () => {
    await writeFile(source, [user('first request'), ...history, boundary, user('last request')].join('\n'));
    const text = await generateFallbackSummary(source);
    expect(text).toContain('- first request');
    expect(text).toContain('- old 0 ');
  });
});
