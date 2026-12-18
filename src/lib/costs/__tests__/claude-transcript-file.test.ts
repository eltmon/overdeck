/**
 * PAN-6212 WI-4: reconcileClaudeTranscriptFile streams one transcript with
 * batched flushes and skip-cache rules. The skip cache goes through the
 * Overdeck SQLite database, whose path resolves from OVERDECK_HOME at module
 * load time, so each test sets HOME/OVERDECK_HOME before a vi.resetModules()
 * dynamic import — the same pattern reconciler-batching.test.ts uses.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ClaudeLineContext } from '../claude-cost-lines.js';
import type { CostEvent } from '../events.js';
import type { CostBatchResult } from '../../overdeck/cost.js';

const originalHome = process.env.HOME;
const originalOverdeckHome = process.env.OVERDECK_HOME;
const EVENT_COUNT = 2500;

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'pan-claude-transcript-file-'));
  mkdirSync(join(home, '.overdeck', 'costs'), { recursive: true });
  return home;
}

async function loadModule(home: string) {
  vi.resetModules();
  process.env.HOME = home;
  process.env.OVERDECK_HOME = join(home, '.overdeck');
  const infra = await import('../../overdeck/infra.js');
  const mod = await import('../claude-transcript-file.js');
  const skipCache = await import('../skip-cache.js');
  infra.getOverdeckDatabase();
  return {
    ...mod,
    lookupFileReconcileState: skipCache.lookupFileReconcileState,
    closeOverdeckDatabase: infra.closeOverdeckDatabase,
  };
}

function assistantLine(requestId: string, i: number): string {
  return JSON.stringify({
    type: 'assistant',
    requestId,
    timestamp: new Date(Date.UTC(2026, 11, 5, 17, 0, 0) + i * 1000).toISOString(),
    message: {
      model: 'claude-sonnet-4-6',
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  });
}

function writeTranscript(dir: string, lines: string[], trailingNewline = true): string {
  const path = join(dir, 'transcript.jsonl');
  writeFileSync(path, lines.join('\n') + (trailingNewline ? '\n' : ''));
  return path;
}

function fixedContext(): { resolveContext: () => ClaudeLineContext; calls: () => number } {
  const ctx: ClaudeLineContext = { agentId: 'agent-pan-1', issueId: 'PAN-1', sessionType: 'work', sessionId: 'sess-1' };
  let calls = 0;
  return { resolveContext: () => { calls++; return ctx; }, calls: () => calls };
}

function recordStub(): { record: (events: CostEvent[]) => Promise<CostBatchResult>; batches: CostEvent[][] } {
  const batches: CostEvent[][] = [];
  const record = async (events: CostEvent[]): Promise<CostBatchResult> => {
    batches.push(events);
    return {
      inserted: events.length,
      duplicates: 0,
      earliestEventTs: events[0]?.ts ?? null,
      latestEventTs: events[events.length - 1]?.ts ?? null,
    };
  };
  return { record, batches };
}

describe('reconcileClaudeTranscriptFile (PAN-6212 WI-4)', () => {
  let home: string | null = null;
  let dir: string | null = null;

  afterEach(() => {
    process.env.HOME = originalHome;
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
    vi.restoreAllMocks();
    if (home) rmSync(home, { recursive: true, force: true });
    if (dir) rmSync(dir, { recursive: true, force: true });
    home = null;
    dir = null;
  });

  it('flushes a 2,500-line transcript in batches of [1000, 1000, 500] and caches an imported verdict', async () => {
    home = makeHome();
    dir = mkdtempSync(join(tmpdir(), 'pan-claude-transcript-file-src-'));
    const path = writeTranscript(dir, Array.from({ length: EVENT_COUNT }, (_, i) => assistantLine(`req-${i}`, i)));

    const { reconcileClaudeTranscriptFile, closeOverdeckDatabase } = await loadModule(home);
    const { record, batches } = recordStub();
    const { resolveContext, calls } = fixedContext();

    const outcome = await reconcileClaudeTranscriptFile(path, resolveContext, { record });

    expect(batches.map((b) => b.length)).toEqual([1000, 1000, 500]);
    expect(outcome.extracted).toBe(EVENT_COUNT);
    expect(outcome.cacheSkipped).toBe(false);
    expect(outcome.complete).toBe(true);
    expect(calls()).toBe(1);

    const second = await reconcileClaudeTranscriptFile(path, resolveContext, { record });

    expect(second.cacheSkipped).toBe(true);
    expect(calls()).toBe(1); // resolveContext not called again
    expect(batches).toHaveLength(3); // record not called again

    closeOverdeckDatabase();
  });

  it('does not consume a trailing partial line; once completed it is read on the next sweep', async () => {
    home = makeHome();
    dir = mkdtempSync(join(tmpdir(), 'pan-claude-transcript-file-src-'));
    const first = assistantLine('req-a', 0);
    const partial = assistantLine('req-b', 1);
    const path = writeTranscript(dir, [first, partial], false);

    const { reconcileClaudeTranscriptFile, lookupFileReconcileState, closeOverdeckDatabase } = await loadModule(home);
    const { record, batches } = recordStub();
    const { resolveContext } = fixedContext();

    const outcome = await reconcileClaudeTranscriptFile(path, resolveContext, { record });

    expect(outcome.extracted).toBe(1);
    expect(outcome.complete).toBe(false);
    expect(batches.map((b) => b.map((e) => e.requestId))).toEqual([['req-a']]);
    expect(lookupFileReconcileState(path)?.byteOffset).toBe(Buffer.byteLength(first) + 1);

    const unchanged = await reconcileClaudeTranscriptFile(path, resolveContext, { record });
    expect(unchanged.cacheSkipped).toBe(true);

    appendFileSync(path, '\n');
    const completed = await reconcileClaudeTranscriptFile(path, resolveContext, { record });

    expect(completed.cacheSkipped).toBe(false);
    expect(completed.complete).toBe(true);
    expect(batches.map((b) => b.map((e) => e.requestId))).toEqual([['req-a'], ['req-b']]);

    closeOverdeckDatabase();
  });

  it('stores a no-usage verdict for a complete file with only user lines', async () => {
    home = makeHome();
    dir = mkdtempSync(join(tmpdir(), 'pan-claude-transcript-file-src-'));
    const path = writeTranscript(dir, [JSON.stringify({ type: 'user' }), JSON.stringify({ type: 'user' })]);

    const { reconcileClaudeTranscriptFile, closeOverdeckDatabase } = await loadModule(home);
    const { record } = recordStub();
    const { resolveContext } = fixedContext();

    const outcome = await reconcileClaudeTranscriptFile(path, resolveContext, { record });

    expect(outcome.extracted).toBe(0);
    expect(outcome.complete).toBe(true);

    const second = await reconcileClaudeTranscriptFile(path, resolveContext, { record });

    expect(second.cacheSkipped).toBe(true);

    closeOverdeckDatabase();
  });

  it('still calls record under dryRun but stores no skip verdict', async () => {
    home = makeHome();
    dir = mkdtempSync(join(tmpdir(), 'pan-claude-transcript-file-src-'));
    const path = writeTranscript(dir, [assistantLine('req-dry', 0)]);

    const { reconcileClaudeTranscriptFile, closeOverdeckDatabase } = await loadModule(home);
    const { record, batches } = recordStub();
    const { resolveContext } = fixedContext();

    const outcome = await reconcileClaudeTranscriptFile(path, resolveContext, { record, dryRun: true });

    expect(batches).toHaveLength(1);
    expect(outcome.extracted).toBe(1);

    const second = await reconcileClaudeTranscriptFile(path, resolveContext, { record });

    expect(second.cacheSkipped).toBe(false); // dry run never stored a verdict

    closeOverdeckDatabase();
  });

  it('extracts the same count over small chunks as over the default chunk size', async () => {
    home = makeHome();
    dir = mkdtempSync(join(tmpdir(), 'pan-claude-transcript-file-src-'));
    const path = writeTranscript(dir, Array.from({ length: EVENT_COUNT }, (_, i) => assistantLine(`req-chunk-${i}`, i)));

    const { reconcileClaudeTranscriptFile, closeOverdeckDatabase } = await loadModule(home);
    const { record } = recordStub();
    const { resolveContext } = fixedContext();

    const outcome = await reconcileClaudeTranscriptFile(path, resolveContext, { record, chunkBytes: 16 });

    expect(outcome.extracted).toBe(EVENT_COUNT);

    closeOverdeckDatabase();
  });

  it('counts an oversized line without throwing, still extracts the next line, and stores no skip verdict', async () => {
    home = makeHome();
    dir = mkdtempSync(join(tmpdir(), 'pan-claude-transcript-file-src-'));
    const filler = 'x'.repeat(500);
    const nextLine = assistantLine('req-after-oversized', 0);
    const maxLineBytes = Buffer.byteLength(nextLine) + 20;
    const path = writeTranscript(dir, [filler, nextLine]);

    const { reconcileClaudeTranscriptFile, closeOverdeckDatabase } = await loadModule(home);
    const { record } = recordStub();
    const { resolveContext } = fixedContext();

    const outcome = await reconcileClaudeTranscriptFile(path, resolveContext, { record, maxLineBytes });

    expect(outcome.oversizedLines).toBe(1);
    expect(outcome.extracted).toBe(1);

    const second = await reconcileClaudeTranscriptFile(path, resolveContext, { record, maxLineBytes });

    expect(second.cacheSkipped).toBe(false);

    closeOverdeckDatabase();
  });

  it('second sweep of an unchanged transcript is cache-skipped', async () => {
    home = makeHome();
    dir = mkdtempSync(join(tmpdir(), 'pan-claude-transcript-file-src-'));
    const path = writeTranscript(dir, [assistantLine('req-a', 0)]);

    const { reconcileClaudeTranscriptFile, closeOverdeckDatabase } = await loadModule(home);
    const { record, batches } = recordStub();
    const { resolveContext } = fixedContext();

    await reconcileClaudeTranscriptFile(path, resolveContext, { record });
    const second = await reconcileClaudeTranscriptFile(path, resolveContext, { record });

    expect(second.cacheSkipped).toBe(true);
    expect(batches).toHaveLength(1);

    closeOverdeckDatabase();
  });

  it('appended lines are read from the stored cursor and earlier lines are not passed to the extractor', async () => {
    home = makeHome();
    dir = mkdtempSync(join(tmpdir(), 'pan-claude-transcript-file-src-'));
    const path = writeTranscript(dir, [assistantLine('req-a', 0), assistantLine('req-b', 1)]);

    const { reconcileClaudeTranscriptFile, lookupFileReconcileState, closeOverdeckDatabase } = await loadModule(home);
    const { record, batches } = recordStub();
    const { resolveContext } = fixedContext();

    await reconcileClaudeTranscriptFile(path, resolveContext, { record });
    appendFileSync(path, `${assistantLine('req-c', 2)}\n${assistantLine('req-d', 3)}\n`);
    const second = await reconcileClaudeTranscriptFile(path, resolveContext, { record });

    expect(second.extracted).toBe(2);
    expect(second.endOffset).toBe(statSync(path).size);
    expect(batches.map((b) => b.map((e) => e.requestId))).toEqual([['req-a', 'req-b'], ['req-c', 'req-d']]);
    expect(lookupFileReconcileState(path)).toMatchObject({
      verdict: 'imported',
      inode: statSync(path).ino,
      byteOffset: statSync(path).size,
    });

    closeOverdeckDatabase();
  });

  describe('reads from byte 0 when the file is not a pure append', () => {
    const FIXED_TIME = new Date(Date.UTC(2026, 11, 1, 12, 0, 0));

    async function reconcileOnceThen(
      change: (path: string) => void,
    ): Promise<string[][]> {
      home = makeHome();
      dir = mkdtempSync(join(tmpdir(), 'pan-claude-transcript-file-src-'));
      const path = writeTranscript(dir, [assistantLine('req-a', 0), assistantLine('req-b', 1)]);
      utimesSync(path, FIXED_TIME, FIXED_TIME);

      const { reconcileClaudeTranscriptFile, closeOverdeckDatabase } = await loadModule(home);
      const { record, batches } = recordStub();
      const { resolveContext } = fixedContext();

      await reconcileClaudeTranscriptFile(path, resolveContext, { record });
      change(path);
      const second = await reconcileClaudeTranscriptFile(path, resolveContext, { record });
      expect(second.cacheSkipped).toBe(false);

      closeOverdeckDatabase();
      return batches.map((b) => b.map((e) => e.requestId!));
    }

    it('a replaced file with a new inode and the same mtime and size', async () => {
      const batches = await reconcileOnceThen((path) => {
        const before = statSync(path);
        const replacement = `${path}.new`;
        writeFileSync(replacement, `${assistantLine('req-x', 0)}\n${assistantLine('req-y', 1)}\n`);
        utimesSync(replacement, FIXED_TIME, FIXED_TIME);
        renameSync(replacement, path);
        const after = statSync(path);
        expect(after.ino).not.toBe(before.ino);
        expect([after.mtimeMs, after.size]).toEqual([before.mtimeMs, before.size]);
      });

      expect(batches).toEqual([['req-a', 'req-b'], ['req-x', 'req-y']]);
    });

    it('a same-size rewrite with a new mtime', async () => {
      const batches = await reconcileOnceThen((path) => {
        const before = statSync(path);
        writeFileSync(path, `${assistantLine('req-x', 0)}\n${assistantLine('req-y', 1)}\n`);
        utimesSync(path, FIXED_TIME, new Date(FIXED_TIME.getTime() + 5000));
        const after = statSync(path);
        expect(after.ino).toBe(before.ino);
        expect(after.size).toBe(before.size);
      });

      expect(batches).toEqual([['req-a', 'req-b'], ['req-x', 'req-y']]);
    });

    it('a same-inode in-place rewrite that grows past the old size (CodeRabbit 4899754765)', async () => {
      const batches = await reconcileOnceThen((path) => {
        const before = statSync(path);
        writeFileSync(path, `${assistantLine('req-x', 0)}\n${assistantLine('req-y', 1)}\n${assistantLine('req-z', 2)}\n`);
        const after = statSync(path);
        expect(after.ino).toBe(before.ino);
        expect(after.size).toBeGreaterThan(before.size);
      });

      expect(batches).toEqual([['req-a', 'req-b'], ['req-x', 'req-y', 'req-z']]);
    });

    it('a truncated file', async () => {
      const batches = await reconcileOnceThen((path) => {
        writeFileSync(path, `${assistantLine('req-x', 0)}\n`);
      });

      expect(batches).toEqual([['req-a', 'req-b'], ['req-x']]);
    });
  });
});
