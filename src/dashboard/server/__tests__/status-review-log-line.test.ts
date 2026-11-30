/**
 * PAN-5704: the AI status review logged its provider env, for kimi
 * `ANTHROPIC_AUTH_TOKEN="<key>"` and `KIMI_API_KEY="<key>"`, into
 * dashboard.log. The log line now names the provider and the env vars only.
 */
import { describe, expect, it } from 'vitest';

import { getProviderEnv, PROVIDERS } from '../../../lib/providers.js';
import { statusReviewLogLine } from '../routes/command-deck-planning-guard.js';

const KEY = 'sk-kimi-pan5704-should-never-be-logged';

describe('statusReviewLogLine (PAN-5704)', () => {
  it('logs a kimi status model with no key value', () => {
    const env = getProviderEnv(PROVIDERS.kimi, KEY);
    expect(Object.values(env)).toContain(KEY);

    const line = statusReviewLogLine('PAN-1', 'kimi', env, 'claude', ' --model kimi-k2');

    expect(line).not.toContain(KEY);
    for (const name of Object.keys(env)) expect(line).toContain(name);
    expect(line).toContain('provider=kimi');
    expect(line).toContain('(values redacted)');
  });

  it('logs an Anthropic status model without an env list', () => {
    expect(statusReviewLogLine('PAN-1', 'anthropic', {}, 'claude', '')).toBe('[status-review] PAN-1: generating with provider=anthropic: claude');
  });
});
