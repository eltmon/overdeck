/** Writes that go beside the recorder: each request once in both stores (PAN-7830). */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { recordCostEventsOnce, type CostEventRowSource } from '../cost-batch.js';

const event = (requestId: string | null): CostEventRowSource => ({
  ts: new Date('2026-12-20T10:00:00.000Z'), issueId: 'PAN-1', agentId: 'agent-pan-1', sessionId: 'session-1', sessionType: 'implementation',
  provider: 'anthropic', model: 'claude-opus-5-6', input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.5, requestId, sourceFile: null,
});

describe('recordCostEventsOnce', () => {
  let test: OverdeckTestDb;
  let archive: string;
  beforeEach(() => {
    test = setupOverdeckTestDb('cost-once-');
    mkdirSync(join(test.home, 'costs'), { recursive: true });
    archive = join(test.home, 'costs', 'events.jsonl');
  });
  afterEach(() => teardownOverdeckTestDb(test));

  const inArchive = () => readFileSync(archive, 'utf8').trim().split('\n').map((line) => (JSON.parse(line) as { requestId: string }).requestId).sort();
  const inDatabase = () => test.raw().prepare('SELECT request_id AS id FROM cost_events ORDER BY request_id').all<{ id: string }>().map((row) => row.id);

  it('has each request once in both stores, also when the same ones come again or twice in one call', async () => {
    const events = Array.from({ length: 450 }, (_, i) => event(`req-${String(i).padStart(3, '0')}`));
    expect(await recordCostEventsOnce(test.raw(), archive, [...events, events[0]!])).toEqual([...events.map(() => true), false]);
    expect(await recordCostEventsOnce(test.raw(), archive, events)).toEqual(events.map(() => false));
    expect(inArchive()).toEqual(events.map((one) => one.requestId));
    expect(inDatabase()).toEqual(events.map((one) => one.requestId));
  });

  it('leaves a request to the recorder that has its row but not yet its archive line', async () => {
    writeFileSync(archive, '');
    test.raw().prepare("INSERT INTO cost_events (ts, request_id, cost) VALUES (1, 'req-a', 1)").run();
    expect(await recordCostEventsOnce(test.raw(), archive, [event('req-a')])).toEqual([false]);
    expect(readFileSync(archive, 'utf8')).toBe('');
  });

  it('adds only the row after a stop between the archive and the database', async () => {
    test.raw().exec("CREATE TRIGGER stop BEFORE INSERT ON cost_events BEGIN SELECT RAISE(ABORT, 'stopped'); END");
    await expect(recordCostEventsOnce(test.raw(), archive, [event('req-a'), event('req-b')])).rejects.toThrow('stopped');
    expect(inArchive()).toEqual(['req-a', 'req-b']);
    expect(inDatabase()).toEqual([]);
    test.raw().exec('DROP TRIGGER stop');
    expect(await recordCostEventsOnce(test.raw(), archive, [event('req-a'), event('req-b')])).toEqual([true, true]);
    expect(inArchive()).toEqual(['req-a', 'req-b']);
    expect(inDatabase()).toEqual(['req-a', 'req-b']);
  });

  it('refuses an event without a request id and writes none of the others', async () => {
    writeFileSync(archive, '');
    await expect(recordCostEventsOnce(test.raw(), archive, [event('req-a'), event(null)])).rejects.toThrow('request id');
    expect(readFileSync(archive, 'utf8')).toBe('');
    expect(inDatabase()).toEqual([]);
  });
});
