import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const originalHome = process.env.HOME;
const originalOverdeckHome = process.env.OVERDECK_HOME;
const originalCodexHome = process.env.CODEX_HOME;

function makeFixtureHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'pan-cost-backfill-'));
  const overdeckHome = join(home, '.overdeck');
  const costsDir = join(overdeckHome, 'costs');
  mkdirSync(join(costsDir, 'state'), { recursive: true });
  writeFileSync(join(costsDir, 'events.jsonl'), '{"existing":true}\n');
  writeFileSync(join(costsDir, 'state', 'session.offset'), '42');

  const projectDir = join(home, '.claude', 'projects', '-home-eltmon-Projects-overdeck-workspaces-feature-pan-2389');
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    join(projectDir, '11111111-1111-4111-8111-111111111111.jsonl'),
    JSON.stringify({
      type: 'assistant',
      requestId: 'req-pan-2389-backfill-1',
      timestamp: '2026-06-17T12:34:56Z',
      message: {
        model: 'claude-sonnet-4-6',
        usage: {
          input_tokens: 1000,
          output_tokens: 500,
          cache_read_input_tokens: 200,
          cache_creation_input_tokens: 100,
        },
      },
    }) + '\n',
  );
  return home;
}

function snapshotLegacyCostFiles(home: string): Record<string, string> {
  const costsDir = join(home, '.overdeck', 'costs');
  const stateDir = join(costsDir, 'state');
  const snapshot: Record<string, string> = {
    'events.jsonl': readFileSync(join(costsDir, 'events.jsonl'), 'utf8'),
  };
  for (const name of readdirSync(stateDir).sort()) {
    snapshot[`state/${name}`] = readFileSync(join(stateDir, name), 'utf8');
  }
  return snapshot;
}

async function loadBackfill(home: string) {
  vi.resetModules();
  process.env.HOME = home;
  process.env.OVERDECK_HOME = join(home, '.overdeck');
  process.env.CODEX_HOME = join(home, '.codex');
  const infra = await import('../../../lib/overdeck/infra.js');
  const cost = await import('../cost.js');
  infra.getOverdeckDatabase();
  return { ...cost, closeOverdeckDatabase: infra.closeOverdeckDatabase };
}

describe('pan cost backfill', () => {
  afterEach(() => {
    process.env.HOME = originalHome;
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    vi.restoreAllMocks();
  });

  it('dry-run reports would-import counts without touching legacy cost files', async () => {
    const home = makeFixtureHome();
    const before = snapshotLegacyCostFiles(home);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const { runCostBackfill, closeOverdeckDatabase } = await loadBackfill(home);
      const summaries = await runCostBackfill();
      closeOverdeckDatabase();

      expect(summaries[0]).toMatchObject({
        source: 'claude',
        sessionsScanned: 1,
        eventsImported: 1,
        duplicatesSkipped: 0,
        errors: 0,
        earliestEventTs: '2026-06-17T12:34:56.000Z',
        latestEventTs: '2026-06-17T12:34:56.000Z',
      });
      expect(log.mock.calls.flat().join('\n')).toContain('Would import');
      expect(snapshotLegacyCostFiles(home)).toEqual(before);
      expect(existsSync(join(home, '.overdeck', 'costs', 'state', 'session.offset'))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('--write imports a synthetic Claude event once and cache-skips it on rerun', async () => {
    const home = makeFixtureHome();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const { runCostBackfill, closeOverdeckDatabase } = await loadBackfill(home);
      const infra = await import('../../../lib/overdeck/infra.js');
      const first = await runCostBackfill({ write: true });
      const second = await runCostBackfill({ write: true });
      const rows = infra.getOverdeckDatabase()
        .prepare('SELECT request_id, issue_id, model FROM cost_events ORDER BY id')
        .all() as Array<{ request_id: string; issue_id: string; model: string }>;
      closeOverdeckDatabase();

      expect(first[0]).toMatchObject({
        source: 'claude',
        eventsImported: 1,
        duplicatesSkipped: 0,
      });
      expect(second[0]).toMatchObject({
        source: 'claude',
        eventsImported: 0,
        duplicatesSkipped: 0,
        cacheSkipped: 1,
      });
      expect(rows).toEqual([
        {
          request_id: 'req-pan-2389-backfill-1',
          issue_id: 'PAN-2389',
          model: 'claude-sonnet-4-6',
        },
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // PAN-6109: --write counts first, prints the expected write time, then writes paced batches.
  function logLines(log: { mock: { calls: unknown[][] } }): string[] {
    return log.mock.calls.map((call) => call.map(String).join(' '));
  }

  function countRequestRows(infra: { getOverdeckDatabase: () => { prepare: (sql: string) => { get: (...a: unknown[]) => unknown } } }): number {
    const row = infra.getOverdeckDatabase()
      .prepare('SELECT COUNT(*) AS n FROM cost_events WHERE request_id = ?')
      .get('req-pan-2389-backfill-1') as { n: number };
    return Number(row.n);
  }

  it('--write prints the new-event count and expected write time before the first row is written', async () => {
    const home = makeFixtureHome();
    try {
      const { runCostBackfill, closeOverdeckDatabase } = await loadBackfill(home);
      const infra = await import('../../../lib/overdeck/infra.js');
      let rowsWhenAnnounced: number | null = null;
      const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        if (rowsWhenAnnounced === null && String(args[0]).startsWith('Writing 1 new cost events')) {
          rowsWhenAnnounced = countRequestRows(infra);
        }
      });

      await runCostBackfill({ write: true });
      const rows = countRequestRows(infra);
      closeOverdeckDatabase();

      expect(rowsWhenAnnounced).toBe(0);
      expect(logLines(log).some((line) => line.startsWith('Expected time: about '))).toBe(true);
      expect(rows).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('--write rerun prints that there is nothing new and keeps one row', async () => {
    const home = makeFixtureHome();
    try {
      const { runCostBackfill, closeOverdeckDatabase } = await loadBackfill(home);
      const infra = await import('../../../lib/overdeck/infra.js');
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      await runCostBackfill({ write: true });
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

      await runCostBackfill({ write: true });
      const rows = countRequestRows(infra);
      closeOverdeckDatabase();

      expect(logLines(log)).toContain('No new cost events to write.');
      expect(rows).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('--write announces and inserts a request id repeated across two transcripts once', async () => {
    const home = makeFixtureHome();
    const projectDir = join(home, '.claude', 'projects', '-home-eltmon-Projects-overdeck-workspaces-feature-pan-2389');
    writeFileSync(
      join(projectDir, '33333333-3333-4333-8333-333333333333.jsonl'),
      JSON.stringify({
        type: 'assistant',
        requestId: 'req-pan-2389-backfill-1',
        timestamp: '2026-06-17T12:34:56Z',
        message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 1000, output_tokens: 500 } },
      }) + '\n',
    );
    try {
      const { runCostBackfill, closeOverdeckDatabase } = await loadBackfill(home);
      const infra = await import('../../../lib/overdeck/infra.js');
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

      await runCostBackfill({ write: true });
      const rows = countRequestRows(infra);
      closeOverdeckDatabase();

      expect(logLines(log).some((line) => line.startsWith('Writing 1 new cost events'))).toBe(true);
      expect(rows).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('--write reports the actual count when a counted event is inserted between the passes', async () => {
    const home = makeFixtureHome();
    try {
      const { runCostBackfill, closeOverdeckDatabase } = await loadBackfill(home);
      const infra = await import('../../../lib/overdeck/infra.js');
      const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        if (String(args[0]).startsWith('Expected time: about ')) {
          infra.getOverdeckDatabase()
            .prepare('INSERT INTO cost_events (ts, request_id) VALUES (?, ?)')
            .run(Date.now(), 'req-pan-2389-backfill-1');
        }
      });

      await runCostBackfill({ write: true });
      const rows = countRequestRows(infra);
      closeOverdeckDatabase();

      const finished = logLines(log).find((line) => line.startsWith('[claude] finished:'));
      expect(finished).toMatch(/^\[claude\] finished: 0 new events written in \d+ s \(estimated 1\)$/);
      expect(rows).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // PAN-7899: what the new entries cost, and a choice of sessions.
  /** Adds a second session to the fixture: a reply of a model without a price. */
  function addUnpricedSession(home: string): void {
    const projectDir = join(home, '.claude', 'projects', '-home-u-proj');
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, '22222222-2222-4222-8222-222222222222.jsonl'), JSON.stringify({
      type: 'assistant', timestamp: '2026-06-18T12:00:00Z',
      message: { id: 'msg_free', model: 'nobody-prices-this', usage: { input_tokens: 10, output_tokens: 5 } },
    }) + '\n');
  }

  it('shows the cost and the models without a price, the same in the dry run and with --write', async () => {
    const home = makeFixtureHome();
    addUnpricedSession(home);
    try {
      const { runCostBackfill, closeOverdeckDatabase } = await loadBackfill(home);
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const shown = () => logLines(log).filter((line) => /^ {2}(Cost|Without a price):/.test(line)).slice(0, 2);

      const [dry] = await runCostBackfill();
      const dryLines = shown();
      log.mockClear();
      const [written] = await runCostBackfill({ write: true });
      closeOverdeckDatabase();

      // 1,000 input, 500 output, 200 cache read and 100 cache write tokens of Sonnet 4.6.
      expect(dry).toMatchObject({ eventsImported: 2, usd: expect.closeTo(0.010935, 6), unpriced: { 'nobody-prices-this': 1 } });
      expect(written).toMatchObject({ eventsImported: 2, usd: dry!.usd, unpriced: dry!.unpriced });
      expect(dryLines).toEqual([expect.stringContaining('$0.01'), expect.stringContaining('1 (nobody-prices-this: 1)')]);
      expect(shown()).toEqual(dryLines);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('--session reads only the chosen session, and no other source', async () => {
    const home = makeFixtureHome();
    addUnpricedSession(home);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const { runCostBackfill, closeOverdeckDatabase } = await loadBackfill(home);
      const infra = await import('../../../lib/overdeck/infra.js');
      const summaries = await runCostBackfill({ write: true, sessions: ['22222222-2222-4222-8222-222222222222'] });
      const rows = infra.getOverdeckDatabase().prepare('SELECT request_id FROM cost_events').all();
      closeOverdeckDatabase();

      expect(summaries.map((summary) => summary.source)).toEqual(['claude']);
      expect(rows).toEqual([{ request_id: 'msg_free' }]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('--session names an id without a transcript, ends with exit code 1 and writes nothing', async () => {
    const home = makeFixtureHome();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    try {
      const { createCostCommand, closeOverdeckDatabase } = await loadBackfill(home);
      const infra = await import('../../../lib/overdeck/infra.js');
      const missing = '99999999-9999-4999-8999-999999999999';

      await expect(createCostCommand().parseAsync(['backfill', '--write', '--session', '11111111-1111-4111-8111-111111111111', missing], { from: 'user' }))
        .rejects.toThrow('exit 1');
      expect(error.mock.calls.flat().join(' ')).toContain(missing);
      expect(countRequestRows(infra)).toBe(0);
      closeOverdeckDatabase();
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('formats a progress line with percentage, elapsed and time left', async () => {
    const { formatBackfillProgress } = await import('../cost.js');
    expect(formatBackfillProgress('claude', { inserted: 50, duplicates: 120, transactions: 1, elapsedMs: 10_000 }, 200))
      .toBe('[claude] 50 / 200 new events written (25.0%) · 120 already recorded · 10 s elapsed · about 30 s left');
  });

  it('formats the pre-write estimate from the dry-pass time plus write time (PAN-6201)', async () => {
    const { formatBackfillEstimate } = await import('../cost.js');
    expect(formatBackfillEstimate(23 * 60_000, 150_000))
      .toBe('Expected time: about 1,530 s (1,380 s for the dry pass, which the write pass repeats, plus about 150 s of database writes).');
  });
});
