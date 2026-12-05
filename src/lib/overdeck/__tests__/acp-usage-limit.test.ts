/**
 * PAN-6057 WI-6: ACP / OpenCode / Grok usage-limit turns from the transcript tail.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acpProviderErrorFromTail, readAcpConversationProviderError } from '../acp-usage-limit.js';

const AT = '2026-12-05T10:00:00.000Z';

function tail(...records: Array<Record<string, unknown>>): string {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

const queued = { timestamp: '2026-12-05T09:59:00.000Z', role: 'user', content: 'hi', event: 'prompt_queued', promptId: 'p1' };
const failed = (content: string) => ({ timestamp: AT, role: 'system', content, source: 'agent', promptId: 'p1', event: 'prompt_failed' });
const completed = { timestamp: '2026-12-05T10:05:00.000Z', role: 'system', content: '', event: 'turn_completed', stopReason: 'end_turn' };
const stalled = { timestamp: '2026-12-05T10:01:00.000Z', role: 'system', content: 'retrying', event: 'prompt_stalled' };

describe('acpProviderErrorFromTail (PAN-6057)', () => {
  it('reads a rate limit with a relative reset (acp-detect.ac1)', () => {
    const error = acpProviderErrorFromTail(tail(queued, failed('Rate limit exceeded: try again in 10 minutes')), false);
    expect(error).toEqual({
      message: 'Rate limit exceeded: try again in 10 minutes',
      at: AT,
      status: null,
      code: null,
      usageLimit: { resetsAt: '2026-12-05T10:10:00.000Z', window: null, source: 'message-text' },
    });
  });

  it('reports an unknown reset for limit text without a time', () => {
    const error = acpProviderErrorFromTail(tail(failed('429 Too Many Requests')), false);
    expect(error?.usageLimit).toEqual({ resetsAt: null, window: null, source: null });
  });

  it('returns a providerError without usageLimit for other failures (acp-detect.ac2)', () => {
    const error = acpProviderErrorFromTail(tail(queued, failed('connection reset by peer')), false);
    expect(error).toMatchObject({ message: 'connection reset by peer', usageLimit: null });
  });

  it('returns null when a turn_completed follows the failure, and skips prompt_stalled (acp-detect.ac3)', () => {
    expect(acpProviderErrorFromTail(tail(failed('Rate limit exceeded'), completed), false)).toBeNull();
    const error = acpProviderErrorFromTail(tail(failed('usage limit reached'), stalled), false);
    expect(error?.usageLimit).not.toBeNull();
  });

  it('returns null when a newer prompt was queued after the failure (security review)', () => {
    const resumed = { ...queued, timestamp: '2026-12-05T10:02:00.000Z', promptId: 'p2', content: 'continue' };
    expect(acpProviderErrorFromTail(tail(queued, failed('usage limit reached'), resumed), false)).toBeNull();
    expect(acpProviderErrorFromTail(tail(queued, failed('usage limit reached'), resumed, stalled), false)).toBeNull();
  });

  it('drops a torn first line and ignores unparsable lines', () => {
    const text = `{"event":"prompt_fa\n${tail(completed)}not json\n`;
    expect(acpProviderErrorFromTail(text, true)).toBeNull();
  });

  it('reads the transcript file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pan-6057-acp-'));
    try {
      const path = join(dir, 'transcript.jsonl');
      writeFileSync(path, tail(queued, failed('You exceeded your current quota')));
      expect((await readAcpConversationProviderError(path))?.usageLimit).not.toBeNull();
      expect(await readAcpConversationProviderError(join(dir, 'missing.jsonl'))).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
