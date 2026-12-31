/** PAN-8204 WI-3: from the usage in a transcript to the tokens and cost of a directory entry. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import type { DirectoryEntry } from '@overdeck/contracts';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { home } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-cost-home-'));
  process.env.OVERDECK_HOME = dir;
  return { home: dir };
});

import { withGatewayUsage } from '../../../dashboard/server/services/agent-directory-gateway-usage.js';
import { clearConfigCache } from '../../config-yaml/load.js';
import type { GatewayConfig } from '../../config-yaml/gateways.js';
import { collectOhmypiCostEvents } from '../../costs/ohmypi-collector.js';
import { extractPiCostEvents, recordOverdeckCostEvents } from '../../costs/reconciler.js';
import { recordFileReconcileStates } from '../../costs/skip-cache.js';
import { parseOhmypiSessionContent } from '../../cost-parsers/ohmypi-parser.js';
import { CostDoorLive, CostWriter } from '../../overdeck/cost.js';
import { readGatewayUsage } from '../../overdeck/gateway-usage.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../overdeck/infra.js';
import { gatewayCharge, type GatewayCallUsage } from '../gateway-cost.js';

const MODEL = 'vendor/nested/model';
const usage = (fields: Partial<GatewayCallUsage> = {}): GatewayCallUsage => ({ input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0, cost: { total: 0, totalFromProvider: false }, ...fields });
const gateways = (prices: { inputPricePer1M?: number; outputPricePer1M?: number } = {}) => () => new Map<string, GatewayConfig>([
  ['acme', { name: 'acme', baseUrl: 'https://gateway.example.com/v1', keyRef: 'GATEWAY_ACME_KEY', headers: {}, models: [{ id: MODEL, ...prices }] }],
]);

/** A pi transcript: a session line, then one reply for each usage. */
function transcript(session: string, replies: ReadonlyArray<{ usage: object; stopReason?: string; provider?: string }>): string {
  const lines: object[] = [{ type: 'session', version: 3, id: session, timestamp: '2026-12-30T10:00:00.000Z', cwd: '/w' }];
  replies.forEach((reply, index) => lines.push({
    type: 'message', id: `m${index}`, parentId: index === 0 ? null : `m${index - 1}`, timestamp: `2026-12-30T10:00:0${index}.000Z`,
    // A server that gives every answer the same id.
    message: { role: 'assistant', provider: reply.provider ?? 'custom-acme', model: MODEL, responseId: 'same', stopReason: reply.stopReason ?? 'stop', usage: reply.usage },
  }));
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}
const call = (input: number, output: number, cost: object = { total: 0, totalFromProvider: false }) => ({ usage: { input, output, cacheRead: 0, cacheWrite: 0, cost } });

function writeTranscript(agentId: string, content: string): void {
  const file = join(home, 'agents', agentId, 'sessions', 's.jsonl');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}
const reconcile = (agentId: string) => Effect.runPromise(CostWriter.use((writer) => writer.reconcile({ source: 'ohmypi', agentIds: [agentId] })).pipe(Effect.provide(CostDoorLive)));

function configure(models: string): void {
  writeFileSync(join(home, 'config.yaml'), `models:\n  providers:\n    custom:\n      acme:\n        baseUrl: https://gateway.example.com/v1\n        models:\n${models}`);
  clearConfigCache();
}
const PRICED = `          - id: ${MODEL}\n            inputPricePer1M: 2\n            outputPricePer1M: 10\n`;

beforeEach(() => configure(PRICED));
afterAll(() => closeOverdeckDatabase());

describe('the charge of one call', () => {
  it('prefers the amount that the provider billed, a billed zero included', () => {
    expect(gatewayCharge('custom-acme', MODEL, usage({ cost: { total: 0.25, totalFromProvider: true } }), gateways({ inputPricePer1M: 2, outputPricePer1M: 10 })))
      .toEqual({ model: `custom:acme/${MODEL}`, cost: 0.25, basis: 'reported' });
    expect(gatewayCharge('custom-acme', MODEL, usage({ cost: { total: 0, totalFromProvider: true } }), gateways({ inputPricePer1M: 2, outputPricePer1M: 10 })))
      .toMatchObject({ cost: 0, basis: 'reported' });
  });

  it('estimates from the configured prices, with cached tokens as input and 0 as a price', () => {
    expect(gatewayCharge('custom-acme', MODEL, usage({ cacheRead: 500_000 }), gateways({ inputPricePer1M: 2, outputPricePer1M: 10 }))).toMatchObject({ cost: 4, basis: 'estimated' });
    expect(gatewayCharge('custom-acme', MODEL, usage(), gateways({ inputPricePer1M: 0, outputPricePer1M: 0 }))).toMatchObject({ cost: 0, basis: 'estimated' });
  });

  it('is unknown without a needed price, without usage, and for a gateway that was removed', () => {
    expect(gatewayCharge('custom-acme', MODEL, usage(), gateways({ inputPricePer1M: 2 }))).toMatchObject({ cost: 0, basis: 'unknown' });
    expect(gatewayCharge('custom-acme', MODEL, usage({ output: 0 }), gateways({ inputPricePer1M: 2 }))).toMatchObject({ cost: 2, basis: 'estimated' });
    expect(gatewayCharge('custom-acme', MODEL, usage({ input: 0, output: 0 }), gateways({ inputPricePer1M: 2, outputPricePer1M: 10 }))).toMatchObject({ basis: 'unknown' });
    expect(gatewayCharge('custom-gone', MODEL, usage(), gateways({ inputPricePer1M: 2, outputPricePer1M: 10 }))).toMatchObject({ basis: 'unknown' });
  });

  it('leaves out a failed call without usage, and every other provider', () => {
    expect(gatewayCharge('custom-acme', MODEL, usage({ input: 0, output: 0, failed: true }), gateways())).toBe('skip');
    expect(gatewayCharge('openrouter', MODEL, usage())).toBeNull();
    expect(gatewayCharge(null, MODEL, usage())).toBeNull();
  });
});

describe('both transcript readers', () => {
  const content = transcript('s1', [call(1000, 100), { ...call(0, 0), stopReason: 'error' }, call(1000, 100)]);

  it('keep the gateway in the model id and price by its rates, not by a familiar model name', () => {
    const familiar = content.replaceAll(MODEL, 'openai/gpt-5.5');
    configure('          - id: openai/gpt-5.5\n');
    const parsed = parseOhmypiSessionContent(familiar);
    expect(parsed.usageEvents).toMatchObject([
      { provider: 'custom-acme', model: 'custom:acme/openai/gpt-5.5', cost: 0, costBasis: 'unknown' },
      { provider: 'custom-acme', model: 'custom:acme/openai/gpt-5.5', cost: 0, costBasis: 'unknown' },
    ]);
  });

  it('give every reply its own request id, also when the server repeats its response id', () => {
    const events = extractPiCostEvents(content, 'agent-pan-1', 'PAN-1', 'implementation', 's1');
    expect(events.map((event) => [event.requestId, event.costBasis, event.model])).toEqual([
      ['s1#m0', 'estimated', `custom:acme/${MODEL}`], ['s1#m2', 'estimated', `custom:acme/${MODEL}`],
    ]);
    expect(events[0]!.cost).toBeCloseTo(0.003, 10);
  });

  it('leave a transcript of another provider as it was', () => {
    const [event] = parseOhmypiSessionContent(transcript('s2', [{ ...call(10, 5, { total: 0.5 }), provider: 'openrouter' }])).usageEvents!;
    expect(event).toMatchObject({ model: MODEL, cost: 0.5 });
    expect(event).not.toHaveProperty('costBasis');
  });
});

describe('the cost ledger', () => {
  it('counts a run once, however often its transcript is read', async () => {
    writeTranscript('worker-once', transcript('once', [call(1000, 100)]));
    await reconcile('worker-once');
    writeTranscript('worker-once', transcript('once', [call(1000, 100), call(2000, 200)]));
    await reconcile('worker-once');
    await reconcile('worker-once');
    const total = readGatewayUsage(['worker-once']).get('worker-once')!;
    expect(total).toMatchObject({ tokens: { input: 3000, output: 300 }, basis: 'estimated' });
    expect(total.costUsd).toBeCloseTo(0.009, 10);
  });

  it('keeps a recorded zero, and one unknown call makes the total unknown', async () => {
    writeTranscript('worker-free', transcript('free', [call(1000, 100, { total: 0, totalFromProvider: true })]));
    await reconcile('worker-free');
    configure(`          - id: ${MODEL}\n`);
    writeTranscript('worker-mixed', transcript('mixed', [call(1000, 100, { total: 0.5, totalFromProvider: true }), call(1000, 100)]));
    await reconcile('worker-mixed');
    writeTranscript('worker-blank', transcript('blank', [call(0, 0)]));
    await reconcile('worker-blank');
    const totals = readGatewayUsage(['worker-free', 'worker-mixed', 'worker-blank', 'worker-absent']);
    expect(totals.get('worker-free')).toEqual({ tokens: { input: 1000, output: 100 }, costUsd: 0, basis: 'reported' });
    expect(totals.get('worker-mixed')).toEqual({ tokens: { input: 2000, output: 200 }, costUsd: null, basis: 'unknown' });
    expect(totals.get('worker-blank')).toEqual({ tokens: null, costUsd: null, basis: 'unknown' });
    expect(totals.has('worker-absent')).toBe(false);
  });
});

describe('the sweep of the dashboard (PAN-8267)', () => {
  /** What the dashboard does with the answer of the worker. */
  const sweep = async (agentId: string) => {
    const collected = await collectOhmypiCostEvents({ agentIds: [agentId] });
    const { inserted } = await recordOverdeckCostEvents(collected.events);
    recordFileReconcileStates(collected.verdicts);
    return { ...collected, inserted };
  };
  const rows = (agentId: string) => getOverdeckDatabase()
    .prepare('SELECT * FROM cost_events WHERE agent_id = ? ORDER BY request_id').all(agentId) as Array<Record<string, unknown>>;

  it('gives a conversation its tokens and cost, once', async () => {
    writeTranscript('conv-a', transcript('sweep-a', [call(1000, 100), call(1000, 100)]));
    expect(await sweep('conv-a')).toMatchObject({ inserted: 2, stats: { scanned: 1, cacheSkipped: 0 }, errors: [] });
    const [entry] = withGatewayUsage([{
      id: 'conv:a', kind: 'conversation', runtimeId: 'conv-a', label: 'a', location: 'local', projectKey: 'p', issueId: null, issueTitle: null, parentId: null, role: null,
      harness: 'pi', model: `custom:acme/${MODEL}`, state: 'idle', startedAt: null, lastActivityAt: null, costUsd: null, source: 'overdeck', transcript: null,
    } as DirectoryEntry]);
    expect(entry).toMatchObject({ gatewayUsage: { tokens: { input: 2000, output: 200 }, basis: 'estimated' } });
    expect(entry!.costUsd).toBeCloseTo(0.006, 10);

    expect(await sweep('conv-a')).toMatchObject({ inserted: 0, events: [], stats: { scanned: 1, cacheSkipped: 1 } });
    expect((await reconcile('conv-a')).imported).toBe(0);
    // A longer transcript is read again by the other reader, which adds only the new reply.
    writeTranscript('conv-a', transcript('sweep-a', [call(1000, 100), call(1000, 100), call(1000, 100)]));
    expect((await reconcile('conv-a')).imported).toBe(1);
    expect(rows('conv-a')).toHaveLength(3);
  });

  it('writes the same rows as the reconcile of Cloister', async () => {
    // One reply that is billed, one that is estimated, and one of another provider without a price.
    const content = transcript('same', [call(1000, 100, { total: 0.5, totalFromProvider: true }), call(1000, 100), { ...call(10, 5), provider: 'openrouter' }]);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeTranscript('conv-same', content);
    await reconcile('conv-same');
    const written = rows('conv-same');
    expect(written.map((row) => [row.request_id, row.cost_basis])).toEqual([['ohmypi:same:m0', 'reported'], ['ohmypi:same:m1', 'estimated'], ['ohmypi:same:m2', null]]);
    getOverdeckDatabase().prepare('DELETE FROM cost_events WHERE agent_id = ?').run('conv-same');
    getOverdeckDatabase().prepare('DELETE FROM cost_reconcile_file_state').run();
    await sweep('conv-same');
    const withoutId = (all: Array<Record<string, unknown>>) => all.map(({ id: _id, ...row }) => row);
    expect(withoutId(rows('conv-same'))).toEqual(withoutId(written));
  });

  it('sends whole batches, and reads every agent folder when it has no list', async () => {
    writeTranscript('conv-b1', transcript('b1', [call(1, 1), call(1, 1), call(1, 1)]));
    writeTranscript('conv-b2', transcript('b2', [call(1, 1)]));
    const batches: Array<[number, number]> = [];
    const { stats } = await collectOhmypiCostEvents({ maxEvents: 2, onBatch: async ({ events, verdicts }) => { batches.push([events.length, verdicts.length]); } });
    expect(stats.scanned).toBeGreaterThanOrEqual(2);
    expect(batches.every(([events]) => events <= 2)).toBe(true);
    expect(batches.reduce((sum, [events]) => sum + events, 0)).toBeGreaterThanOrEqual(4);
  });

  it('keeps no verdict of a transcript that it cannot read', async () => {
    writeTranscript('conv-bad', 'not a session\n');
    expect(await collectOhmypiCostEvents({ agentIds: ['conv-bad'] })).toMatchObject({ events: [], verdicts: [], skipped: [{ reason: expect.any(String) }] });
  });
});

describe('a directory entry', () => {
  const entry = (fields: Partial<DirectoryEntry>): DirectoryEntry => ({
    id: 'worker-1', kind: 'agent', label: 'worker', location: 'local', projectKey: 'p', issueId: null, issueTitle: null, parentId: null, role: 'worker',
    harness: 'pi', model: `custom:acme/${MODEL}`, state: 'idle', startedAt: null, lastActivityAt: null, costUsd: null, source: 'overdeck', transcript: null, ...fields,
  });

  it('gets the ledger total of its agent, or of its conversation session, under its own model id', () => {
    const read = vi.fn(() => new Map([
      ['worker-1', { tokens: { input: 5, output: 6 }, costUsd: 0, basis: 'reported' as const }],
      ['conv-a', { tokens: { input: 1, output: 2 }, costUsd: 0.1, basis: 'estimated' as const }],
    ]));
    const entries = withGatewayUsage([
      entry({}),
      entry({ id: 'conv:a', kind: 'conversation', runtimeId: 'conv-a', costUsd: 0 }),
      entry({ id: 'worker-2' }),
      entry({ id: 'other', model: 'claude-opus-5-6', costUsd: 1.5 }),
    ], read);
    expect(read).toHaveBeenCalledWith(['worker-1', 'conv-a', 'worker-2']);
    expect(entries.map((one) => [one.model, one.costUsd, one.gatewayUsage?.basis])).toEqual([
      [`custom:acme/${MODEL}`, 0, 'reported'], [`custom:acme/${MODEL}`, 0.1, 'estimated'], [`custom:acme/${MODEL}`, null, 'unknown'], ['claude-opus-5-6', 1.5, undefined],
    ]);
  });

  it('is unknown, and the directory still answers, when the ledger cannot be read', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(withGatewayUsage([entry({})], () => { throw new Error('locked'); })[0]).toMatchObject({ costUsd: null, gatewayUsage: { tokens: null, basis: 'unknown' } });
  });
});
