import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { collectAcpTurnUsageCostEvents, type AcpTurnUsageCollectorOptions } from '../acp-turn-usage-collector.js';
import { collectAntigravityCostEvents } from '../antigravity-collector.js';
import { collectGrokCostEvents } from '../grok-collector.js';
import { recordFileReconcileState } from '../skip-cache.js';

const jsonl = (entries: readonly object[]): string => entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';

let home: string;
const originalHome = process.env.OVERDECK_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'acp-turn-usage-'));
  process.env.OVERDECK_HOME = home;
  const agentDir = join(home, 'agents', 'agent-pan-5587');
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, 'acp-session.jsonl'), jsonl([
    { timestamp: '2026-11-21T12:00:00.000Z', event: 'prompt_queued', sessionId: 's1', promptId: 'p1' },
    { timestamp: '2026-11-21T12:00:05.000Z', event: 'turn_completed', sessionId: 's1', promptId: 'p1',
      usage: { model: 'match/a', inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0 } },
    { timestamp: '2026-11-21T12:00:06.000Z', event: 'turn_completed', sessionId: 's1', promptId: 'p2',
      usage: { model: 'other/b', inputTokens: 99, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    { timestamp: '2026-11-21T12:00:07.000Z', event: 'turn_completed', sessionId: 's1',
      usage: { model: 'match/c', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    'not json',
  ]));
});

afterEach(() => {
  closeOverdeckDatabase();
  rmSync(home, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
});

describe('collectAcpTurnUsageCostEvents (PAN-5587 WI-18)', () => {
  it('emits events only for turn_completed usage the predicate matches, priced by the caller', async () => {
    const result = await collectAcpTurnUsageCostEvents({
      home,
      matches: (usage) => usage.model.startsWith('match/'),
      sessionType: 'test',
      requestIdPrefix: 'test',
      provider: 'custom',
      price: (usage) => usage.inputTokens / 100,
    });
    expect(result.scanned).toBe(1);
    expect(result.errors).toEqual([]);
    expect(result.events).toEqual([expect.objectContaining({
      agentId: 'agent-pan-5587',
      issueId: 'PAN-5587',
      sessionId: 's1',
      sessionType: 'test',
      provider: 'custom',
      model: 'match/a',
      input: 10,
      output: 2,
      cacheRead: 3,
      cacheWrite: 0,
      cost: 0.1,
      requestId: 'test:s1:p1',
    })]);
  });

  it('skips a matching entry without a promptId with reason no-request-id', async () => {
    const result = await collectAcpTurnUsageCostEvents({
      home,
      matches: (usage) => usage.model.startsWith('match/'),
      sessionType: 'test',
      requestIdPrefix: 'test',
      provider: 'custom',
      price: () => 0,
    });
    expect(result.skipped).toEqual([{ file: join(home, 'agents', 'agent-pan-5587', 'acp-session.jsonl'), reason: 'no-request-id' }]);
  });

  it('returns nothing when the agents directory does not exist', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'acp-turn-usage-empty-'));
    try {
      await expect(collectAcpTurnUsageCostEvents({
        home: empty, matches: () => true, sessionType: 'test', requestIdPrefix: 'test', provider: 'custom', price: () => 0,
      })).resolves.toEqual({ events: [], skipped: [], errors: [], scanned: 0, cacheSkipped: 0, verdicts: [] });
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('collectAcpTurnUsageCostEvents byte-offset cursors (PAN-6442)', () => {
  const FIXED_TIME = new Date(Date.UTC(2026, 11, 1, 12, 0, 0));
  const transcript = (agentId = 'agent-pan-5587') => join(home, 'agents', agentId, 'acp-session.jsonl');
  const options = (overrides: Partial<AcpTurnUsageCollectorOptions<'test', 'custom'>> = {}): AcpTurnUsageCollectorOptions<'test', 'custom'> => ({
    home,
    matches: (usage) => usage.model.startsWith('match/'),
    sessionType: 'test',
    requestIdPrefix: 'test',
    provider: 'custom',
    price: () => 0,
    ...overrides,
  });
  const turn = (promptId: string, model = 'match/a', extra: object = {}) => ({
    timestamp: '2026-11-21T12:01:00.000Z', event: 'turn_completed', sessionId: 's1', promptId,
    usage: { model, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, ...extra },
  });

  async function sweep(overrides: Partial<AcpTurnUsageCollectorOptions<'test', 'custom'>> = {}) {
    const result = await collectAcpTurnUsageCostEvents(options(overrides));
    for (const verdict of result.verdicts) recordFileReconcileState(verdict);
    return result;
  }

  it('skips an unchanged acp-session.jsonl on the second sweep', async () => {
    await sweep();

    const second = await sweep();

    expect(second.cacheSkipped).toBe(1);
    expect(second.events).toEqual([]);
  });

  it('tails appended turns from the cursor', async () => {
    const first = await sweep();
    expect(first.verdicts).toEqual([expect.objectContaining({
      path: `test:${transcript()}`, verdict: 'imported', byteOffset: statSync(transcript()).size,
    })]);

    appendFileSync(transcript(), jsonl([turn('p8'), turn('p9')]));
    const second = await sweep();

    expect(second.events.map((event) => event.requestId)).toEqual(['test:s1:p8', 'test:s1:p9']);
  });

  it('re-reads a replaced acp-session.jsonl with the same mtime and size from byte 0', async () => {
    utimesSync(transcript(), FIXED_TIME, FIXED_TIME);
    await sweep();

    const before = statSync(transcript());
    const replacement = `${transcript()}.new`;
    writeFileSync(replacement, readFileSync(transcript(), 'utf8').replaceAll('"promptId":"p1"', '"promptId":"q1"'));
    utimesSync(replacement, FIXED_TIME, FIXED_TIME);
    renameSync(replacement, transcript());
    const after = statSync(transcript());
    expect(after.ino).not.toBe(before.ino);
    expect([after.mtimeMs, after.size]).toEqual([before.mtimeMs, before.size]);

    const second = await sweep();

    expect(second.events.map((event) => event.requestId)).toEqual(['test:s1:q1']);
  });

  it('re-reads a same-size-rewritten acp-session.jsonl from byte 0', async () => {
    utimesSync(transcript(), FIXED_TIME, FIXED_TIME);
    await sweep();

    const before = statSync(transcript());
    writeFileSync(transcript(), readFileSync(transcript(), 'utf8').replaceAll('"promptId":"p1"', '"promptId":"q1"'));
    utimesSync(transcript(), FIXED_TIME, new Date(FIXED_TIME.getTime() + 5000));
    const after = statSync(transcript());
    expect(after.ino).toBe(before.ino);
    expect(after.size).toBe(before.size);

    const second = await sweep();

    expect(second.events.map((event) => event.requestId)).toEqual(['test:s1:q1']);
  });

  it('grok and antigravity keep independent cursors for the same file', async () => {
    writeFileSync(transcript(), jsonl([
      turn('g1', 'grok/grok-4'),
      turn('a1', 'gemini-3-pro', { source: 'antigravity' }),
    ]));

    const grok = await collectGrokCostEvents(home);
    for (const verdict of grok.verdicts) recordFileReconcileState(verdict);
    expect(grok.events.map((event) => event.requestId)).toEqual(['grok:s1:g1']);

    const antigravity = await collectAntigravityCostEvents(home);

    expect(antigravity.cacheSkipped).toBe(0);
    expect(antigravity.events.map((event) => event.requestId)).toEqual(['antigravity:s1:a1']);
    expect(antigravity.verdicts.map((verdict) => verdict.path)).toEqual([`antigravity:${transcript()}`]);
  });

  it('agentIds limits the walk to the named agent directories', async () => {
    mkdirSync(join(home, 'agents', 'agent-pan-9999'), { recursive: true });
    writeFileSync(transcript('agent-pan-9999'), jsonl([turn('other')]));

    const result = await collectAcpTurnUsageCostEvents(options({ agentIds: ['agent-pan-5587'] }));

    expect(result.scanned).toBe(1);
    expect(result.events.map((event) => event.agentId)).toEqual(['agent-pan-5587']);
    expect(result.verdicts.map((verdict) => verdict.path)).toEqual([`test:${transcript()}`]);
  });
});
