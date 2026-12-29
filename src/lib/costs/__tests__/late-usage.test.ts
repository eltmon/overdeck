/**
 * PAN-7898: what only a later transcript line of a reply says is added as an entry of its own, once, and can be taken out again.
 * DbLive resolves the database path at module load, so each test sets HOME and OVERDECK_HOME before a dynamic import.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CostEvent } from '../events.js';

const HOUR = 60 * 60 * 1000;
const NOW = Date.now();
const SESSION = 'b2417796-895f-4b28-a83f-21da860f5d53';
const FORK = '11111111-1111-4111-8111-111111111111';
const MODEL = 'claude-opus-5-5';
const ADVISOR = 'claude-fable-5-2';
const original = { HOME: process.env.HOME, OVERDECK_HOME: process.env.OVERDECK_HOME };
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7898-'));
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

interface Usage { input: number; output: number; read: number; write: number; written1h?: number }
const counts = ({ input, output, read, write, written1h = 0 }: Usage) => ({
  input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write,
  cache_creation: { ephemeral_5m_input_tokens: write - written1h, ephemeral_1h_input_tokens: written1h },
});
/** One transcript line of a reply; `advisor` lists the advisor calls inside it. */
const line = (requestId: string, usage: Usage, advisor: Usage[] = []) => JSON.stringify({
  type: 'assistant', requestId, timestamp: '2026-09-02T08:44:59.680Z',
  message: { id: `msg-${requestId}`, model: MODEL, usage: { ...counts(usage), iterations: [{ type: 'message', ...counts(usage) }, ...advisor.map((call) => ({ type: 'advisor_message', model: ADVISOR, ...counts(call) }))] } },
});

const FIRST: Usage = { input: 10, output: 2, read: 1000, write: 200 };
const LAST: Usage = { input: 10, output: 900, read: 1000, write: 200 };
const ADVISED_LAST: Usage = { input: 30, output: 1200, read: 2500, write: 700 };
const CALL: Usage = { input: 5000, output: 400, read: 0, write: 0 };

function transcript(lines: string[], { session = SESSION, subagent = 'agent-a', ageMs = 2 * HOUR }: { session?: string; subagent?: string | null; ageMs?: number } = {}): string {
  const path = join(home, '.claude', 'projects', '-proj', subagent === null ? `${session}.jsonl` : `${session}/subagents/${subagent}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${lines.join('\n')}\n`);
  const at = (NOW - ageMs) / 1000;
  utimesSync(path, at, at);
  return path;
}

async function load() {
  const { correctClaudeCosts } = await import('../claude-cost-correction.js');
  const { appendCostEvent } = await import('../events.js');
  const { extractCostEventsFromLine } = await import('../claude-cost-lines.js');
  const lateUsage = await import('../late-usage.js');
  const { getOverdeckDatabase } = await import('../../overdeck/infra.js');
  const { createUsageLedger } = await import('../../../dashboard/server/services/usage-ledger.js');
  const db = getOverdeckDatabase();
  const eventsOf = (text: string, sessionId = SESSION) =>
    extractCostEventsFromLine(text, { agentId: 'agent-pan-7001', issueId: 'PAN-7001', sessionType: 'work', sessionId, messageIdFallback: true });
  /** Records the reply of this line as the recorder did: the reply, without what a later line says. */
  const record = (text: string, over: Partial<CostEvent> = {}) => appendCostEvent({ ...eventsOf(text)[0]!, accountKey: 'claude:native', ...over });
  const archiveText = () => readFileSync(join(home, '.overdeck', 'costs', 'events.jsonl'), 'utf8');
  const archive = () => archiveText().trim().split('\n').map((text) => JSON.parse(text) as CostEvent);
  const rows = () => db.prepare('SELECT * FROM cost_events ORDER BY id').all() as Array<Record<string, string | number | null>>;
  const SUMS = 'SUM(input) input, SUM(output) output, SUM(cache_read) cacheRead, SUM(cache_write) cacheWrite, SUM(cost) cost';
  const database = () => db.prepare(`SELECT ${SUMS} FROM cost_events`).get() as Record<string, number>;
  const issueSum = () => db.prepare('SELECT SUM(output) output, SUM(cost) cost FROM cost_issue_rollup').get() as Record<string, number>;
  const ledger = async () => {
    const usage = createUsageLedger({ file: join(home, '.overdeck', 'costs', 'events.jsonl'), retainDays: 100_000 });
    await usage.catchUp();
    const sum = (pick: 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'cost' | 'count' | 'cacheWriteUnknown') => usage.rows(0).reduce((total, row) => total + row[pick], 0);
    return { input: sum('input'), output: sum('output'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite'), cost: sum('cost'), count: sum('count'), unknown: sum('cacheWriteUnknown'), withoutPrice: usage.rows(0).filter((row) => !row.storedPriced).length };
  };
  const costOf = (...lines: string[]) => lines.flatMap((text) => eventsOf(text)).reduce((sum, event) => sum + event.cost, 0);
  return { db, run: () => correctClaudeCosts({ maxMs: 60_000 }), record, archive, archiveText, rows, database, issueSum, ledger, costOf, ...lateUsage };
}

describe('usage that stands only on a later line', () => {
  it('adds the difference as one entry in both stores and leaves the old entry as it is', async () => {
    const lines = [line('req_1', FIRST), line('req_1', LAST)];
    transcript(lines);
    const { run, record, rows, archive, archiveText, database, ledger, costOf } = await load();
    record(lines[0]!);
    const [before, text] = [rows(), archiveText()];

    const result = await run();
    expect(result).toMatchObject({ filesRead: 1, lateUsage: 1, advisorCalls: 0, missingRequests: 0, corrected: 0, errors: [] });
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toEqual(before[0]);
    expect(rows()[1]).toMatchObject({
      request_id: 'req_1#late', input: 0, output: 898, cache_read: 0, cache_write: 0, ts: before[0]!.ts, issue_id: 'PAN-7001',
      agent_id: 'agent-pan-7001', session_id: SESSION, session_type: 'work', account_key: 'claude:native', source_file: null,
    });
    expect(archiveText().startsWith(text)).toBe(true);
    expect(archive().filter((event) => event.correction === 'late-usage')).toHaveLength(1);
    const whole = { input: 10, output: 900, cacheRead: 1000, cacheWrite: 200 };
    expect(database()).toMatchObject(whole);
    expect(database().cost).toBeCloseTo(costOf(lines[1]!), 6);
    expect(result.addedUsd).toBeCloseTo(costOf(lines[1]!) - costOf(lines[0]!), 6);
    // A later line is no request of its own.
    expect(await ledger()).toMatchObject({ ...whole, count: 1, unknown: 0 });
    expect((await ledger()).cost).toBeCloseTo(costOf(lines[1]!), 6);
  });

  it('adds input and cache tokens too, and an advisor call that stands only on a later line', async () => {
    const lines = [line('req_1', FIRST), line('req_1', ADVISED_LAST, [CALL])];
    transcript(lines);
    const { run, record, rows, database, costOf } = await load();
    record(lines[0]!);
    expect(await run()).toMatchObject({ lateUsage: 1, advisorCalls: 1 });
    expect(rows()[1]).toMatchObject({ input: 20, output: 1198, cache_read: 1500, cache_write: 500 });
    expect(rows()[2]).toMatchObject({ request_id: 'req_1#advisor-1', session_type: 'advisor', model: ADVISOR, input: 5000, output: 400 });
    expect(database().cost).toBeCloseTo(costOf(lines[1]!), 6);
  });

  it('counts 1-hour cache writes once, whether their duration was known or not', async () => {
    const first = { ...FIRST, written1h: 200 };
    const last = { ...ADVISED_LAST, written1h: 700 };
    const lines = [line('req_1', first), line('req_1', last), line('req_2', first), line('req_2', last)];
    transcript(lines);
    const { run, record, rows, database, ledger, costOf, removeLateUsage } = await load();
    record(lines[0]!);
    const { calculateCost, getPricing } = await import('../../cost.js');
    record(lines[2]!, { cacheWrite1h: undefined, cost: calculateCost({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 1000, cacheWriteTokens: 200 }, getPricing('anthropic', MODEL)!) });
    expect(await run()).toMatchObject({ lateUsage: 2, corrected: 1 });
    expect(database().cost).toBeCloseTo(costOf(lines[1]!, lines[3]!), 5);
    expect((await ledger()).unknown).toBe(0);
    // The old entry never gets more 1-hour writes than writes, and the price of the later ones goes with them.
    expect(rows().find((row) => row.request_id === 'req_2')).toMatchObject({ cache_write: 200, cache_write_1h: 200 });
    await removeLateUsage({ write: true });
    expect(database().cost).toBeCloseTo(costOf(lines[0]!, lines[2]!), 5);
  });

  it('adds nothing a second time: not in a second run, not for a fork, not for a subagent that repeats the reply', async () => {
    const lines = [line('req_1', FIRST), line('req_1', ADVISED_LAST, [CALL])];
    transcript(lines);
    const { run, record, rows, archiveText } = await load();
    record(lines[0]!);
    await run();
    const [after, text] = [rows(), archiveText()];
    expect(await run()).toMatchObject({ filesRead: 0 });
    transcript(lines, { subagent: 'agent-b' });
    transcript(lines, { session: FORK });
    record(line('req_of_the_fork', LAST), { sessionId: FORK });
    const recorded = [rows().length - after.length, archiveText().length - text.length];
    expect(await run()).toMatchObject({ filesRead: 2, lateUsage: 0, advisorCalls: 0, addedUsd: 0 });
    expect([rows().length - after.length, archiveText().length - text.length]).toEqual(recorded);
  });

  it('has one entry in each store after a stop between the archive and the database', async () => {
    const lines = [line('req_1', FIRST), line('req_1', LAST)];
    transcript(lines);
    const { db, run, record, archive, rows, database, removeLateUsage } = await load();
    record(lines[0]!);
    db.exec("CREATE TRIGGER stop_here BEFORE INSERT ON cost_events BEGIN SELECT RAISE(ABORT, 'stopped'); END");
    expect((await run()).errors).toHaveLength(1);
    expect(rows()).toHaveLength(1);
    db.exec('DROP TRIGGER stop_here');
    expect(await run()).toMatchObject({ lateUsage: 1, errors: [] });
    expect(archive().filter((event) => event.requestId === 'req_1#late')).toHaveLength(1);
    expect(database().output).toBe(900);
    // The id is listed twice now, and taken out once.
    expect(await removeLateUsage({ write: false })).toMatchObject({ entries: 1 });
  });

  it('adds nothing when the last line has less of one kind, or no price to add for an entry without one', async () => {
    const less = [line('req_1', FIRST), line('req_1', { ...LAST, read: 900 })];
    const unpriced = [line('req_2', FIRST), line('req_2', LAST)];
    transcript([...less, ...unpriced]);
    const { run, record, rows } = await load();
    record(less[0]!);
    record(unpriced[0]!, { cost: 0 });
    expect(await run()).toMatchObject({ lateUsage: 1, addedUsd: 0 });
    expect(rows().map((row) => row.request_id)).toEqual(['req_1', 'req_2', 'req_2#late']);
    expect(rows()[2]).toMatchObject({ output: 898, cost: 0 });
  });

  it('stays apart from the correction of replies that were counted twice', async () => {
    const lines = [line('req_1', FIRST), line('req_1', LAST)];
    transcript(lines);
    transcript(lines, { subagent: null });
    const { run, record, rows } = await load();
    record(lines[0]!);
    await run();
    const after = rows();
    const { correctDoubleCounts } = await import('../double-count-correction.js');
    expect(await correctDoubleCounts({ maxMs: 60_000 })).toMatchObject({ done: true, entries: 0 });
    expect(rows()).toEqual(after);
  });
});

describe('transcripts that were read before', () => {
  it('reads a subagent transcript once more, and a main one not', async () => {
    const lines = [line('req_1', { ...FIRST, written1h: 200 }), line('req_1', { ...LAST, written1h: 200 })];
    const paths = [transcript(lines), transcript([line('req_main', LAST)], { subagent: null })];
    const { run, record, rows } = await load();
    record(lines[0]!);
    record(line('req_main', LAST));
    const { recordFileReconcileState } = await import('../skip-cache.js');
    const { readCursorPrefixHash } = await import('../cursor-prefix.js');
    for (const path of paths) {
      const { mtimeMs, size, ino } = statSync(path);
      recordFileReconcileState({ path: `claude-correction:${path}`, mtimeMs, size, verdict: 'imported', inode: ino, byteOffset: size, prefixHash: await readCursorPrefixHash(path, size) });
    }
    expect(await run()).toMatchObject({ filesRead: 1, lateUsage: 1, corrected: 0 });
    // No second correction of the 1-hour cache writes.
    expect(rows().map((row) => row.request_id)).toEqual(['req_1', 'req_main', 'req_1#late']);
    expect(await run()).toMatchObject({ filesRead: 0 });
  });
});

describe('the way back', () => {
  it('takes out what was added, changes no old line, and nothing comes again', async () => {
    const lines = [line('req_1', FIRST), line('req_1', ADVISED_LAST, [CALL])];
    transcript(lines);
    const { run, record, rows, database, issueSum, ledger, archiveText, removeLateUsage, lateUsageAdded } = await load();
    record(lines[0]!);
    const before = { database: database(), issue: issueSum(), ledger: await ledger() };
    const { addedUsd } = await run();
    expect(lateUsageAdded()).toEqual({ usd: expect.closeTo(addedUsd, 6), from: '2026-09-02T08:44:59.680Z', to: '2026-09-02T08:44:59.680Z' });
    expect(statSync(join(home, '.overdeck', 'costs', 'late-usage.jsonl')).mode & 0o777).toBe(0o600);

    const text = archiveText();
    expect(await removeLateUsage({ write: false })).toEqual({ entries: 2, usd: expect.closeTo(addedUsd, 6) });
    expect(archiveText()).toBe(text);
    expect(await removeLateUsage({ write: true })).toEqual({ entries: 2, usd: expect.closeTo(addedUsd, 6) });
    expect(archiveText().startsWith(text)).toBe(true);
    const near = (sums: Record<string, number>) => Object.fromEntries(Object.entries(sums).map(([name, sum]) => [name, expect.closeTo(sum, 6)]));
    expect(database()).toEqual(near(before.database));
    expect(issueSum()).toEqual(near(before.issue));
    // The advisor call stays a request, now with the sum 0.
    expect(await ledger()).toEqual(near({ ...before.ledger, count: before.ledger.count + 1 }));
    expect(lateUsageAdded()).toBeNull();

    expect(await removeLateUsage({ write: true })).toEqual({ entries: 0, usd: 0 });
    // Neither the same reply in another transcript, nor one that the correction had not read yet.
    const later = [line('req_2', FIRST), line('req_2', ADVISED_LAST, [CALL])];
    transcript([...lines, ...later], { subagent: 'agent-c' });
    record(later[0]!);
    const now = rows();
    expect(await run()).toMatchObject({ filesRead: 1, lateUsage: 0, advisorCalls: 0, addedUsd: 0 });
    expect(rows()).toEqual(now);
  });

  it('keeps the effort of the reply, for the late entry and for its opposite', async () => {
    const lines = [line('req_1', FIRST), line('req_1', LAST)];
    transcript(lines);
    const { run, record, rows, removeLateUsage } = await load();
    record(lines[0]!, { effort: 'high' });
    await run();
    await removeLateUsage({ write: true });
    expect(rows().map((row) => row.effort)).toEqual(['high', 'high', 'high']);
  });

  it('also takes out what a correction recorded that was running when a person took it out', async () => {
    const lines = [line('req_1', FIRST), line('req_1', LAST)];
    transcript(lines);
    const { db, run, record, database, removeLateUsage, lateUsageAdded } = await load();
    record(lines[0]!);
    const before = database();
    // The person's command writes its note while the correction records its entry.
    db.exec(`CREATE TRIGGER person AFTER INSERT ON cost_events WHEN NEW.request_id = 'req_1#late'
      BEGIN INSERT INTO app_settings (key, value, updated_at) VALUES ('late_usage_removed', 'true', ''); END`);
    expect((await run()).errors).toEqual([]);
    expect(database().output).toBe(before.output);
    expect(database().cost).toBeCloseTo(before.cost!, 6);
    expect(lateUsageAdded()).toBeNull();
    expect(await removeLateUsage({ write: false })).toEqual({ entries: 0, usd: 0 });
  });
});

describe('after a stop', () => {
  it('the next run says the whole sum on the Usage page', async () => {
    const lines = [line('req_1', FIRST), line('req_1', LAST)];
    transcript(lines);
    const { db, run, record, lateUsageAdded } = await load();
    record(lines[0]!);
    db.exec("CREATE TRIGGER stop_here BEFORE INSERT ON app_settings WHEN NEW.key = 'late_usage' BEGIN SELECT RAISE(ABORT, 'stopped'); END");
    const { addedUsd, errors } = await run();
    expect(errors).toHaveLength(1);
    expect(lateUsageAdded()).toBeNull();
    db.exec('DROP TRIGGER stop_here');
    expect(await run()).toMatchObject({ filesRead: 0, lateUsage: 0, errors: [] });
    expect(lateUsageAdded()!.usd).toBeCloseTo(addedUsd, 6);
  });

  it('a line of the list that was cut off does not spoil the next one', async () => {
    const lines = [line('req_1', FIRST), line('req_1', LAST)];
    transcript(lines);
    const { run, record, removeLateUsage } = await load();
    record(lines[0]!);
    writeFileSync(join(home, '.overdeck', 'costs', 'late-usage.jsonl'), '{"ids":["req_0#la');
    await run();
    expect(await removeLateUsage({ write: true })).toMatchObject({ entries: 1 });
  });
});
