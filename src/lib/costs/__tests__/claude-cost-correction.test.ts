/**
 * PAN-7459: past Claude cost is corrected from the transcripts by adding events.
 * DbLive resolves the database path at module load, so each test sets HOME and
 * OVERDECK_HOME before a dynamic import, as reconciler-subagents.test.ts does.
 */
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CostEvent } from '../events.js';

const FIXTURE = join(import.meta.dirname, 'fixtures/claude/advisor-session.jsonl');
const SESSION = 'b2417796-895f-4b28-a83f-21da860f5d53';
const SCRIPT_TOTAL = 2.806103;
const HOUR = 60 * 60 * 1000;
const NOW = Date.now();
const original = { HOME: process.env.HOME, OVERDECK_HOME: process.env.OVERDECK_HOME };

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7459-correction-'));
  mkdirSync(join(home, '.overdeck', 'costs'), { recursive: true });
  process.env.HOME = home;
  process.env.OVERDECK_HOME = join(home, '.overdeck');
  vi.resetModules();
});

afterEach(async () => {
  (await import('../../overdeck/infra.js')).closeOverdeckDatabase();
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

/** The fixture as a transcript of `session` that was last written `ageMs` ago. */
function transcript(session = SESSION, ageMs = 2 * HOUR, relative = `${session}.jsonl`): string {
  const path = join(home, '.claude', 'projects', '-proj', relative);
  mkdirSync(dirname(path), { recursive: true });
  copyFileSync(FIXTURE, path);
  const at = (NOW - ageMs) / 1000;
  utimesSync(path, at, at);
  return path;
}

async function load() {
  const { correctClaudeCosts } = await import('../claude-cost-correction.js');
  const { appendCostEvent } = await import('../events.js');
  const { extractCostEventsFromLine } = await import('../claude-cost-lines.js');
  const { calculateCost, getPricing } = await import('../../cost.js');
  const { getOverdeckDatabase } = await import('../../overdeck/infra.js');
  const { createUsageLedger } = await import('../../../dashboard/server/services/usage-ledger.js');
  const db = getOverdeckDatabase();

  /** Record the first `count` requests as the hook did before PAN-7459: no advisor call, all writes at the 5-minute price. */
  const recordOldWay = (count: number, over: Partial<CostEvent> = {}, skip: number[] = []) => {
    const seen = new Set<string>();
    for (const line of readFileSync(FIXTURE, 'utf8').trim().split('\n')) {
      const [event] = extractCostEventsFromLine(line, { agentId: 'agent-pan-7001', issueId: 'PAN-7001', sessionType: 'work', sessionId: SESSION });
      if (seen.has(event!.requestId!) || seen.size === count) continue;
      seen.add(event!.requestId!);
      if (skip.includes(seen.size)) continue;
      const { cacheWrite1h: _split, contextTokens: _context, ...old } = event!;
      const cost = calculateCost({
        inputTokens: old.input, outputTokens: old.output, cacheReadTokens: old.cacheRead, cacheWriteTokens: old.cacheWrite,
      }, getPricing('anthropic', old.model)!);
      appendCostEvent({ ...old, cost, accountKey: 'claude:native', ...over });
    }
  };
  const archive = () => {
    const path = join(home, '.overdeck', 'costs', 'events.jsonl');
    return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as CostEvent) : [];
  };
  const rows = () => db.prepare('SELECT * FROM cost_events ORDER BY id').all() as Array<Record<string, string | number | null>>;
  const databaseTotal = () => (db.prepare('SELECT SUM(cost) AS total FROM cost_events').get() as { total: number }).total;
  const ledger = async () => {
    const usage = createUsageLedger({ file: join(home, '.overdeck', 'costs', 'events.jsonl'), retainDays: 100_000 });
    await usage.catchUp();
    const sum = (pick: 'cost' | 'cacheWriteUnknown' | 'cacheWrite1h' | 'count') => usage.rows(0).reduce((total, row) => total + row[pick], 0);
    return { cost: sum('cost'), unknown: sum('cacheWriteUnknown'), written1h: sum('cacheWrite1h'), count: sum('count') };
  };
  const run = (maxMs = 60_000) => correctClaudeCosts({ maxMs });
  /** While it is on, filling the columns fails: events are stored and nothing after them. */
  const stopBeforeColumns = (on: boolean) => db.exec(on
    ? "CREATE TRIGGER stop_here BEFORE UPDATE OF cache_write_1h ON cost_events BEGIN SELECT RAISE(ABORT, 'stopped'); END"
    : 'DROP TRIGGER stop_here');
  const stateRows = (prefix: string) => (db.prepare('SELECT path FROM cost_reconcile_file_state WHERE path LIKE ?')
    .all(`${prefix}%`) as Array<{ path: string }>).map((row) => row.path);
  return { db, run, stopBeforeColumns, stateRows, correctClaudeCosts, recordOldWay, archive, rows, databaseTotal, ledger };
}

describe('correctClaudeCosts', () => {
  it('brings a session recorded the old way to the script total in both stores, once', async () => {
    transcript();
    const { run, recordOldWay, archive, rows, databaseTotal, ledger } = await load();
    recordOldWay(6);
    const before = rows();
    expect(databaseTotal()).toBeCloseTo(0.956, 2);

    const result = await run();
    expect(result).toMatchObject({ filesRead: 1, remaining: 0, corrected: 6, advisorCalls: 1, missingRequests: 1, errors: [] });
    expect(databaseTotal()).toBeCloseTo(SCRIPT_TOTAL, 5);
    expect(result.addedUsd).toBeCloseTo(SCRIPT_TOTAL - before.reduce((sum, row) => sum + Number(row.cost), 0), 5);
    expect(await ledger()).toMatchObject({ unknown: 0, written1h: 127_992, count: 8 });
    expect((await ledger()).cost).toBeCloseTo(SCRIPT_TOTAL, 5);

    const after = rows();
    // The old rows keep everything but the two new columns.
    before.forEach((row, i) => {
      expect(after[i]).toEqual({ ...row, cache_write_1h: expect.any(Number), context_tokens: expect.any(Number) });
    });
    const identity = { issue_id: 'PAN-7001', agent_id: 'agent-pan-7001', session_id: SESSION, account_key: 'claude:native' };
    expect(after.find((row) => row.session_type === 'advisor')).toMatchObject({ ...identity, model: 'claude-fable-5-2', cost: 1.42712, source_file: null, context_tokens: null });
    // The last reply: attributed like the request before it.
    expect(after.find((row) => row.request_id === 'req_011CiJNsv82AX1wb2bjZEpSt'))
      .toMatchObject({ ...identity, session_type: 'work', cache_write_1h: 916, context_tokens: 150_182, source_file: `reconciler:${join(home, '.claude/projects/-proj', `${SESSION}.jsonl`)}` });
    const correction = archive().filter((event) => event.correction);
    expect(correction).toHaveLength(1);
    expect(correction[0]).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, sessionType: 'work', cacheWriteKnown: 127_667, ts: archive()[0]!.ts });

    const lines = archive().length;
    const again = await run();
    expect(again).toMatchObject({ filesRead: 0, remaining: 0, corrected: 0, addedUsd: 0 });
    expect(archive()).toHaveLength(lines);
    expect(rows()).toEqual(after);
  });

  it.each([
    ['before any column is filled', 0],
    ['half way through the columns', 3],
  ])('ends at the same total after a stop %s', async (_name, filledRows) => {
    transcript();
    const { db, run, stopBeforeColumns, recordOldWay, archive, rows, databaseTotal, ledger } = await load();
    recordOldWay(6);
    // The stop: the update of the columns fails, or was only partly committed.
    stopBeforeColumns(true);
    const stopped = await run();
    expect(stopped.errors).toEqual([expect.objectContaining({ error: 'stopped' })]);
    const lines = archive().length;
    stopBeforeColumns(false);
    expect(rows().filter((row) => row.cache_write_1h === null && row.cache_write! > 0)).toHaveLength(6);
    db.prepare('UPDATE cost_events SET cache_write_1h = cache_write WHERE id <= ?').run(filledRows);

    const result = await run();
    expect(result).toMatchObject({ filesRead: 1, corrected: 6 - filledRows, advisorCalls: 0, missingRequests: 0, addedUsd: 0, errors: [] });
    expect(archive()).toHaveLength(lines);
    expect(databaseTotal()).toBeCloseTo(SCRIPT_TOTAL, 5);
    const totals = await ledger();
    expect(totals.cost).toBeCloseTo(SCRIPT_TOTAL, 5);
    expect(totals.unknown).toBe(0);
  });

  it('adds nothing for a session without rows, or with memory-extraction rows only', async () => {
    transcript();
    const { run, recordOldWay, rows, archive } = await load();
    expect(await run()).toMatchObject({ filesRead: 0, remaining: 0 });
    expect(archive()).toEqual([]);

    recordOldWay(1, { sessionType: 'memory-extraction', requestId: 'req-memory' });
    expect(await run()).toMatchObject({ filesRead: 0, remaining: 0 });
    expect(rows()).toHaveLength(1);
  });

  it('leaves a row whose transcript is gone as it is, so it stays marked', async () => {
    const { run, recordOldWay, rows, ledger } = await load();
    recordOldWay(1);
    const before = rows();
    await run();
    expect(rows()).toEqual(before);
    expect(before[0]!.cache_write_1h).toBeNull();
    expect((await ledger()).unknown).toBe(83_523);
  });

  it('waits for a transcript that changed in the last hour', async () => {
    transcript(SESSION, HOUR / 2);
    const { run, recordOldWay } = await load();
    recordOldWay(6);
    expect(await run()).toMatchObject({ filesRead: 0, remaining: 0 });
  });

  it('reads newest files first, stops after maxMs and finishes in later runs', async () => {
    transcript();
    const newest = transcript(SESSION, 90 * 60_000, `${SESSION}/subagents/agent-new.jsonl`);
    transcript(SESSION, 3 * HOUR, `${SESSION}/subagents/agent-old.jsonl`);
    const { db, correctClaudeCosts, recordOldWay, databaseTotal } = await load();
    recordOldWay(6);
    const read = () => (db.prepare("SELECT path FROM cost_reconcile_file_state WHERE path LIKE 'claude-correction:%'").all() as Array<{ path: string }>).map((row) => row.path);

    // Every look at the clock takes 10 seconds.
    let time = NOW;
    const run = () => correctClaudeCosts({ maxMs: 10_000, now: () => (time += 10_000) });
    expect(await run()).toMatchObject({ filesRead: 1, remaining: 2 });
    expect(read()).toEqual([`claude-correction:last-line:${newest}`]);
    expect(await run()).toMatchObject({ filesRead: 1, remaining: 1 });
    expect(await run()).toMatchObject({ filesRead: 1, remaining: 0 });
    // The same request ids in three transcripts (a fork repeats them) count once.
    expect(databaseTotal()).toBeCloseTo(SCRIPT_TOTAL, 5);
  });

  it('adds nothing for a forked transcript with the same request ids', async () => {
    transcript();
    const { run, recordOldWay, archive } = await load();
    recordOldWay(6);
    await run();
    const lines = archive().length;
    const fork = '11111111-1111-4111-8111-111111111111';
    transcript(fork);
    recordOldWay(1, { sessionId: fork, requestId: 'req-of-the-fork' });
    expect(await run()).toMatchObject({ filesRead: 1, corrected: 0, advisorCalls: 0, missingRequests: 0, addedUsd: 0 });
    expect(archive()).toHaveLength(lines + 1);
  });

  it('reads only what a corrected transcript gained', async () => {
    const path = transcript();
    const { run, recordOldWay, databaseTotal } = await load();
    recordOldWay(6);
    await run();
    const last = readFileSync(FIXTURE, 'utf8').trim().split('\n').at(-1)!;
    writeFileSync(path, `${readFileSync(path, 'utf8')}${last.replace(/"requestId":"[^"]*"/, '"requestId":"req-later"')}\n`);
    const at = (NOW - 80 * 60_000) / 1000;
    utimesSync(path, at, at);
    expect(await run()).toMatchObject({ filesRead: 1, corrected: 0, missingRequests: 1, advisorCalls: 0 });
    expect(databaseTotal()).toBeGreaterThan(SCRIPT_TOTAL + 0.04);
  });

  it('attributes a missing first request like the next stored one, and an unpriced row gets no correction', async () => {
    transcript();
    const { run, recordOldWay, rows, archive } = await load();
    recordOldWay(6, { cost: 0 }, [1]);
    const result = await run();
    expect(result).toMatchObject({ corrected: 5, missingRequests: 2, advisorCalls: 1 });
    expect(rows().find((row) => row.request_id === 'req_011CiJNXff4fjSVq8SKKW9sJ')).toMatchObject({ issue_id: 'PAN-7001', session_type: 'work', cost: 0.68203 });
    expect(archive().filter((event) => event.correction)).toEqual([]);
  });

  describe('a stop while another transcript holds the same requests', () => {
    const FORK = '11111111-1111-4111-8111-111111111111';
    const STARTED = 'claude-correction-started:';

    async function expectOneCorrection({ archive, databaseTotal, ledger, stateRows }: Awaited<ReturnType<typeof load>>) {
      expect(archive().filter((event) => event.correction)).toHaveLength(1);
      expect(databaseTotal()).toBeCloseTo(SCRIPT_TOTAL, 5);
      const totals = await ledger();
      expect(totals.cost).toBeCloseTo(SCRIPT_TOTAL, 5);
      expect(totals.unknown).toBe(0);
      expect(stateRows(STARTED)).toEqual([]);
    }

    it('ends the run at the failed file and corrects the requests once', async () => {
      transcript();
      transcript(FORK, 3 * HOUR);
      const sweep = await load();
      sweep.recordOldWay(6);
      sweep.recordOldWay(1, { sessionId: FORK, requestId: 'req-of-the-fork', cost: 0 });

      sweep.stopBeforeColumns(true);
      expect(await sweep.run()).toMatchObject({ filesRead: 0, remaining: 2, errors: [{ error: 'stopped' }] });
      sweep.stopBeforeColumns(false);

      expect(await sweep.run()).toMatchObject({ filesRead: 2, remaining: 0, corrected: 6, addedUsd: 0, errors: [] });
      await expectOneCorrection(sweep);
    });

    it('finishes the stopped file before a newer one, over the bytes it read', async () => {
      const path = transcript();
      const sweep = await load();
      sweep.recordOldWay(6);
      sweep.stopBeforeColumns(true);
      await sweep.run();
      expect(sweep.stateRows(STARTED)).toEqual([`${STARTED}${path}`]);
      sweep.stopBeforeColumns(false);

      // Since the stop: the file grew, too recently for an ordinary read, and a newer fork is there.
      appendFileSync(path, '{"type":"user"}\n');
      transcript(FORK, 80 * 60_000);
      sweep.recordOldWay(1, { sessionId: FORK, requestId: 'req-of-the-fork', cost: 0 });
      expect(await sweep.run()).toMatchObject({ filesRead: 2, remaining: 0, corrected: 6, addedUsd: 0, errors: [] });
      await expectOneCorrection(sweep);
      // Only the bytes of the first run count as read.
      const size = (sweep.db.prepare('SELECT size FROM cost_reconcile_file_state WHERE path = ?').get(`claude-correction:${path}`) as { size: number }).size;
      expect(size).toBe(readFileSync(FIXTURE).length);
    });

    it('repeats a stopped subagent transcript under its parent session', async () => {
      const path = transcript(SESSION, 2 * HOUR, `${SESSION}/subagents/workflows/run-1/agent-x.jsonl`);
      const sweep = await load();
      sweep.recordOldWay(6);
      sweep.stopBeforeColumns(true);
      await sweep.run();
      expect(sweep.stateRows(STARTED)).toEqual([`${STARTED}${path}`]);
      sweep.stopBeforeColumns(false);
      expect(await sweep.run()).toMatchObject({ filesRead: 1, corrected: 6, errors: [] });
      await expectOneCorrection(sweep);
    });

    it('does not let a stopped file that was deleted block the others', async () => {
      const path = transcript();
      const sweep = await load();
      sweep.recordOldWay(6);
      sweep.stopBeforeColumns(true);
      await sweep.run();
      sweep.stopBeforeColumns(false);
      rmSync(path);
      expect(await sweep.run()).toMatchObject({ filesRead: 0, remaining: 0, errors: [{ path, error: 'changed before its cost correction was finished' }] });
      expect(await sweep.run()).toMatchObject({ filesRead: 0, errors: [] });
    });
  });

  it('fills the context size when a subagent that repeats its parent is read first', async () => {
    transcript();
    transcript(SESSION, 90 * 60_000, `${SESSION}/subagents/agent-new.jsonl`);
    const { run, recordOldWay, rows, databaseTotal } = await load();
    recordOldWay(6);
    expect(await run()).toMatchObject({ filesRead: 2, corrected: 6, missingRequests: 1 });
    const contexts = rows().filter((row) => row.session_type === 'work' && !String(row.request_id).startsWith('cache-ttl:')).map((row) => row.context_tokens);
    expect(contexts).toHaveLength(7);
    expect(contexts).not.toContain(null);
    expect(databaseTotal()).toBeCloseTo(SCRIPT_TOTAL, 5);
  });
});
