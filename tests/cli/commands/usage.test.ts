/** PAN-6054 WI-8: `pan usage [--json] [--refresh]`. */
import { describe, expect, it, vi } from 'vitest';
import type { PlanUsageSnapshot } from '@overdeck/contracts';

import { DashboardUnreachableError } from '../../../src/cli/commands/dashboard-call.js';
import { USAGE_NOT_RUNNING, formatDuration, runUsage, type UsageDeps } from '../../../src/cli/commands/usage.js';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');

const SNAPSHOT: PlanUsageSnapshot = {
  generatedAt: '2026-12-05T12:00:00.000Z',
  refreshMinutes: 5,
  claudePolling: true,
  providers: [
    {
      id: 'claude', name: 'Claude', plan: 'Max 20x', planLong: 'Claude Max 20x',
      manageUsageUrl: 'https://claude.ai/settings/usage', activeAccountKey: 'claude:native', preferredAccountKey: null,
      accounts: [{
        key: 'claude:native', provider: 'claude', label: 'Claude Code sign-in', email: null,
        isNative: true, plan: 'Max 20x', status: 'ok', error: null, stale: false, source: 'oauth',
        checkedAt: '2026-12-05T11:59:00.000Z', lastGoodAt: '2026-12-05T11:59:00.000Z',
        windows: [
          { id: 'session', kind: 'session', label: '5-hour', shortLabel: '5h', usedPercent: 42, resetsAt: '2026-12-05T15:54:00.000Z', windowMinutes: 300, modelScope: null, limitReached: false },
          { id: 'weekly', kind: 'weekly', label: 'Weekly', shortLabel: 'Wk', usedPercent: 20, resetsAt: '2026-12-08T18:59:59.000Z', windowMinutes: 10080, modelScope: null, limitReached: false },
        ],
        credits: null, breakdown: [], routingRank: null, resetCredits: null, needsSignIn: false,
      }],
    },
    {
      id: 'codex', name: 'Codex', plan: null, planLong: null,
      manageUsageUrl: 'https://chatgpt.com/#settings/Usage', activeAccountKey: null, preferredAccountKey: null,
      accounts: [{
        key: 'codex:native', provider: 'codex', label: 'Codex sign-in', email: null,
        isNative: true, plan: null, status: 'not_configured', error: null, stale: false, source: null,
        checkedAt: null, lastGoodAt: null, windows: [], credits: null, breakdown: [], routingRank: null, resetCredits: null, needsSignIn: false,
      }],
    },
  ],
};

function deps(call: UsageDeps['call']): UsageDeps & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { call, stdout: (text) => out.push(text), stderr: (text) => err.push(text), now: () => NOW, out, err };
}

describe('pan usage', () => {
  it('--json prints exactly the GET /api/plan-usage body', async () => {
    const call = vi.fn(async () => ({ status: 200, json: SNAPSHOT }));
    const d = deps(call);
    expect(await runUsage({ json: true }, d)).toBe(0);
    expect(call).toHaveBeenCalledWith(false);
    expect(JSON.parse(d.out.join('\n'))).toEqual(SNAPSHOT);
  });

  it('prints a 5-hour line with the percentage and a reset countdown', async () => {
    const d = deps(async () => ({ status: 200, json: SNAPSHOT }));
    expect(await runUsage({}, d)).toBe(0);
    const text = d.out.join('\n');
    expect(text).toContain('Claude · Max 20x');
    expect(text).toMatch(/5-hour\s+42% used\s+resets in 3h 54m \(/);
    expect(text).toContain('Codex · not set up');
  });

  it('--refresh posts to the refresh route', async () => {
    const call = vi.fn(async () => ({ status: 200, json: SNAPSHOT }));
    await runUsage({ refresh: true, json: true }, deps(call));
    expect(call).toHaveBeenCalledWith(true);
  });

  it('exits 1 with the start hint when the dashboard is unreachable', async () => {
    const d = deps(async () => { throw new DashboardUnreachableError('connect ECONNREFUSED'); });
    expect(await runUsage({}, d)).toBe(1);
    expect(d.err).toEqual([USAGE_NOT_RUNNING]);
    expect(USAGE_NOT_RUNNING).toBe('Dashboard is not running. Start it with pan up.');
  });

  it('formats durations', () => {
    expect(formatDuration(30_000)).toBe('<1m');
    expect(formatDuration(12 * 60_000)).toBe('12m');
    expect(formatDuration((3 * 60 + 54) * 60_000)).toBe('3h 54m');
    expect(formatDuration((2 * 1440 + 4 * 60) * 60_000)).toBe('2d 4h');
  });
});
