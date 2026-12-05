#!/usr/bin/env node
/**
 * PAN-6054: write the plan-usage fixture snapshots (mixed.json, exhausted.json,
 * and PAN-6056's pooled.json)
 * with reset times relative to now, so a fixture-mode dashboard
 * (OVERDECK_PLAN_USAGE_FIXTURE) shows live-looking countdowns.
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
        manageUsageUrl: 'https://claude.ai/settings/usage', activeAccountKey: 'claude:native', accounts: claude,
      },
      {
        id: 'codex', name: 'Codex', plan: 'Pro 200', planLong: 'ChatGPT Pro 200',
        manageUsageUrl: 'https://chatgpt.com/#settings/Usage', activeAccountKey: 'codex:native', accounts: codex,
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
writeFileSync(join(outDir, 'pooled.json'), `${JSON.stringify(pooled, null, 2)}\n`);
console.log(`wrote ${join(outDir, 'mixed.json')}, exhausted.json and pooled.json`);
