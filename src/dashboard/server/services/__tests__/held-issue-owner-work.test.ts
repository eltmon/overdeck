import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../cache-service.js', () => ({ CacheService: class { getBackoffMs = () => 0; getSuspensionMs = () => 0; getStale = () => null; } }));

import { createOwnerWork, UNKNOWN_ISSUE_ASK_MS } from '../../../../lib/browser/owner-work.js';
import { getSharedIssueService, startSharedIssueService } from '../issue-service-singleton.js';

// PAN-7711: the default owner-work resolver over the issue service that the dashboard starts.

describe('browser owner work over the shared issue service (PAN-7711)', () => {
  const service = getSharedIssueService();
  let backfill: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const inner = service as unknown as Record<string, () => unknown>;
    vi.spyOn(inner, 'ensureShadowStateLoaded').mockResolvedValue(undefined);
    vi.spyOn(inner, 'schedulePlanningRefreshForIssues').mockReturnValue(undefined);
    vi.spyOn(inner, 'scheduleDerivedStateRefreshForIssues').mockReturnValue(undefined);
    for (const name of ['pollGitHub', 'pollLinear', 'pollRally', 'pollJira']) vi.spyOn(inner, name).mockResolvedValue(undefined);
    backfill = vi.spyOn(service, 'backfillIssues').mockResolvedValue(undefined);
    await startSharedIssueService();
    const { trackers } = service as unknown as { trackers: Record<string, { lastFetchedIssues: unknown[] }> };
    trackers['github']!.lastFetchedIssues = [
      { identifier: 'PAN-1', title: 'Closed work', status: 'Done', state: 'done', completedAt: '2026-12-20T10:00:00Z', updatedAt: '2026-12-21T10:00:00Z' },
      { identifier: 'PAN-2', title: 'Open work', status: 'In Progress', state: 'in_progress', updatedAt: '2026-12-21T10:00:00Z' },
    ];
    trackers['linear']!.lastFetchedIssues = [
      { identifier: 'MIN-3', title: 'Cancelled work', status: 'Canceled', state: 'canceled', updatedAt: '2026-12-22T10:00:00Z' },
    ];
  });

  afterEach(() => {
    service.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('gives a held closed issue as finished with its title and close time, and asks a tracker once per hour for one it does not hold', async () => {
    const ownerWork = createOwnerWork();
    const read = () => ownerWork(['PAN-1', 'PAN-2', 'MIN-3', 'PAN-404'].map((issueId) => ({ kind: 'issue' as const, issueId })));
    const works = await read();
    expect(works.get('issue:PAN-1')).toEqual({ work: 'finished', finishedAt: Date.parse('2026-12-20T10:00:00Z'), title: 'Closed work' });
    expect(works.get('issue:PAN-2')).toEqual({ work: 'open', finishedAt: null, title: 'Open work' });
    expect(works.get('issue:MIN-3')).toEqual({ work: 'finished', finishedAt: Date.parse('2026-12-22T10:00:00Z'), title: 'Cancelled work' });
    expect(works.get('issue:PAN-404')).toEqual({ work: 'unknown', finishedAt: null, title: null });
    await read();
    expect(backfill.mock.calls).toEqual([[['PAN-404']]]);
    vi.setSystemTime(Date.now() + UNKNOWN_ISSUE_ASK_MS);
    await read();
    expect(backfill).toHaveBeenCalledTimes(2);
  });
});
