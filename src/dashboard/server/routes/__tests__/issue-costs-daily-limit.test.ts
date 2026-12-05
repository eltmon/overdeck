/** PAN-6057 WI-34: the issue costs route's daily per-issue limit. */
import { describe, expect, it } from 'vitest';

import { resolveIssueDailyLimit } from '../../services/issue-daily-limit.js';

describe('resolveIssueDailyLimit (PAN-6057)', () => {
  it('reports the per-issue limit, today\'s spend and the threshold (issue-daily-limit.ac1)', async () => {
    const spent: string[] = [];
    await expect(resolveIssueDailyLimit('PAN-1', {
      costLimits: async () => ({ per_issue_usd: 25 }),
      spentToday: (issueId) => { spent.push(issueId); return 5; },
    })).resolves.toEqual({ limitUsd: 25, spentTodayUsd: 5, alertThreshold: 0.8 });
    expect(spent).toEqual(['PAN-1']);
  });

  it('uses a configured alert threshold', async () => {
    await expect(resolveIssueDailyLimit('PAN-1', {
      costLimits: async () => ({ per_issue_usd: 25, alert_threshold: 0.5 }),
      spentToday: () => 1,
    })).resolves.toMatchObject({ alertThreshold: 0.5 });
  });

  it('is null without a per-issue limit or when the config cannot be read (issue-daily-limit.ac2)', async () => {
    await expect(resolveIssueDailyLimit('PAN-1', { costLimits: async () => undefined, spentToday: () => 5 })).resolves.toBeNull();
    await expect(resolveIssueDailyLimit('PAN-1', { costLimits: async () => ({ per_issue_usd: 0 }), spentToday: () => 5 })).resolves.toBeNull();
    await expect(resolveIssueDailyLimit('PAN-1', { costLimits: async () => { throw new Error('bad toml'); }, spentToday: () => 5 })).resolves.toBeNull();
  });
});
