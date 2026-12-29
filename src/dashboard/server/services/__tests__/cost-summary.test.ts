/**
 * PAN-6894 WI-2: buildCostSummary matches the pre-ledger route exactly
 * (tokens and entry counts exactly, cost and byModel to nine decimals),
 * reads only appended bytes on a warm ledger, and follows the ledger's odd-
 * line rules (D5).
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { home } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-6894-cost-summary-'));
  process.env.HOME = dir;
  process.env.OVERDECK_HOME = path.join(dir, '.overdeck');
  return { home: dir };
});

const litellm = vi.hoisted(() => ({ ensure: vi.fn(async () => undefined) }));
vi.mock('../../../../lib/costs/litellm-prices.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/costs/litellm-prices.js')>()),
  ensureLiteLlmPrices: litellm.ensure,
}));

import { invalidatePlanUsageConfig } from '../../../../lib/plan-usage/config.js';
import { readEventsSince } from '../../../../lib/costs/events.js';
import { usageWindowStarts } from '../../../../lib/costs/request-digest.js';
import { currentReadPricing, effectiveCost } from '../../../../lib/costs/read-pricing.js';
import { inProjectSpend } from '../project-spend.js';
import { createUsageLedger, type UsageLedgerDeps } from '../usage-ledger.js';
import { buildCostSummary, type CostSummaryDeps, type CostSummaryWindow } from '../cost-summary.js';

const FIXTURE = join(import.meta.dirname, '../../../../../tests/fixtures/usage/events.jsonl');
const NOW = Date.parse('2026-12-05T20:00:00.000Z');
const archive = join(home, '.overdeck', 'costs', 'events.jsonl');
const configPath = join(home, '.overdeck', 'config.yaml');

type Entry = {
  ts?: string;
  issueId?: string;
  agentId?: string;
  cost?: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  model?: string;
  provider?: string;
};

/** The half-hour-zone row-split events the fixture does not itself provide. */
function midnightLine(ts: string): string {
  return JSON.stringify({
    ts, type: 'cost', agentId: 'conv-research', issueId: 'UNKNOWN', sessionId: 's-mid',
    provider: 'anthropic', model: 'claude-sonnet-4-6', input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0.5,
  });
}

function writeArchive(): void {
  mkdirSync(join(home, '.overdeck', 'costs'), { recursive: true });
  const fixture = readFileSync(FIXTURE, 'utf8').trimEnd();
  const extra = [midnightLine('2026-12-05T18:10:00.000Z'), midnightLine('2026-12-05T18:50:00.000Z')].join('\n');
  writeFileSync(archive, `${fixture}\n${extra}\n`);
}

/** Repeats the pre-WI-3 route's algorithm event by event, as the thing buildCostSummary must match. */
async function referenceSummary(prefix: string | null, sessions: ReadonlySet<string>, now: number) {
  const starts = usageWindowStarts(now);
  const monthEntries = ((await readEventsSince(starts.month)) as Entry[]).filter(
    (e) => !prefix || inProjectSpend(e, prefix, sessions),
  );
  const pricing = currentReadPricing();
  const costOf = new Map<Entry, number>();
  let sawUnpriced = false;
  for (const e of monthEntries) {
    const priced = effectiveCost(e, pricing);
    if (priced.source === 'unpriced') sawUnpriced = true;
    costOf.set(e, priced.cost);
  }
  const sinceWindow = (start: string) => (e: Entry) => e.ts === undefined || e.ts >= start;
  const windowOf = (entries: Entry[]): CostSummaryWindow => ({
    totalCost: entries.reduce((sum, e) => sum + (costOf.get(e) ?? 0), 0),
    totalTokens: entries.reduce((sum, e) => sum + ((e.input || 0) + (e.output || 0) + (e.cacheRead || 0) + (e.cacheWrite || 0)), 0),
    entryCount: entries.length,
    byModel: entries.reduce<Record<string, number>>((acc, e) => {
      if (e.model) acc[e.model] = (acc[e.model] || 0) + (costOf.get(e) ?? 0);
      return acc;
    }, {}),
  });
  const weekEntries = monthEntries.filter(sinceWindow(starts.week));
  const todayEntries = weekEntries.filter(sinceWindow(starts.today));
  return { sawUnpriced, today: windowOf(todayEntries), week: windowOf(weekEntries), month: windowOf(monthEntries) };
}

const DOUBLE_COUNTED = { usd: 12.5, from: '2026-11-02T09:00:00.000Z', to: '2026-12-01T09:00:00.000Z' };
const LATE_USAGE = { usd: 7.5, from: '2026-08-17T09:00:00.000Z', to: '2026-11-15T09:00:00.000Z' };

function depsFor(sessions: ReadonlySet<string> = new Set()): CostSummaryDeps {
  const ledger = createUsageLedger({ file: archive, now: () => NOW });
  return { ledger: () => ledger, now: () => NOW, sessions: async () => sessions, madeUpSince: () => '2026-12-20T09:00:00.000Z', doubleCounted: () => DOUBLE_COUNTED, lateUsage: () => LATE_USAGE };
}

function expectWindowCloseToReference(actual: CostSummaryWindow, expected: CostSummaryWindow): void {
  expect(actual.totalTokens).toBe(expected.totalTokens);
  expect(actual.entryCount).toBe(expected.entryCount);
  expect(actual.totalCost).toBeCloseTo(expected.totalCost, 9);
  const models = new Set([...Object.keys(actual.byModel), ...Object.keys(expected.byModel)]);
  for (const model of models) expect(actual.byModel[model] ?? 0).toBeCloseTo(expected.byModel[model] ?? 0, 9);
}

beforeEach(() => {
  writeArchive();
  rmSync(configPath, { force: true });
  invalidatePlanUsageConfig();
  litellm.ensure.mockClear();
});

afterEach(() => {
  invalidatePlanUsageConfig();
  if (process.env.TZ) delete process.env.TZ;
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('equals the event-by-event totals', () => {
  const scopes: Array<{ prefix: string | null; sessions: ReadonlySet<string> }> = [
    { prefix: null, sessions: new Set() },
    { prefix: 'PAN', sessions: new Set(['conv-research']) },
    { prefix: 'ZZZ', sessions: new Set() },
  ];
  const timeZones = ['America/New_York', 'Asia/Kolkata'];

  for (const tz of timeZones) {
    for (const scope of scopes) {
      it(`matches the reference for ${scope.prefix ?? 'unscoped'} in ${tz}`, async () => {
        process.env.TZ = tz;
        const reference = await referenceSummary(scope.prefix, scope.sessions, NOW);
        const result = await buildCostSummary(scope.prefix, depsFor(scope.sessions));

        expectWindowCloseToReference(result.today, reference.today);
        expectWindowCloseToReference(result.week, reference.week);
        expectWindowCloseToReference(result.month, reference.month);
        expect(result.madeUpSince).toBe('2026-12-20T09:00:00.000Z');
        expect(result.doubleCounted).toEqual(DOUBLE_COUNTED);
        expect(result.lateUsage).toEqual(LATE_USAGE);

        if (scope.prefix === 'ZZZ') {
          expect(result.today).toEqual({ totalCost: 0, totalTokens: 0, entryCount: 0, byModel: {} });
          expect(result.week).toEqual({ totalCost: 0, totalTokens: 0, entryCount: 0, byModel: {} });
          expect(result.month).toEqual({ totalCost: 0, totalTokens: 0, entryCount: 0, byModel: {} });
        } else if (tz === 'Asia/Kolkata') {
          // So the test cannot pass on empty windows.
          expect(result.today.entryCount).toBe(2);
        } else {
          expect(result.today.entryCount).toBeGreaterThan(2);
        }
      });
    }
  }
});

describe('applies price overrides at read time', () => {
  it('reprices claude-sonnet-4-6 and still matches the reference', async () => {
    const before = await buildCostSummary(null, depsFor());

    mkdirSync(join(home, '.overdeck'), { recursive: true });
    writeFileSync(configPath, 'usage:\n  model_prices:\n    claude-sonnet-4-6: { input: 6, output: 15 }\n');
    invalidatePlanUsageConfig();

    const reference = await referenceSummary(null, new Set(), NOW);
    const after = await buildCostSummary(null, depsFor());

    expectWindowCloseToReference(after.month, reference.month);
    expect(after.month.totalCost).not.toBeCloseTo(before.month.totalCost, 6);
  });
});

describe('includes an event appended after the last answer and reads only the new bytes', () => {
  it('reads only the appended bytes on the next warm answer', async () => {
    /** Wraps fs.open to record every open and every read position, as in usage-ledger.test.ts. */
    function spyingDeps(file: string): { deps: UsageLedgerDeps; opens: number; positions: number[] } {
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

    const dir = mkdtempSync(join(tmpdir(), 'pan-6894-cost-summary-append-'));
    const file = join(dir, 'events.jsonl');
    try {
      writeFileSync(file, `${midnightLine('2026-12-05T10:00:00.000Z')}\n`);
      const spy = spyingDeps(file);
      const ledger = createUsageLedger(spy.deps);
      const deps: CostSummaryDeps = { ledger: () => ledger, now: () => NOW, sessions: async () => new Set(), madeUpSince: () => null, doubleCounted: () => DOUBLE_COUNTED, lateUsage: () => LATE_USAGE };

      const first = await buildCostSummary(null, deps);
      expect(spy.positions).toEqual([0]);

      const sizeBefore = statSync(file).size;
      appendFileSync(file, `${midnightLine('2026-12-05T10:05:00.000Z')}\n`);
      const second = await buildCostSummary(null, deps);
      expect(spy.positions).toEqual([0, sizeBefore]);
      expect(second.month.entryCount).toBe(first.month.entryCount + 1);
      expect(second.week.entryCount).toBe(first.week.entryCount + 1);
      expect(second.today.entryCount).toBe(first.today.entryCount + 1);

      await buildCostSummary(null, deps);
      expect(spy.opens).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('counts odd lines by the ledger\'s rule (D5)', () => {
  it('follows the no-model, bad-ts and partial-line rules', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pan-6894-cost-summary-odd-'));
    const file = join(dir, 'events.jsonl');
    try {
      const noModel = JSON.stringify({
        ts: new Date(NOW).toISOString(), type: 'cost', agentId: 'agent-odd', issueId: 'ODD-1', sessionId: 's-odd',
        provider: 'anthropic', input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 1.5,
      });
      const badTs = JSON.stringify({
        ts: 'garbage', type: 'cost', agentId: 'agent-odd2', issueId: 'ODD-2', sessionId: 's-odd2',
        provider: 'anthropic', model: 'claude-sonnet-4-6', input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 2,
      });
      const noNewline = JSON.stringify({
        ts: new Date(NOW).toISOString(), type: 'cost', agentId: 'agent-odd3', issueId: 'ODD-3', sessionId: 's-odd3',
        provider: 'anthropic', model: 'claude-sonnet-4-6', input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 3,
      });
      writeFileSync(file, `${noModel}\n${badTs}\n${noNewline}`);

      const ledger = createUsageLedger({ file, now: () => NOW });
      const deps: CostSummaryDeps = { ledger: () => ledger, now: () => NOW, sessions: async () => new Set(), madeUpSince: () => null, doubleCounted: () => DOUBLE_COUNTED, lateUsage: () => LATE_USAGE };

      const before = await buildCostSummary(null, deps);
      expect(before.month.byModel['unknown']).toBeCloseTo(1.5, 9);
      expect(before.month.entryCount).toBe(2);
      // The ts: 'garbage' line lands in hour -1, which every window includes.
      expect(before.today.entryCount).toBe(2);
      expect(before.week.entryCount).toBe(2);

      appendFileSync(file, '\n');
      const after = await buildCostSummary(null, deps);
      expect(after.month.entryCount).toBe(3);
      expect(after.month.byModel['claude-sonnet-4-6']).toBeCloseTo(2 + 3, 9);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
