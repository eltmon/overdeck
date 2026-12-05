import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLAUDE_OAUTH_USAGE_URL,
  claudePlanLabel,
  fetchClaudeUsage,
  parseClaudeOAuthUsage,
  parseClaudeResetCredits,
  parseClaudeStatuslineDrop,
  parseRetryAfter,
} from '../claude.js';
import { readClaudeAccountEmail, readClaudeOAuthToken } from '../../claude-auth.js';

// PAN-6054 WI-2: Claude OAuth usage and statusline-drop parsers.

const NOW = Date.parse('2026-12-05T03:00:00.000Z');
const sample = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'claude-oauth-usage.json'), 'utf-8')) as unknown;

describe('parseClaudeOAuthUsage', () => {
  it('reads the real sample: weekly + scoped Fable, no session window', () => {
    const reading = parseClaudeOAuthUsage(sample, NOW);
    expect(reading).not.toBeNull();
    expect(reading!.windows.map((w) => w.id)).toEqual(['weekly', 'scoped:fable']);
    const [weekly, fable] = reading!.windows;
    expect(weekly).toMatchObject({ kind: 'weekly', usedPercent: 19.9, windowMinutes: 10080, label: 'Weekly', shortLabel: 'Wk' });
    expect(fable).toMatchObject({ kind: 'scoped', usedPercent: 0.8, label: 'Weekly · Fable', shortLabel: 'Fable', modelScope: 'Fable' });
    expect(reading!.windows.some((w) => w.kind === 'session')).toBe(false);
    expect(reading!.credits).toMatchObject({ title: 'Usage credits', enabled: false, used: 0, currency: 'USD', limit: null });
    expect(reading!.breakdown).toHaveLength(4);
    expect(reading!.breakdown[0]).toEqual({ key: 'claude_code', label: 'Claude Code', percentOfLimit: 20 });
    expect(reading!.limitReached).toBe(false);
  });

  it('uses five_hour and seven_day when limits[] is absent', () => {
    const reading = parseClaudeOAuthUsage({
      five_hour: { utilization: 42, resets_at: '2026-12-05T05:00:00+00:00' },
      seven_day: { utilization: 30, resets_at: '2026-12-08T18:59:59+00:00' },
    }, NOW);
    expect(reading!.windows.map((w) => [w.id, w.usedPercent])).toEqual([['session', 42], ['weekly', 30]]);
  });

  it('does not duplicate a session window present in both limits[] and five_hour', () => {
    const reading = parseClaudeOAuthUsage({
      five_hour: { utilization: 40, resets_at: '2026-12-05T05:00:00+00:00' },
      limits: [{ kind: 'session', percent: 41, percent_precise: 41.2, severity: 'normal', resets_at: '2026-12-05T05:00:00+00:00' }],
    }, NOW);
    const sessions = reading!.windows.filter((w) => w.kind === 'session');
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.usedPercent).toBe(41.2);
  });

  it('turns seven_day_<model> into a scoped window', () => {
    const reading = parseClaudeOAuthUsage({
      seven_day: { utilization: 10, resets_at: null },
      seven_day_opus: { utilization: 30, resets_at: null },
      seven_day_oauth_apps: { utilization: 5, resets_at: null },
    }, NOW);
    const scoped = reading!.windows.filter((w) => w.kind === 'scoped');
    expect(scoped).toHaveLength(1);
    expect(scoped[0]).toMatchObject({ id: 'scoped:opus', label: 'Weekly · Opus', usedPercent: 30 });
  });

  it('adds a monthly spend window for an enterprise body with only a spend limit', () => {
    const reading = parseClaudeOAuthUsage({
      five_hour: null,
      seven_day: null,
      spend: {
        used: { amount_minor: 12000, currency: 'USD', exponent: 2 },
        limit: { amount_minor: 50000, currency: 'USD', exponent: 2 },
        enabled: true,
      },
    }, NOW);
    expect(reading!.windows).toHaveLength(1);
    expect(reading!.windows[0]).toMatchObject({ id: 'monthly', kind: 'monthly', label: 'Monthly spend', usedPercent: 24 });
    expect(reading!.credits).toMatchObject({ used: 120, limit: 500, enabled: true });
  });

  it('marks a critical limit at 100 as reached', () => {
    const reading = parseClaudeOAuthUsage({
      limits: [{ kind: 'weekly_all', percent: 100, severity: 'critical', resets_at: 1783388677 }],
    }, NOW);
    expect(reading!.windows[0]).toMatchObject({ limitReached: true, resetsAt: new Date(1783388677 * 1000).toISOString() });
    expect(reading!.limitReached).toBe(true);
  });

  it('returns null for a non-object body', () => {
    expect(parseClaudeOAuthUsage('nope', NOW)).toBeNull();
  });
});

describe('parseClaudeStatuslineDrop', () => {
  it('reads five_hour used_percentage with an epoch-second reset', () => {
    const reading = parseClaudeStatuslineDrop({ five_hour: { used_percentage: 61, resets_at: 1783091462 } });
    expect(reading!.windows).toHaveLength(1);
    expect(reading!.windows[0]).toMatchObject({
      id: 'session', usedPercent: 61, resetsAt: new Date(1783091462 * 1000).toISOString(),
    });
  });

  it('reads the spend limit as credits', () => {
    const reading = parseClaudeStatuslineDrop({
      seven_day: { used_percentage: 20, resets_at: 1783388677 },
      spend_limit: { used_percentage: 12, resets_at: 1783388677, used_usd: 6, limit_usd: 50 },
    });
    expect(reading!.credits).toMatchObject({ enabled: true, currency: 'USD', used: 6, limit: 50, percent: 12 });
  });

  it('returns null without a window', () => {
    expect(parseClaudeStatuslineDrop({})).toBeNull();
  });
});

describe('claudePlanLabel', () => {
  it('maps the rate-limit tier and subscription type', () => {
    expect(claudePlanLabel('max', 'default_claude_max_20x')).toEqual({ plan: 'Max 20x', planLong: 'Claude Max 20x' });
    expect(claudePlanLabel('max', 'default_claude_max_5x')).toEqual({ plan: 'Max 5x', planLong: 'Claude Max 5x' });
    expect(claudePlanLabel('pro', null)).toEqual({ plan: 'Pro', planLong: 'Claude Pro' });
    expect(claudePlanLabel(null, null)).toEqual({ plan: null, planLong: null });
  });
});

describe('parseRetryAfter', () => {
  it('reads seconds and HTTP-dates', () => {
    expect(parseRetryAfter('120', NOW)).toBe(120);
    expect(parseRetryAfter(new Date(NOW + 30_000).toUTCString(), NOW)).toBe(30);
    expect(parseRetryAfter(null, NOW)).toBeNull();
    expect(parseRetryAfter('soon', NOW)).toBeNull();
  });
});

describe('readClaudeOAuthToken / readClaudeAccountEmail', () => {
  let home: string;
  const originalHome = process.env['HOME'];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pan-6054-claude-'));
    process.env['HOME'] = home;
  });

  afterEach(() => {
    process.env['HOME'] = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('returns null when no login exists', async () => {
    expect(await Effect.runPromise(readClaudeOAuthToken({ keychain: false }))).toBeNull();
    expect(await readClaudeAccountEmail()).toBeNull();
  });

  it('returns the token even when it has expired', async () => {
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({
      claudeAiOauth: {
        accessToken: 'test-token',
        subscriptionType: 'max',
        rateLimitTier: 'default_claude_max_20x',
        expiresAt: 1,
      },
    }));
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'someone@example.com' } }));
    expect(await Effect.runPromise(readClaudeOAuthToken({ keychain: false }))).toEqual({
      accessToken: 'test-token', subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x', expiresAt: 1,
    });
    expect(await readClaudeAccountEmail()).toBe('someone@example.com');
  });

  it('re-reads the email only when ~/.claude.json changes', async () => {
    const file = join(home, '.claude.json');
    writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: 'first@example.com' } }));
    utimesSync(file, 1_800_000_000, 1_800_000_000);
    expect(await readClaudeAccountEmail()).toBe('first@example.com');
    writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: 'second@example.com' } }));
    utimesSync(file, 1_800_000_000, 1_800_000_000);
    expect(await readClaudeAccountEmail()).toBe('first@example.com');
    utimesSync(file, 1_800_000_100, 1_800_000_100);
    expect(await readClaudeAccountEmail()).toBe('second@example.com');
  });
});

// PAN-6058 WI-4: Claude's banked reset credits (cedar_ember), view only.
describe('parseClaudeResetCredits', () => {
  const cedar = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'claude-oauth-usage-cedar.json'), 'utf-8')) as unknown;

  it('counts the live grants of the cedar fixture and never marks them redeemable', () => {
    const credits = parseClaudeOAuthUsage(cedar, NOW)!.resetCredits!;
    expect(credits).toEqual({
      availableCount: 3,
      nextExpiresAt: '2026-12-06T03:00:00.000Z',
      redeemable: false,
      checkedAt: new Date(NOW).toISOString(),
      options: [
        { kind: 'full', label: 'Full reset', availableCount: 1, expiresAt: '2026-12-08T03:00:00.000Z' },
        { kind: 'scoped', label: 'Model weekly reset', availableCount: 2, expiresAt: '2026-12-06T03:00:00.000Z' },
      ],
    });
  });

  it('returns null for cedar_ember null (the plain URL) and for a non-object', () => {
    expect(parseClaudeOAuthUsage(sample, NOW)!.resetCredits).toBeNull();
    expect(parseClaudeResetCredits(null, NOW)).toBeNull();
    expect(parseClaudeResetCredits({ grants: [] }, NOW)).toBeNull();
  });

  it('counts 0 with no options for the ineligible probe block', () => {
    const probe = {
      eligible: false, ineligible_reason: 'surface', at_limit: false, exhausted: [], grants: [],
      next_grant_id: null, weekly_resets_at: null, cooldown_until: null,
    };
    expect(parseClaudeResetCredits(probe, NOW)).toMatchObject({ availableCount: 0, nextExpiresAt: null, options: [], redeemable: false });
  });

  it('ignores a grant without an id, an expired grant and one not usable now', () => {
    const credits = parseClaudeResetCredits({
      eligible: true,
      grants: [
        { resets_left: 4, type: 'full' },
        { id: 'old', resets_left: 1, type: 'session', ends_at: '2026-12-01T00:00:00.000Z' },
        { id: 'wait', resets_left: 1, type: 'weekly', usable_now: false },
        { id: 'ok', resets_left: 1, type: 'session' },
      ],
    }, NOW);
    expect(credits).toMatchObject({ availableCount: 1, nextExpiresAt: null });
    expect(credits!.options).toEqual([{ kind: 'session', label: '5-hour reset', availableCount: 1, expiresAt: null }]);
  });
});

describe('fetchClaudeUsage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('calls only the Anthropic OAuth usage URL, token in the Authorization header', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ seven_day: { utilization: 1 } }), { status: 200, headers: { 'retry-after': '30' } }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await fetchClaudeUsage('test-token', new AbortController().signal);
    expect(CLAUDE_OAUTH_USAGE_URL).toBe('https://api.anthropic.com/api/oauth/usage?cedar_ember=1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(CLAUDE_OAUTH_USAGE_URL);
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-token');
    expect(result).toEqual({ status: 200, retryAfterSec: 30, body: { seven_day: { utilization: 1 } } });
  });
});
