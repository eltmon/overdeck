import { appendFileSync, mkdtempSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createUsageLedger, type UsageLedgerDeps } from '../usage-ledger.js';

const NOW = Date.parse('2026-12-05T12:30:00.000Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-6056-ledger-'));
  file = join(dir, 'events.jsonl');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function event(ageMs: number | null, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ...(ageMs === null ? {} : { ts: new Date(NOW - ageMs).toISOString() }),
    type: 'cost', agentId: 'agent-pan-1', issueId: 'PAN-1', sessionId: 's1', provider: 'anthropic',
    model: 'claude-sonnet-4-6', input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: 0.5,
    ...overrides,
  }) + '\n';
}

/** Wraps fs.open to record every open and every read position. */
function spyingDeps(): { deps: UsageLedgerDeps; opens: number; positions: number[] } {
  const record = { opens: 0, positions: [] as number[] };
  const open = (async (path: Parameters<typeof openFile>[0], flags?: Parameters<typeof openFile>[1]) => {
    record.opens += 1;
    const handle = await openFile(path, flags);
    const read = handle.read.bind(handle) as (...args: unknown[]) => Promise<{ bytesRead: number; buffer: Buffer }>;
    (handle as unknown as { read: unknown }).read = (...args: unknown[]) => {
      record.positions.push(args[3] as number);
      return read(...args);
    };
    return handle;
  }) as typeof openFile;
  const result = { deps: { file, now: () => NOW, open }, get opens() { return record.opens; }, positions: record.positions };
  return result;
}

describe('usage ledger', () => {
  it('folds events into hour rows and reads only appended bytes afterwards', async () => {
    writeFileSync(file, event(HOUR) + event(HOUR) + event(3 * HOUR, { model: 'gpt-5.5', provider: 'openai' }));
    const spy = spyingDeps();
    const ledger = createUsageLedger(spy.deps);

    await ledger.catchUp();
    const rows = ledger.rows(0);
    expect(rows).toHaveLength(2);
    const sonnet = rows.find((row) => row.model === 'claude-sonnet-4-6')!;
    expect(sonnet).toMatchObject({ hour: Math.floor((NOW - HOUR) / HOUR) * HOUR, count: 2, cost: 1, input: 20, output: 10, cacheRead: 4, cacheWrite: 2, storedPriced: true });
    expect(spy.positions).toEqual([0]);

    const sizeBefore = statSync(file).size;
    appendFileSync(file, event(0));
    await ledger.catchUp();
    expect(spy.positions).toEqual([0, sizeBefore]);
    expect(ledger.rows(0).reduce((sum, row) => sum + row.count, 0)).toBe(4);
  });

  it('does not read at all when nothing was appended', async () => {
    writeFileSync(file, event(HOUR));
    const spy = spyingDeps();
    const ledger = createUsageLedger(spy.deps);
    await ledger.catchUp();
    await ledger.catchUp();
    expect(spy.opens).toBe(1);
  });

  it('rescans from byte 0 after truncation', async () => {
    writeFileSync(file, event(HOUR) + event(2 * HOUR));
    const spy = spyingDeps();
    const ledger = createUsageLedger(spy.deps);
    await ledger.catchUp();
    expect(ledger.rows(0).reduce((sum, row) => sum + row.count, 0)).toBe(2);

    truncateSync(file, 0);
    appendFileSync(file, event(HOUR, { cost: 3 }));
    await ledger.catchUp();
    expect(spy.positions.at(-1)).toBe(0);
    const rows = ledger.rows(0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ count: 1, cost: 3 });
  });

  it('rescans from byte 0 when the file is replaced (new inode)', async () => {
    writeFileSync(file, event(HOUR) + event(2 * HOUR));
    const spy = spyingDeps();
    const ledger = createUsageLedger(spy.deps);
    await ledger.catchUp();

    const replacement = join(dir, 'events.jsonl.tmp');
    writeFileSync(replacement, event(HOUR) + event(2 * HOUR) + event(3 * HOUR));
    renameSync(replacement, file);
    await ledger.catchUp();
    expect(spy.positions.at(-1)).toBe(0);
    expect(ledger.rows(0).reduce((sum, row) => sum + row.count, 0)).toBe(3);
  });

  it('counts a line split across two reads once', async () => {
    const full = event(HOUR);
    writeFileSync(file, event(2 * HOUR) + full.slice(0, 40));
    const ledger = createUsageLedger({ file, now: () => NOW });
    await ledger.catchUp();
    expect(ledger.rows(0).reduce((sum, row) => sum + row.count, 0)).toBe(1);

    appendFileSync(file, full.slice(40));
    await ledger.catchUp();
    expect(ledger.rows(0).reduce((sum, row) => sum + row.count, 0)).toBe(2);
  });

  it('shares one read between concurrent callers', async () => {
    writeFileSync(file, event(HOUR));
    const spy = spyingDeps();
    const ledger = createUsageLedger(spy.deps);
    await Promise.all([ledger.catchUp(), ledger.catchUp(), ledger.catchUp()]);
    expect(spy.opens).toBe(1);
  });

  it('keeps no row for a line older than 91 days and prunes rows that age out', async () => {
    writeFileSync(file, event(92 * DAY) + event(90 * DAY));
    let now = NOW;
    const ledger = createUsageLedger({ file, now: () => now });
    await ledger.catchUp();
    expect(ledger.rows(0)).toHaveLength(1);

    now = NOW + 2 * DAY;
    await ledger.catchUp();
    expect(ledger.rows(0)).toHaveLength(0);
  });

  it('puts a line without ts in hour -1, which every period includes', async () => {
    writeFileSync(file, event(null) + event(HOUR));
    const ledger = createUsageLedger({ file, now: () => NOW });
    await ledger.catchUp();
    expect(ledger.rows(NOW).map((row) => row.hour)).toEqual([-1]);
    expect(ledger.rows(0)).toHaveLength(2);
  });

  it('keeps stored-zero and stored-priced events in separate rows', async () => {
    writeFileSync(file, event(HOUR, { model: 'future-model', cost: 0 }) + event(HOUR, { model: 'future-model', cost: 0.2 }));
    const ledger = createUsageLedger({ file, now: () => NOW });
    await ledger.catchUp();
    expect(ledger.rows(0).map((row) => [row.storedPriced, row.cost]).sort()).toEqual([[false, 0], [true, 0.2]]);
  });

  it('records accountKey and the first ts of the full scan', async () => {
    writeFileSync(file, event(5 * HOUR, { accountKey: 'claude:pool' }) + event(HOUR));
    const ledger = createUsageLedger({ file, now: () => NOW });
    await ledger.catchUp();
    expect(ledger.oldestTs()).toBe(NOW - 5 * HOUR);
    expect(ledger.rows(0).map((row) => row.accountKey).sort()).toEqual(['claude:pool', null].sort());
  });

  it('rescans after a read that fails part-way instead of counting lines twice', async () => {
    writeFileSync(file, event(HOUR) + event(2 * HOUR));
    let failNext = true;
    const open = (async (path: Parameters<typeof openFile>[0], flags?: Parameters<typeof openFile>[1]) => {
      const handle = await openFile(path, flags);
      if (failNext) {
        failNext = false;
        const read = handle.read.bind(handle) as (...args: unknown[]) => Promise<{ bytesRead: number }>;
        let calls = 0;
        (handle as unknown as { read: unknown }).read = async (...args: unknown[]) => {
          calls += 1;
          if (calls > 1) throw new Error('disk error');
          // Return only the first line so a partial fold happens before the failure.
          const first = event(HOUR).length;
          const result = await read(args[0], 0, first, 0);
          return result;
        };
      }
      return handle;
    }) as typeof openFile;
    const ledger = createUsageLedger({ file, now: () => NOW, open });
    await expect(ledger.catchUp()).rejects.toThrow('disk error');
    expect(ledger.rows(0)).toHaveLength(0);
    await ledger.catchUp();
    expect(ledger.rows(0).reduce((sum, row) => sum + row.count, 0)).toBe(2);
  });
});

describe('local-midnight row split (PAN-6894)', () => {
  const originalTz = process.env.TZ;
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('splits the hour that contains local midnight', async () => {
    process.env.TZ = 'Asia/Kolkata';
    writeFileSync(
      file,
      JSON.stringify({ ts: '2026-12-04T18:10:00.000Z', type: 'cost', agentId: 'agent-pan-1', issueId: 'PAN-1', sessionId: 's1', provider: 'anthropic', model: 'claude-sonnet-4-6', input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: 0.5 }) + '\n' +
      JSON.stringify({ ts: '2026-12-04T18:50:00.000Z', type: 'cost', agentId: 'agent-pan-1', issueId: 'PAN-1', sessionId: 's1', provider: 'anthropic', model: 'claude-sonnet-4-6', input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: 0.5 }) + '\n',
    );
    const ledger = createUsageLedger({ file, now: () => Date.parse('2026-12-05T00:00:00.000Z') });
    await ledger.catchUp();
    const rows = ledger.rows(0);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.count === 1)).toBe(true);
    expect(new Set(rows.map((row) => row.hour))).toEqual(new Set([Date.parse('2026-12-04T18:00:00.000Z')]));
  });

  it('keeps one row per hour where midnight is on the hour', async () => {
    process.env.TZ = 'America/New_York';
    writeFileSync(
      file,
      JSON.stringify({ ts: '2026-12-04T05:10:00.000Z', type: 'cost', agentId: 'agent-pan-1', issueId: 'PAN-1', sessionId: 's1', provider: 'anthropic', model: 'claude-sonnet-4-6', input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: 0.5 }) + '\n' +
      JSON.stringify({ ts: '2026-12-04T05:50:00.000Z', type: 'cost', agentId: 'agent-pan-1', issueId: 'PAN-1', sessionId: 's1', provider: 'anthropic', model: 'claude-sonnet-4-6', input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: 0.5 }) + '\n',
    );
    const ledger = createUsageLedger({ file, now: () => Date.parse('2026-12-05T00:00:00.000Z') });
    await ledger.catchUp();
    const rows = ledger.rows(0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ count: 2, hour: Date.parse('2026-12-04T05:00:00.000Z') });
  });
});

