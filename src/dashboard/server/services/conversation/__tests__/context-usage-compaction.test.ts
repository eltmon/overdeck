/**
 * PAN-6057 WI-30 (T39): usage written before the last compact boundary does
 * not count after it — the meter shows the compacted context, not the old one.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { __resetContextUsageCacheForTests, computeContextUsage } from '../context-usage.js';

const MODEL = 'claude-opus-4-7';

function assistantLine(input: number, timestamp: string): string {
  return JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', model: MODEL, content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: input, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    timestamp,
  });
}

const boundary = JSON.stringify({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-6057-compaction-'));
  __resetContextUsageCacheForTests();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('computeContextUsage across a compact boundary (PAN-6057)', () => {
  it('reports the small post-boundary usage, not the large one before it (autocompact-tick.ac3)', async () => {
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, `${[
      assistantLine(180_000, '2026-12-05T10:00:00.000Z'),
      boundary,
      assistantLine(12_000, '2026-12-05T10:05:00.000Z'),
    ].join('\n')}\n`);
    const usage = await computeContextUsage(file, MODEL);
    expect(usage).not.toBeNull();
    expect(usage!.lastInputTokens).toBe(12_000);
    expect(usage!.estimatedTokens).toBeLessThan(180_000);
    expect(usage!.lastTurnAt).toBe('2026-12-05T10:05:00.000Z');
  });
});
