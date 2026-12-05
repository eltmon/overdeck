import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CODEX_WHAM_USAGE_URL,
  classifyCodexWindow,
  fetchCodexUsage,
  codexPlanLabel,
  mergeCodexReading,
  parseCodexRateLimitSnapshot,
  parseCodexRolloutRateLimits,
  parseCodexWhamUsage,
  readNativeCodexToken,
  readNewestRolloutRateLimits,
} from '../codex.js';

// PAN-6054 WI-3: Codex wham, app-server and rollout rate-limit parsers.

const fixture = (name: string): unknown => JSON.parse(readFileSync(join(__dirname, 'fixtures', name), 'utf-8'));
const ROLLOUT = join(__dirname, '..', '..', 'cost-parsers', '__tests__', 'fixtures', 'codex', 'rollout-nested-single-turn.jsonl');

/** Unsigned test JWT built at runtime so no token-shaped literal is committed. */
function testJwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part(claims)}.sig`;
}

describe('classifyCodexWindow', () => {
  it('classifies by duration and falls back to the slot', () => {
    expect(classifyCodexWindow(300, 'secondary').id).toBe('session');
    expect(classifyCodexWindow(299, 'secondary').id).toBe('session');
    expect(classifyCodexWindow(10_080, 'primary').id).toBe('weekly');
    expect(classifyCodexWindow(10_081, 'primary').id).toBe('weekly');
    expect(classifyCodexWindow(43_200, 'primary')).toMatchObject({ id: 'monthly', label: 'Monthly', shortLabel: 'Mo' });
    expect(classifyCodexWindow(null, 'primary').id).toBe('session');
    expect(classifyCodexWindow(null, 'secondary').id).toBe('weekly');
    expect(classifyCodexWindow(1_440, 'secondary').id).toBe('weekly');
  });
});

describe('parseCodexWhamUsage', () => {
  it('reads both windows, the plan and the credits', () => {
    const reading = parseCodexWhamUsage(fixture('codex-wham-usage.json'));
    expect(reading!.windows.map((w) => [w.id, w.usedPercent, w.windowMinutes])).toEqual([
      ['session', 61, 300],
      ['weekly', 34, 10080],
    ]);
    expect(reading!.windows[0]!.resetsAt).toBe(new Date(1783091462 * 1000).toISOString());
    expect(reading!.plan).toBe('Pro 200');
    expect(reading!.credits).toMatchObject({ title: 'Credits', enabled: true, balance: 12.5, unlimited: false });
    expect(reading!.limitReached).toBe(false);
  });

  it('flags a reached limit on the full window', () => {
    const reading = parseCodexWhamUsage({
      rate_limit: {
        limit_reached: true,
        primary_window: { used_percent: 100, limit_window_seconds: 18000, reset_at: 1783091462 },
        secondary_window: { used_percent: 40, limit_window_seconds: 604800, reset_at: 1783388677 },
      },
    });
    expect(reading!.limitReached).toBe(true);
    expect(reading!.windows.map((w) => w.limitReached)).toEqual([true, false]);
  });

  it('turns an individual limit into a monthly credit-limit window', () => {
    const reading = parseCodexWhamUsage({ rate_limit: {}, individual_limit: { used_percent: 45, reset_at: 1783388677 } });
    expect(reading!.windows).toEqual([expect.objectContaining({ id: 'monthly', label: 'Monthly credit limit', usedPercent: 45 })]);
  });
});

describe('parseCodexRateLimitSnapshot / mergeCodexReading', () => {
  it('keeps the weekly window when an update carries only primary', () => {
    const prev = parseCodexWhamUsage(fixture('codex-wham-usage.json'))!;
    const update = parseCodexRateLimitSnapshot(fixture('codex-rate-limits-updated.json'))!;
    expect(update.windows.map((w) => w.id)).toEqual(['session']);
    const merged = mergeCodexReading(prev, update);
    expect(merged.windows.map((w) => [w.id, w.usedPercent])).toEqual([['session', 72], ['weekly', 34]]);
    expect(merged.plan).toBe('Pro 200');
    expect(merged.credits).toEqual(prev.credits);
  });

  it('treats a non-null rateLimitReachedType as reached', () => {
    const reading = parseCodexRateLimitSnapshot({
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1783091462 },
      rateLimitReachedType: 'rate_limit_reached',
    });
    expect(reading!.limitReached).toBe(true);
  });
});

describe('rollout rate limits', () => {
  it('reads the token_count rate_limits record', async () => {
    const result = await readNewestRolloutRateLimits([ROLLOUT, '/nonexistent/rollout.jsonl']);
    expect(result).not.toBeNull();
    const { reading, observedAt } = result!;
    expect(observedAt).toMatch(/^2026-07-03T/);
    expect(reading.plan).toBe('Pro 200');
    expect(reading.windows.map((w) => [w.id, w.usedPercent])).toEqual([['session', 1], ['weekly', 62]]);
    expect(reading.windows[0]!.resetsAt).toBe(new Date(1783091462 * 1000).toISOString());
    expect(reading.windows[0]!.resetsAt).toMatch(/^2026-07-03T/);
  });

  it('returns null without rate limits', () => {
    expect(parseCodexRolloutRateLimits({ payload: { type: 'token_count', rate_limits: null } })).toBeNull();
  });
});

describe('codexPlanLabel', () => {
  it('maps the plan types', () => {
    expect(codexPlanLabel('pro')).toEqual({ plan: 'Pro 200', planLong: 'ChatGPT Pro 200' });
    expect(codexPlanLabel('prolite').plan).toBe('Pro 100');
    expect(codexPlanLabel('plus').plan).toBe('Plus');
    expect(codexPlanLabel('team').plan).toBe('Business');
    expect(codexPlanLabel('enterprise_cbp_usage_based').plan).toBe('Enterprise');
    expect(codexPlanLabel('edu').plan).toBe('Edu');
    expect(codexPlanLabel('mystery')).toEqual({ plan: 'ChatGPT', planLong: 'ChatGPT' });
    expect(codexPlanLabel(null)).toEqual({ plan: null, planLong: null });
  });
});

describe('readNativeCodexToken', () => {
  let home: string;
  const originalHome = process.env['HOME'];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6054-codex-'));
    process.env['HOME'] = home;
    mkdirSync(join(home, '.codex'));
  });

  afterEach(() => {
    process.env['HOME'] = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('returns null when the auth file is missing', async () => {
    expect(await readNativeCodexToken()).toBeNull();
  });

  it('reports API-key mode', async () => {
    writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'test-key' }));
    expect(await readNativeCodexToken()).toEqual({ mode: 'api-key' });
  });

  it('reads the OAuth token, account id and email', async () => {
    writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({
      tokens: {
        access_token: 'test-token',
        id_token: testJwt({ email: 'someone@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' } }),
        refresh_token: 'test-refresh',
      },
    }));
    expect(await readNativeCodexToken()).toEqual({
      mode: 'oauth', accessToken: 'test-token', accountId: 'acct-1', email: 'someone@example.com',
    });
  });
});

describe('fetchCodexUsage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('calls only the ChatGPT wham usage URL with the account id header', async () => {
    const fetchMock = vi.fn(async () => new Response('not json', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await fetchCodexUsage('test-token', 'acct-1', new AbortController().signal);
    expect(CODEX_WHAM_USAGE_URL).toBe('https://chatgpt.com/backend-api/wham/usage');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(CODEX_WHAM_USAGE_URL);
    expect(init.headers).toMatchObject({ Authorization: 'Bearer test-token', 'ChatGPT-Account-Id': 'acct-1' });
    expect(result).toEqual({ status: 503, retryAfterSec: null, body: null });
  });
});
