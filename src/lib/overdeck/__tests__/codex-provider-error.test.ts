/**
 * PAN-6057 WI-5: a Codex usage-limit turn as a providerError with usageLimit.
 */
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { CodexRolloutRateLimits, CodexTurnFailure } from '../../conversations/codex-thread-status.js';
import { codexProviderErrorFromFailure, readCodexConversationProviderError } from '../codex-provider-error.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/codex-usage-limit-rollout.jsonl', import.meta.url));
const SPARK_MESSAGE = "You've hit your usage limit for GPT-5.3-Codex-Spark. Switch to another model now, or try again at 2:48 PM.";

function failure(overrides: Partial<CodexTurnFailure> = {}): CodexTurnFailure {
  return { message: SPARK_MESSAGE, at: '2026-09-02T13:58:53.815Z', code: 'usage_limit_exceeded', kind: 'usage-limit', ...overrides };
}

function limits(overrides: Partial<CodexRolloutRateLimits> = {}): CodexRolloutRateLimits {
  return {
    primary: { usedPercent: 40, windowMinutes: 300, resetsAt: 1788374899 },
    secondary: { usedPercent: 45, windowMinutes: 10080, resetsAt: 1788961699 },
    rateLimitReachedType: null,
    ...overrides,
  };
}

describe('Codex usage-limit providerError (PAN-6057)', () => {
  const originalTz = process.env.TZ;
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('reads the real rollout: reset from the 100 % window, raw message kept', async () => {
    const error = await readCodexConversationProviderError(FIXTURE, null);
    expect(error).toMatchObject({
      message: SPARK_MESSAGE,
      code: 'usage_limit_exceeded',
      kind: 'usage-limit',
      usageLimit: { resetsAt: '2026-09-02T18:48:19.000Z', window: 'five_hour', source: 'rollout-rate-limits', variant: null },
    });
  });

  it('takes the later reset when both windows are full', () => {
    const both = limits({
      primary: { usedPercent: 100, windowMinutes: 300, resetsAt: 1788374899 },
      secondary: { usedPercent: 100, windowMinutes: 10080, resetsAt: 1788961699 },
    });
    expect(codexProviderErrorFromFailure(failure(), null, both).usageLimit).toMatchObject({
      resetsAt: '2026-09-09T13:48:19.000Z',
      window: 'seven_day',
      source: 'rollout-rate-limits',
    });
  });

  it('falls back to the try-again text when no window is full', () => {
    process.env.TZ = 'UTC';
    expect(codexProviderErrorFromFailure(failure(), null, limits()).usageLimit).toEqual({
      resetsAt: '2026-09-02T14:49:00.000Z',
      window: null,
      source: 'message-text',
      variant: null,
    });
    expect(codexProviderErrorFromFailure(failure(), null, null).usageLimit).toMatchObject({
      resetsAt: '2026-09-02T14:49:00.000Z',
      source: 'message-text',
    });
  });

  it('reports an unknown reset without rate limits or text', () => {
    expect(codexProviderErrorFromFailure(failure({ message: 'Usage limit reached.' }), null, null).usageLimit).toEqual({
      resetsAt: null,
      window: null,
      source: null,
      variant: null,
    });
  });

  it('maps the reached type to the workspace-cap and credits-depleted variants', () => {
    const cap = codexProviderErrorFromFailure(failure(), null, limits({ rateLimitReachedType: 'workspace_owner_usage_limit_reached' }));
    expect(cap.usageLimit?.variant).toBe('workspace-cap');
    const member = codexProviderErrorFromFailure(failure(), null, limits({ rateLimitReachedType: 'workspace_member_usage_limit_reached' }));
    expect(member.usageLimit?.variant).toBe('workspace-cap');
    const credits = codexProviderErrorFromFailure(failure(), null, limits({ rateLimitReachedType: 'workspace_owner_credits_depleted' }));
    expect(credits.usageLimit?.variant).toBe('credits-depleted');
  });

  it('leaves usageLimit null for other failures', () => {
    expect(codexProviderErrorFromFailure(failure({ kind: 'other', code: 'internal_server_error' }), null, limits()).usageLimit).toBeNull();
  });
});
