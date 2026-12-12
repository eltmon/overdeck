/**
 * Collector-recorded cost events carry a fixed accountKey (PAN-6056 WI-5):
 * collectors run later, without the session's env, so they cannot use
 * accountKeyFromEnv.
 */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { extractCostEvents, extractPiCostEvents } from '../reconciler.js';
import { collectAcpTurnUsageCostEvents } from '../acp-turn-usage-collector.js';
import { collectAntigravityCostEvents } from '../antigravity-collector.js';
import { collectPrimeAgentCostEvents } from '../prime-agent-collector.js';

const PRIME_FIXTURE = join(import.meta.dirname, '../../../../tests/fixtures/prime-agent/session.jsonl');
const jsonl = (entries: readonly object[]): string => entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';

describe('Claude reconciler', () => {
  it('stamps every event unknown', () => {
    const content = jsonl([
      { type: 'assistant', requestId: 'r1', timestamp: '2026-12-05T10:00:00Z', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 10, output_tokens: 5 } } },
      { type: 'assistant', requestId: 'r2', timestamp: '2026-12-05T10:01:00Z', message: { model: 'gpt-5.5', usage: { input_tokens: 10, output_tokens: 5 } } },
    ]);
    const events = extractCostEvents(content, 'agent-pan-1', 'PAN-1', 'work', 'sess-1');
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.accountKey)).toEqual(['unknown', 'unknown']);
  });
});

describe('Pi reconciler', () => {
  function piMessage(provider: string, model: string, id: string): object {
    return {
      type: 'message',
      id,
      timestamp: '2026-12-05T10:00:00.000Z',
      message: {
        role: 'assistant',
        provider,
        model,
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
        responseId: `resp-${id}`,
      },
    };
  }

  it('stamps codex:native for the openai-codex provider and unknown for any other', () => {
    const content = jsonl([piMessage('openai-codex', 'gpt-5.5', 'a'), piMessage('zai', 'glm-5.2', 'b')]);
    const events = extractPiCostEvents(content, 'agent-pan-1', 'PAN-1', 'work', 'sess-1');
    expect(events.map((event) => [event.model, event.provider, event.accountKey])).toEqual([
      ['gpt-5.5', 'openai', 'codex:native'],
      ['glm-5.2', 'custom', 'unknown'],
    ]);
    expect(events[0]!.cost).toBeGreaterThan(0);
  });
});

describe('ACP and Prime collectors', () => {
  let home: string;
  const originalHome = process.env.OVERDECK_HOME;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6056-collector-key-'));
    process.env.OVERDECK_HOME = home;
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
  });

  it('ACP turn events are unknown', async () => {
    const agentDir = join(home, 'agents', 'agent-pan-7');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'acp-session.jsonl'), jsonl([
      { timestamp: '2026-12-05T10:00:00.000Z', event: 'turn_completed', sessionId: 's1', promptId: 'p1',
        usage: { model: 'any/model', inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    ]));
    const result = await collectAcpTurnUsageCostEvents({
      home,
      matches: () => true,
      sessionType: 'test',
      requestIdPrefix: 'test',
      provider: 'custom',
      price: () => 0,
    });
    expect(result.events).toHaveLength(1);
    expect(result.events[0]?.accountKey).toBe('unknown');
  });

  it('Antigravity turns keep the account key the ACP host stamped (PAN-6434 D10)', async () => {
    const agentDir = join(home, 'agents', 'agent-pan-8');
    mkdirSync(agentDir, { recursive: true });
    const usage = { model: 'gemini-4-neon', source: 'antigravity', inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 };
    writeFileSync(join(agentDir, 'acp-session.jsonl'), jsonl([
      { timestamp: '2026-12-05T10:00:00.000Z', event: 'turn_completed', sessionId: 's1', promptId: 'p1', usage: { ...usage, accountKey: 'antigravity:native' } },
      { timestamp: '2026-12-05T10:01:00.000Z', event: 'turn_completed', sessionId: 's1', promptId: 'p2', usage: { ...usage, accountKey: 'api' } },
      { timestamp: '2026-12-05T10:02:00.000Z', event: 'turn_completed', sessionId: 's1', promptId: 'p3', usage },
      { timestamp: '2026-12-05T10:03:00.000Z', event: 'turn_completed', sessionId: 's1', promptId: 'p4', usage: { ...usage, accountKey: 'not-a-key' } },
    ]));
    const result = await collectAntigravityCostEvents(home);
    expect(result.events.map((event) => event.accountKey)).toEqual(['antigravity:native', 'api', 'unknown', 'unknown']);
  });

  it('prices a Claude turn from the Anthropic rows, keeping the google event provider (PAN-6468 D5)', async () => {
    const agentDir = join(home, 'agents', 'agent-pan-9');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'acp-session.jsonl'), jsonl([
      {
        timestamp: '2026-12-05T10:00:00.000Z', event: 'turn_completed', sessionId: 's1', promptId: 'p1',
        usage: { model: 'claude-sonnet-5-5', source: 'antigravity', inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, accountKey: 'antigravity:native' },
      },
    ]));
    const result = await collectAntigravityCostEvents(home);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({ provider: 'google', cost: 0.012 });
  });

  it('still prices a Gemini turn from the google rows (PAN-6468 D5, ac2)', async () => {
    const agentDir = join(home, 'agents', 'agent-pan-10');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'acp-session.jsonl'), jsonl([
      {
        timestamp: '2026-12-05T10:00:00.000Z', event: 'turn_completed', sessionId: 's1', promptId: 'p1',
        usage: { model: 'gemini-4-neon', source: 'antigravity', inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, accountKey: 'antigravity:native' },
      },
    ]));
    const result = await collectAntigravityCostEvents(home);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]?.provider).toBe('google');
    expect(result.events[0]?.cost).toBeGreaterThan(0);
  });

  it('Prime transcript events are unknown', async () => {
    const agentDir = join(home, 'agents', 'agent-pan-8');
    mkdirSync(join(agentDir, 'prime-sessions'), { recursive: true });
    writeFileSync(join(agentDir, 'state.json'), JSON.stringify({ issueId: 'PAN-8', role: 'work', harness: 'prime-agent' }));
    copyFileSync(PRIME_FIXTURE, join(agentDir, 'prime-sessions', '01a0e000.jsonl'));
    const result = await collectPrimeAgentCostEvents(home);
    expect(result.events.length).toBeGreaterThan(0);
    expect(new Set(result.events.map((event) => event.accountKey))).toEqual(new Set(['unknown']));
  });
});
