/**
 * PAN-5812 WI-8: computeContextUsage folds only the bytes appended since its
 * last call, and its result always equals a fresh computation.
 *
 * A "fresh computation" runs on a byte-identical copy at a new path, which no
 * cache has seen; each sequence also ends with __resetContextUsageCacheForTests()
 * and a recompute of the original path. `node:fs/promises` `open` is wrapped
 * to count the bytes every FileHandle.read asks for.
 */
import { appendFileSync, copyFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const readCounter = vi.hoisted(() => ({ bytes: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const open: typeof actual.open = async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    const read = handle.read.bind(handle) as (...readArgs: unknown[]) => ReturnType<typeof handle.read>;
    (handle as { read: unknown }).read = (...readArgs: unknown[]) => {
      const length = readArgs[2];
      if (typeof length === 'number') readCounter.bytes += length;
      return read(...readArgs);
    };
    return handle;
  };
  return { ...actual, open, default: { ...actual, open } };
});

import { __resetContextUsageCacheForTests, computeContextUsage } from '../context-usage.js';

const MODEL = 'claude-opus-4-7';

let dir: string;
let copies = 0;

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function assistantLine(input: number, extra: Record<string, unknown> = {}, pad = ''): string {
  return JSON.stringify({
    type: 'assistant',
    message: {
      role: 'assistant',
      model: MODEL,
      content: [{ type: 'text', text: `done${pad}` }],
      usage: { input_tokens: input, output_tokens: 5, cache_read_input_tokens: input * 2, cache_creation_input_tokens: 7 },
    },
    timestamp: `2026-12-03T10:00:${String(input % 60).padStart(2, '0')}.000Z`,
    ...extra,
  });
}

function userEffortLine(level: string): string {
  return JSON.stringify({
    type: 'user',
    message: { role: 'user', content: `<local-command-stdout>Set effort level to ${level}</local-command-stdout>` },
    timestamp: '2026-12-03T10:01:00.000Z',
  });
}

function boundaryLine(pad = ''): string {
  return JSON.stringify({ type: 'system', subtype: 'compact_boundary', content: `Conversation compacted${pad}` });
}

function randomLine(next: () => number): string {
  const pick = next();
  if (pick < 0.45) return assistantLine(Math.floor(next() * 300_000), next() < 0.3 ? { effort: next() < 0.5 ? 'high' : 'low' } : {});
  if (pick < 0.6) return userEffortLine(next() < 0.5 ? 'medium' : 'max');
  if (pick < 0.7) return boundaryLine();
  if (pick < 0.8) return '{not json';
  if (pick < 0.85) return '';
  return JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } });
}

async function fresh(path: string) {
  const copy = join(dir, `fresh-${copies++}.jsonl`);
  copyFileSync(path, copy);
  return computeContextUsage(copy, MODEL);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-5812-context-usage-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  __resetContextUsageCacheForTests();
  readCounter.bytes = 0;
});

describe('computeContextUsage incremental fold (PAN-5812)', () => {
  it('equals a fresh computation after every append in 20 random sequences (ac1)', async () => {
    for (let seq = 0; seq < 20; seq += 1) {
      const next = rng(seq + 1);
      const path = join(dir, `seq-${seq}.jsonl`);
      writeFileSync(path, '');
      for (let step = 0; step < 12; step += 1) {
        const lines = Array.from({ length: 1 + Math.floor(next() * 4) }, () => randomLine(next));
        appendFileSync(path, `${lines.join('\n')}\n`);
        const incremental = await computeContextUsage(path, MODEL);
        expect(incremental, `sequence ${seq} step ${step}`).toEqual(await fresh(path));
      }
      const last = await computeContextUsage(path, MODEL);
      __resetContextUsageCacheForTests();
      expect(await computeContextUsage(path, MODEL)).toEqual(last);
    }
  });

  it('reads at most N + 64 KiB after an N-byte append to a 1 MiB window (ac2)', async () => {
    const path = join(dir, 'large.jsonl');
    const pad = 'x'.repeat(900);
    const lines: string[] = [];
    let bytes = 0;
    for (let i = 0; bytes < 1024 * 1024; i += 1) {
      const line = assistantLine(1_000 + i, {}, pad);
      lines.push(line);
      bytes += line.length + 1;
    }
    writeFileSync(path, `${lines.join('\n')}\n`);
    await computeContextUsage(path, MODEL);

    const appended = `${assistantLine(42_000, {}, pad)}\n${assistantLine(43_000, {}, pad)}\n`;
    appendFileSync(path, appended);
    readCounter.bytes = 0;
    const usage = await computeContextUsage(path, MODEL);

    expect(readCounter.bytes).toBeLessThanOrEqual(Buffer.byteLength(appended) + 65_536);
    expect(usage?.lastInputTokens).toBe(43_000);
    expect(usage).toEqual(await fresh(path));
  });

  it('reads a rewritten same-size file whose compact boundary moved (ac3)', async () => {
    const path = join(dir, 'rewritten.jsonl');
    // Equal-length lines, so both files have the same byte size.
    const a1 = assistantLine(11_111, {}, 'aaaa');
    const a2 = assistantLine(22_222, {}, 'bbbb');
    const b1 = assistantLine(33_333, {}, 'cccc');
    const b2 = assistantLine(44_444, {}, 'dddd');
    const boundary = boundaryLine('z'.repeat(Math.max(0, a1.length - boundaryLine().length)));
    expect(boundary.length).toBe(a1.length);
    writeFileSync(path, `${[boundary, a1, a2].join('\n')}\n`);
    const before = await computeContextUsage(path, MODEL);
    expect(before?.lastInputTokens).toBe(22_222);

    const replacement = join(dir, 'replacement.jsonl');
    writeFileSync(replacement, `${[b1, boundary, b2].join('\n')}\n`);
    renameSync(replacement, path);

    const after = await computeContextUsage(path, MODEL);
    expect(after?.lastInputTokens).toBe(44_444);
    expect(after?.activeBytes).toBe(boundary.length + 1 + b2.length + 1);
    expect(after).toEqual(await fresh(path));
  });

  it('counts an unterminated last line and stays equal once it is completed (ac4)', async () => {
    const path = join(dir, 'partial.jsonl');
    writeFileSync(path, `${assistantLine(5_000)}\n`);
    const partialLine = assistantLine(6_000, { effort: 'high' });
    const cut = Math.floor(partialLine.length / 2);

    appendFileSync(path, partialLine);
    const whole = await computeContextUsage(path, MODEL);
    expect(whole?.lastInputTokens).toBe(6_000);
    expect(whole).toEqual(await fresh(path));

    writeFileSync(path, `${assistantLine(5_000)}\n${partialLine.slice(0, cut)}`);
    __resetContextUsageCacheForTests();
    const half = await computeContextUsage(path, MODEL);
    expect(half?.lastInputTokens).toBe(5_000);
    expect(half).toEqual(await fresh(path));

    appendFileSync(path, `${partialLine.slice(cut)}\n${assistantLine(7_000)}\n`);
    const completed = await computeContextUsage(path, MODEL);
    expect(completed?.lastInputTokens).toBe(7_000);
    expect(completed?.lastEffort).toBe('high');
    expect(completed).toEqual(await fresh(path));
  });
});
