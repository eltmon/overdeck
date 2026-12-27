import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { parseClaudeSession } from '../jsonl-parser.js';

// PAN-7459: the reduced real session with one advisor call and 1-hour cache writes.
const FIXTURE = join(import.meta.dirname, '../../costs/__tests__/fixtures/claude/advisor-session.jsonl');

describe('parseClaudeSession with an advisor call', () => {
  const session = parseClaudeSession(FIXTURE)!;

  it('prices the requests, their 1-hour cache writes and the advisor call', () => {
    expect(session.cost_v2).toBeCloseTo(2.8061, 4);
    expect(Object.keys(session.modelBreakdown!).sort()).toEqual(['claude-fable-5-2', 'claude-opus-5-6']);
    expect(session.modelBreakdown!['claude-fable-5-2']).toMatchObject({ cost: 1.42712, inputTokens: 148_425, outputTokens: 5_993, messageCount: 1 });
    expect(session.modelBreakdown!['claude-opus-5-6']!.cost).toBeCloseTo(1.37898, 5);
  });

  it('keeps usage, messageCount and the model name those of the 7 requests', () => {
    expect(session.messageCount).toBe(7);
    expect(session.usage).toEqual({ inputTokens: 16, outputTokens: 7_748, cacheReadTokens: 985_341, cacheWriteTokens: 128_583 });
    expect(session.model).toBe('claude-opus-5-6');
  });
});
