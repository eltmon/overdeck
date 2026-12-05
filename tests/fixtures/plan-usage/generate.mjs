#!/usr/bin/env node
/**
 * PAN-6054: write the plan-usage fixture snapshots (mixed.json, exhausted.json,
 * and PAN-6056's pooled.json)
 * with reset times relative to now, so a fixture-mode dashboard
 * (OVERDECK_PLAN_USAGE_FIXTURE) shows live-looking countdowns.
 *
 * PAN-6055 adds all-providers.json (every provider in each S2 state, plus a
 * grouped-window HTTP source) and empty.json (every provider not set up).
 *
 *   node tests/fixtures/plan-usage/generate.mjs [outDir]
 *
 * outDir defaults to this directory. The committed copies are one run of it.
 */
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const outDir = process.argv[2] ?? dirname(fileURLToPath(import.meta.url));
const now = Date.now();
const MIN = 60_000;
const at = (minutes) => new Date(now + minutes * MIN).toISOString();

function win(id, usedPercent, resetInMin, extra = {}) {
  const kind = id === 'session' ? 'session' : id === 'weekly' ? 'weekly' : id.startsWith('scoped:') ? 'scoped' : 'monthly';
  const model = kind === 'scoped' ? extra.modelScope ?? 'Fable' : null;
  return {
    id,
    kind,
    label: kind === 'session' ? '5-hour' : kind === 'weekly' ? 'Weekly' : kind === 'scoped' ? `Weekly · ${model}` : 'Monthly',
    shortLabel: kind === 'session' ? '5h' : kind === 'weekly' ? 'Wk' : kind === 'scoped' ? model : 'Mo',
    usedPercent,
    resetsAt: at(resetInMin),
    windowMinutes: kind === 'session' ? 300 : 10080,
    modelScope: model,
    limitReached: false,
    ...extra,
  };
}

function acct(key, over) {
  const provider = key.split(':')[0];
  return {
    key,
    provider,
    label: provider === 'claude' ? 'Claude Code sign-in' : 'Codex sign-in',
    email: null,
    isNative: !key.includes(':pool:'),
    plan: null,
    status: 'ok',
    error: null,
    stale: false,
    source: 'oauth',
    checkedAt: new Date(now - 2 * MIN).toISOString(),
    lastGoodAt: new Date(now - 2 * MIN).toISOString(),
    windows: [],
    credits: null,
    breakdown: [],
    routingRank: null,
    resetCredits: null,
    needsSignIn: false,
    ...over,
  };
}

const claudeBreakdown = [
  { key: 'claude_code', label: 'Claude Code', percentOfLimit: 16 },
  { key: 'chat', label: 'Chats', percentOfLimit: 2 },
  { key: 'cowork', label: 'Cowork', percentOfLimit: 0 },
  { key: 'other', label: 'Other', percentOfLimit: 0 },
];
const claudeCredits = { title: 'Usage credits', enabled: false, currency: 'USD', used: 0, limit: null, balance: null, unlimited: false, percent: 0 };

function snapshot(claude, codex) {
  return {
    generatedAt: new Date(now).toISOString(),
    refreshMinutes: 5,
    claudePolling: true,
    providers: [
      {
        id: 'claude', name: 'Claude', plan: 'Max 20x', planLong: 'Claude Max 20x',
        manageUsageUrl: 'https://claude.ai/settings/usage', activeAccountKey: 'claude:native', preferredAccountKey: null, accounts: claude,
      },
      {
        id: 'codex', name: 'Codex', plan: 'Pro 200', planLong: 'ChatGPT Pro 200',
        manageUsageUrl: 'https://chatgpt.com/#settings/Usage', activeAccountKey: 'codex:native', preferredAccountKey: null, accounts: codex,
      },
    ],
  };
}

const mixed = snapshot(
  [acct('claude:native', {
    email: 'dana@example.com', plan: 'Max 20x',
    windows: [win('session', 42, 234), win('weekly', 18, 3 * 1440 + 200), win('scoped:fable', 3, 3 * 1440 + 200)],
    credits: claudeCredits, breakdown: claudeBreakdown,
  })],
  [
    acct('codex:native', {
      email: 'dana@example.com', plan: 'Pro 200', routingRank: 1,
      windows: [win('session', 85, 125), win('weekly', 34, 4 * 1440 + 60)],
      credits: { title: 'Credits', enabled: true, currency: null, used: null, limit: null, balance: 1200, unlimited: false, percent: null },
      // PAN-6058: two banked Codex resets, so fixture-mode UAT can redeem one.
      resetCredits: {
        availableCount: 2, nextExpiresAt: at(2 * 1440 + 180), redeemable: true, checkedAt: new Date(now).toISOString(),
        options: [{ kind: 'full', label: 'Full reset', availableCount: 2, expiresAt: at(2 * 1440 + 180) }],
      },
    }),
    acct('codex:pool:work', {
      label: 'work', email: 'work@example.com', plan: 'Plus', source: 'pool', routingRank: 2,
      windows: [win('session', 12, 180), win('weekly', 40, 2 * 1440)],
    }),
  ],
);

const exhausted = snapshot(
  [acct('claude:native', {
    email: 'dana@example.com', plan: 'Max 20x', status: 'error', error: 'HTTP 500 from provider', stale: true,
    checkedAt: new Date(now - 12 * MIN).toISOString(), lastGoodAt: new Date(now - 12 * MIN).toISOString(),
    windows: [win('session', 38, 200), win('weekly', 21, 3 * 1440)],
    credits: claudeCredits, breakdown: claudeBreakdown,
  })],
  [acct('codex:native', {
    email: 'dana@example.com', plan: 'Pro 200',
    windows: [win('session', 100, 95, { limitReached: true }), win('weekly', 61, 4 * 1440)],
    credits: { title: 'Credits', enabled: true, currency: null, used: null, limit: null, balance: 1200, unlimited: false, percent: null },
  })],
);

// ─── PAN-6055: every provider ────────────────────────────────────────────────

const S2_ROWS = [
  ['kimi', 'Kimi Code', null],
  ['grok', 'Grok', null],
  ['zai', 'z.ai', 'https://z.ai/manage-apikey/subscription'],
  ['opencode-go', 'OpenCode Go', null],
  ['cursor', 'Cursor', 'https://cursor.com/dashboard?tab=usage'],
  ['copilot', 'Copilot', 'https://github.com/settings/copilot'],
  ['minimax', 'MiniMax', 'https://platform.minimax.io/user-center/payment/coding-plan'],
  ['deepseek', 'DeepSeek', 'https://platform.deepseek.com/usage'],
  ['antigravity', 'Antigravity', null],
  ['muse', 'Muse', null],
];

/** An S2 account: no email, source api unless given. */
function s2Acct(key, label, over) {
  return acct(key, { provider: key.split(':')[0], label, source: 'api', ...over });
}

/** A not-ok S2 account (not set up, waiting for access, no usage API). */
function quiet(id, label, status, error) {
  return s2Acct(`${id}:native`, label, { status, error, source: null, checkedAt: null, lastGoodAt: null });
}

function pool(id, label, shortLabel, usedPercent, resetInMin, extra = {}) {
  return { ...win('monthly', usedPercent, resetInMin), id, kind: 'pool', label, shortLabel, windowMinutes: null, ...extra };
}

function s2Provider(id, name, manageUsageUrl, accounts) {
  const active = accounts.find((account) => account.status === 'ok') ?? accounts[0];
  return { id, name, plan: active.plan, planLong: active.plan, manageUsageUrl, activeAccountKey: active.key, preferredAccountKey: null, accounts };
}

const S2_ACCOUNTS = {
  kimi: [s2Acct('kimi:native', 'Kimi Code sign-in', { plan: 'Allegretto', windows: [win('session', 12, 140), win('weekly', 47, 3 * 1440)] })],
  grok: [s2Acct('grok:native', 'Grok sign-in', { plan: 'SuperGrok', windows: [{ ...win('weekly', 30, 2 * 1440), label: 'Weekly credits' }] })],
  zai: [{ ...quiet('zai', 'GLM Coding Plan key', 'unavailable', 'No GLM Coding Plan on this key'), key: 'zai:key' }],
  'opencode-go': [quiet('opencode-go', 'OpenCode Go', 'not_configured', null)],
  cursor: [s2Acct('cursor:key', 'Cursor session', {
    plan: 'Pro',
    windows: [
      { ...win('monthly', 72, 20 * 1440), label: 'Plan', shortLabel: 'Plan', windowMinutes: 43200 },
      pool('pool:cursor-models', 'Cursor Models', 'Cursor', 64, 20 * 1440, { preferred: true }),
      pool('pool:other-models', 'Other Models', 'Other', 18, 20 * 1440),
    ],
  })],
  copilot: [quiet('copilot', 'Copilot', 'needs_consent', "Allow usage access to show this agent's limits.")],
  minimax: [quiet('minimax', 'MiniMax', 'not_configured', null)],
  deepseek: [s2Acct('deepseek:key', 'DeepSeek API key', {
    plan: 'Prepaid',
    balances: [
      { currency: 'CNY', total: 110, granted: 10, toppedUp: 100 },
      { currency: 'USD', total: 4.2, granted: 0, toppedUp: 4.2 },
    ],
  })],
  antigravity: [quiet('antigravity', 'Antigravity', 'unavailable', 'Overdeck runs Antigravity with a Gemini API key, which has no plan limits')],
  muse: [quiet('muse', 'Muse sign-in', 'unavailable', 'This account has no subscription limits.')],
};

const teamQuota = {
  id: 'http:0a1b2c3d', name: 'Team quota', plan: null, planLong: null, manageUsageUrl: null, activeAccountKey: 'http:0a1b2c3d:team', preferredAccountKey: null,
  accounts: [s2Acct('http:0a1b2c3d:team', 'Team', {
    provider: 'http:0a1b2c3d', isNative: false, source: 'http',
    windows: [
      { ...win('session', 42, 160), group: 'Gemini' },
      pool('pool:flash', 'Flash', 'Flash', 10, 160, { group: 'Gemini' }),
      pool('pool:sonnet', 'Sonnet', 'Sonnet', 30, 2 * 1440, { group: 'Claude' }),
    ],
  })],
};

const allProviders = {
  ...mixed,
  providers: [
    ...mixed.providers,
    ...S2_ROWS.map(([id, name, url]) => s2Provider(id, name, url, S2_ACCOUNTS[id])),
    teamQuota,
  ],
};

const empty = {
  ...mixed,
  providers: [
    ...mixed.providers.map((entry) => ({
      ...entry, plan: null, planLong: null,
      accounts: [{ ...entry.accounts[0], email: null, plan: null, status: 'not_configured', windows: [], credits: null, breakdown: [], source: null, checkedAt: null, lastGoodAt: null, routingRank: null, resetCredits: null, needsSignIn: true }],
    })),
    ...S2_ROWS.map(([id, name, url]) => s2Provider(id, name, url, [quiet(id, name, 'not_configured', null)])),
  ],
};

// PAN-6056: a two-account Claude pool (Max 20x sign-in + a Pro pool account) for
// the Usage page's pooled bars, and a Codex pool account with a $0 credit cap.
const pooled = snapshot(
  [
    acct('claude:native', {
      email: 'dana@example.com', plan: 'Max 20x',
      windows: [win('session', 22, 234), win('weekly', 18, 3 * 1440 + 200), win('scoped:fable', 3, 3 * 1440 + 200)],
      credits: claudeCredits, breakdown: claudeBreakdown,
    }),
    acct('claude:pool:alt', {
      label: 'alt', email: 'alt@example.com', plan: 'Pro', source: 'pool', routingRank: 1,
      windows: [win('session', 88, 64), win('weekly', 52, 2 * 1440)],
    }),
  ],
  [
    acct('codex:native', {
      email: 'dana@example.com', plan: 'Pro 200', routingRank: 1,
      windows: [win('session', 85, 125), win('weekly', 34, 4 * 1440 + 60)],
      credits: { title: 'Credits', enabled: true, currency: null, used: null, limit: null, balance: 1200, unlimited: false, percent: null },
    }),
    acct('codex:pool:work', {
      label: 'work', email: 'work@example.com', plan: 'Plus', source: 'pool', routingRank: 2,
      windows: [win('session', 12, 180), win('weekly', 40, 2 * 1440)],
      credits: { title: 'Credits', enabled: true, currency: 'USD', used: 0, limit: 0, balance: null, unlimited: false, percent: 0 },
    }),
  ],
);

writeFileSync(join(outDir, 'mixed.json'), `${JSON.stringify(mixed, null, 2)}\n`);
writeFileSync(join(outDir, 'exhausted.json'), `${JSON.stringify(exhausted, null, 2)}\n`);
writeFileSync(join(outDir, 'all-providers.json'), `${JSON.stringify(allProviders, null, 2)}\n`);
writeFileSync(join(outDir, 'empty.json'), `${JSON.stringify(empty, null, 2)}\n`);
writeFileSync(join(outDir, 'pooled.json'), `${JSON.stringify(pooled, null, 2)}\n`);
console.log(`wrote ${join(outDir, 'mixed.json')}, exhausted.json, all-providers.json, empty.json and pooled.json`);
