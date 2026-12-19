/** PAN-6732 WI-6: the drawer's activity is the issue's stored history, not the client's newest rows. */
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IssueTimelineItem, MemoryObservation } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({
  getTransport: () => ({ subscribe: vi.fn(() => vi.fn()), request: vi.fn() }),
  dashboardMutationJsonHeaders: vi.fn(async () => ({})),
}));

import { useDashboardStore } from '../../../lib/store';
import { resetDrawerIssueSubscriptionForTest, useIssueData } from '../useDrawerData';

const THREE_HOURS_AGO = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
const item = (id: string, at: string, overrides: Partial<IssueTimelineItem>): IssueTimelineItem =>
  ({ id, at, kind: 'stage', stage: null, text: id, details: null, level: 'info', source: null, link: null, ...overrides });

let activity: () => Response;

function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return renderHook(() => useIssueData('PAN-1'), { wrapper });
}

beforeEach(() => {
  resetDrawerIssueSubscriptionForTest();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/issues/PAN-1/activity') return activity();
    if (url.endsWith('/tasks')) return Response.json({ issueId: 'PAN-1', tasks: [] });
    return new Response('not found', { status: 404 });
  }));
  useDashboardStore.setState({ activityFeedByKey: {}, observationsByIssueId: {}, recentActivity: [], detailedActivity: [], agentsById: {}, issuesRaw: [] });
});

afterEach(() => {
  resetDrawerIssueSubscriptionForTest();
  vi.unstubAllGlobals();
});

describe('useIssueData timeline', () => {
  it("the drawer shows an issue's merge from 3 hours ago", async () => {
    activity = () => Response.json({ issueId: 'PAN-1', title: null, trail: [], items: [item('merge', THREE_HOURS_AGO, { stage: 'merged', text: 'PR #12 merged.' })] });
    const { result } = render();
    await waitFor(() => expect(result.current.activityFull).toEqual([{ id: 'merge', phase: 'done', message: 'PR #12 merged.', when: THREE_HOURS_AGO }]));
    expect(result.current.activityRail).toEqual(result.current.activityFull);
  });

  it('adds agent status notes in time order and gives each entry a phase', async () => {
    activity = () => Response.json({
      issueId: 'PAN-1', title: null, trail: [],
      items: [
        item('review', '2026-12-18T12:00:00.000Z', { stage: 'in-review' }),
        item('passed', '2026-12-18T11:59:00.000Z', { source: 'pan-specialists-done' }),
        item('ship', '2026-12-18T11:00:00.000Z', { kind: 'activity', source: 'ship' }),
        item('start', '2026-12-18T10:00:00.000Z', { stage: 'working' }),
      ],
    });
    useDashboardStore.setState({
      observationsByIssueId: {
        'PAN-1': [
          { id: 'o1', issueId: 'PAN-1', timestamp: '2026-12-18T11:30:00.000Z', actionStatus: 'in_progress', summary: 'Re-running the shard' },
          { id: 'o2', issueId: 'PAN-1', timestamp: '2026-12-18T11:31:00.000Z', actionStatus: null, summary: 'No status' },
        ] as unknown as MemoryObservation[],
      },
    });
    const { result } = render();
    await waitFor(() => expect(result.current.activityFull).toHaveLength(5));
    expect(result.current.activityFull.map((entry) => [entry.id, entry.phase])).toEqual([
      ['review', 'review'], ['passed', 'info'], ['memory:o1', 'info'], ['ship', 'ship'], ['start', 'work'],
    ]);
    expect(result.current.activityFull[2]!.message).toBe('Agent status: "Re-running the shard"');
  });

  it('never fills the timeline from the client activity lists', async () => {
    const answered = vi.fn(() => Response.json({ issueId: 'PAN-1', title: null, trail: [], items: [] }));
    activity = answered;
    useDashboardStore.setState({ detailedActivity: [{ id: 'd1', timestamp: THREE_HOURS_AGO, source: 'workspace', level: 'info', message: 'status: running', issueId: 'PAN-1' }] });
    const { result } = render();
    await waitFor(() => expect(answered).toHaveBeenCalled());
    expect(result.current.activityFull).toEqual([]);
  });
});
