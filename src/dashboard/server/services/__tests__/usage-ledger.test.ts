import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createUsageLedger, REBUILD_BYTES, type UsageLedgerDeps } from '../usage-ledger.js';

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

describe('usage ledger over a restart (PAN-7176)', () => {
  const keptFile = () => join(dir, 'usage-ledger.json');
  const sorted = (ledger: ReturnType<typeof createUsageLedger>) =>
    [...ledger.rows(0)].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  /** What a ledger that keeps nothing reads from the archive as it is now. */
  const truth = async () => {
    const ledger = createUsageLedger({ file, now: () => NOW });
    await ledger.catchUp();
    return { rows: sorted(ledger), oldest: ledger.oldestTs() };
  };
  /** A new process: only the files are left. */
  const start = async (over: UsageLedgerDeps = {}) => {
    const spy = spyingDeps();
    const ledger = createUsageLedger({ ...spy.deps, keptFile: keptFile(), ...over });
    await ledger.catchUp();
    return { ledger, readFromStart: spy.positions.includes(0), result: { rows: sorted(ledger), oldest: ledger.oldestTs() } };
  };
  /** Longer than the bytes that are compared, so that a check of them does not read position 0. */
  const fill = (count: number, over: Record<string, unknown> = {}) =>
    Array.from({ length: count }, (_, i) => event((i % 40) * HOUR, { issueId: `PAN-${i % 7}`, ...over })).join('');

  beforeEach(async () => {
    writeFileSync(file, fill(60));
    expect((await start()).readFromStart).toBe(true);
  });

  it('reads only what was added since, with the same result as a full read', async () => {
    appendFileSync(file, fill(9, { model: 'gpt-5.5', cost: 0 }));
    const { readFromStart, result } = await start();
    expect(readFromStart).toBe(false);
    expect(result).toEqual(await truth());
  });

  it('counts a line once whose end was not written yet when the rows were kept', async () => {
    const line = event(HOUR, { issueId: 'PAN-99' });
    appendFileSync(file, line.slice(0, 40));
    rmSync(keptFile());
    await start();
    appendFileSync(file, line.slice(40) + event(HOUR, { issueId: 'PAN-98' }));
    const { readFromStart, result } = await start();
    expect(readFromStart).toBe(false);
    expect(result).toEqual(await truth());
    expect(result.rows.filter((row) => row.issueId === 'PAN-99').map((row) => row.count)).toEqual([1]);
  });

  it.each([
    ['the archive is shorter', () => truncateSync(file, 6_000)],
    ['the archive was replaced', () => { copyFileSync(file, `${file}.new`); renameSync(`${file}.new`, file); }],
    ['the archive was rewritten in place and is longer', () => writeFileSync(file, fill(200, { model: 'other' }))],
    ['the kept file is broken', () => writeFileSync(keptFile(), '{"version":2,')],
    ['the kept file is of the version before PAN-7459', () => writeFileSync(keptFile(), readFileSync(keptFile(), 'utf8').replace('"version":2', '"version":1'))],
    ['the time zone changed', () => writeFileSync(keptFile(), readFileSync(keptFile(), 'utf8').replace(/"timeZone":"[^"]*"/, '"timeZone":"Mars/Base"'))],
    ['the kept file is gone', () => rmSync(keptFile())],
  ])('reads every line when %s', async (_name, change) => {
    change();
    const { readFromStart, result } = await start();
    expect(readFromStart).toBe(true);
    expect(result).toEqual(await truth());
    // And keeps the new rows for the next start.
    expect((await start()).readFromStart).toBe(false);
  });

  it('reads every line again when a correction blanked one in place, also after a restart, and then only what is new', async () => {
    // Not one of the last 4 KB: they alone would show that kept rows do not fit.
    const blankSecond = () => {
      const [first, second, ...rest] = readFileSync(file, 'utf8').split('\n');
      writeFileSync(file, [`${first} ${' '.repeat(Buffer.byteLength(second!))}`, ...rest].join('\n'));
      writeFileSync(join(dir, 'double-counted.jsonl'), 'copy\n', { flag: 'a' });
    };
    const count = (ledger: ReturnType<typeof createUsageLedger>) => ledger.rows(0).reduce((sum, row) => sum + row.count, 0);
    writeFileSync(file, event(HOUR).repeat(40));
    rmSync(keptFile(), { force: true });
    const running = createUsageLedger({ file, now: () => NOW, keptFile: keptFile() });
    await running.catchUp();
    expect(count(running)).toBe(40);
    blankSecond();
    await running.catchUp();
    expect(count(running)).toBe(39);

    const restarted = createUsageLedger({ file, now: () => NOW, keptFile: keptFile() });
    await restarted.catchUp();
    expect(count(restarted)).toBe(39);

    const { size } = statSync(file);
    appendFileSync(file, event(0));
    const spy = spyingDeps();
    const later = createUsageLedger({ ...spy.deps, keptFile: keptFile() });
    await later.catchUp();
    expect(count(later)).toBe(40);
    expect(spy.positions.filter((position) => position === 0 || position === size)).toContain(size);
    appendFileSync(file, event(0));
    const reads = spy.positions.length;
    await later.catchUp();
    expect(spy.positions.slice(reads)).toEqual([size + Buffer.byteLength(event(0))]);
  });

  it('reads every line when more days are asked for than were kept', async () => {
    expect((await start({ retainDays: 200 })).readFromStart).toBe(true);
  });

  it('keeps the rows every six hours, not at every read', async () => {
    let time = NOW;
    const ledger = createUsageLedger({ file, now: () => time, keptFile: keptFile() });
    await ledger.catchUp();
    const kept = () => (JSON.parse(readFileSync(keptFile(), 'utf8')) as { offset: number }).offset;
    const first = kept();
    appendFileSync(file, fill(3));
    await ledger.catchUp();
    expect(kept()).toBe(first);
    time += 6 * HOUR;
    await ledger.catchUp();
    expect(kept()).toBe(statSync(file).size);
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  describe('with much to read', () => {
    /** One long line without a cost keeps the archive quick to write and to read. */
    const grow = () => appendFileSync(file, `${JSON.stringify({ ts: new Date(NOW - HOUR).toISOString(), issueId: 'PAN-5', pad: 'x'.repeat(REBUILD_BYTES) })}\n`);
    const rebuild = () => vi.fn(() => createUsageLedger({ file, now: () => NOW, keptFile: keptFile() }).catchUp());

    it.each([
      ['nothing is kept', () => { rmSync(keptFile()); grow(); }],
      ['much was added since', () => grow()],
    ])('leaves it to the worker when %s, and reads none of it here', async (_name, change) => {
      change();
      const worker = rebuild();
      const { readFromStart, result } = await start({ rebuild: worker });
      expect(worker).toHaveBeenCalledTimes(1);
      expect(readFromStart).toBe(false);
      expect(result).toEqual(await truth());
      // The worker kept what it read, so nothing long was left to read here.
      expect((JSON.parse(readFileSync(keptFile(), 'utf8')) as { offset: number }).offset).toBe(statSync(file).size);
    });

    it('takes the rows of the worker when a correction ends meanwhile, and asks it again at the next read', async () => {
      const copy = join(dir, 'double-counted.jsonl');
      const count = (ledger: ReturnType<typeof createUsageLedger>) => ledger.rows(0).reduce((sum, row) => sum + row.count, 0);
      rmSync(keptFile());
      writeFileSync(file, event(HOUR).repeat(3));
      grow();
      appendFileSync(file, event(HOUR).repeat(40)); // the blanked line is not one of the last 4 KB
      writeFileSync(copy, 'copy\n');
      const spy = spyingDeps();
      const read = rebuild();
      const worker = vi.fn(async () => {
        await read();
        if (worker.mock.calls.length > 1) return;
        const [first, second, ...rest] = readFileSync(file, 'utf8').split('\n');
        writeFileSync(file, [`${first} ${' '.repeat(Buffer.byteLength(second!))}`, ...rest].join('\n'));
        appendFileSync(copy, 'copy\n');
      });
      const ledger = createUsageLedger({ ...spy.deps, keptFile: keptFile(), rebuild: worker });
      await ledger.catchUp();
      expect(count(ledger)).toBe(44);
      await ledger.catchUp();
      expect(count(ledger)).toBe(43);
      await ledger.catchUp();
      expect(worker).toHaveBeenCalledTimes(2);
      expect(spy.positions).not.toContain(0);
    });

    it('does not take rows from before a correction when the worker fails', async () => {
      grow();
      await createUsageLedger({ file, now: () => NOW, keptFile: keptFile() }).catchUp();
      const [first, second, ...rest] = readFileSync(file, 'utf8').split('\n');
      writeFileSync(file, [`${first} ${' '.repeat(Buffer.byteLength(second!))}`, ...rest].join('\n'));
      writeFileSync(join(dir, 'double-counted.jsonl'), 'copy\n');
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { readFromStart, result } = await start({ rebuild: () => Promise.reject(new Error('worker died')) });
      expect(readFromStart).toBe(true);
      expect(result).toEqual(await truth());
    });

    it('reads it here when the worker fails', async () => {
      rmSync(keptFile());
      grow();
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { result } = await start({ rebuild: () => Promise.reject(new Error('worker died')) });
      expect(result).toEqual(await truth());
      expect(existsSync(keptFile())).toBe(true);
    });

    it('asks no worker for a small archive', async () => {
      rmSync(keptFile());
      const worker = rebuild();
      await start({ rebuild: worker });
      expect(worker).not.toHaveBeenCalled();
    });
  });
});

describe('advisor calls, cache durations and corrections (PAN-7459)', () => {
  async function rowsOf(...lines: string[]) {
    writeFileSync(file, lines.join(''));
    const ledger = createUsageLedger({ file, now: () => NOW });
    await ledger.catchUp();
    return ledger.rows(0);
  }

  it('keeps advisor calls and requests on the same model apart', async () => {
    const rows = await rowsOf(event(HOUR, { cacheWrite1h: 1 }), event(HOUR, { sessionType: 'advisor', cost: 2, cacheWrite1h: 0 }));
    expect(rows.map((row) => [row.advisor, row.cost, row.cacheWrite1h])).toEqual([[false, 0.5, 1], [true, 2, 0]]);
  });

  it('counts cache writes as unknown only for priced Claude requests without a duration', async () => {
    const unknown = async (over: Record<string, unknown>) => (await rowsOf(event(HOUR, { cacheWrite: 100, ...over })))[0]!.cacheWriteUnknown;
    expect(await unknown({})).toBe(100);
    expect(await unknown({ source: 'reconciler:/x.jsonl' })).toBe(100);
    expect(await unknown({ cacheWrite1h: 0 })).toBe(0);
    expect(await unknown({ cost: 0 })).toBe(0);
    expect(await unknown({ provider: 'custom' })).toBe(0);
    expect(await unknown({ source: 'background:conversationTitles' })).toBe(0);
  });

  it('adds the cost of a correction to the row of its requests without counting a request', async () => {
    const correction = { correction: 'cache-ttl', input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.25, cacheWrite1h: 90, cacheWriteKnown: 100 };
    const rows = await rowsOf(event(HOUR, { cacheWrite: 100 }), event(HOUR, correction));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ cost: 0.75, cacheWrite: 100, cacheWrite1h: 90, cacheWriteUnknown: 0, count: 1 });
  });

  it('puts a correction of 0 on the priced row, so the mark goes away', async () => {
    const correction = { correction: 'cache-ttl', cacheWrite: 0, cost: 0, cacheWrite1h: 0, cacheWriteKnown: 100, input: 0, output: 0, cacheRead: 0 };
    const rows = await rowsOf(event(HOUR, { cacheWrite: 100 }), event(HOUR, correction));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.cacheWriteUnknown).toBe(0);
  });
});
