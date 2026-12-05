/**
 * Streaming deduplicateEvents regression (PAN-6090).
 *
 * node:fs's readFileSync is mocked to throw on the cost log so a
 * regression back to readFileSync + split('\n') fails loudly instead
 * of silently passing on a small fixture.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const { throwOnCostLog } = vi.hoisted(() => ({
  throwOnCostLog: (actual: typeof import('node:fs')) => ({
    ...actual,
    readFileSync: vi.fn((p: unknown, ...rest: unknown[]) => {
      if (/[\\/]costs[\\/]events\.jsonl$/.test(String(p))) throw new Error('readFileSync on the cost log');
      return (actual.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
    }),
  }),
}));
vi.mock('node:fs', async (importOriginal) => throwOnCostLog(await importOriginal()));
vi.mock('fs', async (importOriginal) => throwOnCostLog(await importOriginal()));

let TEST_ROOT: string;
const originalHome = process.env.HOME;

beforeEach(() => {
  TEST_ROOT = join(tmpdir(), `overdeck-dedup-stream-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(TEST_ROOT, '.overdeck', 'costs'), { recursive: true });
  process.env.HOME = TEST_ROOT;
  vi.resetModules();
});

afterEach(() => {
  process.env.HOME = originalHome;
  if (TEST_ROOT && existsSync(TEST_ROOT)) {
    rmSync(TEST_ROOT, { recursive: true, force: true });
  }
});

function eventsFile(): string {
  return join(TEST_ROOT, '.overdeck', 'costs', 'events.jsonl');
}

function tempFile(): string {
  return `${eventsFile()}.tmp`;
}

function makeEvent(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    ts: new Date().toISOString(),
    type: 'cost',
    agentId: 'agent-pan-100',
    issueId: 'PAN-100',
    sessionType: 'implementation',
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    input: 1000,
    output: 500,
    cacheRead: 200,
    cacheWrite: 100,
    cost: 0.01,
    ...overrides,
  };
}

async function importEvents() {
  return import('../events.js');
}

it('shows the mocked readFileSync throws on the cost log, proving the mock intercepts', async () => {
  const { readFileSync } = await import('node:fs');
  writeFileSync(eventsFile(), '');
  expect(() => readFileSync(eventsFile(), 'utf8')).toThrow('readFileSync on the cost log');
});

describe('deduplicateEvents (streaming, PAN-6090)', () => {
  it('removes requestId duplicates and heuristic duplicates together', async () => {
    const { deduplicateEvents, readEvents } = await importEvents();
    const ts = new Date().toISOString();
    const heuristicBase = { input: 5000, output: 2000, cacheRead: 0, cacheWrite: 0, ts };
    const lines = [
      makeEvent({ requestId: 'req-a', input: 1 }),
      makeEvent({ requestId: 'req-a', input: 1 }), // requestId duplicate
      makeEvent(heuristicBase),
      makeEvent(heuristicBase), // heuristic duplicate (same key, same ts)
    ];
    writeFileSync(eventsFile(), lines.map((e) => `${JSON.stringify(e)}\n`).join(''));

    const removed = deduplicateEvents();

    expect(removed).toBe(2);
    expect(readEvents()).toHaveLength(2);
  });

  it('leaves a log with no duplicates byte-identical and removes the temp file', async () => {
    const { deduplicateEvents } = await importEvents();
    const lines = [
      makeEvent({ requestId: 'req-a' }),
      makeEvent({ requestId: 'req-b' }),
    ];
    const content = lines.map((e) => `${JSON.stringify(e)}\n`).join('');
    writeFileSync(eventsFile(), content);

    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const removed = deduplicateEvents();

    expect(removed).toBe(0);
    expect(realFs.readFileSync(eventsFile(), 'utf8')).toBe(content);
    expect(realFs.existsSync(tempFile())).toBe(false);
  });

  it('skips a malformed line and keeps the other valid, non-duplicate lines', async () => {
    const { deduplicateEvents } = await importEvents();
    const req1 = makeEvent({ requestId: 'req-1' });
    const req2 = makeEvent({ requestId: 'req-2' });
    const content = [
      JSON.stringify(req1),
      '{not json',
      JSON.stringify(req2),
      '',
    ].join('\n');
    writeFileSync(eventsFile(), content);

    const removed = deduplicateEvents();

    expect(removed).toBe(1); // the malformed line only; req-1 and req-2 are not duplicates
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const rewritten = realFs.readFileSync(eventsFile(), 'utf8');
    const rewrittenLines = rewritten.split('\n').filter((l) => l.trim());
    expect(rewrittenLines).toHaveLength(2);
    expect(rewrittenLines.map((l) => (JSON.parse(l) as { requestId: string }).requestId)).toEqual(['req-1', 'req-2']);
  });

  it('removes a duplicate on an unterminated last line', async () => {
    const { deduplicateEvents } = await importEvents();
    const req1 = makeEvent({ requestId: 'req-1' });
    const req1Dup = makeEvent({ requestId: 'req-1' }); // duplicate, unterminated last line
    const content = [
      JSON.stringify(req1),
      JSON.stringify(req1Dup), // no trailing newline
    ].join('\n');
    writeFileSync(eventsFile(), content);

    const removed = deduplicateEvents();

    expect(removed).toBe(1);
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const rewritten = realFs.readFileSync(eventsFile(), 'utf8');
    const rewrittenLines = rewritten.split('\n').filter((l) => l.trim());
    expect(rewrittenLines).toHaveLength(1);
    expect((JSON.parse(rewrittenLines[0]) as { requestId: string }).requestId).toBe('req-1');
  });

  it('keeps input order and removes exactly 10 duplicates among 3,000 unique events', async () => {
    const { deduplicateEvents, readEvents } = await importEvents();
    const unique = Array.from({ length: 3000 }, (_unused, index) => makeEvent({ requestId: `req-${index}` }));
    const duplicates = Array.from({ length: 10 }, (_unused, index) => makeEvent({ requestId: `req-${index}` }));
    const all = [...unique, ...duplicates];
    writeFileSync(eventsFile(), all.map((e) => `${JSON.stringify(e)}\n`).join(''));

    const removed = deduplicateEvents();

    expect(removed).toBe(10);
    const kept = readEvents();
    expect(kept).toHaveLength(3000);
    expect(kept.map((e) => e.requestId)).toEqual(unique.map((e) => e.requestId));
  });
});
