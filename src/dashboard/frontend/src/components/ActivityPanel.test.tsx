/**
 * Tests for the Activity page: the Feed / Diagnostics control and the three
 * Diagnostics tabs (PAN-6732), and the row helpers behind them (PAN-653).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { openActivityFeed } from '../lib/activityFeedRoute';
import { ACTIVITY_STREAM_STORAGE_KEY, ActivityPanel } from './ActivityPanel';
import { activityFamilyOf, countRecentFamilies, formatActivityDetails, inferCategory, mergeActivitiesById, toLogRows } from './activityDiagnostics/activityLogModel';
import type { ActivityEntry, TtsEntry } from './activityDiagnostics/activityLogModel';

// ── ActivityPanel component tests ─────────────────────────────────────────────

const dashboardState: {
  recentActivity: ActivityEntry[];
  diagnosticActivity: ActivityEntry[];
  detailedActivity: ActivityEntry[];
  ttsActivity: TtsEntry[];
} = {
  recentActivity: [],
  diagnosticActivity: [],
  detailedActivity: [],
  ttsActivity: [],
};

vi.mock('sonner', () => ({
  toast: { error: vi.fn() },
}));

// The Feed tab's own data sources are not under test here (PAN-6446 gates
// the log streams); stub it so the Feed case needs no store fixtures.
vi.mock('./ActivityFeedTab', () => ({ ActivityFeedTab: () => <div data-testid="activity-feed-tab" /> }));

vi.mock('../lib/store', () => ({
  useDashboardStore: (selector: (s: typeof dashboardState) => unknown) => selector(dashboardState),
}));

function renderPanel(fetchImpl = vi.fn().mockResolvedValue({ ok: true, json: async () => [] }), stream: string | null = 'normal') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  if (stream === null) localStorage.removeItem(ACTIVITY_STREAM_STORAGE_KEY);
  else localStorage.setItem(ACTIVITY_STREAM_STORAGE_KEY, stream);
  vi.stubGlobal('fetch', fetchImpl);
  return render(
    <QueryClientProvider client={client}>
      <ActivityPanel onClose={vi.fn()} />
    </QueryClientProvider>,
  );
}

describe('ActivityPanel decision links (PAN-6732)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState({}, '', '/');
  });

  it('opens the Feed for a decision link although Diagnostics is the stored view', () => {
    openActivityFeed();
    expect(window.location.pathname).toBe('/activity');
    renderPanel(undefined, 'tts');
    expect(screen.getByTestId('activity-stream-feed')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('activity-feed-tab')).toBeInTheDocument();
    // The link is a visit, not a new preference, and Diagnostics reopens the tab it had.
    expect(localStorage.getItem(ACTIVITY_STREAM_STORAGE_KEY)).toBe('tts');
    fireEvent.click(screen.getByTestId('activity-stream-diagnostics'));
    expect(screen.getByTestId('activity-stream-tts')).toHaveAttribute('aria-selected', 'true');
    expect(window.location.search).toBe('');
  });

  it('switches an open page from Diagnostics to the Feed', () => {
    window.history.replaceState({}, '', '/activity');
    renderPanel();
    expect(screen.getByTestId('activity-diagnostics')).toBeInTheDocument();
    act(() => openActivityFeed());
    expect(screen.getByTestId('activity-feed-tab')).toBeInTheDocument();
  });
});

describe('ActivityPanel', () => {
  beforeEach(() => {
    dashboardState.recentActivity = [];
    dashboardState.diagnosticActivity = [];
    dashboardState.detailedActivity = [];
    dashboardState.ttsActivity = [];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => [] }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('replays TTS utterances from the Speech tab', async () => {
    dashboardState.ttsActivity = [{
      id: 'tts-1',
      timestamp: new Date().toISOString(),
      utterance: 'PAN-829 is ready to merge',
      priority: 1,
      issueId: 'PAN-829',
    }];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (input.toString() === '/api/tts/speak') return { ok: true, json: async () => ({ spoken: true, result: 'spoken' }) } as Response;
      return { ok: true, json: async () => [] } as Response;
    });
    renderPanel(fetchMock);

    fireEvent.click(screen.getByRole('tab', { name: 'Speech' }));
    expect(screen.getByText('PAN-829 is ready to merge')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tts-activity-replay-tts-1'));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith('/api/tts/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'PAN-829 is ready to merge' }),
      });
    });
  });

  it('reports TTS replay no-op responses as errors', async () => {
    dashboardState.ttsActivity = [{
      id: 'tts-1',
      timestamp: new Date().toISOString(),
      utterance: 'PAN-829 is muted',
      priority: 1,
      issueId: 'PAN-829',
    }];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (input.toString() === '/api/tts/speak') return { ok: true, json: async () => ({ spoken: false, result: 'muted' }) } as Response;
      return { ok: true, json: async () => [] } as Response;
    });
    renderPanel(fetchMock);

    fireEvent.click(screen.getByRole('tab', { name: 'Speech' }));
    fireEvent.click(screen.getByTestId('tts-activity-replay-tts-1'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to replay TTS: TTS did not speak (muted)'));
  });
});

describe('ActivityPanel stream queries (PAN-6446)', () => {
  const STREAM_URLS = ['/api/activity', '/api/activity?limit=1000', '/api/activity/detailed', '/api/activity/tts', '/api/git-activity'];

  function streamRequests(fetchMock: ReturnType<typeof vi.fn>): string[] {
    return fetchMock.mock.calls.map(([input]) => String(input)).filter((url) => STREAM_URLS.includes(url));
  }

  beforeEach(() => {
    dashboardState.recentActivity = [];
    dashboardState.diagnosticActivity = [];
    dashboardState.detailedActivity = [];
    dashboardState.ttsActivity = [];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('requests no stream on the Feed tab', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => [] });
    renderPanel(fetchMock, 'feed');

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(streamRequests(fetchMock)).toEqual([]);
  });

  it('requests only the activity and git streams on the Activity log tab, and speech once selected', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => [] });
    renderPanel(fetchMock, 'normal');

    await waitFor(() => expect(streamRequests(fetchMock).sort()).toEqual(['/api/activity?limit=1000', '/api/git-activity']));

    fireEvent.click(screen.getByRole('tab', { name: 'Speech' }));

    await waitFor(() => expect(streamRequests(fetchMock)).toContain('/api/activity/tts'));
    expect(streamRequests(fetchMock)).not.toContain('/api/activity/detailed');
  });
});

describe('ActivityPanel object details (PAN-6483)', () => {
  const resourceDetails = { category: 'resources', targetKind: 'host-process', targetId: 'python3' };

  beforeEach(() => {
    dashboardState.recentActivity = [];
    dashboardState.diagnosticActivity = [];
    dashboardState.detailedActivity = [];
    dashboardState.ttsActivity = [];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('formats string, object and missing details', () => {
    expect(formatActivityDetails('plain')).toBe('plain');
    expect(formatActivityDetails(resourceDetails)).toBe(JSON.stringify(resourceDetails, null, 2));
    expect(formatActivityDetails(null)).toBe('');
    expect(formatActivityDetails(undefined)).toBe('');
  });

  it('renders object details as JSON and finds the entry by a value inside them', () => {
    dashboardState.recentActivity = [
      { id: 'res-1', timestamp: '2026-12-12T00:00:00.000Z', source: 'resources', level: 'warn', message: 'CPU spike', details: resourceDetails },
      { id: 'other-1', timestamp: '2026-12-12T00:00:01.000Z', source: 'agent', level: 'info', message: 'Unrelated' },
    ];
    renderPanel();

    fireEvent.click(screen.getByRole('button', { name: /CPU spike/, expanded: false }));
    expect(screen.getByText(/"targetId": "python3"/)).toBeInTheDocument();

    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter diagnostics' }), { target: { value: 'python3' } });
    expect(screen.getByText('CPU spike')).toBeInTheDocument();
    expect(screen.queryByText('Unrelated')).toBeNull();
  });
});

describe('ActivityPanel virtualized lists (PAN-6446)', () => {
  beforeEach(() => {
    dashboardState.recentActivity = [];
    dashboardState.diagnosticActivity = [];
    dashboardState.detailedActivity = [];
    dashboardState.ttsActivity = [];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('mounts fewer than 40 activity items for 1,200 entries on the Activity log', () => {
    dashboardState.recentActivity = Array.from({ length: 200 }, (_, i) => ({
      id: `act-${i}`,
      timestamp: new Date(Date.UTC(2026, 11, 12, 0, 0, i)).toISOString(),
      source: 'agent',
      level: 'info',
      message: `Event ${i}`,
    }) as ActivityEntry);
    dashboardState.diagnosticActivity = Array.from({ length: 1000 }, (_, i) => ({
      id: `diag-${i}`,
      timestamp: new Date(Date.UTC(2026, 11, 11, 0, 0, i)).toISOString(),
      source: 'start-agent',
      level: 'info',
      message: `start-agent.phase=spawn ${i}`,
    }) as ActivityEntry);
    const { container } = renderPanel();

    const items = container.querySelectorAll('[data-component="activity-item"]');
    expect(items.length).toBeGreaterThan(0);
    expect(items.length).toBeLessThan(40);
  });

  it('mounts fewer than 40 TTS items for 200 utterances', () => {
    dashboardState.ttsActivity = Array.from({ length: 200 }, (_, i) => ({
      id: `tts-${i}`,
      timestamp: new Date(Date.UTC(2026, 11, 12, 0, 0, i)).toISOString(),
      utterance: `Utterance ${i}`,
    }));
    const { container } = renderPanel(undefined, 'tts');

    const items = container.querySelectorAll('[data-component="tts-item"]');
    expect(items.length).toBeGreaterThan(0);
    expect(items.length).toBeLessThan(40);
  });

  it('keeps the empty and loading messages', async () => {
    const { unmount } = renderPanel(vi.fn().mockResolvedValue({ ok: true, json: async () => [] }), 'tts');
    expect(await screen.findByText('No TTS utterances yet')).toBeInTheDocument();
    unmount();

    renderPanel(vi.fn(() => new Promise(() => {})), 'normal');
    expect(document.querySelector('.animate-spin')).not.toBeNull();
  });
});

function makeEntry(partial: Partial<ActivityEntry> & { id: string }): ActivityEntry {
  return {
    timestamp: '2026-04-01T00:00:00.000Z',
    source: 'dashboard',
    level: 'info',
    message: 'test message',
    ...partial,
  };
}

// ─── inferCategory ────────────────────────────────────────────────────────────

describe('inferCategory', () => {
  it('returns explicit category if set', () => {
    const entry = makeEntry({ id: '1', source: 'anything', category: 'git' });
    expect(inferCategory(entry)).toBe('git');
  });

  it('returns "git" for source === "git"', () => {
    expect(inferCategory(makeEntry({ id: '1', source: 'git' }))).toBe('git');
  });

  it('returns "role" for role sources', () => {
    expect(inferCategory(makeEntry({ id: '1', source: 'plan' }))).toBe('role');
    expect(inferCategory(makeEntry({ id: '2', source: 'work' }))).toBe('role');
    expect(inferCategory(makeEntry({ id: '3', source: 'review' }))).toBe('role');
    expect(inferCategory(makeEntry({ id: '4', source: 'test' }))).toBe('role');
    expect(inferCategory(makeEntry({ id: '5', source: 'ship' }))).toBe('role');
  });

  it('returns "sync" for source containing "sync"', () => {
    expect(inferCategory(makeEntry({ id: '1', source: 'auto-sync' }))).toBe('sync');
  });

  it('returns "sync" for source containing "pull"', () => {
    expect(inferCategory(makeEntry({ id: '1', source: 'pull-watcher' }))).toBe('sync');
  });

  it('returns "other" for unrecognized sources', () => {
    expect(inferCategory(makeEntry({ id: '1', source: 'dashboard' }))).toBe('other');
    expect(inferCategory(makeEntry({ id: '1', source: 'cloister' }))).toBe('other');
  });

  it('returns "other" for empty source', () => {
    expect(inferCategory(makeEntry({ id: '1', source: '' }))).toBe('other');
  });
});

// ─── mergeActivitiesById ──────────────────────────────────────────────────────

describe('mergeActivitiesById', () => {
  it('deduplicates entries with the same id across sources', () => {
    const a1 = makeEntry({ id: 'x', source: 'first', message: 'first version' });
    const a2 = makeEntry({ id: 'x', source: 'second', message: 'second version' });
    const result = mergeActivitiesById([a1], [a2]);
    expect(result).toHaveLength(1);
    // Last write wins (git-activity source overwrites REST)
    expect(result[0].source).toBe('second');
  });

  it('merges distinct entries from multiple sources', () => {
    const store = [makeEntry({ id: '1', timestamp: '2026-04-01T10:00:00.000Z' })];
    const rest  = [makeEntry({ id: '2', timestamp: '2026-04-01T09:00:00.000Z' })];
    const git   = [makeEntry({ id: '3', timestamp: '2026-04-01T08:00:00.000Z' })];
    const result = mergeActivitiesById(store, rest, git);
    expect(result).toHaveLength(3);
    expect(result.map(e => e.id)).toEqual(['1', '2', '3']);
  });

  it('sorts newest-first by timestamp', () => {
    const older = makeEntry({ id: 'a', timestamp: '2026-04-01T08:00:00.000Z' });
    const newer = makeEntry({ id: 'b', timestamp: '2026-04-01T10:00:00.000Z' });
    const result = mergeActivitiesById([older, newer]);
    expect(result[0].id).toBe('b');
    expect(result[1].id).toBe('a');
  });

  it('keeps the newest copy of an id whichever source holds it', () => {
    const live = makeEntry({ id: 'x', message: 'recovered', timestamp: '2026-04-01T10:00:00.000Z' });
    const stale = makeEntry({ id: 'x', message: 'failed', timestamp: '2026-04-01T09:00:00.000Z' });
    expect(mergeActivitiesById([live], [stale])).toEqual([live]);
    expect(mergeActivitiesById([stale], [live])).toEqual([live]);
  });

  it('handles empty arrays without throwing', () => {
    const result = mergeActivitiesById([], [], []);
    expect(result).toHaveLength(0);
  });

  it('handles a single source', () => {
    const entries = [makeEntry({ id: '1' }), makeEntry({ id: '2' })];
    expect(mergeActivitiesById(entries)).toHaveLength(2);
  });
});

// ─── Activity families (PAN-6732 FR-12) ───────────────────────────────────────

describe('activityFamilyOf', () => {
  const label = (message: string) => activityFamilyOf({ source: 'cloister', message }).label;

  it('reads the message up to its first id or number', () => {
    expect(label('stack-idle-stopped: PAN-5022 (Phone app: deliver…)')).toBe('stack-idle-stopped');
    expect(label('Public MCP POST /mcp 200')).toBe('Public MCP POST /mcp');
    expect(label("Applied 'merged' label on GitHub #6670; Removed: in-review")).toBe("Applied 'merged' label on GitHub");
    expect(label('Freed resources: closed terminal for agent-pan-6670')).toBe('Freed resources: closed terminal for');
    expect(label('Dashboard stopping')).toBe('Dashboard stopping');
  });

  it('reads past an id, and the title stamped after it, that starts the message', () => {
    expect(label('PAN-6679 planning agent starting')).toBe('planning agent starting');
    expect(label('PAN-6679 (Fix (some) thing): plan role already active; skipping lifecycle spawn')).toBe('plan role already active; skipping lifecycle spawn');
    expect(label('agent-pan-5043 on PAN-5043 (Commit the harness) is waiting for an answer')).toBe('is waiting for an answer');
    expect(label('agent-pan-5043 on PAN-5043 (Commit the harness (local over…) is waiting for an answer')).toBe('is waiting for an answer');
  });

  it('separates sources and falls back to the source for a message that is only an id', () => {
    expect(activityFamilyOf({ source: 'a', message: 'Merged PAN-1' }).key).not.toBe(activityFamilyOf({ source: 'b', message: 'Merged PAN-1' }).key);
    expect(label('PAN-1')).toBe('cloister');
  });
});

describe('countRecentFamilies', () => {
  it('counts only the last hour, largest family first', () => {
    const now = Date.parse('2026-12-19T12:00:00.000Z');
    const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
    const rows = toLogRows([
      makeEntry({ id: '1', message: 'Merged PAN-1', timestamp: at(1) }),
      makeEntry({ id: '2', message: 'Killed 4 sessions', timestamp: at(2) }),
      makeEntry({ id: '3', message: 'Killed 1 sessions', timestamp: at(60) }),
      makeEntry({ id: '4', message: 'Merged PAN-2', timestamp: at(61) }),
    ]);
    expect(countRecentFamilies(rows, now).map(({ label, count }) => [label, count])).toEqual([['Killed', 2], ['Merged', 1]]);
  });
});

// ─── Feed / Diagnostics (PAN-6732 FR-12) ──────────────────────────────────────

describe('Activity Diagnostics (PAN-6732)', () => {
  const NOW = new Date('2026-12-19T12:00:00.000Z');
  const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();
  const jsonFetch = (byUrl: Record<string, unknown>) =>
    vi.fn(async (input: string | URL | Request) => ({ ok: true, json: async () => byUrl[String(input)] ?? [] }) as Response);
  const messages = () => Array.from(document.querySelectorAll('[data-component="activity-item"]'), (item) => item.textContent);
  const counters = () => within(screen.getByRole('group', { name: 'Rows in the last hour, by kind' }));

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    dashboardState.recentActivity = [];
    dashboardState.diagnosticActivity = [];
    dashboardState.detailedActivity = [];
    dashboardState.ttsActivity = [];
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('Diagnostics shows phase rows the feed hides', async () => {
    dashboardState.recentActivity = [makeEntry({ id: 'news', source: 'ship', message: 'Merged PAN-1', timestamp: at(2) })];
    dashboardState.diagnosticActivity = [makeEntry({ id: 'phase', source: 'start-agent', level: 'error', message: 'start-agent.phase=spawn PAN-2', timestamp: at(1) })];
    renderPanel(jsonFetch({
      '/api/activity?limit=1000': [makeEntry({ id: 'older', message: 'Public MCP POST /mcp 200', timestamp: at(90) })],
      '/api/git-activity': [makeEntry({ id: 'git-op-1', source: 'git', message: 'push: main [success]', timestamp: at(100) })],
    }));

    expect(await screen.findByText('Public MCP POST /mcp 200')).toBeInTheDocument();
    expect(await screen.findByText('push: main [success]')).toBeInTheDocument();
    // Every audience, newest first.
    expect(messages().map((text) => text?.replace(/^.*?(start-agent\.phase|Merged|Public MCP|push:).*$/, '$1'))).toEqual(['start-agent.phase', 'Merged', 'Public MCP', 'push:']);
    expect(screen.getByText(/2 rows in the last hour/)).toBeInTheDocument();
  });

  it("a stored 'detailed' stream opens Diagnostics → Domain events", () => {
    dashboardState.detailedActivity = [makeEntry({ id: 'd1', message: 'Planning sync: completed', triggeringEvent: 'planning.synced' })];
    renderPanel(undefined, 'detailed');

    expect(screen.getByRole('button', { name: 'Diagnostics' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('tab', { name: 'Domain events' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('button', { name: /Planning sync: completed/ }));
    expect(screen.getByText('event: planning.synced')).toBeInTheDocument();
  });

  it.each([
    ['normal', 'Activity log'],
    ['tts', 'Speech'],
  ])("a stored '%s' stream opens Diagnostics → %s", (stored, tab) => {
    renderPanel(undefined, stored);
    expect(screen.getByRole('button', { name: 'Diagnostics' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('activity-feed-tab')).toBeNull();
  });

  it.each([['feed'], ['something-else'], [null]])("a stored %s stream opens the Feed", (stored) => {
    renderPanel(undefined, stored);
    expect(screen.getByTestId('activity-feed-tab')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Feed' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('offers Diagnostics and its three tabs with experimental features off', async () => {
    renderPanel(jsonFetch({ '/api/settings': { experimental: { experimentalFeatures: false } } }), 'feed');
    await new Promise((resolve) => setTimeout(resolve, 0));

    fireEvent.click(screen.getByRole('button', { name: 'Diagnostics' }));
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Activity log', 'Domain events', 'Speech']);
  });

  it('remembers the chosen view, and returns to the last Diagnostics tab', () => {
    const { unmount } = renderPanel(undefined, null);
    fireEvent.click(screen.getByRole('button', { name: 'Diagnostics' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Speech' }));
    expect(localStorage.getItem(ACTIVITY_STREAM_STORAGE_KEY)).toBe('tts');

    fireEvent.click(screen.getByRole('button', { name: 'Feed' }));
    expect(localStorage.getItem(ACTIVITY_STREAM_STORAGE_KEY)).toBe('feed');
    fireEvent.click(screen.getByRole('button', { name: 'Diagnostics' }));
    expect(screen.getByRole('tab', { name: 'Speech' })).toHaveAttribute('aria-selected', 'true');
    unmount();
  });

  it('clicking a counter filters', () => {
    dashboardState.diagnosticActivity = [
      makeEntry({ id: '1', source: 'plan', message: 'PAN-1 planning agent starting', timestamp: at(1) }),
      makeEntry({ id: '2', source: 'plan', message: 'PAN-2 planning agent starting', timestamp: at(2) }),
      makeEntry({ id: '3', source: 'cloister', message: 'stack-idle-stopped: PAN-3', timestamp: at(3) }),
    ];
    renderPanel();

    const counter = () => counters().getByRole('button', { name: /planning agent starting/ });
    expect(counter()).toHaveTextContent('2');
    fireEvent.click(counter());
    expect(counter()).toHaveAttribute('aria-pressed', 'true');
    expect(messages()).toHaveLength(2);
    expect(screen.getByText('2 of 3')).toBeInTheDocument();

    fireEvent.click(counter());
    expect(counter()).toHaveAttribute('aria-pressed', 'false');
    expect(messages()).toHaveLength(3);
  });

  it('shows the eight largest families, and keeps a selected one on screen when the rest fold away', () => {
    dashboardState.diagnosticActivity = Array.from({ length: 10 }, (_, i) =>
      makeEntry({ id: `${i}`, message: `Family ${'abcdefghij'[i]}`, timestamp: at(1) }));
    renderPanel();

    expect(counters().getAllByRole('button')).toHaveLength(8);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 10' }));
    fireEvent.click(counters().getByRole('button', { name: /Family j/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(counters().getAllByRole('button')).toHaveLength(9);
    fireEvent.click(counters().getByRole('button', { name: /Family j/ }));
    expect(counters().getAllByRole('button')).toHaveLength(8);
    expect(messages()).toHaveLength(10);
  });

  it('filters by issue, source and message', () => {
    dashboardState.diagnosticActivity = [
      makeEntry({ id: '1', source: 'sequencer', message: 'role started', issueId: 'PAN-77', timestamp: at(1) }),
      makeEntry({ id: '2', source: 'ship', message: 'Starting sync', timestamp: at(2) }),
    ];
    renderPanel();
    const search = screen.getByRole('searchbox', { name: 'Filter diagnostics' });

    for (const [query, expected] of [['pan-77', 'role started'], ['SHIP', 'Starting sync'], ['role st', 'role started']] as const) {
      fireEvent.change(search, { target: { value: query } });
      expect(messages()).toEqual([expect.stringContaining(expected)]);
    }
    fireEvent.change(search, { target: { value: 'nothing like this' } });
    expect(screen.getByText('No rows match')).toBeInTheDocument();
  });

  it('expands a row to its command, status, output and links', () => {
    const popstate = vi.fn();
    window.addEventListener('popstate', popstate);
    dashboardState.diagnosticActivity = [makeEntry({
      id: '1', message: 'Command finished', timestamp: at(1), command: 'pan reload', status: 'failed', output: '\u001b[31mboom\u001b[0m', issueId: 'PAN-9', link: '/resources',
    })];
    renderPanel();

    const row = screen.getByRole('button', { name: /Command finished/, expanded: false });
    expect(screen.queryByText('boom')).toBeNull();
    fireEvent.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('pan reload · failed')).toBeInTheDocument();
    expect(screen.getByText('boom')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open PAN-9' })).toHaveAttribute('href', '/command-deck?issue=PAN-9&tab=activity');

    fireEvent.click(screen.getByRole('link', { name: 'Open /resources' }));
    expect(window.location.pathname).toBe('/resources');
    expect(popstate).toHaveBeenCalledTimes(1);
    window.removeEventListener('popstate', popstate);
    window.history.replaceState(null, '', '/');

    fireEvent.click(row);
    expect(screen.queryByText('boom')).toBeNull();
  });
});
