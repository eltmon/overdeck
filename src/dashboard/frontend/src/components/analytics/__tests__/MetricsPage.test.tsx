/** PAN-7871: every card and row of Work → Analytics opens what it names. */
import type { DirectoryEntry } from '@overdeck/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../../lib/store';
import { LiveAgentsView } from '../../Agents/live/LiveAgentsView';
import { MetricsPage } from '../../MetricsPage';
import type { SpendIssue, Spender } from '../spendRows';

vi.mock('../../Agents/directory/DirectoryDetail', () => ({ DirectoryDetail: () => null }));

type StoreState = Parameters<typeof useDashboardStore.setState>[0];

/** The browser's midnight of the day: the test process and the page share a time zone. */
const BROWSER_MIDNIGHT = new Date(2026, 11, 28).toISOString();
const TITLES = { 'PAN-1': 'Open the drawer from a row', 'PAN-2': 'Keep the last tab' };

const spender = (over: Partial<Spender> & Pick<Spender, 'agentId'>): Spender => ({
  cost: 1, kind: 'agent', issueId: null, bucket: null, conversation: null, ...over,
});
const TOP_AGENTS: Spender[] = [
  spender({ agentId: 'agent-pan-1', cost: 9, issueId: 'PAN-1' }),
  spender({ agentId: 'planning-pan-2', cost: 8, issueId: 'PAN-2' }),
  spender({ agentId: 'agent-pan-3-review-security', cost: 7, issueId: 'PAN-3' }),
  spender({ agentId: 'chat-7', cost: 6, kind: 'conversation', bucket: 'CONVERSATIONS', conversation: { name: 'chat-7', title: 'Why is CI slow' } }),
  spender({ agentId: 'chat-8', cost: 5, kind: 'conversation', issueId: 'PAN-1', conversation: { name: 'chat-8', title: null } }),
  spender({ agentId: 'helper-1', cost: 4, kind: 'session', issueId: 'PAN-2' }),
  spender({ agentId: 'orphan-1', cost: 3, kind: 'session', bucket: 'UNATTRIBUTED' }),
];
const TOP_ISSUES: SpendIssue[] = [
  { issueId: 'PAN-1', kind: 'issue', cost: 14 },
  { issueId: 'PAN-3', kind: 'issue', cost: 7 },
  { issueId: 'CONVERSATIONS', kind: 'bucket', cost: 6 },
  { issueId: 'FLYWHEEL', kind: 'bucket', cost: 5 },
  { issueId: 'UNATTRIBUTED', kind: 'bucket', cost: 3 },
];

const entry = (over: Partial<DirectoryEntry> & { id: string }): DirectoryEntry => ({
  kind: 'agent', label: over.id, location: 'local', projectKey: 'overdeck', issueId: null, issueTitle: null, parentId: null,
  role: 'work', harness: 'claude-code', model: 'claude-opus-5', state: 'working', startedAt: BROWSER_MIDNIGHT,
  lastActivityAt: BROWSER_MIDNIGHT, costUsd: null, source: 'overdeck', transcript: null, ...over,
});

let day: { dayStart: string; timeZone: string };
let costsStatus: number;
let requests: string[];

beforeEach(() => {
  day = { dayStart: BROWSER_MIDNIGHT, timeZone: 'America/New_York' };
  costsStatus = 200;
  requests = [];
  window.history.replaceState(null, '', '/work/analytics?project=overdeck&q=drawer');
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith('/api/metrics/costs')) {
      if (costsStatus !== 200) return new Response('no', { status: costsStatus });
      const bucket = new URLSearchParams(url.split('?')[1] ?? '').get('bucket');
      if (!bucket) return Response.json({ dailyTotal: 1204.53, ...day, topAgents: TOP_AGENTS, topIssues: TOP_ISSUES });
      const rows = TOP_AGENTS.filter((row) => row.bucket === bucket);
      return Response.json({ bucket, cost: rows.reduce((sum, row) => sum + row.cost, 0), ...day, rows });
    }
    if (url === '/api/metrics/role-context') return Response.json({ generatedAt: 'x', roles: [], advisor: [] });
    if (url.startsWith('/api/agent-directory')) {
      return Response.json({
        generatedAt: '', windowHours: 0, scope: 'live',
        entries: [
          entry({ id: 'agent-pan-1', issueId: 'PAN-1' }),
          entry({ id: 'agent-pan-5', issueId: 'PAN-5' }),
          entry({ id: 'agent-pan-2', issueId: 'PAN-2', state: 'idle' }),
          entry({ id: 'agent-pan-4', issueId: 'PAN-4', state: 'blocked' }),
        ],
      });
    }
    return Response.json({ error: 'not stubbed' }, { status: 404 });
  }));
  useDashboardStore.setState({
    issuesRaw: Object.entries(TITLES).map(([identifier, title]) => ({ id: `github-x-${identifier}`, identifier, title })),
    derivedIssueStateByIssueId: { 'PAN-2': { issueId: 'PAN-2', state: 'working', attention: 'stuck' } },
    agentsById: {},
    agentRuntimeById: {},
  } as unknown as StoreState);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useDashboardStore.setState({ issuesRaw: [], derivedIssueStateByIssueId: {} } as unknown as StoreState);
  window.history.replaceState(null, '', '/');
});

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

async function renderPage() {
  const result = render(<QueryClientProvider client={client()}><MetricsPage project="overdeck" /></QueryClientProvider>);
  await within(screen.getByTestId('analytics-top-issues')).findAllByRole('link');
  return result;
}

const linksOf = (testId: string) => within(screen.getByTestId(testId)).getAllByRole('link').map((link) => link.getAttribute('href'));
const linesOf = (testId: string) => [...screen.getByTestId(testId).querySelectorAll('li')].map((row) => [...row.querySelectorAll('.truncate')].map((line) => line.textContent));
const HERE = '/work/analytics?project=overdeck&q=drawer';

describe('MetricsPage (PAN-7871)', () => {
  it('every card and row is a link to what it names', async () => {
    await renderPage();
    // PAN-8432: the page's h1 is "Work".
    expect(screen.getByRole('heading', { level: 2, name: 'Analytics' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    expect(screen.getByRole('link', { name: /^Cost today/ })).toHaveAttribute('href', '/usage?metric=cost&period=today&hide=');
    expect(screen.getByRole('link', { name: /^Live agents/ })).toHaveAttribute('href', '/agents?show=live');
    expect(screen.getByRole('link', { name: /^Stuck agents/ })).toHaveAttribute('href', '/agents?show=stuck');
    expect(linksOf('analytics-top-agents')).toEqual([
      `${HERE}&issue=PAN-1&tab=conversation&agent=agent-pan-1`,
      `${HERE}&issue=PAN-2&tab=conversation&agent=planning-pan-2`,
      `${HERE}&issue=PAN-3&tab=conversation&agent=agent-pan-3-review-security`,
      '/conv/chat-7',
      '/conv/chat-8',
      `${HERE}&issue=PAN-2`,
      `${HERE}&spend=UNATTRIBUTED`,
    ]);
    expect(linksOf('analytics-top-issues')).toEqual([
      `${HERE}&issue=PAN-1`, `${HERE}&issue=PAN-3`, `${HERE}&spend=CONVERSATIONS`, `${HERE}&spend=FLYWHEEL`, `${HERE}&spend=UNATTRIBUTED`,
    ]);
    expect(document.body.textContent).not.toMatch(/coming soon/i);
  });

  it('shows titles, and the number alone when the store has none', async () => {
    await renderPage();
    expect(linesOf('analytics-top-agents')).toEqual([
      ['Building · Open the drawer from a row', 'PAN-1 · agent-pan-1'],
      ['Planning · Keep the last tab', 'PAN-2 · planning-pan-2'],
      ['Review (security) · PAN-3', 'PAN-3 · agent-pan-3-review-security'],
      ['Why is CI slow', 'Conversation'],
      ['chat-8', 'Conversation · PAN-1'],
      ['Helper session · Keep the last tab', 'PAN-2 · helper-1'],
      ['Session Overdeck cannot assign', 'orphan-1'],
    ]);
    expect(linesOf('analytics-top-issues').slice(0, 2)).toEqual([['Open the drawer from a row', 'PAN-1'], ['PAN-3']]);

    // The issue list can arrive after the page: the title then appears by itself.
    act(() => useDashboardStore.setState({ issuesRaw: [{ id: 'x', identifier: 'PAN-3', title: 'Arrived later' }] } as unknown as StoreState));
    expect(linesOf('analytics-top-issues')[1]).toEqual(['Arrived later', 'PAN-3']);
  });

  it('an ended agent links to its session in the drawer', async () => {
    await renderPage();
    // planning-pan-2 has ended: neither the store nor the live directory has it.
    fireEvent.click(screen.getByRole('link', { name: /Planning · Keep the last tab/ }));
    const params = new URLSearchParams(window.location.search);
    expect(Object.fromEntries(params)).toEqual({ project: 'overdeck', q: 'drawer', issue: 'PAN-2', tab: 'conversation', agent: 'planning-pan-2' });
  });

  it('UNKNOWN never shows and a bucket opens its list', async () => {
    await renderPage();
    expect(document.body.textContent).not.toContain('UNKNOWN');
    fireEvent.click(screen.getByRole('link', { name: /Conversations without an issue/ }));
    expect(await screen.findByText('Why is CI slow')).toBeInTheDocument();
    expect(screen.queryByTestId('analytics-top-issues')).toBeNull();
    expect(screen.getByTestId('analytics-bucket')).toHaveTextContent('Conversations without an issue$6');
    expect(linksOf('analytics-bucket')).toEqual([HERE, '/conv/chat-7']);

    fireEvent.click(screen.getByRole('link', { name: 'All spend today' }));
    expect(screen.getByTestId('analytics-top-issues')).toBeInTheDocument();

    fireEvent.click(within(screen.getByTestId('analytics-top-issues')).getByRole('link', { name: /Sessions Overdeck cannot assign/ }));
    expect(await screen.findByText('orphan-1')).toBeInTheDocument();
    expect(linksOf('analytics-bucket')).toEqual([HERE]);
    expect(screen.getByText('Overdeck has no record of who started these sessions, so there is nothing to open.')).toBeInTheDocument();
  });

  it("says whose midnight it is when the browser's day differs", async () => {
    await renderPage();
    expect(screen.getByRole('link', { name: /^Cost today/ })).toHaveTextContent(/Since midnight$/);
    cleanup();

    day = { dayStart: new Date(2026, 11, 28, 6).toISOString(), timeZone: 'Pacific/Honolulu' };
    await renderPage();
    expect(screen.getByRole('link', { name: /^Cost today/ })).toHaveTextContent('Since midnight in Pacific/Honolulu, on the computer that runs Overdeck');
  });

  it('the stuck and live numbers equal the rows behind their links', async () => {
    await renderPage();
    const live = await screen.findByText('2 need you · 0 waiting');
    expect(live.closest('a')).toHaveTextContent('Live agents2');
    expect(screen.getByRole('link', { name: /^Stuck agents/ })).toHaveTextContent('Stuck agents1');
    cleanup();

    for (const [show, count] of [['live', 2], ['stuck', 1]] as const) {
      window.history.replaceState(null, '', `/agents?show=${show}`);
      render(<QueryClientProvider client={client()}><LiveAgentsView /></QueryClientProvider>);
      await screen.findByText('Show all');
      expect(document.querySelectorAll('[data-component="agents-live-row"]'), show).toHaveLength(count);
      cleanup();
    }
  });

  it('asks for no single issue', async () => {
    await renderPage();
    // Only the list of all issues that the left column reads too, for the words of the live agents (PAN-8028).
    expect(new Set(requests.filter((url) => url.startsWith('/api/issues')))).toEqual(new Set(['/api/issues/resource-allocated?scan=1&kept=1']));
    expect(requests).not.toContain('/api/metrics/summary');
  });

  it('leaves a Ctrl click to the browser', async () => {
    await renderPage();
    const row = screen.getByRole('link', { name: /Why is CI slow/ });
    for (const over of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      const click = createEvent.click(row, over);
      // Happy DOM would follow the link: stop it after the row has decided.
      let taken = true;
      const after = (event: Event) => { taken = event.defaultPrevented; event.preventDefault(); };
      window.addEventListener('click', after);
      fireEvent(row, click);
      window.removeEventListener('click', after);
      expect(taken, JSON.stringify(over)).toBe(false);
      expect(window.location.pathname).toBe('/work/analytics');
    }
    fireEvent.click(row);
    expect(window.location.pathname).toBe('/conv/chat-7');
  });

  it('says that the costs could not be read', async () => {
    costsStatus = 500;
    render(<QueryClientProvider client={client()}><MetricsPage project="overdeck" /></QueryClientProvider>);
    expect(await screen.findByText("Today's costs could not be read. Overdeck tries again every 30 seconds.")).toBeInTheDocument();
    expect(screen.queryByTestId('analytics-top-issues')).toBeNull();
  });
});
